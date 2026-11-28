# Project Brief — Openbundle

## What This Is

**Openbundle** is a real, working JavaScript bundler, plus an interactive illustrator that visualizes its own real internal analysis, five stages, one shared engine. The illustrator lives in a **VS Code extension**: the user right-clicks a JS file in their own project, Openbundle runs the pipeline on that real code, and shows the result in a panel inside the editor. The name is literal, not a slogan, the bundling is real, and the internals are actually visible, not simulated for the sake of looking visible. Not a toy demo wired to fake output, and not a production-grade bundler either. The target is: correct on real code within a deliberately scoped boundary, honest about what falls outside that boundary.

The illustrator is not a separate simplified version of the logic. It renders the exact same graph, order, merge, tree-shake, and chunk data the bundler itself produced for whatever project it just ran on.

## Non-Negotiable Architecture

Two clean halves, kept genuinely separate:

- **`core/`** — the engine. Parser integration, resolver, orderer, merger, tree-shaker, chunker. Plain, framework-free JS/TS modules. No UI code. No DOM. No `fs`. Fully unit-testable on their own.
  - **`runPipeline(entry, readFile)`** is core's public entry point. It owns the stage sequencing: it runs each of the five stages in order, times each one, captures its error, and stops at the first failure (later stages are reported as not started). `readFile(path)` is a synchronous function core calls only for files it actually reaches; it returns the source text, or `undefined` if the file doesn't exist. Core decides *what* to read, the caller decides *where the bytes come from* (`fs` in the extension, `fixtures/` in tests).
  - **Serializable output.** `runPipeline` returns plain JSON data only: no `Map`s, no Babel ASTs, nothing that breaks or bloats under `JSON.stringify`. The extension host and the webview talk only through `postMessage`, which passes JSON.
- **`vscode/`** (`openbundle-vscode`) — the extension. Two sides:
  - The **extension host** (the Node process VS Code runs the extension in) registers the commands, reads workspace files with `fs`, calls `runPipeline`, and posts the result to the webview.
  - The **webview** is the pipeline UI, built into a single bundle with Vite. It only renders what `core/` already computed. It never reimplements or duplicates any bundling logic.
- **`web/`** — the retired GitHub Pages site. It stays in the repo only until the webview has ported its pipeline components, then it's deleted. It is recoverable from the `web-final` tag.

This separation is required, not a style preference. It's what makes each stage reviewable in isolation.

## Tech Decisions Already Made

- **Parser: `@babel/parser` + `@babel/traverse`.** Not chosen for being lightweight, chosen because `@babel/traverse`'s built-in scope tracking is the actual primitive this project needs, knowing which identifier is bound where, what shadows what, what references what. Building that ourselves on top of a bare AST would just reintroduce the same risk this project exists to avoid.
- **Runs locally, no server.** Openbundle runs locally; your code never leaves your machine. Parsing, resolution, the full pipeline, all run inside the VS Code extension host. This is a stated design goal, not an implementation detail, and should be visible to the end user somewhere in the UI.
- **VS Code extension, not a website or CLI.** An extension runs where the code already is and reads files itself, so there's no upload step. Commands:
  - **"Openbundle: Bundle from this file"**, in the explorer's right-click menu on `.js`/`.mjs` files.
  - **"Openbundle: Run on sample project"**, which runs the built-in sample from `fixtures/sample-project/`.
- **Workspace-rooted reads.** File reads are rooted at the workspace folder that contains the right-clicked file. Paths stay project-relative, and nothing outside that folder is ever read, including through `..` segments or symlinks. Reads come from disk, so unsaved editor changes are not included. Virtual workspaces are not supported (`virtualWorkspaces: false`).

## Scope Boundaries (Explicit, Not Accidental)

- ESM only. No CommonJS `require()` interop. A file that uses CommonJS fails RESOLVE with a clear message. Detection uses scope analysis: `require`, `module`, or `exports` count as CommonJS only when they're unbound in that file, so a local function or variable that happens to use one of those names is never rejected.
- No JSX and no TypeScript. Out-of-scope syntax fails RESOLVE with a readable message that names the file and the line/column. It never crashes the extension.
- Relative imports only (`./`, `../`) get resolved and followed into the graph. A relative import that climbs above the project root (e.g. `../../outside.js` from a top-level file) fails RESOLVE with a clear error. It's never clamped to a different file inside the project.
- Bare specifiers (`import x from 'lodash'`) are classified as **external** at resolution time, kept as a real node in the graph, but never opened, never inlined, never tree-shaken into. The file that imports one keeps that import statement untouched in the output. This is a real, intentional category, not an error state, and should be visually distinct in the graph view.
- No `node_modules` resolution, no `package.json` main/exports field logic.
- No minification. No source maps. Both are separate concerns, out of scope entirely.
- The entry point is the file the user right-clicked. That explicit choice is the confirmation. The entry is never guessed or silently assumed.

## The Five Algorithms (Already Verified Correct Against Real Rollup Output)

Each of these was tested against real Rollup behavior earlier in this project's design process. The core engine's output must match this behavior on equivalent input:

1. **Resolution** — walk from the entry point, follow every static and dynamic import, build a real dependency graph. A file reachable more than once is only ever visited/parsed once (deduplication).
2. **Ordering** — topological sort of that graph. No file's code may be placed anywhere that would run before something it depends on.
3. **Merge** — scope-hoisted, flattened into one shared scope. Real naming collisions between independently-written top-level declarations get detected via actual scope analysis (not text matching) and renamed automatically (`format`, `format$1`, etc.).
4. **Tree-shaking** — mark-and-sweep reachability from the entry point's own root statements, walking real references, not string matches. Anything never reached is physically removed from output, not just flagged. Applies to both unreferenced declarations and provably side-effect-free bare statements; anything with a real, unprovable side effect is kept by default.
5. **Chunking** — any file reached only through a dynamic `import()` becomes its own chunk. Anything needed by more than one chunk gets extracted into a shared chunk instead of duplicated.

## Known Failure Modes From The First (Regex-Based) Attempt

Do not repeat these. They are exactly why this project uses a real parser instead of pattern matching:

- Import statements with destructuring (`import { x } from './y.js'`) got mis-split because a naive brace-depth counter couldn't tell an import's `{ }` apart from a function body's `{ }`.
- Renaming logic leaked across unrelated files, a collision in one file could incorrectly trigger a rename in a completely different, non-colliding file, because the rename step matched raw text globally instead of respecting file/scope boundaries.
- Tree-shaking briefly checked references against a declaration's original, un-renamed source text instead of its final code, losing track of which same-named identifier was which.
- A regex built from an identifier containing `$` (e.g. `format$1`) silently broke, since `$` is a regex metacharacter and wasn't escaped.

All four were caused by treating source code as text to pattern-match instead of structure to parse. A real AST with real scope tracking makes every one of these categorically impossible, not just less likely.

## Pipeline UI

The pipeline view renders inside a VS Code webview (an editor panel that displays ordinary HTML/CSS/JS). It's built with Vite into one bundle, loaded through `asWebviewUri`, and runs under a strict Content Security Policy that allows only nonce-marked scripts. Its colours come from VS Code theme variables, so it matches both light and dark themes; the passed/failed/not-started colours below map to the theme's own success/error/muted colours.

The illustrator's pipeline view must resemble a real CI/CD pipeline (GitLab's pipeline view is the reference), not a row of plain labeled boxes. This is a durable structural requirement, every future stage that adds a new detail panel (merge, tree-shaking, chunking) must follow it, not just stage two's resolution view.

**Structure**: five labeled stage columns, `RESOLVE`, `ORDER`, `MERGE`, `SHAKE`, `CHUNK`, uppercase muted headers. One job card per column (the pipeline is strictly sequential, no parallel jobs). Cards connect to their neighbors with soft curved connector lines, not straight lines or arrows.

**Each job card** shows a status icon, the job's name, and a status line beneath it, duration and outcome once run, `not started` in muted gray before then.

**Three visual states, consistently applied everywhere a job card appears**:
- Passed — green filled circle with a check icon, plain border, normal text weight
- Failed — red filled circle with an X icon, red border, pale red background tint on the whole card
- Not started — hollow gray ring icon, muted gray text throughout, no border emphasis

**Interaction**: clicking a passed job card opens a detail panel below the row showing that job's real, actual computed output, never placeholder or fake data. Clicking a not-started card honestly shows it hasn't run. Only one detail panel open at a time.

**Detail panel content is stage-specific and must be designed deliberately, not defaulted to the same generic layout for every stage**: resolution renders the dependency graph as an actual node-and-edge diagram, real nodes positioned in space (by depth from the entry point is the established approach), real connecting lines between a file and what it imports, solid for static edges and dashed for dynamic ones, not a text summary of node/edge counts with a flat list of filename badges standing in for it, that undersells the word "graph" and was a real gap the first time this got built. Ordering shows the sorted sequence, with each file's position and what it depends on. Merge shows the actual merged code: real collision renames strongly highlighted, import-alias rewires in a quieter style, everything else unhighlighted. Tree-shaking shows kept versus removed statements and declarations, removed ones still visible but marked, each with its reason. Chunking shows the real output chunk cards.

**Merge and tree-shaking are per chunk.** They show what actually ships: one merge and one shake per output chunk, never one whole-graph pass that ignores chunk boundaries. Chunk membership has to be known before any per-chunk merge can run, so the MERGE stage owns computing it. A failure while computing membership therefore shows as a MERGE failure. CHUNK assembles the final output: cross-chunk imports and exports, plus `import()` targets rewritten to real chunk filenames. Each of these gets designed when its own stage is built, this section only fixes the surrounding shell, the columns, cards, states, and click behavior, so every stage's detail panel lives inside a consistent pipeline instead of five independently-styled sections.

## Packaging

Openbundle ships as an installable `.vsix` built with `vsce` (the VS Code extension packaging CLI). It is not published to the Marketplace yet. The extension host is bundled into one file, so core's Babel dependencies travel with it.

The former GitHub Pages site and its deploy workflow are retired. The last website version is tagged `web-final`.

## Test Fixtures — Single Source Of Truth

The sample project must exist as real, on-disk files, not duplicated as a hardcoded string array anywhere. One canonical location:

```
fixtures/
  sample-project/
    index.js
    config.js
    utilsA.js
    utilsB.js
    sharedHelper.js
    featureA.js
    featureB.js
  external-import/
    index.js
    localHelper.js
  merge-collisions/
    index.js
    a.js
    b.js
    c.js
  tree-shaking/
    index.js
    chain.js
    stepB.js
    stepC.js
    config.js
```

`core`'s test suite reads `fixtures/sample-project/` directly off disk (via Node's `fs`) to test resolution, ordering, merge, tree-shaking, and chunking against real files, the same files whose expected behavior was already verified against real Rollup output during design.

The extension's "Openbundle: Run on sample project" command runs this same folder, shipped with the extension. There is one canonical copy, never two, and never a separately maintained array of strings.

`fixtures/external-import/` is a second, small, dedicated fixture solely for testing bare-specifier classification, it should contain a genuine `import` of something that isn't a real installed package (e.g. `import axios from 'axios'`) purely as a string the resolver must recognize as external and refuse to follow, alongside one real local file it does follow. Do not add external imports to `sample-project/`, that fixture's exact contents are already verified against real Rollup output and should stay untouched.

`fixtures/merge-collisions/` is a third, small, dedicated fixture solely for testing merge's collision-renaming: `a.js` and `b.js` each declare their own top-level `shared` (a real collision), `c.js` is deliberately unrelated — its own local variable named `shared` inside a function, plus an object property key and a string literal that both happen to spell `shared` — none of which are collision candidates and none of which may ever be touched by a rename happening in `a.js`/`b.js`.

`fixtures/tree-shaking/` is a fourth, small, dedicated fixture for testing reachability: `index.js` calls `runA()` (chain.js), which calls `stepB()` (stepB.js), which calls `stepC()` (stepC.js) — a real three-level transitive chain, only `runA` directly visible from the entry's own root statement. `index.js` also declares `unusedHelper` (never called, must be removed), a bare `5 + 3;` (provably side-effect-free, must be removed), and a bare `sideEffect();` call (provably not side-effect-free, must be kept by default). `config.js` exports `ONLY_USED_BY_DEAD_CODE`, referenced only by a bare `ONLY_USED_BY_DEAD_CODE * 2;` statement in `index.js` — since that statement is itself pure and gets removed, the declaration it referenced was never really needed either and must be removed too, not kept on the strength of a reference that doesn't survive.

## Testing Discipline

Every stage ships with real, automated tests before being considered done. At minimum, tests must assert:

- A genuine naming collision between two independently-declared top-level identifiers gets renamed correctly, and unrelated identically-named-but-unrelated declarations in other files are left untouched.
- An unreferenced declaration is removed from output; a declaration referenced only transitively (A calls B calls C) is kept.
- A bare, side-effect-free expression statement is removed; a bare statement with a real side effect (e.g. a function call) is kept by default.
- Two files, each dynamically imported, that both statically import the same third file, produce three physical output chunks besides the entry's main chunk (four in total), not two, with the shared file extracted rather than duplicated.
- A bare specifier import is classified as external, appears in the graph, and is never opened or inlined.
- `runPipeline`'s full result survives a JSON round trip unchanged, on every fixture.
- A stage that throws is reported as failed with its real error message, and every later stage as not started.
- Out-of-scope input (CommonJS, JSX, TypeScript, an import that climbs above the project root) fails RESOLVE with a readable message naming the file.

## Build Plan — Staged, One Commit/PR Per Stage

Do not attempt multiple stages in one pass. Each stage should be small enough to actually review as a diff. Commit and push in small chunks within a stage, then stop for review at the end of it.

### Current plan: the VS Code extension

The illustrator moved from the website into a VS Code extension partway through the original stage 7. These stages replace the original stage 7:

1. **Core completion** — the core fixes agreed during the original stage 7 work, then `runPipeline(entry, readFile)` and serializable output, all with tests. No UI work.
2. **Extension scaffold** — `vscode/`, both commands, an `fs`-backed `readFile` rooted at the workspace folder, results printed to an output channel. No webview yet.
3. **Webview shell** — the pipeline components ported from `web/src/pipeline/`, one Vite bundle, nonce-based CSP, theme colours, five job cards with real states.
4. **Panel wiring** — every stage's detail panel, rendering only `runPipeline`'s real output, with tests that would fail on fake data.
5. **Retire `web/`** — delete `web/`; update workspaces, `README.md`, and this brief.
6. **Package** — an installable `.vsix` with `vsce`. No Marketplace publish yet.

### Original plan (stages 1–6 complete, stage 7 superseded)

1. **Scaffolding** — repo structure, `core/` and `web/` split, site shell, folder upload handling. No real bundling logic yet.
2. **Parsing + Resolution** — Babel integration, dependency graph construction, external-package classification, entry-point detection and confirmation UI.
3. **Ordering** — topological sort.
4. **Merge** — real scope-based collision detection and renaming. Slow down here specifically, this is where the first attempt broke three separate times.
5. **Tree-shaking** — real reachability analysis against the AST/scope data.
6. **Chunking** — dynamic import boundaries, shared-chunk extraction, output file generation.
7. **Illustrator wiring** — connect the UI to each stage's real, already-computed output. No new bundling logic should be written in this stage. *(Superseded by the extension plan above.)*