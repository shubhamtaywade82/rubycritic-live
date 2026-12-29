# rubycritic-live

A real-time, responsive dashboard that **replaces** RubyCritic's static HTML report.

RubyCritic is invoked in JSON-only mode (`-f json`); this app consumes `report.json`,
serves it over a Fastify API, and renders an interactive React workbench that
updates live via WebSocket when files change.

## Run (dev)

```bash
cd /home/nemesis/projects/ai-agents/rubycritic-live
npm install
# point at a Rails project:
PROJECT_ROOT=/home/nemesis/projects/indian-trading/algo-scalper npm run dev
# open http://localhost:4310  (live workbench, auto-refreshes on file changes)
```

## Run (production)

```bash
PROJECT_ROOT=/home/nemesis/projects/indian-trading/algo-scalper npm start
# open http://localhost:4310
```

## Env vars

- `PROJECT_ROOT` — Rails app to analyze (default: cwd)
- `PORT` — server port (default 4310)
- `RUBY_BIN` / `RUBYCRITIC_BIN` / `RUBYCRITIC_LIB` — override ruby/rubycritic paths
- `REPORTS_BASE` — where report.json is written

## Notes

- File watcher re-runs rubycritic (debounced 1.5s) on changes under `app/`.
- Manual re-run: click "Run now" or `POST /api/run`.
- WebSocket at `/ws` streams `{ type: 'report', report }` on every completed run.