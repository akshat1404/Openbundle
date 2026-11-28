import traverse from "@babel/traverse";
import generate from "@babel/generator";
import * as t from "@babel/types";
import type { DependencyGraph } from "./graph.js";
import type { MergedFileBlock, MergeResult } from "./merge.js";
import { mergeModules } from "./merge.js";
import type { ShakeResult } from "./shake.js";
import { shakeModules } from "./shake.js";
import { isExternalSpecifier, resolveRelativeImport } from "./resolvePath.js";
import { readDynamicImportSite } from "./dynamicImportDemand.js";

export type ChunkKind = "main" | "dynamic-entry" | "shared";

export interface Chunk {
  /** Real generated filename this chunk is written as. */
  outputFile: string;
  kind: ChunkKind;
  /** The file that makes a main/dynamic-entry chunk exist; empty for a shared chunk. */
  entryFiles: string[];
  /** This chunk's own file membership, in chunk-local topological order. */
  files: string[];
}

export interface ChunkOutput {
  chunk: Chunk;
  code: string;
  merge: MergeResult;
  shake: ShakeResult;
  /** Names this chunk actually exports for its consumers — empty for the main chunk, nothing imports it. */
  exported: string[];
}

/** A real dependency between two chunks: `from` needs `to`, either via a static import (Task 3's cross-chunk wiring) or a dynamic import() (the boundary that created `to` as its own chunk in the first place). */
export interface ChunkEdge {
  from: string;
  to: string;
  kind: "static" | "dynamic";
}

export interface ChunkResult {
  chunks: ChunkOutput[];
  /** Real chunk-to-chunk edges — what the illustrator draws, not re-derived from parsing chunk code. */
  edges: ChunkEdge[];
}

/**
 * Split the graph into real, separate output chunks.
 *
 * Task 1 — a file becomes its own chunk entry one of two ways: it's the
 * main entry point, or it's a real dynamic-`import()` target somewhere
 * in the graph. Every other local file's chunk membership is decided by
 * walking *static* edges only from each chunk entry — a dynamic edge is
 * a boundary, never crossed while computing one chunk's own reach. A
 * file reachable from exactly one chunk entry belongs to that chunk; a
 * file reachable from more than one is pulled into its own shared chunk
 * instead of being duplicated into each one.
 *
 * Task 2 — merge and shake each run once *per chunk*, not once over the
 * whole graph: scope-hoisting files together that were never meant to
 * share a physical output file would be wrong. The main chunk's shake
 * roots are what they've always been (its own kept top-level
 * statements). A dynamic-entry chunk's roots are whatever's actually
 * destructured from `await import(...)` at its call site(s) — real
 * demand, not its whole export surface. A shared chunk's roots are
 * whatever specific names its consuming chunks actually import from it.
 * Chunks are processed in dependency order (a chunk that's imported
 * from gets merged+shaken before the chunk that imports it) so the
 * consumer can resolve the real, final identifier it's asking for.
 *
 * Task 3 — a chunk that statically imports from another chunk gets a
 * real synthesized `import` statement (merge's `externalChunks` option
 * handles this); a chunk something demands from gets a real trailing
 * `export` statement for exactly what's demanded; the main chunk's own
 * `import('./featureA.js')` gets rewritten, as a real AST edit, to
 * point at whatever the target chunk's actual output filename is.
 */
export function chunkModules(graph: DependencyGraph, order: string[]): ChunkResult {
  const plan = planChunks(graph, order);
  const merges = mergeChunks(graph, order, plan);
  const shakes = shakeChunks(graph, plan, merges);
  return assembleChunks(graph, plan, merges, shakes);
}

/** Task 1's result: which chunks exist, which files each owns, and what each needs from the others. */
export interface ChunkPlan {
  chunks: Chunk[];
  fileToChunk: Map<string, string>;
  /** consumingChunk -> targetFile -> Set<originalName> */
  staticDemand: DemandMap;
  /** targetChunk -> targetFile -> Set<originalName>, aggregated across consumers */
  exportDemandByChunk: Map<string, Map<string, Set<string>>>;
  /** Dependencies first: a chunk that's imported from comes before the chunk that imports it. */
  processingOrder: Chunk[];
}

/** One chunk's shake, plus the names it was asked to keep (and will export) for other chunks. */
export interface ChunkShake {
  shake: ShakeResult;
  externalRoots: Set<string> | undefined;
}

/** Task 1: chunk entries, static-only membership, shared-chunk extraction, cross-chunk demand. */
export function planChunks(graph: DependencyGraph, order: string[]): ChunkPlan {
  const dynamicEntryFiles = findDynamicEntryFiles(graph);
  const chunkEntryFiles = [graph.entry, ...dynamicEntryFiles];
  const adjacency = buildStaticAdjacency(graph);
  const reachableByEntry = new Map(
    chunkEntryFiles.map((entry) => [entry, staticReachableFrom(entry, adjacency)]),
  );
  const allLocalFiles = order.filter((f) => graph.nodes.get(f)?.kind === "local");

  // Partition into dedicated (single-owner) and shared (multi-owner) file sets.
  const dedicated = new Map<string, string[]>();
  for (const entry of chunkEntryFiles) dedicated.set(entry, []);
  const sharedGroups = new Map<string, string[]>(); // sorted-owners key -> files

  for (const file of allLocalFiles) {
    const owners = chunkEntryFiles.filter((entry) => reachableByEntry.get(entry)!.has(file));
    if (owners.length === 1) {
      dedicated.get(owners[0])!.push(file);
    } else if (owners.length > 1) {
      const key = [...owners].sort().join("\0");
      if (!sharedGroups.has(key)) sharedGroups.set(key, []);
      sharedGroups.get(key)!.push(file);
    }
  }

  const chunks: Chunk[] = [];
  chunks.push({
    outputFile: "main.js",
    kind: "main",
    entryFiles: [graph.entry],
    files: order.filter((f) => dedicated.get(graph.entry)!.includes(f)),
  });
  for (const entryFile of dynamicEntryFiles) {
    chunks.push({
      outputFile: `${baseName(entryFile)}.chunk.js`,
      kind: "dynamic-entry",
      entryFiles: [entryFile],
      files: order.filter((f) => dedicated.get(entryFile)!.includes(f)),
    });
  }
  let sharedIndex = 1;
  for (const [, files] of sharedGroups) {
    chunks.push({
      outputFile: `shared-${sharedIndex++}.js`,
      kind: "shared",
      entryFiles: [],
      files: order.filter((f) => files.includes(f)),
    });
  }

  const fileToChunk = new Map<string, string>();
  for (const c of chunks) for (const f of c.files) fileToChunk.set(f, c.outputFile);

  const staticDemand = computeStaticCrossChunkDemand(graph, fileToChunk);
  const exportDemandByChunk = computeExportDemandPerChunk(staticDemand, fileToChunk);
  const processingOrder = topoSortChunks(chunks, staticDemand, fileToChunk);

  return { chunks, fileToChunk, staticDemand, exportDemandByChunk, processingOrder };
}

/**
 * Task 2 (merge): one scope-hoisted merge per chunk, in processing
 * order, so a consumer resolves the real, final identifier of what it
 * imports from an already-merged chunk. Keyed by output file, inserted
 * in processing order.
 */
export function mergeChunks(graph: DependencyGraph, order: string[], plan: ChunkPlan): Map<string, MergeResult> {
  const mergedByChunk = new Map<string, MergeResult>();

  for (const chunk of plan.processingOrder) {
    // Task 3 (imports): every cross-chunk target this chunk's files
    // need, using the already-merged target chunk's real final names.
    const externalChunks = new Map<string, { outputFile: string; finalNameOf: Map<string, string> }>();
    for (const [targetFile] of plan.staticDemand.get(chunk.outputFile) ?? []) {
      const targetChunkId = plan.fileToChunk.get(targetFile)!;
      const targetMerge = mergedByChunk.get(targetChunkId);
      if (!targetMerge) {
        throw new Error(
          `Openbundle: chunk "${targetChunkId}" was not processed before "${chunk.outputFile}" needed it`,
        );
      }
      externalChunks.set(targetFile, {
        outputFile: targetChunkId,
        finalNameOf: targetMerge.finalNames.get(targetFile) ?? new Map(),
      });
    }

    const chunkOrder = order.filter((f) => chunk.files.includes(f));
    mergedByChunk.set(chunk.outputFile, mergeModules(graph, chunkOrder, { externalChunks }));
  }

  return mergedByChunk;
}

/**
 * Task 2 (shake): one shake per chunk, seeded with that chunk's real
 * external demand. The main chunk's roots are its own kept statements.
 * A dynamic-entry chunk's roots are whatever's destructured from
 * `await import(...)` at its call site(s). A shared chunk's roots are
 * whatever its consuming chunks actually import from it.
 */
export function shakeChunks(
  graph: DependencyGraph,
  plan: ChunkPlan,
  merges: Map<string, MergeResult>,
): Map<string, ChunkShake> {
  const shakes = new Map<string, ChunkShake>();

  for (const chunk of plan.processingOrder) {
    const merge = merges.get(chunk.outputFile)!;
    let externalRoots: Set<string> | undefined;
    if (chunk.kind === "dynamic-entry") {
      const entryFile = chunk.entryFiles[0];
      const demand = computeDynamicImportDemand(graph, entryFile);
      const finalNamesForEntry = merge.finalNames.get(entryFile) ?? new Map();
      externalRoots =
        demand === "all"
          ? new Set(merge.blocks.flatMap((b) => declarationNamesOfBlock(b)))
          : new Set([...demand].map((n) => finalNamesForEntry.get(n) ?? n));
    } else if (chunk.kind === "shared") {
      externalRoots = translateDemand(plan.exportDemandByChunk.get(chunk.outputFile), merge);
    }
    // main chunk: no external demand at all.

    const shake = shakeModules(merge, chunk.entryFiles[0] ?? chunk.files[0] ?? "", { externalRoots });
    shakes.set(chunk.outputFile, { shake, externalRoots });
  }

  return shakes;
}

/**
 * Task 3: the physical output. The main chunk's own `import('./x.js')`
 * is rewritten, as a real AST edit, to the target chunk's real output
 * filename; a chunk something demands from gets a real trailing
 * `export` for exactly what's demanded; chunk-to-chunk edges come from
 * the plan, not from re-parsing generated code.
 */
export function assembleChunks(
  graph: DependencyGraph,
  plan: ChunkPlan,
  merges: Map<string, MergeResult>,
  shakes: Map<string, ChunkShake>,
): ChunkResult {
  const outputs: ChunkOutput[] = [];

  for (const chunk of plan.processingOrder) {
    const merge = merges.get(chunk.outputFile)!;
    const { shake, externalRoots } = shakes.get(chunk.outputFile)!;
    let blocks = shake.blocks;

    if (chunk.kind === "main") {
      blocks = rewriteDynamicImportTargets(blocks, plan.fileToChunk);
    }

    const exported = [...(externalRoots ?? [])];
    if (chunk.kind !== "main" && exported.length > 0) {
      blocks = appendExportStatement(blocks, exported);
    }

    outputs.push({ chunk, code: renderChunkCode(blocks), merge, shake, exported });
  }

  const edges = computeChunkEdges(graph, plan.chunks, plan.fileToChunk, plan.staticDemand);
  return { chunks: outputs, edges };
}

function computeChunkEdges(
  graph: DependencyGraph,
  chunks: Chunk[],
  fileToChunk: Map<string, string>,
  staticDemand: DemandMap,
): ChunkEdge[] {
  const edges: ChunkEdge[] = [];
  const seen = new Set<string>();

  for (const [consumingChunk, byTarget] of staticDemand) {
    for (const [targetFile] of byTarget) {
      const targetChunk = fileToChunk.get(targetFile)!;
      const key = `static:${consumingChunk}->${targetChunk}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ from: consumingChunk, to: targetChunk, kind: "static" });
    }
  }

  for (const chunk of chunks) {
    if (chunk.kind !== "dynamic-entry") continue;
    const entryFile = chunk.entryFiles[0];
    for (const edge of graph.edges) {
      if (edge.kind !== "dynamic" || edge.to !== entryFile) continue;
      const sourceChunk = fileToChunk.get(edge.from);
      if (!sourceChunk) continue;
      const key = `dynamic:${sourceChunk}->${chunk.outputFile}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ from: sourceChunk, to: chunk.outputFile, kind: "dynamic" });
    }
  }

  return edges;
}

// ---- Task 1: chunk entries + static-only membership -----------------

function findDynamicEntryFiles(graph: DependencyGraph): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const edge of graph.edges) {
    if (edge.kind !== "dynamic") continue;
    if (graph.nodes.get(edge.to)?.kind !== "local") continue; // dynamic import of an external package: not a chunk
    if (!seen.has(edge.to)) {
      seen.add(edge.to);
      result.push(edge.to);
    }
  }
  return result;
}

function buildStaticAdjacency(graph: DependencyGraph): Map<string, string[]> {
  const adjacency = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (edge.kind !== "static") continue;
    if (graph.nodes.get(edge.to)?.kind !== "local") continue; // external target, not a graph node with membership
    if (!adjacency.has(edge.from)) adjacency.set(edge.from, []);
    adjacency.get(edge.from)!.push(edge.to);
  }
  return adjacency;
}

function staticReachableFrom(start: string, adjacency: Map<string, string[]>): Set<string> {
  const seen = new Set([start]);
  const queue = [start];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const next of adjacency.get(current) ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return seen;
}

function baseName(file: string): string {
  return (file.split("/").pop() ?? file).replace(/\.[^./]+$/, "");
}

// ---- static cross-chunk demand ---------------------------------------

type DemandMap = Map<string, Map<string, Set<string>>>; // consumingChunk -> targetFile -> Set<originalName>

function computeStaticCrossChunkDemand(graph: DependencyGraph, fileToChunk: Map<string, string>): DemandMap {
  const demand: DemandMap = new Map();
  for (const [file, node] of graph.nodes) {
    if (node.kind !== "local") continue;
    const consumingChunk = fileToChunk.get(file);
    if (!consumingChunk) continue;

    for (const imp of node.module.imports) {
      if (imp.kind !== "static" || isExternalSpecifier(imp.source)) continue;
      const targetFile = resolveRelativeImport(file, imp.source);
      const targetChunk = fileToChunk.get(targetFile);
      if (!targetChunk || targetChunk === consumingChunk) continue; // in-chunk, not cross-chunk

      if (!demand.has(consumingChunk)) demand.set(consumingChunk, new Map());
      const byTarget = demand.get(consumingChunk)!;
      if (!byTarget.has(targetFile)) byTarget.set(targetFile, new Set());
      const names = byTarget.get(targetFile)!;
      for (const spec of imp.specifiers) names.add(spec.imported);
    }
  }
  return demand;
}

/** targetChunkOutputFile -> targetFile -> Set<originalName>, aggregated across every consumer. */
function computeExportDemandPerChunk(
  demand: DemandMap,
  fileToChunk: Map<string, string>,
): Map<string, Map<string, Set<string>>> {
  const result = new Map<string, Map<string, Set<string>>>();
  for (const [, byTarget] of demand) {
    for (const [targetFile, names] of byTarget) {
      const targetChunk = fileToChunk.get(targetFile)!;
      if (!result.has(targetChunk)) result.set(targetChunk, new Map());
      const byFile = result.get(targetChunk)!;
      if (!byFile.has(targetFile)) byFile.set(targetFile, new Set());
      for (const n of names) byFile.get(targetFile)!.add(n);
    }
  }
  return result;
}

function translateDemand(
  demandForThisChunk: Map<string, Set<string>> | undefined,
  merge: MergeResult,
): Set<string> {
  const result = new Set<string>();
  if (!demandForThisChunk) return result;
  for (const [file, names] of demandForThisChunk) {
    const finalNamesForFile = merge.finalNames.get(file) ?? new Map();
    for (const name of names) result.add(finalNamesForFile.get(name) ?? name);
  }
  return result;
}

// ---- dynamic-import destructuring demand -----------------------------

/** What's actually destructured from `await import(targetFile)` anywhere in the graph. "all" when it can't be proven. */
function computeDynamicImportDemand(graph: DependencyGraph, targetFile: string): Set<string> | "all" {
  const names = new Set<string>();
  let sawUnprovableUsage = false;

  for (const [filePath, node] of graph.nodes) {
    if (node.kind !== "local") continue;

    traverse(node.module.ast, {
      ImportExpression(path) {
        // The destructuring rule itself lives in dynamicImportDemand.ts,
        // shared with tree-shaking; this only aggregates across call sites.
        const site = readDynamicImportSite(path, filePath);
        if (!site || site.targetFile !== targetFile) return;
        if (site.demand === "all") sawUnprovableUsage = true;
        else for (const n of site.demand) names.add(n);
      },
    });
  }

  return sawUnprovableUsage || names.size === 0 ? "all" : names;
}

function declarationNamesOfBlock(block: MergedFileBlock): string[] {
  const names: string[] = [];
  for (const stmt of block.statements) {
    if (t.isFunctionDeclaration(stmt) || t.isClassDeclaration(stmt)) {
      if (stmt.id) names.push(stmt.id.name);
    } else if (t.isVariableDeclaration(stmt)) {
      for (const decl of stmt.declarations) {
        if (t.isIdentifier(decl.id)) names.push(decl.id.name);
      }
    }
  }
  return names;
}

// ---- chunk processing order -------------------------------------------

function topoSortChunks(chunks: Chunk[], demand: DemandMap, fileToChunk: Map<string, string>): Chunk[] {
  const dependsOn = new Map<string, Set<string>>();
  for (const c of chunks) dependsOn.set(c.outputFile, new Set());
  for (const [consumingChunk, byTarget] of demand) {
    for (const [targetFile] of byTarget) {
      const targetChunk = fileToChunk.get(targetFile)!;
      if (targetChunk !== consumingChunk) dependsOn.get(consumingChunk)?.add(targetChunk);
    }
  }

  const byId = new Map(chunks.map((c) => [c.outputFile, c]));
  const result: Chunk[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();

  function visit(id: string) {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw new Error(`Openbundle: circular chunk dependency involving "${id}"`);
    visiting.add(id);
    for (const dep of dependsOn.get(id) ?? []) visit(dep);
    visiting.delete(id);
    visited.add(id);
    result.push(byId.get(id)!);
  }

  for (const c of chunks) visit(c.outputFile);
  return result;
}

// ---- Task 3: real cross-chunk wiring in the output ---------------------

/** Rewrite `import('./featureA.js')` to the real generated filename for that target's chunk — a real AST edit, not text replacement. */
function rewriteDynamicImportTargets(
  blocks: MergedFileBlock[],
  fileToChunk: Map<string, string>,
): MergedFileBlock[] {
  return blocks.map((block) => {
    const cloned = block.statements.map((s) => t.cloneNode(s, true));
    const fileNode = t.file(t.program(cloned));
    traverse(fileNode, {
      ImportExpression(path) {
        const arg = path.node.source;
        if (arg.type !== "StringLiteral" || isExternalSpecifier(arg.value)) return;
        const targetFile = resolveRelativeImport(block.file, arg.value);
        const outputFile = fileToChunk.get(targetFile);
        if (outputFile) path.node.source = t.stringLiteral(`./${outputFile}`);
      },
    });
    return { file: block.file, statements: fileNode.program.body };
  });
}

function appendExportStatement(blocks: MergedFileBlock[], names: string[]): MergedFileBlock[] {
  const exportStmt = t.exportNamedDeclaration(
    null,
    names.map((n) => t.exportSpecifier(t.identifier(n), t.identifier(n))),
  );
  return [...blocks, { file: "(chunk exports)", statements: [exportStmt] }];
}

function renderChunkCode(blocks: MergedFileBlock[]): string {
  return blocks
    .filter((b) => b.statements.length > 0)
    .map((b) => {
      const fileNode = t.file(t.program(b.statements));
      return `// ${b.file}\n${generate(fileNode, { comments: true }).code}`;
    })
    .join("\n\n");
}

