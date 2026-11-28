/**
 * Openbundle core engine entry point.
 *
 * Stage 6: real parsing (@babel/parser + @babel/traverse), dependency-
 * graph resolution, topological ordering, scope-based merge with
 * collision renaming, mark-and-sweep tree-shaking, and chunking —
 * dynamic-import boundaries and shared-chunk extraction, each chunk
 * merged and shaken on its own.
 */
export function ping(): string {
  return "openbundle-core: ready";
}

export { parseModule } from "./parse.js";
export type {
  ImportRecord,
  ImportSpecifierRecord,
  ParsedModule,
  TopLevelDeclarationRecord,
} from "./parse.js";

export { isExternalSpecifier, resolveRelativeImport } from "./resolvePath.js";

export { buildDependencyGraph } from "./graph.js";
export type {
  DependencyGraph,
  ExternalGraphNode,
  GraphEdge,
  GraphNode,
  LocalGraphNode,
  ProjectFiles,
  ReadFile,
} from "./graph.js";

export { orderModules, orderModulesDetailed } from "./order.js";
export type { OrderedModule } from "./order.js";

// mergeModules and shakeModules stay internal: a whole-graph merge or
// shake ignores chunk boundaries, so on any graph with a dynamic
// import() its output is not a runnable bundle. runPipeline exposes
// the real per-chunk results instead.
export type {
  ExternalChunkTarget,
  MergeCollision,
  MergedFileBlock,
  MergeOptions,
  MergeRename,
  CodeSegment,
  MergeResult,
} from "./merge.js";

export type { ShakeItem, ShakeOptions, ShakeReason, ShakeResult } from "./shake.js";

export { chunkModules } from "./chunk.js";
export type { Chunk, ChunkEdge, ChunkKind, ChunkOutput, ChunkResult } from "./chunk.js";

export { runPipeline } from "./pipeline.js";
export type {
  ChunkIdentity,
  ChunkStageOutput,
  FinalChunkOutput,
  MergeChunkOutput,
  MergeOutput,
  OrderOutput,
  PipelineResult,
  ResolveOutput,
  ShakeChunkOutput,
  ShakeOutput,
  StageName,
  StageReport,
  StageStatus,
} from "./pipeline.js";
