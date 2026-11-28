import { fileURLToPath } from "node:url";
import path from "node:path";
import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { buildDependencyGraph, orderModules } from "../src/index.js";
import { mergeModules } from "../src/merge.js";
import { shakeModules } from "../src/shake.js";
import { loadFixtureProject } from "./fixtureLoader.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sampleProjectDir = path.join(__dirname, "..", "..", "fixtures", "sample-project");
const treeShakingDir = path.join(__dirname, "..", "..", "fixtures", "tree-shaking");

function shakeFixture(dir: string, entry = "index.js") {
  const files = loadFixtureProject(dir);
  const graph = buildDependencyGraph(entry, files);
  const order = orderModules(graph);
  const merged = mergeModules(graph, order);
  return { graph, merged, shaken: shakeModules(merged, graph.entry) };
}

/**
 * Real shaken output is free to reference real DOM APIs (it's whatever
 * the user's own code did) — jsdom, scoped to just this run, is what
 * gives `new Function` a real `document` to execute against, not a
 * hand-rolled stub standing in for one.
 */
function runAndCapture(code: string): unknown[][] {
  const originalLog = console.log;
  const originalDocument = (globalThis as { document?: unknown }).document;
  const dom = new JSDOM();
  (globalThis as { document?: unknown }).document = dom.window.document;

  const calls: unknown[][] = [];
  console.log = (...args: unknown[]) => {
    calls.push(args);
  };
  try {
    // eslint-disable-next-line no-new-func -- proving the shaken code is
    // real, runnable JS, not just text with the right identifiers left.
    new Function(code)();
  } finally {
    console.log = originalLog;
    (globalThis as { document?: unknown }).document = originalDocument;
  }
  return calls;
}

describe("shakeModules — fixtures/sample-project", () => {
  const { shaken } = shakeFixture(sampleProjectDir);

  it("UNUSED_FLAG is completely absent from the final output, provably never marked", () => {
    expect(shaken.code).not.toMatch(/UNUSED_FLAG/);
    expect(shaken.removed.some((r) => r.label === "UNUSED_FLAG" && r.reason === "unreferenced")).toBe(
      true,
    );
  });

  it("runs for real and produces the right result", () => {
    const calls = runAndCapture(shaken.code);
    expect(calls).toEqual([["hello: x", "15.00"]]);
  });
});

describe("shakeModules — fixtures/tree-shaking", () => {
  const { shaken } = shakeFixture(treeShakingDir);

  it("keeps a declaration reachable only transitively (index -> runA -> stepB -> stepC)", () => {
    // only runA is directly referenced from entry's own root statement —
    // proving the walk isn't just one level deep.
    expect(shaken.code).toMatch(/function runA\(\)/);
    expect(shaken.code).toMatch(/function stepB\(\)/);
    expect(shaken.code).toMatch(/function stepC\(\)/);
    expect(shaken.kept.map((k) => k.label)).toEqual(
      expect.arrayContaining(["runA", "stepB", "stepC"]),
    );
  });

  it("removes an unreferenced declaration", () => {
    expect(shaken.code).not.toMatch(/unusedHelper/);
    expect(shaken.removed.some((r) => r.label === "unusedHelper")).toBe(true);
  });

  it("removes a bare, side-effect-free expression statement", () => {
    expect(shaken.code).not.toMatch(/5 \+ 3/);
    expect(shaken.removed.some((r) => r.reason === "side-effect-free")).toBe(true);
  });

  it("keeps a bare statement with a real, unprovable side effect, by default", () => {
    expect(shaken.code).toMatch(/sideEffect\(\);/);
    expect(
      shaken.kept.some((k) => k.reason === "possible-side-effect" && k.label.includes("sideEffect")),
    ).toBe(true);
  });

  it("runs the final, shaken output for real and produces the right result", () => {
    const calls = runAndCapture(shaken.code);
    expect(calls).toEqual([
      ["result:", 3], // stepC()=1, stepB()=2, runA()=3
      ["side effect ran"],
    ]);
  });

  it("removes a dead statement's declaration too — a reference that doesn't itself survive can't keep anything alive", () => {
    // ONLY_USED_BY_DEAD_CODE is referenced only by `ONLY_USED_BY_DEAD_CODE * 2;`,
    // which is itself pure and gets removed. The reference dies with the
    // statement, so the declaration it pointed to was never really needed
    // either — matching real Rollup's output for the equivalent input.
    expect(shaken.code).not.toMatch(/ONLY_USED_BY_DEAD_CODE/);
    expect(
      shaken.removed.some((r) => r.label === "ONLY_USED_BY_DEAD_CODE" && r.reason === "referenced-only-by-removed"),
    ).toBe(true);
    expect(
      shaken.removed.some((r) => r.reason === "side-effect-free" && r.label.includes("ONLY_USED_BY_DEAD_CODE")),
    ).toBe(true);
  });
});

describe("shakeModules — fixtures/external-import", () => {
  it("never removes an external import, reachability doesn't apply to it", () => {
    const externalImportDir = path.join(__dirname, "..", "..", "fixtures", "external-import");
    const { shaken } = shakeFixture(externalImportDir);

    expect(shaken.code).toMatch(/import axios from 'axios';/);
    expect(shaken.kept.some((k) => k.kind === "external-import")).toBe(true);
  });
});

/**
 * A whole-graph merge keeps a dynamically-imported file in the same
 * scope as its `import()` call site. Shake must count what that call
 * site really uses from it — the same demand rule chunking uses
 * (dynamicImportDemand.ts) — or it deletes code the call site needs.
 */
describe("shakeModules — dynamic import() targets in the same scope", () => {
  function shakeProject(files: Record<string, string>) {
    const graph = buildDependencyGraph("index.js", new Map(Object.entries(files)));
    const order = orderModules(graph);
    const merged = mergeModules(graph, order);
    return { graph, order, shaken: shakeModules(merged, graph.entry) };
  }

  it("keeps what sample-project's import() calls destructure, and what that code needs in turn", () => {
    const { shaken } = shakeFixture(sampleProjectDir);
    const keptLabels = shaken.kept.map((k) => k.label);
    expect(keptLabels).toEqual(expect.arrayContaining(["runFeatureA", "runFeatureB", "helper"]));
    expect(shaken.removed.map((r) => r.label)).toEqual(["UNUSED_FLAG"]);
  });

  it("the kept declarations really run: runFeatureA/runFeatureB resolve, through helper, in the shaken scope", () => {
    // The whole-graph output still says `import('./featureA.js')`, a file
    // that output doesn't ship, so firing the click can't prove anything.
    // Calling the destructured functions in the same scope does: before
    // this fix, this threw `ReferenceError: runFeatureA is not defined`.
    const { shaken } = shakeFixture(sampleProjectDir);
    const originalDocument = (globalThis as { document?: unknown }).document;
    const originalLog = console.log;
    (globalThis as { document?: unknown }).document = new JSDOM().window.document;
    console.log = () => {};
    try {
      // eslint-disable-next-line no-new-func
      const result = new Function(`${shaken.code}\nreturn [runFeatureA(), runFeatureB()];`)();
      expect(result).toEqual(["processed(A)", "processed(B)"]);
    } finally {
      console.log = originalLog;
      (globalThis as { document?: unknown }).document = originalDocument;
    }
  });

  it("fallback: a non-destructured import() keeps every export of its target", () => {
    const { shaken } = shakeProject({
      "index.js": "import('./lazy.js').then((mod) => console.log(mod));\n",
      "lazy.js": [
        "export function a() { return 'a'; }",
        "export const b = 'b';",
        "export class C {}",
      ].join("\n"),
    });
    const keptInLazy = shaken.kept.filter((k) => k.file === "lazy.js").map((k) => k.label);
    expect(keptInLazy).toEqual(["a", "b", "C"]);
    expect(shaken.removed).toEqual([]);
  });

  it("an import() inside removed code demands nothing — its target's declarations are removed too", () => {
    const { shaken } = shakeProject({
      "index.js": "function neverCalled() { return import('./lazy.js'); }\nconsole.log('live');\n",
      "lazy.js": "export function a() { return 'a'; }\n",
    });
    expect(shaken.removed.map((r) => `${r.file}:${r.label}`)).toEqual(["index.js:neverCalled", "lazy.js:a"]);
  });
});
