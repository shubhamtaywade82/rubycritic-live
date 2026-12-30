# rubycritic-live

A real-time, responsive dashboard that **replaces** RubyCritic's static HTML report.

RubyCritic is invoked in JSON-only mode (`-f json`); this app consumes `report.json`,
serves it over a Fastify API, and renders an interactive workbench that updates live
via WebSocket when files change. AI fix plans are generated on demand with OpenCode Go
models (per file, per smell, or for the top hotspots).

## Run (dev)

```bash
cd /home/nemesis/projects/ai-agents/rubycritic-live
npm install
# point at a Rails project:
PROJECT_ROOT=/home/nemesis/projects/indian-trading/algo-scalper npm run dev
# or with the CLI flag:
npm run dev -- --project /home/nemesis/projects/indian-trading/algo-scalper
# open http://localhost:4310  (live workbench, auto-refreshes on file changes)
```

## Run (production)

```bash
PROJECT_ROOT=/home/nemesis/projects/indian-trading/algo-scalper npm start
# or:
node server/index.js --project /home/nemesis/projects/indian-trading/algo-scalper --port 4310
```

## CLI flags

- `--project <path>` — Rails project to analyze (overrides `PROJECT_ROOT`)
- `--port <number>` — HTTP port (overrides `PORT`)
- `-h`, `--help` — print usage

## Env vars

Copy `.env.example` to `.env` and adjust. Loaded automatically when present.

- `PROJECT_ROOT` — Rails app to analyze (default: cwd)
- `PROJECT_NAME` — display name (default: basename of `PROJECT_ROOT`)
- `PORT` — server port (default 4310)
- `REPORTS_BASE` — where report.json is written (default `~/.rfe-live/reports`)
- `RUBY_BIN` / `RUBYCRITIC_BIN` / `RUBYCRITIC_LIB` — override ruby/rubycritic paths
- `OPENCODE_MODEL` — OpenCode Go model (bare names are prefixed with `opencode-go/`)
- `OPENCODE_BIN` — opencode executable (default `opencode`)
- `OPENCODE_API_KEY` — API key passed to `opencode run`
- `QUALITY_GATE_MIN_SCORE` — minimum project score (default 70)
- `QUALITY_GATE_MAX_SMELLS` — maximum total smells (default 500)
- `QUALITY_GATE_MAX_COMPLEXITY` — maximum per-file complexity (default 50)
- `BASELINE_PATH` — baseline snapshot path (default `<REPORTS_BASE>/baseline.json`)

## API

- `GET /healthz` — liveness/readiness probe (`ok`, report and run flags)
- `GET /api/status` — run state, report/baseline presence, project root
- `GET /api/report` — raw RubyCritic JSON report
- `POST /api/run` — trigger a fresh RubyCritic run
- `GET /api/gate` — evaluate the quality gate; override thresholds per request with
  `?minScore=70&maxSmells=500&maxComplexity=50`. When a baseline exists the gate
  ratchets: pre-existing debt is accepted and only regressions fail. Smells match
  by type, file and method, so a metric-only change (a lower flog score, say) is
  not a regression. Pass
  `?useBaseline=0` for the absolute gate.
- `GET /api/baseline` — read the saved baseline summary (404 if none); `mode` is
  `identity`, or `fingerprint` for a baseline saved before identity matching
- `POST /api/baseline` — snapshot the current report's fingerprints, score and
  per-file complexity as the baseline, with identity counts for matching and the
  fingerprints kept for older readers
- `DELETE /api/baseline` — remove the baseline snapshot
- `GET /api/sarif` — export the report as SARIF 2.1.0 (append `?download=1` for a
  file attachment, `?newOnly=1` to exclude baseline findings)
- `POST /api/ai-review?limit=N` — generate an AI fix plan for the top `N` hotspots
- `POST /api/ai-review/file?path=app/...` — generate an AI fix plan for a single file
- `POST /api/ai-review/cancel` — cancel the running AI review (partial results are returned)
- `WS /ws` — streams report/status updates plus AI review progress events

## CI gate

`bin/rubycritic-live-gate.js` runs RubyCritic once and either records an identity baseline or fails when a smell is new. It needs `rubycritic` on `PATH` (or `--rubycritic <bin>`) and no running server.

    node bin/rubycritic-live-gate.js baseline --project . --baseline .rubycritic/baseline.json
    node bin/rubycritic-live-gate.js check    --project . --baseline .rubycritic/baseline.json

Targets default to `app` and `lib` (those that exist); override with `--targets app,lib`. Exit codes: `0` pass, `1` new smells (the JSON lists them), `2` error. A missing or fingerprint-only baseline, a RubyCritic failure, and a RubyCritic version that differs from the one the baseline was recorded with all exit `2`, so a broken or stale gate never passes. Thresholds come from the `QUALITY_GATE_*` variables.

Pin the RubyCritic version in CI: smell messages can change between versions, and a change needs a new baseline.

## Tests

```bash
npm test
```

## Notes

- File watcher re-runs rubycritic (debounced 1.5s) on changes under `app/` and `lib/`.
- Manual re-run: click "Run now" or `POST /api/run`.
- WebSocket at `/ws` streams `{ type: 'report', report }` on every completed run and
  `{ type: 'ai-progress', ... }` while an AI review is running.
- Responses include `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and
  `Referrer-Policy: no-referrer`.
- Baseline fingerprints are line-independent, so moving code does not create false
  regressions; new smells, new high-complexity files, and score/complexity regressions
  do.
