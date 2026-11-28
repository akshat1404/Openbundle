/**
 * Import-specifier classification and relative-path resolution.
 * ESM only, relative specifiers only (`./`, `../`); anything else is external.
 * No node_modules resolution, no package.json main/exports logic — out of scope.
 */

export function isExternalSpecifier(specifier: string): boolean {
  return !(specifier.startsWith("./") || specifier.startsWith("../"));
}

/**
 * Resolve a relative import specifier against the file that imports it.
 * Pure POSIX-style path math over the flat, project-relative path keys
 * this engine uses everywhere (e.g. "featureA.js", "utils/helpers.js").
 *
 * A `..` that would climb above the project root is an error, never
 * silently dropped: dropping it would resolve to a different file that
 * happens to share the name inside the project.
 */
export function resolveRelativeImport(fromPath: string, specifier: string): string {
  const fromDir = fromPath.includes("/") ? fromPath.slice(0, fromPath.lastIndexOf("/")) : "";
  const segments = (fromDir ? fromDir.split("/") : []).concat(specifier.split("/"));

  const resolved: string[] = [];
  for (const segment of segments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (resolved.length === 0) {
        throw new Error(
          `Openbundle: "${fromPath}" imports "${specifier}", which climbs above the project root`,
        );
      }
      resolved.pop();
      continue;
    }
    resolved.push(segment);
  }

  return resolved.join("/");
}
