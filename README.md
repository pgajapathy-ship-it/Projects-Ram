# Bitcoin Tips Service

A production-shaped web service that **collects, deduplicates, validates and serves the best
practical tips about Bitcoin** — through a documented REST API and a polished browser UI.

The corpus ships with **87 hand-written tips** across 11 categories (security, self-custody,
privacy, fees, Lightning, nodes, mining, taxes, scams and more), each attributed to a canonical
public reference such as Bitcoin.org, Bitcoin Optech, the BIP repository, the Bitcoin Wiki or
*Mastering Bitcoin*.

---

## Table of contents

- [What it does](#what-it-does)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [API reference](#api-reference)
- [Data model](#data-model)
- [The collector](#the-collector)
- [Architecture](#architecture)
- [Testing](#testing)
- [Deployment](#deployment)
- [Security](#security)
- [Design notes and trade-offs](#design-notes-and-trade-offs)

---

## What it does

| Capability | Detail |
| --- | --- |
| **Curated corpus** | 87 substantive tips, each with a title, one-line summary, body, category, difficulty, tags and source attribution. |
| **Deduplication** | Every tip gets a SHA-256 fingerprint of its normalised title + body. Re-ingesting the same advice under a different title or casing is rejected, at the database level. |
| **Full-text search** | SQLite FTS5 with the Porter stemmer. Title matches are weighted 10×, tags 5×, body 1× via `bm25()`. |
| **Filtering & sorting** | Category, difficulty, tag, free-text query; sort by relevance, score, recency or title; paginated. |
| **Community submissions** | `POST /api/v1/tips` validates and queues a tip as `pending`. Nothing user-submitted is ever published directly. |
| **Voting** | Per-tip upvotes, idempotent per client, with voter addresses stored only as salted hashes. |
| **Remote ingestion** | Optional, opt-in collector that pulls tips from configured JSON sources, with timeouts, size ceilings and a review queue for untrusted feeds. |
| **Browser UI** | Zero-dependency SPA: search, filters, tag cloud, detail modal, submission form with inline validation, light/dark themes, responsive and keyboard accessible. |
| **Operations** | Liveness/readiness probes, structured JSON logs with request IDs, rate limiting, security headers, graceful shutdown, OpenAPI 3.1 document. |

**Zero runtime dependencies.** The service is built entirely on Node.js built-ins —
`node:http`, `node:sqlite` (with FTS5), `node:crypto`, `node:test`. There is no framework, no ORM,
no HTTP client library and no test framework to keep patched. The only `devDependencies` are
`typescript` and `@types/node`, which are not shipped.

---

## Quick start

Requires **Node.js 24 or newer** (developed and verified on Node 26). TypeScript files run
directly — Node strips the types, so there is no build step for development.

```bash
npm install          # installs devDependencies only (typescript, @types/node)
npm start            # starts the server on http://127.0.0.1:8787
```

On first boot the service creates the SQLite database, applies migrations, and seeds the corpus
from `data/seed-tips.json`. You will see:

```json
{"ts":"...","level":"info","msg":"service listening","url":"http://127.0.0.1:8787","tips":87}
```

Then open **http://127.0.0.1:8787/** for the UI, or start with the API:

```bash
curl 'http://127.0.0.1:8787/api/v1/tips?q=seed%20phrase&limit=3'
```

### All commands

| Command | Purpose |
| --- | --- |
| `npm start` | Run the service from source (`node src/index.ts`). |
| `npm run dev` | Same, with `--watch` for auto-restart. |
| `npm run build` | Compile to `dist/` with `tsc` (rewrites `.ts` import specifiers to `.js`). |
| `npm run serve:dist` | Run the compiled build (`node dist/index.js`) — the production path. |
| `npm run typecheck` | Full strict type check, no emit. |
| `npm test` | Run the whole suite with `node --test`. |
| `npm run test:unit` | Unit tests only. |
| `npm run test:integration` | HTTP integration tests only. |
| `npm run collect` | Ingest the seed file (and remote sources, if enabled). `--dry-run` validates and rolls back; `--skip-remote` ignores remote feeds. |
| `npm run db:reset -- --force` | Delete all stored tips, votes and ingest records. Refuses to run without `--force`. |
| `node scripts/verify-sources.mjs` | Check that every source URL cited in the corpus still resolves. Exits non-zero on a dead reference, so it can gate a release. |
| `sh scripts/install-git-hooks.sh` | Install the repository's git hooks (see below). |

### Automatic push to GitHub

`scripts/git-hooks/post-commit` pushes the current branch to its upstream after every
commit, so GitHub stays in sync without a manual `git push`.

```bash
sh scripts/install-git-hooks.sh   # once per clone — .git/hooks is not versioned
```

- A failed push **never** blocks or fails the commit. It is recorded in
  `.git/autopush.log` and the commit stands; auto-push is a convenience, not a
  correctness requirement.
- **The credential is never stored.** The hook reads `GITHUB_KEY` from the
  environment (falling back to the machine environment) and passes it through a
  one-shot credential helper, so it never reaches `.git/config`, the remote URL,
  or the process arguments.
- `credential.helper=` is reset first: some bundled git installations ship a
  system-level helper that blocks waiting for interactive input, and helpers
  accumulate, so it would otherwise be consulted before ours and hang.
- Disable with `rm .git/hooks/post-commit`.

---

## Configuration

Every setting has a safe default, so the service starts with no configuration at all. Copy
`.env.example` to `.env` to override; the file is loaded at boot and real environment variables
always take precedence.

| Variable | Default | Meaning |
| --- | --- | --- |
| `NODE_ENV` | `development` | `development`, `test` or `production`. |
| `HOST` | `127.0.0.1` | Listen address. Use `0.0.0.0` only behind a proxy or firewall. |
| `PORT` | `8787` | Listen port. `0` picks any free port. |
| `DATABASE_PATH` | `./data/bitcoin-tips.db` | SQLite file, or `:memory:` for an ephemeral instance. |
| `CORS_ORIGINS` | localhost only in dev, **empty in production** | Comma-separated origin allow-list. `*` is permitted but never combined with credentials. An empty list means same-origin only. |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Rate-limit window. |
| `RATE_LIMIT_MAX_REQUESTS` | `240` | Read requests per window per client. |
| `RATE_LIMIT_WRITE_MAX_REQUESTS` | `30` | Write requests per window per client (tighter, since writes are more expensive). |
| `MAX_BODY_BYTES` | `65536` | Hard request-body ceiling, enforced while streaming. |
| `LOG_LEVEL` | `debug` in dev, `info` in prod | `debug`, `info`, `warn` or `error`. |
| `SERVE_UI` | `true` | Serve the browser UI. Set `false` for an API-only deployment. |
| `TRUST_PROXY` | `false` | Trust `x-forwarded-for` for the client address. Enable **only** behind a proxy you control — otherwise clients can spoof it and evade rate limiting. |
| `VOTE_SALT` | random per boot | Salt for hashing voter addresses. Set a fixed value to keep vote de-duplication stable across restarts. |
| `COLLECTOR_ALLOW_REMOTE` | `false` | Permit outbound HTTP fetches of configured remote sources. |
| `COLLECTOR_TIMEOUT_MS` | `10000` | Per-request timeout for remote sources. |
| `COLLECTOR_MAX_BYTES` | `2000000` | Maximum accepted remote payload size. |

Configuration is parsed once, validated, frozen and injected — no module reads `process.env`
on its own.

---

## API reference

Base path: `/api/v1`. The full machine-readable description is served at
**`/api/v1/openapi.json`** (OpenAPI 3.1).

Every response uses one of exactly two envelopes:

```jsonc
// success
{ "success": true, "data": { /* ... */ }, "meta": { /* optional */ } }

// failure
{ "success": false, "error": { "code": "VALIDATION_ERROR", "message": "…", "details": { } } }
```

### `GET /api/v1/tips`

List published tips.

| Query | Type | Default | Notes |
| --- | --- | --- | --- |
| `q` | string, 2–120 chars | — | Full-text search over title, body and tags. Tokens are AND-ed; FTS operators are treated as literal text. |
| `category` | enum | — | One of the 11 category ids. |
| `difficulty` | enum | — | `beginner`, `intermediate`, `advanced`. |
| `tag` | string | — | Exact tag match (not a prefix). |
| `sort` | enum | `score`, or `relevance` when `q` is present | `relevance`, `score`, `recent`, `title`. |
| `order` | enum | `desc` | `asc` or `desc`. |
| `page` | integer ≥ 1 | `1` | |
| `limit` | integer 1–100 | `20` | |

```bash
curl 'http://127.0.0.1:8787/api/v1/tips?q=seed%20phrase&limit=2'
```

```json
{
  "success": true,
  "data": [
    {
      "id": "7e1f0b0e-1f5a-4a2b-9d3e-9a2c1b7f4e10",
      "slug": "never-photograph-your-seed-phrase",
      "title": "Never photograph your seed phrase",
      "summary": "Photos are indexed, synced, and backed up far beyond your device.",
      "body": "A photograph of a seed phrase typically ends up in a camera roll that syncs to a cloud account…",
      "category": "security",
      "categoryLabel": "Security & OpSec",
      "difficulty": "beginner",
      "tags": ["seed-phrase", "opsec", "backup"],
      "source": { "name": "Bitcoin.org — Secure your wallet", "url": "https://bitcoin.org/en/secure-your-wallet" },
      "score": 0,
      "status": "published",
      "createdAt": "2026-12-11T11:52:42.279Z",
      "updatedAt": "2026-12-11T11:52:42.279Z",
      "url": "/api/v1/tips/never-photograph-your-seed-phrase"
    }
  ],
  "meta": {
    "page": 1, "limit": 2, "total": 12, "totalPages": 6,
    "hasNext": true, "hasPrev": false,
    "query": { "q": "seed phrase", "category": null, "difficulty": null, "tag": null, "sort": "relevance", "order": "desc" }
  }
}
```

### `GET /api/v1/tips/{identifier}`

Fetch one published tip by slug or public id. `404` if unknown, `422` if the identifier is
malformed.

### `GET /api/v1/tips/random`

A random published tip — used by the UI's *Surprise me* button.

### `POST /api/v1/tips`

Submit a tip for review. Returns **`202 Accepted`** with the created tip in `pending` status;
it will not appear in listings or by id until reviewed. Duplicate content returns `409`.

```bash
curl -X POST http://127.0.0.1:8787/api/v1/tips \
  -H 'content-type: application/json' \
  -d '{
    "title": "Always verify the fee rate before broadcasting",
    "body": "Check the current mempool fee rate before signing, because a rate that was adequate yesterday can leave a transaction unconfirmed for hours today.",
    "category": "beginners",
    "tags": ["fees"],
    "source": { "name": "Community submission" }
  }'
```

`score`, `status` and `id` are server-controlled and are silently stripped from the request — a
client cannot vote itself to the top or publish directly.

### `POST /api/v1/tips/{identifier}/vote`

Upvote a published tip. Idempotent per client:

```json
{ "success": true, "data": { "counted": true, "score": 1 }, "meta": { "counted": true } }
```

A repeat vote from the same address returns `counted: false` and leaves the score unchanged.

### `GET /api/v1/categories` · `GET /api/v1/tags?limit=60` · `GET /api/v1/stats` · `GET /api/v1/meta`

Taxonomy (with counts), tag frequency, corpus statistics, and service metadata listing every
route.

### `GET /health` · `GET /ready`

Liveness and readiness, deliberately separate so an orchestrator can tell "the process is up"
from "it can serve traffic". `/ready` actually queries the database. Both are exempt from rate
limiting so probes are never throttled.

### Error codes

| Code | Status | Meaning |
| --- | --- | --- |
| `VALIDATION_ERROR` | 422 | Input failed validation. `details.issues[]` lists every offending path. |
| `BAD_REQUEST` | 400 | Malformed JSON or an unparsable request target. |
| `NOT_FOUND` | 404 | No such resource. |
| `CONFLICT` | 409 | Identical tip already exists. |
| `METHOD_NOT_ALLOWED` | 405 | Response carries an accurate `Allow` header. |
| `PAYLOAD_TOO_LARGE` | 413 | Body exceeded `MAX_BODY_BYTES`. |
| `UNSUPPORTED_MEDIA_TYPE` | 415 | Content-Type was not `application/json`. |
| `RATE_LIMITED` | 429 | Includes `retry-after` and `x-ratelimit-*` headers. |
| `FORBIDDEN` | 403 | Origin rejected by the CORS policy, or a path-traversal attempt. |
| `INTERNAL_ERROR` | 500 | Message is generic; the detail is logged server-side only. |
| `SERVICE_UNAVAILABLE` | 503 | Readiness probe failed. |

---

## Data model

```sql
tips(
  id INTEGER PRIMARY KEY,          -- rowid, internal
  public_id TEXT UNIQUE,           -- UUID or a seed file's externalId
  slug TEXT UNIQUE,                -- derived from the title, collision-suffixed
  title, body, summary,
  category, difficulty,            -- CHECK-constrained
  tags TEXT,                       -- space-padded, so LIKE '% tag %' is exact
  source_name, source_url,
  score INTEGER DEFAULT 0 CHECK (score >= 0),
  status TEXT CHECK (status IN ('published','pending','rejected')),
  fingerprint TEXT UNIQUE,         -- sha256 of normalised title + body
  created_at, updated_at
)
```

Plus `tip_votes(tip_id, voter_hash)` for idempotent voting (primary key on the pair) and
`ingest_runs(...)` for collector observability. An FTS5 **external-content** index over
`title`, `body`, `tags` is kept in sync by triggers, so search results can never drift from the
rows.

Schema changes go through `src/infrastructure/database/migrations.ts`: forward-only, ordered,
each in its own transaction, recorded in `schema_migrations`.

---

## The collector

The collector has two inputs.

**1. The curated seed file** — `data/seed-tips.json`, the shipped corpus. Ingested
automatically on first boot when the database is empty, and on demand via `npm run collect`.
Re-running is always safe: deduplication is by content fingerprint, so a second run reports
`duplicates=87, inserted=0`.

**2. Remote JSON sources** — `config/sources.json`, empty by default. Remote fetching requires
`COLLECTOR_ALLOW_REMOTE=true`. Only JSON is supported, because parsing RSS/Atom would require an
XML parser dependency and a hand-rolled regex parser is not trustworthy enough to feed a
corpus. Each source declares:

```json
{
  "name": "Example feed",
  "url": "https://example.com/tips.json",
  "enabled": true,
  "trusted": false
}
```

A source's payload must be either a bare array of tip objects or an object with a `tips` array,
using the same shape as the seed file. **Untrusted sources always land in the review queue**
(`status: 'pending'`) regardless of what the payload claims about its own status. Remote
responses are subject to a timeout, a streamed size ceiling, a JSON content-type check, and
re-validation of the scheme after redirects.

Ingestion is transactional per source, so a failed feed rolls back cleanly and is recorded in
`ingest_runs` rather than silently doing nothing. `npm run collect` exits non-zero if any source
fails.

---

## Architecture

```text
src/
├── index.ts                     entrypoint: config, seed-if-empty, listen, graceful shutdown
├── openapi.ts                   OpenAPI 3.1 document, generated from shared constants
├── app/
│   ├── config.ts                env parsing, validation, frozen config object
│   ├── bootstrap.ts             composition root (db → repository → service → router)
│   ├── server.ts                request pipeline, error mapping, graceful shutdown
│   ├── router.ts                path matching, 405 detection, preflight support
│   ├── http.ts                  request context, response envelopes, body reading
│   ├── security.ts              security headers, CORS, rate limiter
│   ├── static.ts                hardened static-asset serving
│   └── readiness.ts             readiness probe
├── modules/
│   ├── tips/                    types, validation schemas, repository, service, routes
│   ├── collector/               seed + remote ingestion, CLI
│   └── meta/                    health, readiness, metadata, OpenAPI route
├── infrastructure/database/     connection, migrations, reset CLI
└── shared/                      errors, logger, text helpers, validation engine
```

Layering is strict and one-directional: **routes → service → repository → database**. Routes
only validate, delegate and shape responses; the service holds business rules and knows nothing
about HTTP; the repository is the only module that speaks SQL. That is what makes the service
layer unit-testable without a socket and the HTTP layer testable without mocks.

The request pipeline is ordered so cheap rejections happen before expensive work:

1. request id + security headers
2. CORS resolution
3. rate limiting (separate budgets for reads and writes)
4. body read, with a hard ceiling enforced mid-stream
5. routing → handler → response
6. centralised error mapping and access logging

---

## Testing

```bash
npm test
```

228 tests across 61 suites, using the Node.js built-in test runner — no test framework
dependency. Nothing is mocked: integration tests boot the real application on an ephemeral port
and speak to it over a real socket, backed by a real in-memory SQLite database with the real
migrations applied.

| File | Covers |
| --- | --- |
| `tests/unit/text.test.ts` | Slug generation, normalisation, fingerprints, truncation, env parsing. |
| `tests/unit/validation.test.ts` | Every schema primitive, issue accumulation, path reporting. |
| `tests/unit/logger.test.ts` | Key-aware redaction (incl. nested), levels, child bindings, circular safety. |
| `tests/unit/router.test.ts` | Static vs parameterised matching, 405 detection, preflight, trailing slashes. |
| `tests/unit/http.test.ts` | Path/IP normalisation, envelopes, body limits, content-type enforcement. |
| `tests/unit/security.test.ts` | CORS decisions, rate-limit windows, sweeping and bounded memory. |
| `tests/unit/repository.test.ts` | Migrations, dedupe, slug uniqueness, filters, FTS ranking, vote idempotency, aggregates. |
| `tests/unit/tips.service.test.ts` | Submission lifecycle, conflict handling, voter hashing, taxonomy. |
| `tests/unit/collector.test.ts` | Candidate validation, the shipped seed file, remote fetch guardrails, dry-run rollback. |
| `tests/integration/http.test.ts` | The whole public surface over HTTP: statuses, envelopes, headers, CORS, rate limiting, static assets, traversal refusal. |

The suite validates the shipped dataset itself (≥ 80 tips, no duplicates, no rejected entries),
so a malformed seed edit fails the build rather than silently shrinking the corpus.

Attribution is verified separately, because it depends on the network rather than the code:

```bash
node scripts/verify-sources.mjs
# → 40/40 reachable
```

All 40 unique source URLs in the shipped corpus were checked and resolve with HTTP 200.

---

## Deployment

```bash
npm ci
npm run build          # → dist/
NODE_ENV=production \
DATABASE_PATH=/var/lib/bitcoin-tips/tips.db \
CORS_ORIGINS=https://tips.example.com \
LOG_LEVEL=info \
node dist/index.js
```

Checklist:

- **Bind to `127.0.0.1`** and terminate TLS at a reverse proxy. Set `TRUST_PROXY=true` only
  once that proxy is the sole route in, so `x-forwarded-for` is trustworthy.
- **Set `CORS_ORIGINS` explicitly.** In production the default is an empty list (same-origin
  only), so a browser on another origin is refused.
- **Back up the SQLite file** (`data/*.db` plus any `-wal`/`-shm` siblings) or take a logical
  dump. It is the entire state.
- **Point the probes at `/health`** (liveness) and **`/ready`** (readiness).
- **Re-seed deliberately.** Migrations run automatically at boot; corpus changes run through
  `npm run collect`.
- **Send SIGTERM** for a graceful shutdown: the server stops accepting, drains in-flight
  requests for up to 10 s, then closes the database.

### Container image

A `Dockerfile` is included and is the recommended deployment path: it pins Node 24 (the
LTS line that ships a `node:sqlite` whose `DatabaseSync` API this service relies on), builds
TypeScript in a throwaway stage, and ships only `dist/`, `public/` and the seed corpus in the
final image — the service has no runtime dependencies, so no `node_modules` are copied.

```bash
docker build -t bitcoin-tips .
docker run -p 8787:8787 \
  -v bitcoin-tips-data:/data \
  -e NODE_ENV=production \
  -e DATABASE_PATH=/data/bitcoin-tips.db \
  bitcoin-tips
```

The database must live on a **mounted volume** (`/data`). The image itself is read-only at
runtime; a container-local file would be discarded on every redeploy.

### Deploying to Railway

Railway runs a persistent process with an attached volume — the exact shape this service
needs. The repository ships `railway.json`, which points the build at the Dockerfile and sets
the health check to `/health`.

1. **Create the project** — in the Railway dashboard choose *New Project → Deploy from GitHub
   repo* and select this repository. Railway detects `railway.json` and builds the Dockerfile.
2. **Attach a volume** — open the service, *Settings → Volumes → New Volume*, and mount it at
   **`/data`**. This is what makes the corpus and votes survive a redeploy.
3. **Set the environment variables** — *Variables* tab:

   | Variable | Value |
   | --- | --- |
   | `NODE_ENV` | `production` |
   | `HOST` | `0.0.0.0` |
   | `DATABASE_PATH` | `/data/bitcoin-tips.db` |
   | `TRUST_PROXY` | `true` |
   | `CORS_ORIGINS` | *(optional)* `https://your-frontend.example` if a separate origin serves the UI |
   | `VOTE_SALT` | *(optional)* a fixed secret so vote de-duplication is stable across restarts |

   `PORT` is injected by Railway; the service reads it automatically. `TRUST_PROXY=true` is
   correct here because Railway terminates TLS at its edge and is the only route in, which is
   exactly the condition the flag requires.

4. **Expose the service** — *Settings → Networking → Generate Domain*. Point the health check
   at `/health`; readiness is at `/ready`.
5. **Verify** — hit `https://<your-domain>/api/v1/tips` and confirm the corpus loads, and
   `https://<your-domain>/ready` reports the stored tip count.

Because the UI is served by this same process, no separate frontend host is required: the
domain Railway generates serves both the browser app and the API on one origin.

---

## Security

- **No runtime dependencies** — nothing to patch in the dependency tree, no transitive
  supply-chain surface.
- **Parameterised SQL everywhere.** The only dynamically composed SQL fragments are `WHERE`
  clauses and `ORDER BY`, built from fixed whitelists, never from user input.
- **FTS injection is neutralised.** User search text is tokenised, quoted and AND-ed, so FTS5
  operators typed by a user are matched as literal text. A test feeds hostile syntax
  (`" OR 1=1 --`, `NEAR(`, `* * *`) and asserts no throw.
- **Runtime validation at every boundary.** A small schema engine validates query strings,
  request bodies, path parameters, seed entries and remote payloads, accumulating *all* issues
  so clients get one complete answer.
- **Unknown keys are stripped**, so `score`/`status`/`id` in a submission body are ignored
  rather than honoured.
- **Untrusted submissions are never published** — they enter a review queue.
- **Voter privacy**: client addresses are stored only as salted SHA-256 hashes, never raw.
- **Rate limiting** with separate read/write budgets, bounded memory, and `retry-after`
  feedback; probes are exempt. When the key space is saturated, eviction drops the most
  stale bucket but **never one that is currently over its limit**, so a client cannot
  shed its own block by flooding fresh keys.
- **Streaming body limits** — an oversized upload is rejected mid-stream and never fully
  buffered.
- **Path traversal refused.** Static paths are decoded, resolved and containment-checked
  against the public directory, with an extension allow-list and no directory listing.
- **Hardening headers** on every response: CSP, `X-Content-Type-Options`, `X-Frame-Options`,
  `Referrer-Policy`, COOP/CORP, `Permissions-Policy`, HSTS.
- **CORS is deny-by-default** in production and never combines a wildcard with credentials.
- **Errors never leak internals.** 5xx responses carry a generic message; stack traces, SQL and
  filesystem paths stay in the logs. A test asserts no response body contains a stack frame or
  an internal path.
- **Log redaction** is key-aware at every depth — anything named like a password, secret, token,
  key, mnemonic or seed is scrubbed before serialisation.
- **The UI writes all data via `textContent`**, never `innerHTML`, so stored content cannot
  become markup.

### Content note

Tips are general information, not financial or legal advice. Attribution points at canonical
public references (Bitcoin.org, Bitcoin Optech, the BIP repository, the Bitcoin Wiki,
*Mastering Bitcoin*) and every URL in the shipped corpus was verified reachable. Re-run
`node scripts/verify-sources.mjs` before production use, since external pages move.

---

## Design notes and trade-offs

**Why `node:sqlite` and synchronous queries?** Every query is index-backed and sub-millisecond,
and the driver is in-process with zero network hops. An async driver plus a connection pool
would add a dependency and complexity for no measurable benefit at this scale. Synchronous
access is safe here precisely *because* the queries are tiny; the moment a query could take
tens of milliseconds, that trade-off inverts.

**Why hand-rolled routing, validation and logging?** Each is a few hundred lines of auditable
code with no dependency surface, and each is covered by unit tests. Express/Fastify/Zod/pino
would be reasonable choices, but a service this size does not need them, and the dependency
budget is better spent elsewhere.

**Why FTS5 external content?** The index stores only the inverted index and reads column values
from `tips`, with triggers keeping it in sync. That halves the storage and makes drift between
rows and index structurally impossible.

**Why are submissions queued rather than published?** An open write endpoint that publishes
directly is a spam and poisoning vector. The queue costs one manual step and removes the whole
class of problem.

**Why `no-cache` for UI assets?** The assets are not content-hashed (there is no UI build step),
so a long `max-age` would pin clients to a stale bundle after a deploy. `no-cache` plus an ETag
means revalidation, which is a cheap 304 — correctness over a marginal bandwidth win.

---

## License

MIT.
