# The code is ES modules, run by Node's own type stripping; there is no tsx

Status: accepted, 2026-12-02

`package.json` is `"type": "module"`. Tests and `npm run dev` run the `.ts` files directly with `node` (Node 26 erases the types); production still runs the compiled `dist/`, built by `tsc` as before. tsx is gone. The old setup compiled to CommonJS and ran tests through tsx, which turned `import` into `require`. Node's type stripping only erases types, so it cannot run those sources; tsx was also one more dev dependency that could break the tests without touching production (its 4.23 release broke `version-api.test.ts`).

What the code follows so that stripping and `tsc` both work (`tsconfig*.json` enforce it):

- Relative imports name the file with its `.ts` extension. `tsc` rewrites them to `.js` in `dist/` and `public/js/` (`rewriteRelativeImportExtensions`).
- Only erasable syntax: no enums, namespaces, parameter properties or `<T>x` casts (`erasableSyntaxOnly`); types are imported with `import type` (`verbatimModuleSyntax`).
- `import.meta.dirname` replaces `__dirname`.
- A module that tests mock from `child_process` is imported as `childProcess` and called as `childProcess.spawn(...)`. ESM named imports of a built-in bind when the module loads, so a test's `mock.method(childProcess, 'spawn')` would not reach `import { spawn }`; under CommonJS it did.
- ESM has no `require.cache`. A test that sets an environment variable, the working directory or a config file that a module reads at load uses `freshImport` (`test/helpers/freshImport.ts`): it loads the module again together with every relative module it imports.

Considered and rejected: staying on CommonJS with tsx (works, keeps a dev dependency that can break the tests without touching production), and a loader that maps `.js` to `.ts` (more tooling than renaming the imports). `require()` of an ES module could replace `freshImport`, but the CommonJS cache keys on the file path and ignores a query, so a second load returns the first.

Consequences: a new test that needs a fresh module graph is `async` and awaits `freshImport`.
