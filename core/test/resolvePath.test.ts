import { describe, expect, it } from "vitest";
import { isExternalSpecifier, resolveRelativeImport } from "../src/index.js";

describe("isExternalSpecifier", () => {
  it("treats bare specifiers as external", () => {
    expect(isExternalSpecifier("axios")).toBe(true);
    expect(isExternalSpecifier("lodash/debounce")).toBe(true);
  });

  it("treats relative specifiers as not external", () => {
    expect(isExternalSpecifier("./a.js")).toBe(false);
    expect(isExternalSpecifier("../a.js")).toBe(false);
  });
});

describe("resolveRelativeImport", () => {
  it("resolves a sibling import", () => {
    expect(resolveRelativeImport("index.js", "./utils.js")).toBe("utils.js");
  });

  it("resolves within a subdirectory", () => {
    expect(resolveRelativeImport("src/index.js", "./utils.js")).toBe("src/utils.js");
  });

  it("resolves a parent-directory import", () => {
    expect(resolveRelativeImport("src/features/a.js", "../shared.js")).toBe("src/shared.js");
  });
});

describe("resolveRelativeImport — climbing above the project root", () => {
  it("throws instead of clamping ../../outside.js to a different in-project file", () => {
    expect(() => resolveRelativeImport("index.js", "../../outside.js")).toThrow(
      'Openbundle: "index.js" imports "../../outside.js", which climbs above the project root',
    );
  });

  it("throws even when the path climbs out and back in", () => {
    expect(() => resolveRelativeImport("src/a.js", "../../src/b.js")).toThrow(/climbs above the project root/);
  });

  it("still allows climbing up to, but not past, the root", () => {
    expect(resolveRelativeImport("src/features/a.js", "../../shared.js")).toBe("shared.js");
  });
});
