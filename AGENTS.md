# AGENTS.md — bitcoin-tips-service

Guidance for AI agents working in this repository. Read this before changing anything.

---

## 1. What this is

A Node.js web service that collects, deduplicates, validates and serves a curated corpus of
practical Bitcoin tips over a REST API, with a zero-dependency browser UI.

Read `README.md` for the product and API surface. This file covers the conventions, the
commands, and the traps.

---

## 2. Environment and commands

Node.js **24+** is required (verified on 26.12.1). TypeScript files execute directly via Node's
type stripping — **there is no build step for development.**

```bash
npm install              # devDependencies only: typescript, @types/node
npm start                # serve from source (node src/index.ts)
npm run dev              # serve with --watch
npm run typecheck        # tsc -p tsconfig.json   (no emit)
npm run build            # tsc -p tsconfig.build.json -> dist/
npm run serve:dist       # run the compiled build (production path)
npm test                 # node --test tests/
npm run collect          # ingest data/seed-tips.json (+ remote, if enabled)
npm run db:reset -- --force   # destructive; requires --force
```

**Verify with all three before declaring work done:** `npm run typecheck && npm test && npm run build`.

### Killing the dev server

`npm start` runs `node` as a child of `npm`. Killing the `npm` wrapper **leaves the node process
holding the port**, and the next start fails with `EADDRINUSE`. Kill by port instead:

```bash
PIDS=$(netstat -ano | grep ':8787' | grep LISTENING | awk '{print $NF}' | sort -u)
for p in $PIDS; do powershell -NoProfile -Command "Stop-Process -Id $p -Force"; done
```

`taskkill //PID` does not work in this MSYS shell; `Stop-Process` does.

---

## 3. Non-negotiable constraints

1. **Zero runtime dependencies.** `dependencies` in `package.json` must stay empty. The service
   uses `node:http`, `node:sqlite`, `node:crypto`, `node:test` and `fetch`. If you think you
   need a package, you almost certainly need 40 lines of code instead. `typescript` and
   `@types/node` are devDependencies and are not shipped.
2. **Strict TypeScript is on, including `exactOptionalPropertyTypes`,
   `noUncheckedIndexedAccess`, `erasableSyntaxOnly` and `verbatimModuleSyntax`.** Consequences:
   - Declare optional properties as `foo?: T | undefined` when a value may be explicitly
     `undefined`. Plain `foo?: T` will not accept it.
   - **No `enum`, no `namespace`, no constructor parameter properties** — `erasableSyntaxOnly`
     forbids them because Node's type stripping cannot compile them. Use `const` arrays with
     `as const` plus a union type (see `src/modules/tips/tip.types.ts`).
   - Indexed access yields `T | undefined`. Handle it.
3. **Import specifiers must carry the `.ts` extension** (`./foo.ts`, not `./foo` and not
   `./foo.js`). `rewriteRelativeImportExtensions` turns them into `.js` for the `dist/` build.
   Getting this wrong breaks either `node src/index.ts` or the compiled output.
4. **No dynamic SQL from user input.** The only composed fragments are `WHERE` clauses and
   `ORDER BY`, built from fixed whitelists. All values are bound parameters.
5. **All external input is validated at the boundary** with `src/shared/validation.ts`. Nothing
   reaches the service layer unvalidated.
6. **Never publish user-submitted content directly.** Submissions and untrusted feeds are stored
   with `status: 'pending'`.
7. **`data/seed-tips.json` must stay factually accurate and correctly attributed.** Do not add
   invented tips, invented statistics or invented source URLs. If you add a tip, cite a real
   canonical reference and keep the body actionable rather than promotional.

---

## 4. Architecture and layering

```
routes  →  service  →  repository  →  node:sqlite
```

- **Routes** (`*.routes.ts`) validate, delegate, and shape the response envelope. No business
  rules. No SQL.
- **Services** (`*.service.ts`) hold business logic and know nothing about HTTP. Directly unit
  testable without a socket.
- **Repositories** (`*.repository.ts`) are the only modules that touch SQL.
- **`src/app/`** is transport infrastructure: pipeline, router, envelopes, security, static.
- **`src/shared/`** is pure helpers with no domain knowledge.
- **`src/app/bootstrap.ts`** is the composition root. New modules are wired there, not imported
  ad hoc.

Dependency direction is one-way. A repository must never import a route; a service must never
import `node:http` types.

---

## 5. Adding a feature — the expected path

A new endpoint touches these files in order:

1. `modules/<x>/x.types.ts` — domain types, separate from row shape and wire shape.
2. `modules/<x>/x.schema.ts` — validation schemas for the input.
3. `modules/<x>/x.repository.ts` — parameterised queries, row mapping.
4. `modules/<x>/x.service.ts` — business rules.
5. `modules/<x>/x.routes.ts` — thin handler returning `ok()` / `accepted()` / etc.
6. `app/bootstrap.ts` — register the routes.
7. `openapi.ts` — document it.
8. `tests/unit/*` and `tests/integration/http.test.ts` — cover it.

A schema change is a **new** entry in `infrastructure/database/migrations.ts`. Never edit an
applied migration — existing databases have already run it.

---

## 6. Traps discovered while building this

- **`assert.ok(x)` does not narrow inside a callback.** TypeScript resets narrowing for closures,
  so `assert.ok(pending.tip); assert.throws(() => pending.tip.slug)` fails to compile. Bind to a
  local `const` first.
- **`tryParse` decides success by recorded issues, not by the returned value.** An
  `optional`/`default` schema legitimately returns `undefined` on success. Every failure path
  pushes an issue. Do not "simplify" this back to `value === undefined`.
- **The router must collect *all* path matches, not the first.** Returning the first match made
  `POST /api/v1/tips` resolve to the `GET` route and return 405. `resolve()` now picks the route
  whose verb matches.
- **Public ids are UUIDs.** An early `findBySlugOrPublicId` only checked `public_id` for numeric
  identifiers, so UUID lookups silently failed. Always query `(slug = ? OR public_id = ?)`.
- **Redaction must be key-aware at the top level too.** Redacting only nested values left a
  top-level `password` in the logs. The logger now tests the key at every level.
- **`URLSearchParams` iteration yields duplicates.** First-value-wins is deliberate (parameter
  pollution defence); do not "fix" it to last-wins.
- **Unhashed UI assets must not be cached with `max-age`.** A one-hour `max-age` served a stale
  `app.js` after a deploy. Assets use `no-cache` + ETag, and the browser needs a hard reload
  (`Page.reload ignoreCache=true`) to pick up a change during development.
- **`node:sqlite` `run()` returns `changes`/`lastInsertRowid` that may be `bigint`.** Coerce with
  `Number()` before arithmetic or comparison.
- **`f:`-style env parsing**: `parseBoolean`/`parseInteger` in `src/shared/text.ts` return the
  fallback for unrecognised input rather than throwing. `loadConfig` validates ranges explicitly.
- **WAL mode is skipped for `:memory:` databases** — it is unsupported there, and enabling it
  throws.

---

## 7. Testing conventions

- Node's built-in runner: `describe`/`it` from `node:test`, `assert` from `node:assert/strict`.
- **No mocks.** Unit tests use a real in-memory SQLite database with real migrations
  (`tests/helpers/database.ts`). Integration tests boot the real app on an ephemeral port
  (`tests/helpers/app.ts`) and speak HTTP over a real socket.
- Tests are strict-typed too — a test that does not typecheck fails `npm run typecheck`.
- Add a regression test for every bug you fix. The four router/logger/repository/validation bugs
  listed above each have one.
- `tests/unit/collector.test.ts` asserts properties of the shipped `data/seed-tips.json`
  (≥ 80 entries, no duplicate ids or titles, nothing rejected). A malformed seed edit fails the
  suite by design.

---

## 8. Style

- Comments explain **why**, not what. Match the existing density — rationale, trade-offs and
  invariants, not narration.
- Explicit return types on exported functions.
- Early returns over nesting; no `else` after a `return`.
- Errors are `AppError` instances with a stable code; 5xx messages stay generic while the detail
  is logged.
- Keep the log record shape stable: `ts`, `level`, `msg`, plus context.
