import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildDependencyGraph, chunkModules, orderModules, orderModulesDetailed, runPipeline } from "../src/index.js";
import { realStages, runPipelineWith, STAGE_NAMES, type PipelineResult } from "../src/pipeline.js";
import { loadFixtureProject } from "./fixtureLoader.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => path.join(__dirname, "..", "..", "fixtures", name);
const FIXTURES = ["sample-project", "external-import", "merge-collisions", "tree-shaking"];

function readerFor(files: Map<string, string>) {
  return (p: string) => files.get(p);
}

function runFixture(name: string): PipelineResult {
  return runPipeline("index.js", readerFor(loadFixtureProject(fixture(name))));
}

/** True only for JSON-native values: no Map, Set, class instance, function, undefined, or non-finite number. */
function isPlainJson(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isPlainJson);
  if (typeof value === "object") {
    if (Object.getPrototypeOf(value) !== Object.prototype) return false;
    return Object.values(value as object).every(isPlainJson);
  }
  return false;
}

describe("runPipeline — serializable output", () => {
  for (const name of FIXTURES) {
    it(`${name}: the full result survives a JSON round trip unchanged`, () => {
      const result = runFixture(name);
      expect(STAGE_NAMES.map((s) => result.stages[s].status)).toEqual(Array(5).fill("passed"));
      expect(isPlainJson(result)).toBe(true);
      expect(JSON.parse(JSON.stringify(result))).toStrictEqual(result);
    });
  }

  it("a failed run serializes too", () => {
    const result = runPipeline("missing.js", () => undefined);
    expect(isPlainJson(result)).toBe(true);
    expect(JSON.parse(JSON.stringify(result))).toStrictEqual(result);
  });
});

describe("runPipeline — fixtures/sample-project, stage by stage", () => {
  const files = loadFixtureProject(fixture("sample-project"));
  const result = runPipeline("index.js", readerFor(files));
  const { resolve, order, merge, shake, chunk } = result.stages;
  const graph = buildDependencyGraph("index.js", files);
  const reference = chunkModules(graph, orderModules(graph));

  it("RESOLVE: every real node and edge", () => {
    expect(resolve.output!.entry).toBe("index.js");
    expect(resolve.output!.nodes.map((n) => n.id).sort()).toEqual([...graph.nodes.keys()].sort());
    expect(resolve.output!.edges).toEqual(graph.edges);
  });

  it("ORDER: core's real order with each file's dependencies", () => {
    expect(order.output!.modules).toEqual(orderModulesDetailed(graph));
  });

  it("MERGE: one merge per real chunk, with the real renames", () => {
    expect(merge.output!.chunks.map((c) => [c.outputFile, c.kind, c.files])).toEqual([
      ["main.js", "main", ["config.js", "utilsA.js", "utilsB.js", "index.js"]],
      ["featureA.chunk.js", "dynamic-entry", ["featureA.js"]],
      ["featureB.chunk.js", "dynamic-entry", ["featureB.js"]],
      ["shared-1.js", "shared", ["sharedHelper.js"]],
    ]);
    const main = merge.output!.chunks[0];
    expect(main.renames).toEqual([
      { file: "utilsB.js", original: "format", renamedTo: "format$1", kind: "collision", importedFrom: null },
    ]);
    expect(main.segments.map((s) => s.text).join("")).toBe(main.code);
  });

  it("SHAKE: per chunk; dynamic targets kept because another chunk asks for them", () => {
    const byChunk = Object.fromEntries(shake.output!.chunks.map((c) => [c.outputFile, c]));
    expect(byChunk["main.js"].items.filter((i) => !i.kept).map((i) => i.label)).toEqual(["UNUSED_FLAG"]);
    expect(byChunk["featureA.chunk.js"].items.find((i) => i.label === "runFeatureA")).toMatchObject({
      kept: true,
      reason: "demanded-by-another-chunk",
    });
    expect(byChunk["shared-1.js"].demandedByOtherChunks).toEqual(["helper"]);
  });

  it("CHUNK: the real generated files, and who depends on the shared chunk", () => {
    for (const c of chunk.output!.chunks) {
      expect(c.code).toBe(reference.chunks.find((r) => r.chunk.outputFile === c.outputFile)!.code);
    }
    const shared = chunk.output!.chunks.find((c) => c.kind === "shared")!;
    expect(shared.importedBy.sort()).toEqual(["featureA.chunk.js", "featureB.chunk.js"]);
    expect(chunk.output!.edges).toEqual(reference.edges);
  });
});

describe("runPipeline — reads only what it reaches", () => {
  it("calls readFile once per reached file, never for unreached ones", () => {
    const files = loadFixtureProject(fixture("sample-project"));
    files.set("unrelated.js", "export const nobodyImportsThis = 1;\n");
    const reads: string[] = [];
    runPipeline("index.js", (p) => {
      reads.push(p);
      return files.get(p);
    });
    expect(reads.sort()).toEqual(
      ["config.js", "featureA.js", "featureB.js", "index.js", "sharedHelper.js", "utilsA.js", "utilsB.js"],
    );
  });
});

describe("runPipeline — a failing stage stops the run", () => {
  function statuses(result: PipelineResult) {
    return STAGE_NAMES.map((s) => result.stages[s].status);
  }

  function expectNotStartedAfter(result: PipelineResult, failed: number) {
    for (const s of STAGE_NAMES.slice(failed + 1)) {
      expect(result.stages[s]).toEqual({ status: "not-started", durationMs: null, error: null, output: null });
    }
  }

  it("RESOLVE fails on a missing entry, with core's real message", () => {
    const result = runPipeline("missing.js", () => undefined);
    expect(statuses(result)).toEqual(["failed", "not-started", "not-started", "not-started", "not-started"]);
    expect(result.stages.resolve.error).toBe('Openbundle: cannot resolve "missing.js", file not found in project');
    expect(result.stages.resolve.output).toBeNull();
    expect(typeof result.stages.resolve.durationMs).toBe("number");
    expectNotStartedAfter(result, 0);
  });

  it("RESOLVE fails on CommonJS, naming the file", () => {
    const files = new Map([
      ["index.js", "import { a } from './legacy.js';\nconsole.log(a);\n"],
      ["legacy.js", "module.exports = { a: 1 };\n"],
    ]);
    const result = runPipeline("index.js", readerFor(files));
    expect(result.stages.resolve.status).toBe("failed");
    expect(result.stages.resolve.error).toMatch(/^Openbundle: "legacy\.js" uses CommonJS/);
    expectNotStartedAfter(result, 0);
  });

  it("ORDER fails on a static import cycle", () => {
    const files = new Map([
      ["index.js", "import { b } from './b.js';\nexport const a = 1;\nconsole.log(b);\n"],
      ["b.js", "import { a } from './index.js';\nexport const b = a;\n"],
    ]);
    const result = runPipeline("index.js", readerFor(files));
    expect(statuses(result)).toEqual(["passed", "failed", "not-started", "not-started", "not-started"]);
    expect(result.stages.order.error).toMatch(/circular static import/);
    expectNotStartedAfter(result, 1);
  });

  for (const [index, stage] of (["merge", "shake", "chunk"] as const).map((s, i) => [i + 2, s] as const)) {
    it(`${stage.toUpperCase()} failing is reported at that stage, later stages not started`, () => {
      const result = runPipelineWith("index.js", readerFor(loadFixtureProject(fixture("sample-project"))), {
        ...realStages,
        [stage]: () => {
          throw new Error(`forced ${stage} failure`);
        },
      });
      const expected = STAGE_NAMES.map((_, i) => (i < index ? "passed" : i === index ? "failed" : "not-started"));
      expect(statuses(result)).toEqual(expected);
      expect(result.stages[stage].error).toBe(`forced ${stage} failure`);
      expectNotStartedAfter(result, index);
    });
  }
});

function withoutTimings(result: PipelineResult) {
  const copy = JSON.parse(JSON.stringify(result)) as PipelineResult;
  for (const s of STAGE_NAMES) copy.stages[s].durationMs = null;
  return copy;
}

describe("runPipeline — independent runs", () => {
  it("running two projects back to back shares nothing", () => {
    const first = runFixture("merge-collisions");
    const second = runFixture("tree-shaking");
    const secondJson = JSON.stringify(second);
    for (const file of ["a.js", "b.js", "c.js"]) expect(secondJson).not.toContain(`"${file}"`);
    // Same input, same output, whatever ran before it (timings aside).
    expect(withoutTimings(second)).toStrictEqual(withoutTimings(runFixture("tree-shaking")));
    expect(withoutTimings(first)).toStrictEqual(withoutTimings(runFixture("merge-collisions")));
  });
});
