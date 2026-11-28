import { describe, expect, it } from "vitest";
import { parseModule } from "../src/index.js";

describe("parseModule", () => {
  it("captures static and dynamic imports as distinct kinds", () => {
    const source = `
      import { a } from './a.js';
      const b = await import('./b.js');
    `;
    const { imports } = parseModule(source, "entry.js");

    expect(imports).toContainEqual({
      source: "./a.js",
      kind: "static",
      specifiers: [{ imported: "a", local: "a" }],
    });
    expect(imports).toContainEqual({ source: "./b.js", kind: "dynamic", specifiers: [] });
  });

  it("captures an aliased named import's real exported name and local alias separately", () => {
    const source = `import { shared as sharedA } from './a.js';`;
    const { imports } = parseModule(source, "entry.js");

    expect(imports).toContainEqual({
      source: "./a.js",
      kind: "static",
      specifiers: [{ imported: "shared", local: "sharedA" }],
    });
  });

  it("collects top-level declarations of every shape, not just function/const", () => {
    const source = `
      function plainFn() {}
      class PlainClass {}
      let plainLet = 1;
      const { destructured, renamed: alias } = {};
      export function exportedFn() {}
      export const exportedConst = 1;
      export default class DefaultClass {}
    `;
    const { topLevelDeclarations } = parseModule(source, "shapes.js");
    const names = topLevelDeclarations.map((d) => d.name);

    expect(names).toEqual(
      expect.arrayContaining([
        "plainFn",
        "PlainClass",
        "plainLet",
        "destructured",
        "alias",
        "exportedFn",
        "exportedConst",
        "DefaultClass",
      ]),
    );

    const exportedFn = topLevelDeclarations.find((d) => d.name === "exportedFn");
    const plainFn = topLevelDeclarations.find((d) => d.name === "plainFn");
    expect(exportedFn?.exported).toBe(true);
    expect(plainFn?.exported).toBe(false);
  });

  it("exposes top-level scope bindings via @babel/traverse", () => {
    const source = `
      const topLevel = 1;
      function outer() {
        const shadowed = 2;
      }
    `;
    const { boundNames } = parseModule(source, "scope.js");

    expect(boundNames).toContain("topLevel");
    expect(boundNames).toContain("outer");
    expect(boundNames).not.toContain("shadowed");
  });
});

describe("parseModule — out-of-scope syntax fails with a readable, located message", () => {
  it("JSX names the file, line and column, and says JSX is out of scope", () => {
    expect(() => parseModule("const ok = 1;\nconst a = <div />;\n", "src/view.js")).toThrow(
      'Openbundle: cannot parse "src/view.js" at line 2, column 11: JSX is not supported. Openbundle handles plain ESM JavaScript only (no JSX, no TypeScript).',
    );
  });

  it("a TypeScript annotation names the file and location, with the plain-JS reminder", () => {
    expect(() => parseModule("function f(a: string) {}\n", "types.js")).toThrow(
      'Openbundle: cannot parse "types.js" at line 1, column 13: Unexpected token, expected ",". Openbundle handles plain ESM JavaScript only (no JSX, no TypeScript).',
    );
  });

  it("an ordinary syntax error is located the same way", () => {
    expect(() => parseModule("const = 1;\n", "broken.js")).toThrow(
      /^Openbundle: cannot parse "broken\.js" at line 1, column 7: Unexpected token\./,
    );
  });
});

describe("parseModule — CommonJS is rejected by scope analysis, not by spelling", () => {
  const OUT_OF_SCOPE = "CommonJS is out of scope. Openbundle handles ESM only: use import/export instead.";

  it("rejects an unbound require() call, naming the file and location", () => {
    expect(() => parseModule("const ok = 1;\nconst fs = require('fs');\n", "legacy.js")).toThrow(
      `Openbundle: "legacy.js" uses CommonJS ("require" at line 2, column 12). ${OUT_OF_SCOPE}`,
    );
  });

  it("rejects module.exports", () => {
    expect(() => parseModule("module.exports = { a: 1 };\n", "cjs.js")).toThrow(
      `Openbundle: "cjs.js" uses CommonJS ("module" at line 1, column 1). ${OUT_OF_SCOPE}`,
    );
  });

  it("rejects exports.x", () => {
    expect(() => parseModule("export const ok = 1;\nexports.a = 1;\n", "mixed.js")).toThrow(
      `Openbundle: "mixed.js" uses CommonJS ("exports" at line 2, column 1). ${OUT_OF_SCOPE}`,
    );
  });

  it("accepts a file whose own declarations happen to use those names", () => {
    const source = [
      "function require(name) { return name; }",
      "export const loaded = require('x');",
      "export function wrap(module, exports) { return module + exports; }",
      "export const meta = { require: 1, module: 2, exports: 3 };",
      "export const call = meta.require + meta.module;",
    ].join("\n");
    expect(() => parseModule(source, "fine.js")).not.toThrow();
  });
});
