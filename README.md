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
- `--targets <dirs>` — comma-separated project dirs to analyze and watch (repeatable;
  overrides `TARGET_DIRS`). Defaults to whichever of `app`, `lib`, `packs`, `engines` exist.
- `--knowledge <paths>` — comma-separated Markdown/text docs or directories for AI
  fix-plan grounding (repeatable; overrides `KNOWLEDGE_DOCS`)
- `-h`, `--help` — print usage

## Env vars

Copy `.env.example` to `.env` and adjust. Loaded automatically when present.

- `PROJECT_ROOT` — Rails app to analyze (default: cwd)
- `PROJECT_NAME` — display name (default: basename of `PROJECT_ROOT`)
- `PORT` — server port (default 4310)
- `REPORTS_BASE` — where report.json is written (default `~/.rfe-live/reports`)
- `TARGET_DIRS` — comma-separated project dirs to analyze and watch, e.g.
  `app,lib,packs,engines` (default: existing `app`, `lib`, `packs`, `engines`, else `.`)
- `KNOWLEDGE_DOCS` — comma-separated Markdown/text docs or directories (relative to
  `PROJECT_ROOT` or absolute) loaded as grounding for AI fix plans. RFC/guide docs named
  with `rspec` or `minitest` are matched to the project's detected test framework;
  generic docs (handbook, design patterns, architecture) are always included.
- `RUBY_BIN` / `RUBYCRITIC_BIN` / `RUBYCRITIC_LIB` — override ruby/rubycritic paths.
  Relative paths resolve from the server's directory, never from the project
- `OPENCODE_MODEL` — OpenCode Go model (bare names are prefixed with `opencode-go/`)
- `OPENCODE_BIN` — opencode executable (default `opencode`)
- `OPENCODE_API_KEY` — API key passed to `opencode run`
- `QUALITY_GATE_MIN_SCORE` — minimum project score (default 70)
- `QUALITY_GATE_MAX_SMELLS` — maximum total smells (default 500)
- `QUALITY_GATE_MAX_COMPLEXITY` — maximum per-file complexity (default 50)
- `BASELINE_PATH` — baseline snapshot path (default `<REPORTS_BASE>/baseline.json`)

## API

- `GET /healthz` — liveness/readiness probe (`ok`, report and run flags)
- `GET /api/status` — run state, report/baseline presence, project root, resolved
  target dirs, configured knowledge paths and detected test framework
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

## The analyzed project is untrusted

- RubyCritic starts in a private temporary folder that holds links to the target dirs, a
  git repository of its own and the Reek settings. It does not start in the project, where
  it would run `.simplecov` as Ruby and put the `.rubycritic.yml` `branch` value into a
  shell command. Neither file has any effect here.
- Coverage is not read, also when the whole project is the target.
- That git repository borrows the project's history but not its `.git/config`, which can
  name programs for git to run. In a partial clone git therefore cannot fetch missing
  files, and churn may show as 0. `git fetch --refetch --no-filter origin` downloads them.
- Reek uses the project's `.reek.yml` (or one above the project), else `~/.reek.yml`.
- `rubycritic` is found on `PATH`, skipping relative entries and the project itself. It
  must be a Ruby script, so with a shell shim (rbenv) set `RUBYCRITIC_BIN`.
- An AI review starts only when you ask for one. `opencode` runs in an empty temporary
  folder with `--pure`, no tools and project config turned off, so a file above that folder
  does not reach it. Your own global OpenCode settings still apply. Checked with OpenCode 1.19.6.

## Tests

```bash
npm test
```

The tests need `ruby` on `PATH`.

## Notes

- File watcher re-runs rubycritic (debounced 1.5s) on changes under the resolved target
  dirs (default: existing `app/`, `lib/`, `packs/`, `engines/`; override with
  `TARGET_DIRS` or `--targets`). Target paths outside `PROJECT_ROOT` are ignored.
- Knowledge docs passed via `KNOWLEDGE_DOCS` or `--knowledge` are split into headings,
  ranked against each file's RubyCritic smells (complexity, feature envy, data clumps,
  naming, etc.) and injected into the AI fix prompt. Selected docs/headings are returned
  as `knowledgeSources` on AI review responses.
- Manual re-run: click "Run now" or `POST /api/run`.
- WebSocket at `/ws` streams `{ type: 'report', report }` on every completed run and
  `{ type: 'ai-progress', ... }` while an AI review is running.
- Responses include `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and
  `Referrer-Policy: no-referrer`.
- Baseline fingerprints are line-independent, so moving code does not create false
  regressions; new smells, new high-complexity files, and score/complexity regressions
  do.
