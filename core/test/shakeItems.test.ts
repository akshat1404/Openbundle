import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildDependencyGraph, chunkModules, orderModules } from "../src/index.js";
import { mergeModules } from "../src/merge.js";
import { shakeModules } from "../src/shake.js";
import { loadFixtureProject } from "./fixtureLoader.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => path.join(__dirname, "..", "..", "fixtures", name);

function shakeFiles(files: Map<string, string>) {
  const graph = buildDependencyGraph("index.js", files);
  return shakeModules(mergeModules(graph, orderModules(graph)), graph.entry);
}

describe("shakeModules — items in program order, with full code and a precise reason", () => {
  const shaken = shakeFiles(loadFixtureProject(fixture("tree-shaking")));
  const summary = shaken.items.map((i) => [i.file, i.code, i.kept, i.reason]);

  it("lists every statement and declaration once, in merged program order, kept and removed interleaved", () => {
    expect(summary).toEqual([
      ["config.js", "const ONLY_USED_BY_DEAD_CODE = 42;", false, "referenced-only-by-removed"],
      ["stepC.js", "function stepC() {\n  return 1;\n}", true, "reachable-from-entry"],
      ["stepB.js", "function stepB() {\n  return stepC() + 1;\n}", true, "reachable-from-entry"],
      ["chain.js", "function runA() {\n  return stepB() + 1;\n}", true, "reachable-from-entry"],
      ["index.js", "function unusedHelper() {\n  return 'never called';\n}", false, "unreferenced"],
      ["index.js", "function sideEffect() {\n  console.log('side effect ran');\n}", true, "reachable-from-entry"],
      ["index.js", "console.log('result:', runA());", true, "possible-side-effect"],
      ["index.js", "5 + 3;", false, "side-effect-free"],
      ["index.js", "sideEffect();", true, "possible-side-effect"],
      ["index.js", "ONLY_USED_BY_DEAD_CODE * 2;", false, "side-effect-free"],
    ]);
  });

  it("kept and removed are exactly the items split by verdict", () => {
    expect(shaken.kept).toEqual(shaken.items.filter((i) => i.kept));
    expect(shaken.removed).toEqual(shaken.items.filter((i) => !i.kept));
  });

  it("a declaration that only references itself is still unreferenced", () => {
    const s = shakeFiles(new Map([["index.js", "function loop() { return loop(); }\nconsole.log('x');\n"]]));
    expect(s.removed.map((r) => [r.label, r.reason])).toEqual([["loop", "unreferenced"]]);
  });
});

describe("shakeModules — declarations kept only because another chunk asks for them", () => {
  const graph = buildDependencyGraph("index.js", loadFixtureProject(fixture("sample-project")));
  const result = chunkModules(graph, orderModules(graph));
  const reasonOf = (chunk: string, label: string) =>
    result.chunks.find((c) => c.chunk.outputFile === chunk)!.shake.items.find((i) => i.label === label)!.reason;

  it("say so, instead of claiming to be reachable from the entry", () => {
    expect(reasonOf("featureA.chunk.js", "runFeatureA")).toBe("demanded-by-another-chunk");
    expect(reasonOf("shared-1.js", "helper")).toBe("demanded-by-another-chunk");
    expect(reasonOf("main.js", "funcA")).toBe("reachable-from-entry");
  });
});
