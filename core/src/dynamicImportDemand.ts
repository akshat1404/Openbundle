import type { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import { isExternalSpecifier, resolveRelativeImport } from "./resolvePath.js";

/**
 * What one `import()` call site actually needs from its target: the
 * specific original names it destructures, or "all" when that can't be
 * proven (the module object is kept whole, passed around, a rest
 * element or computed key is used, ...). "all" is the safe default —
 * keep, never remove, when demand can't be proven.
 */
export type DynamicImportDemand = Set<string> | "all";

export interface DynamicImportSite {
  /** The resolved, project-relative file this `import()` loads. */
  targetFile: string;
  demand: DynamicImportDemand;
}

/**
 * Read one `import()` call site: which local file it loads and what it
 * really uses from it. The one place this destructuring rule lives —
 * chunking (what a dynamic-entry chunk must export) and tree-shaking
 * (what a same-scope dynamic target must keep) both call this.
 *
 * Returns null for an `import()` that isn't a relative string literal:
 * an external package is never opened, and a computed specifier was
 * never resolved into the graph in the first place.
 */
export function readDynamicImportSite(
  path: NodePath<t.ImportExpression>,
  fromFile: string,
): DynamicImportSite | null {
  const arg = path.node.source;
  if (!t.isStringLiteral(arg) || isExternalSpecifier(arg.value)) return null;
  const targetFile = resolveRelativeImport(fromFile, arg.value);

  // const { a, b } = await import(...)
  const awaitPath = path.parentPath;
  const declaratorPath = awaitPath?.isAwaitExpression() ? awaitPath.parentPath : null;
  if (declaratorPath?.isVariableDeclarator() && t.isObjectPattern(declaratorPath.node.id)) {
    const names = new Set<string>();
    for (const prop of declaratorPath.node.id.properties) {
      if (t.isObjectProperty(prop) && !prop.computed && t.isIdentifier(prop.key)) {
        names.add(prop.key.name);
        continue;
      }
      return { targetFile, demand: "all" };
    }
    return { targetFile, demand: names.size > 0 ? names : "all" };
  }

  return { targetFile, demand: "all" };
}
