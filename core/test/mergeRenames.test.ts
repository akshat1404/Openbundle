import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildDependencyGraph, orderModules, type MergeResult } from "../src/index.js";
import { mergeModules } from "../src/merge.js";
import { loadFixtureProject } from "./fixtureLoader.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name: string) => path.join(__dirname, "..", "..", "fixtures", name);

function mergeFixture(name: string) {
  const graph = buildDependencyGraph("index.js", loadFixtureProject(fixture(name)));
  return mergeModules(graph, orderModules(graph));
}

/**
 * Every renamed-identifier occurrence merge tagged, with the output file
 * block it landed in. The block is found from the "// <file>" headers
 * only to check where core put each occurrence; the occurrences
 * themselves come from core, not from searching the text.
 */
function occurrences(result: MergeResult) {
  const headers = result.blocks.map((b) => ({ file: b.file, at: result.code.indexOf(`// ${b.file}\n`) }));
  const found: { text: string; block: string; kind: string; original: string; file: string }[] = [];
  let offset = 0;
  for (const segment of result.segments) {
    if (segment.renameIndex !== null) {
      const rename = result.renames[segment.renameIndex];
      const block = [...headers].reverse().find((h) => h.at <= offset)!.file;
      found.push({ text: segment.text, block, kind: rename.kind, original: rename.original, file: rename.file });
    }
    offset += segment.text.length;
  }
  return found;
}

describe("mergeModules — rename records and tagged code segments", () => {
  it("segments rebuild the merged code exactly", () => {
    for (const name of ["sample-project", "merge-collisions", "tree-shaking", "external-import"]) {
      const result = mergeFixture(name);
      expect(result.segments.map((s) => s.text).join("")).toBe(result.code);
    }
  });

  it("merge-collisions: records the real collision and both import-alias rewires", () => {
    expect(mergeFixture("merge-collisions").renames).toEqual([
      { file: "b.js", original: "shared", renamedTo: "shared$1", kind: "collision", importedFrom: null },
      { file: "index.js", original: "sharedA", renamedTo: "shared", kind: "import-alias", importedFrom: "a.js" },
      { file: "index.js", original: "sharedB", renamedTo: "shared$1", kind: "import-alias", importedFrom: "b.js" },
    ]);
  });

  it("merge-collisions: the collision is tagged exactly at b.js's declaration and its own call, alias rewires only in index.js, nothing in c.js", () => {
    const found = occurrences(mergeFixture("merge-collisions"));
    expect(found).toEqual([
      { text: "shared$1", block: "b.js", kind: "collision", original: "shared", file: "b.js" },
      { text: "shared$1", block: "b.js", kind: "collision", original: "shared", file: "b.js" },
      { text: "shared", block: "index.js", kind: "import-alias", original: "sharedA", file: "index.js" },
      { text: "shared$1", block: "index.js", kind: "import-alias", original: "sharedB", file: "index.js" },
    ]);
    expect(found.some((o) => o.block === "c.js" || o.block === "a.js")).toBe(false);
  });

  it("sample-project: format -> format$1 tagged at utilsB.js's declaration and call only; same-name imports are not renames", () => {
    const result = mergeFixture("sample-project");
    expect(result.renames).toEqual([
      { file: "utilsB.js", original: "format", renamedTo: "format$1", kind: "collision", importedFrom: null },
    ]);
    expect(occurrences(result)).toEqual([
      { text: "format$1", block: "utilsB.js", kind: "collision", original: "format", file: "utilsB.js" },
      { text: "format$1", block: "utilsB.js", kind: "collision", original: "format", file: "utilsB.js" },
    ]);
  });

  it("a fixture with no renames has no tagged segments", () => {
    const result = mergeFixture("tree-shaking");
    expect(result.renames).toEqual([]);
    expect(result.segments.every((s) => s.renameIndex === null)).toBe(true);
  });
});
