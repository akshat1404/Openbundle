import { buildDependencyGraph, type DependencyGraph, type GraphEdge, type ReadFile } from "./graph.js";
import { orderModulesDetailed, type OrderedModule } from "./order.js";
import type { CodeSegment, MergeRename, MergeResult } from "./merge.js";
import type { ShakeItem } from "./shake.js";
import {
  assembleChunks,
  mergeChunks,
  planChunks,
  shakeChunks,
  type ChunkEdge,
  type ChunkKind,
  type ChunkPlan,
  type ChunkResult,
  type ChunkShake,
} from "./chunk.js";

// Node and every browser provide this; core's ES2022 lib doesn't type it.
declare const performance: { now(): number };

export type StageName = "resolve" | "order" | "merge" | "shake" | "chunk";
export type StageStatus = "passed" | "failed" | "not-started";

/** One stage's outcome. `output` is set only when passed, `error` only when failed. */
export interface StageReport<T> {
  status: StageStatus;
  /** Real elapsed time; null when the stage never started. */
  durationMs: number | null;
  error: string | null;
  output: T | null;
}

export interface ResolveOutput {
  entry: string;
  nodes: { id: string; kind: "local" | "external" }[];
  edges: GraphEdge[];
}

export interface OrderOutput {
  modules: OrderedModule[];
}

/** One output chunk's identity, shared by the MERGE, SHAKE, and CHUNK views. */
export interface ChunkIdentity {
  outputFile: string;
  kind: ChunkKind;
  /** The file that makes a main/dynamic-entry chunk exist; empty for a shared chunk. */
  entryFiles: string[];
  files: string[];
}

export interface MergeChunkOutput extends ChunkIdentity {
  code: string;
  segments: CodeSegment[];
  renames: MergeRename[];
}

export interface MergeOutput {
  chunks: MergeChunkOutput[];
}

export interface ShakeChunkOutput extends ChunkIdentity {
  /** This chunk's shaken code, before CHUNK adds exports and rewrites import() targets. */
  code: string;
  items: ShakeItem[];
  /** Names another chunk asked this chunk to keep. */
  demandedByOtherChunks: string[];
}

export interface ShakeOutput {
  chunks: ShakeChunkOutput[];
}

export interface FinalChunkOutput extends ChunkIdentity {
  /** The real generated file. */
  code: string;
  exported: string[];
  /** Chunks that depend on this one, statically or through import(). */
  importedBy: string[];
}

export interface ChunkStageOutput {
  chunks: FinalChunkOutput[];
  edges: ChunkEdge[];
}

/** Everything one run produced, as plain JSON data: safe to send through postMessage. */
export interface PipelineResult {
  entry: string;
  stages: {
    resolve: StageReport<ResolveOutput>;
    order: StageReport<OrderOutput>;
    merge: StageReport<MergeOutput>;
    shake: StageReport<ShakeOutput>;
    chunk: StageReport<ChunkStageOutput>;
  };
}

export const STAGE_NAMES: StageName[] = ["resolve", "order", "merge", "shake", "chunk"];

/**
 * The real stage implementations, as runPipeline sequences them. Only
 * exported (from this module, not the package) so tests can force a
 * failure at a stage that real input can't easily make throw.
 */
export interface PipelineStages {
  resolve(entry: string, readFile: ReadFile): DependencyGraph;
  order(graph: DependencyGraph): OrderedModule[];
  merge(graph: DependencyGraph, order: string[]): { plan: ChunkPlan; merges: Map<string, MergeResult> };
  shake(graph: DependencyGraph, plan: ChunkPlan, merges: Map<string, MergeResult>): Map<string, ChunkShake>;
  chunk(
    graph: DependencyGraph,
    plan: ChunkPlan,
    merges: Map<string, MergeResult>,
    shakes: Map<string, ChunkShake>,
  ): ChunkResult;
}

export const realStages: PipelineStages = {
  resolve: buildDependencyGraph,
  order: orderModulesDetailed,
  // MERGE owns chunk membership: per-chunk merges can't start without it.
  merge(graph, order) {
    const plan = planChunks(graph, order);
    return { plan, merges: mergeChunks(graph, order, plan) };
  },
  shake: shakeChunks,
  chunk: assembleChunks,
};

/**
 * Run all five stages on `entry`, reading files through `readFile`.
 * Each stage is timed and its error captured; the first failure stops
 * the run and every later stage is reported as not started. Never
 * throws for a stage failure. The result is plain JSON data.
 */
export function runPipeline(entry: string, readFile: ReadFile): PipelineResult {
  return runPipelineWith(entry, readFile, realStages);
}

export function runPipelineWith(entry: string, readFile: ReadFile, stages: PipelineStages): PipelineResult {
  const result: PipelineResult = {
    entry,
    stages: {
      resolve: notStarted(),
      order: notStarted(),
      merge: notStarted(),
      shake: notStarted(),
      chunk: notStarted(),
    },
  };

  const graph = timed(() => stages.resolve(entry, readFile));
  result.stages.resolve = report(graph, (g) => serializeGraph(g));
  if (graph.value === null) return result;

  const order = timed(() => stages.order(graph.value!));
  result.stages.order = report(order, (modules) => ({ modules: modules.map((m) => ({ ...m, dependsOn: [...m.dependsOn] })) }));
  if (order.value === null) return result;
  const fileOrder = order.value.map((m) => m.file);

  const merged = timed(() => stages.merge(graph.value!, fileOrder));
  result.stages.merge = report(merged, ({ plan, merges }) => serializeMerge(plan, merges));
  if (merged.value === null) return result;
  const { plan, merges } = merged.value;

  const shaken = timed(() => stages.shake(graph.value!, plan, merges));
  result.stages.shake = report(shaken, (shakes) => serializeShake(plan, shakes));
  if (shaken.value === null) return result;

  const chunked = timed(() => stages.chunk(graph.value!, plan, merges, shaken.value!));
  result.stages.chunk = report(chunked, (chunks) => serializeChunks(plan, chunks));
  return result;
}

interface Timed<T> {
  value: T | null;
  error: string | null;
  durationMs: number;
}

function timed<T>(fn: () => T): Timed<T> {
  const start = performance.now();
  try {
    const value = fn();
    return { value, error: null, durationMs: performance.now() - start };
  } catch (err) {
    return {
      value: null,
      error: err instanceof Error ? err.message : String(err),
      durationMs: performance.now() - start,
    };
  }
}

function notStarted<T>(): StageReport<T> {
  return { status: "not-started", durationMs: null, error: null, output: null };
}

function report<T, O>(run: Timed<T>, serialize: (value: T) => O): StageReport<O> {
  if (run.value === null) {
    return { status: "failed", durationMs: run.durationMs, error: run.error, output: null };
  }
  return { status: "passed", durationMs: run.durationMs, error: null, output: serialize(run.value) };
}

// ---- plain-data views: no Maps, no Sets, no Babel ASTs ----------------

function serializeGraph(graph: DependencyGraph): ResolveOutput {
  return {
    entry: graph.entry,
    nodes: [...graph.nodes.entries()].map(([id, node]) => ({ id, kind: node.kind })),
    edges: graph.edges.map((e) => ({ from: e.from, to: e.to, kind: e.kind })),
  };
}

function identity(plan: ChunkPlan, outputFile: string): ChunkIdentity {
  const chunk = plan.chunks.find((c) => c.outputFile === outputFile)!;
  return {
    outputFile: chunk.outputFile,
    kind: chunk.kind,
    entryFiles: [...chunk.entryFiles],
    files: [...chunk.files],
  };
}

function serializeMerge(plan: ChunkPlan, merges: Map<string, MergeResult>): MergeOutput {
  return {
    chunks: plan.chunks.map((c) => {
      const merge = merges.get(c.outputFile)!;
      return {
        ...identity(plan, c.outputFile),
        code: merge.code,
        segments: merge.segments.map((s) => ({ text: s.text, renameIndex: s.renameIndex })),
        renames: merge.renames.map((r) => ({ ...r })),
      };
    }),
  };
}

function serializeShake(plan: ChunkPlan, shakes: Map<string, ChunkShake>): ShakeOutput {
  return {
    chunks: plan.chunks.map((c) => {
      const { shake, externalRoots } = shakes.get(c.outputFile)!;
      return {
        ...identity(plan, c.outputFile),
        code: shake.code,
        items: shake.items.map((i) => ({ ...i })),
        demandedByOtherChunks: [...(externalRoots ?? [])],
      };
    }),
  };
}

function serializeChunks(plan: ChunkPlan, result: ChunkResult): ChunkStageOutput {
  return {
    chunks: plan.chunks.map((c) => {
      const output = result.chunks.find((o) => o.chunk.outputFile === c.outputFile)!;
      return {
        ...identity(plan, c.outputFile),
        code: output.code,
        exported: [...output.exported],
        importedBy: [...new Set(result.edges.filter((e) => e.to === c.outputFile).map((e) => e.from))],
      };
    }),
    edges: result.edges.map((e) => ({ from: e.from, to: e.to, kind: e.kind })),
  };
}
