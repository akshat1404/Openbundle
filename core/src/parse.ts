import { parse } from "@babel/parser";
import traverse from "@babel/traverse";
import * as t from "@babel/types";
import type { File } from "@babel/types";

/**
 * One named specifier on a static import, e.g. `shared` (unaliased) or
 * `shared as sharedA` — `imported` is the real exported name, `local` is
 * the binding name this file actually uses. Merge needs both: once
 * everything shares one scope, a reference to `local` has to resolve to
 * whatever `imported`'s real, possibly-collision-renamed name is.
 */
export interface ImportSpecifierRecord {
  imported: string;
  local: string;
}

/**
 * One `import`/dynamic-`import()` statement found in a module.
 * `source` is the raw specifier text, unresolved. `specifiers` is only
 * populated for static named imports — a dynamic `import()`'s bindings
 * come from destructuring the awaited result, not the import site
 * itself, and default/namespace imports aren't part of the collision-
 * safety this stage is responsible for.
 */
export interface ImportRecord {
  source: string;
  kind: "static" | "dynamic";
  specifiers: ImportSpecifierRecord[];
}

/**
 * One top-level (Program-body) declaration. Not restricted to
 * function/const — covers every declaration shape a real project uses:
 * function, class, var/let/const (including destructured), and their
 * exported forms.
 */
export interface TopLevelDeclarationRecord {
  name: string;
  type: string;
  exported: boolean;
}

export interface ParsedModule {
  path: string;
  ast: File;
  imports: ImportRecord[];
  topLevelDeclarations: TopLevelDeclarationRecord[];
  /** Names bound directly in the module's top-level scope, per @babel/traverse. */
  boundNames: string[];
}

/**
 * Parse one file's source into an AST plus the facts later stages need:
 * its imports (static and dynamic, kept distinct), its top-level
 * declarations, and its top-level scope bindings.
 */
export function parseModule(source: string, path: string): ParsedModule {
  let ast: File;
  try {
    ast = parse(source, {
      sourceType: "module",
      sourceFilename: path,
    });
  } catch (err) {
    throw readableSyntaxError(err, path);
  }

  const imports: ImportRecord[] = [];
  let boundNames: string[] = [];
  let commonJsUse: { name: string; line: number; column: number } | null = null;

  traverse(ast, {
    // CommonJS detection is scope-based: `require`/`module`/`exports`
    // only count when they resolve to no binding anywhere in this file,
    // i.e. they'd be CommonJS's own injected globals. A local function
    // named `require`, a parameter named `module`, or a property key
    // that spells `exports` is never a match.
    Identifier(idPath) {
      if (commonJsUse) return;
      const { name } = idPath.node;
      if (!COMMONJS_GLOBALS.has(name) || !idPath.isReferencedIdentifier()) return;
      if (idPath.scope.getBinding(name)) return;
      const loc = idPath.node.loc?.start;
      commonJsUse = { name, line: loc?.line ?? 0, column: (loc?.column ?? 0) + 1 };
    },
    Program(nodePath) {
      boundNames = Object.keys(nodePath.scope.bindings);
    },
    ImportDeclaration(nodePath) {
      const specifiers: ImportSpecifierRecord[] = [];
      for (const spec of nodePath.node.specifiers) {
        if (!t.isImportSpecifier(spec)) continue; // skip default/namespace specifiers
        const imported = t.isIdentifier(spec.imported) ? spec.imported.name : spec.imported.value;
        specifiers.push({ imported, local: spec.local.name });
      }
      imports.push({ source: nodePath.node.source.value, kind: "static", specifiers });
    },
    // Dynamic import() parses as its own node type, not a CallExpression
    // with an Import callee (that was the pre-ES2020 shape).
    ImportExpression(nodePath) {
      const arg = nodePath.node.source;
      if (arg.type === "StringLiteral") {
        imports.push({ source: arg.value, kind: "dynamic", specifiers: [] });
      }
    },
  });

  if (commonJsUse) {
    const { name, line, column } = commonJsUse;
    throw new Error(
      `Openbundle: "${path}" uses CommonJS ("${name}" at line ${line}, column ${column}). CommonJS is out of scope. Openbundle handles ESM only: use import/export instead.`,
    );
  }

  const topLevelDeclarations: TopLevelDeclarationRecord[] = [];
  for (const stmt of ast.program.body) {
    collectTopLevelDeclarations(stmt, topLevelDeclarations);
  }

  return { path, ast, imports, topLevelDeclarations, boundNames };
}

const COMMONJS_GLOBALS = new Set(["require", "module", "exports"]);

const PLAIN_JS_REMINDER = "Openbundle handles plain ESM JavaScript only (no JSX, no TypeScript).";

/**
 * Turn a Babel parse failure into one readable message: which file,
 * where (1-based line and column, as an editor shows them), and why.
 * JSX gets named outright; anything else keeps Babel's own reason
 * (minus its "(line:col)" suffix, which is restated in front).
 */
function readableSyntaxError(err: unknown, path: string): Error {
  const babel = err as {
    message?: string;
    loc?: { line: number; column: number };
    missingPlugin?: string[];
  };
  if (!babel.loc || typeof babel.message !== "string") {
    return err instanceof Error ? err : new Error(String(err));
  }
  const reason = babel.missingPlugin?.includes("jsx")
    ? "JSX is not supported"
    : babel.message.replace(/\s*\(\d+:\d+\)$/, "").replace(/\.$/, "");
  return new Error(
    `Openbundle: cannot parse "${path}" at line ${babel.loc.line}, column ${babel.loc.column + 1}: ${reason}. ${PLAIN_JS_REMINDER}`,
  );
}

function collectTopLevelDeclarations(stmt: t.Statement, out: TopLevelDeclarationRecord[]): void {
  if (t.isFunctionDeclaration(stmt) || t.isClassDeclaration(stmt) || t.isVariableDeclaration(stmt)) {
    collectFromDeclaration(stmt, false, out);
  } else if (t.isExportNamedDeclaration(stmt) && stmt.declaration) {
    const decl = stmt.declaration;
    if (t.isFunctionDeclaration(decl) || t.isClassDeclaration(decl) || t.isVariableDeclaration(decl)) {
      collectFromDeclaration(decl, true, out);
    }
  } else if (t.isExportDefaultDeclaration(stmt)) {
    const decl = stmt.declaration;
    if ((t.isFunctionDeclaration(decl) || t.isClassDeclaration(decl)) && decl.id) {
      out.push({ name: decl.id.name, type: decl.type, exported: true });
    }
  }
}

function collectFromDeclaration(
  node: t.FunctionDeclaration | t.ClassDeclaration | t.VariableDeclaration,
  exported: boolean,
  out: TopLevelDeclarationRecord[],
): void {
  if (t.isFunctionDeclaration(node) || t.isClassDeclaration(node)) {
    if (node.id) out.push({ name: node.id.name, type: node.type, exported });
    return;
  }
  for (const declarator of node.declarations) {
    collectBindingNames(declarator.id, "VariableDeclarator", exported, out);
  }
}

// Real ESM source only (this project's scope boundary), so we only ever
// need to recognize plain identifier/object/array/default-value binding
// patterns here — not Flow/TS-only pattern shapes.
function collectBindingNames(
  id: t.Node,
  type: string,
  exported: boolean,
  out: TopLevelDeclarationRecord[],
): void {
  if (t.isIdentifier(id)) {
    out.push({ name: id.name, type, exported });
  } else if (t.isObjectPattern(id)) {
    for (const prop of id.properties) {
      if (t.isObjectProperty(prop)) {
        collectBindingNames(prop.value, type, exported, out);
      } else if (t.isRestElement(prop)) {
        collectBindingNames(prop.argument, type, exported, out);
      }
    }
  } else if (t.isArrayPattern(id)) {
    for (const el of id.elements) {
      if (el) collectBindingNames(el, type, exported, out);
    }
  } else if (t.isAssignmentPattern(id)) {
    collectBindingNames(id.left, type, exported, out);
  }
}
