import Fastify from 'fastify';
import fastifyWs from '@fastify/websocket';
import fastifyCors from '@fastify/cors';
import { bodyTypeRefused, hostRefused, MUTATING_METHODS, originRefused } from './request-guard.js';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import chokidar from 'chokidar';
import { spawnRubycritic } from './rubycritic-exec.js';
import { buildSeedData } from './seed.js';
import { buildFixPrompt, resolveOpenCodeModel, runOpenCode } from './ai-review.js';
import { buildKnowledgeContext, detectTestFramework, parseDocList } from './knowledge.js';
import { buildGate, buildSarif, resolveThresholds } from './quality.js';
import {
  baselineFilePath,
  baselineFingerprintSet,
  baselineSummary,
  buildBaseline,
  readBaseline,
  removeBaseline,
  writeBaseline,
} from './baseline.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_RVM_RUBY = '/home/nemesis/.rvm/rubies/ruby-4.0.10/bin/ruby';
const DEFAULT_RVM_RUBYCRITIC = '/home/nemesis/projects/ai-agents/rubycritic/bin/rubycritic';
const DEFAULT_RVM_LIB = '/home/nemesis/projects/ai-agents/rubycritic/lib';
const SEED_START = '/* ============================== SEED DATA ============================== */';
const SEED_END = '/* ============================== STATE ============================== */';

export const USAGE = `Usage: rubycritic-live [options]

Options:
  --project <path>      Rails project to analyze (default: PROJECT_ROOT or cwd)
  --port <number>       HTTP port (default: PORT or 4310)
  --targets <dirs>      Comma-separated project dirs to analyze/watch (default: app, lib when present)
  --knowledge <paths>   Comma-separated knowledge docs/dirs for AI fix-plan grounding
  -h, --help            Show this help

Environment:
  PROJECT_ROOT, PROJECT_NAME, PORT, REPORTS_BASE, TARGET_DIRS, KNOWLEDGE_DOCS,
  RUBY_BIN, RUBYCRITIC_BIN, RUBYCRITIC_LIB,
  OPENCODE_BIN, OPENCODE_MODEL, OPENCODE_API_KEY,
  QUALITY_GATE_MIN_SCORE, QUALITY_GATE_MAX_SMELLS, QUALITY_GATE_MAX_COMPLEXITY`;

function appendCsv(current, value) {
  return current ? `${current},${value}` : value;
}

export function parseCliArgs(argv = []) {
  const out = { project: null, port: null, help: false, errors: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i]);
    if (arg === '--help' || arg === '-h') {
      out.help = true;
    } else if (arg === '--project') {
      const value = argv[++i];
      if (!value || String(value).startsWith('-')) out.errors.push('--project requires a path');
      else out.project = value;
    } else if (arg.startsWith('--project=')) {
      const value = arg.slice('--project='.length);
      if (!value) out.errors.push('--project requires a path');
      else out.project = value;
    } else if (arg === '--port') {
      const value = argv[++i];
      const port = Number(value);
      if (!Number.isInteger(port) || port < 0 || port > 65535) out.errors.push('--port must be an integer between 0 and 65535');
      else out.port = port;
    } else if (arg.startsWith('--port=')) {
      const port = Number(arg.slice('--port='.length));
      if (!Number.isInteger(port) || port < 0 || port > 65535) out.errors.push('--port must be an integer between 0 and 65535');
      else out.port = port;
    } else if (arg === '--targets' || arg === '--knowledge') {
      const value = argv[++i];
      if (!value || String(value).startsWith('-')) {
        out.errors.push(`${arg} requires a path or comma-separated list`);
      } else if (arg === '--targets') {
        out.targets = appendCsv(out.targets, String(value));
      } else {
        out.knowledge = appendCsv(out.knowledge, String(value));
      }
    } else if (arg.startsWith('--targets=') || arg.startsWith('--knowledge=')) {
      const eq = arg.indexOf('=');
      const key = arg.slice(2, eq);
      const value = arg.slice(eq + 1);
      if (!value.trim()) {
        out.errors.push(`--${key} requires a path or comma-separated list`);
      } else if (key === 'targets') {
        out.targets = appendCsv(out.targets, value);
      } else {
        out.knowledge = appendCsv(out.knowledge, value);
      }
    } else {
      out.errors.push(`Unknown option: ${arg}`);
    }
  }
  return out;
}

function loadDotEnv(fileUrl, log) {
  try {
    const content = readFileSync(fileUrl, 'utf8');
    for (const line of content.split('\n')) {
      const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (match && !process.env[match[1]]) process.env[match[1]] = match[2].trim();
    }
  } catch (err) {
    if (err.code !== 'ENOENT' && log?.warn) log.warn(`Failed to load .env: ${err.message}`);
  }
}

export async function createServer(options = {}) {
  const cli = options.cli || {};
  const app = Fastify({ logger: options.logger !== undefined ? options.logger : true });
  if (options.loadEnv !== false) loadDotEnv(new URL('../.env', import.meta.url), app.log);

  let envPort = 4310;
  if (process.env.PORT !== undefined && process.env.PORT !== '') {
    const parsed = Number(process.env.PORT);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) envPort = parsed;
  }
  const PORT = options.port ?? (Number.isInteger(cli.port) ? cli.port : envPort);
  const rawProject = options.projectRoot ?? cli.project ?? process.env.PROJECT_ROOT ?? process.cwd();
  const PROJECT_ROOT = path.resolve(rawProject);
  const PROJECT_NAME = options.projectName || process.env.PROJECT_NAME || path.basename(PROJECT_ROOT);
  const REPORTS_BASE = options.reportsBase || process.env.REPORTS_BASE || path.join(os.homedir(), '.rfe-live', 'reports');
  const REPORT_DIR = path.join(REPORTS_BASE, 'current');
  const REPORT_PATH = path.join(REPORT_DIR, 'report.json');
  const BASELINE_PATH = options.baselinePath || process.env.BASELINE_PATH || baselineFilePath(REPORTS_BASE);
  const WORKBENCH_PATH = options.workbenchPath || path.join(__dirname, '..', 'workbench.html');

  const RUBY_BIN = options.rubyBin || process.env.RUBY_BIN || (existsSync(DEFAULT_RVM_RUBY) ? DEFAULT_RVM_RUBY : 'ruby');
  const RUBYCRITIC_BIN = options.rubycriticBin || process.env.RUBYCRITIC_BIN || (existsSync(DEFAULT_RVM_RUBYCRITIC) ? DEFAULT_RVM_RUBYCRITIC : 'rubycritic');
  const RUBYCRITIC_LIB = options.rubycriticLib ?? process.env.RUBYCRITIC_LIB ?? (existsSync(DEFAULT_RVM_LIB) ? DEFAULT_RVM_LIB : '');
  const OPENCODE_MODEL = resolveOpenCodeModel(options.opencodeModel ?? process.env.OPENCODE_MODEL);
  const OPENCODE_BIN = options.opencodeBin || process.env.OPENCODE_BIN || 'opencode';
  const runOpenCodeFn = options.runOpenCodeFn || runOpenCode;
  const TARGET_DIRS_CONFIG = options.targetDirs ?? cli.targets ?? process.env.TARGET_DIRS ?? '';
  const KNOWLEDGE_PATHS = parseDocList(options.knowledgeDocs ?? cli.knowledge ?? process.env.KNOWLEDGE_DOCS ?? '');
  const warnedKnowledge = new Set();

  // Pair RVM ruby binary with its own gemset so a caller shell's GEM_HOME cannot cause Gem::ConflictError.
  const RVM_MATCH = RUBY_BIN.match(/^(.*\/\.rvm)\/rubies\/([^/]+)\/bin\/ruby$/);
  const DEFAULT_GEM_HOME = RVM_MATCH ? `${RVM_MATCH[1]}/gems/${RVM_MATCH[2]}` : undefined;
  const ALLOWED_ORIGINS = new Set([
    `http://127.0.0.1:${PORT}`,
    `http://localhost:${PORT}`,
    'http://127.0.0.1:5173',
    'http://localhost:5173',
  ]);
  const ALLOWED_HOSTS = new Set([
    `127.0.0.1:${PORT}`,
    `localhost:${PORT}`,
    '127.0.0.1:5173',
    'localhost:5173',
  ]);

  await app.register(fastifyCors, {
    origin: (origin, cb) => {
      if (!origin || ALLOWED_ORIGINS.has(origin)) return cb(null, true);
      cb(null, false);
    },
  });
  await app.register(fastifyWs);
  // CORS does not stop a simple cross-origin request from running a handler, so the guard refuses it here.
  app.addHook('onRequest', async (req, reply) => {
    if (hostRefused(req.headers, ALLOWED_HOSTS)) return reply.code(403).send({ error: 'forbidden host' });
    if (!MUTATING_METHODS.has(req.method)) return undefined;
    if (originRefused(req.headers, ALLOWED_ORIGINS)) return reply.code(403).send({ error: 'forbidden origin' });
    if (bodyTypeRefused(req.headers)) return reply.code(415).send({ error: 'unsupported content type' });
    return undefined;
  });
  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    return payload;
  });
  mkdirSync(REPORT_DIR, { recursive: true });

  const clients = new Set();
  function broadcast(msg) {
    const data = JSON.stringify(msg);
    for (const socket of clients) {
      if (socket.readyState === 1) {
        try { socket.send(data); } catch (err) { app.log.warn('ws send error: ' + err.message); }
      }
    }
  }
  function broadcastAi(payload) {
    broadcast({ type: 'ai-progress', ...payload });
  }

  function loadReportFromDisk() {
    if (!existsSync(REPORT_PATH)) return null;
    try {
      return JSON.parse(readFileSync(REPORT_PATH, 'utf8'));
    } catch (err) {
      app.log.warn('Failed to load cached report.json: ' + err.message);
      return null;
    }
  }

  function resolveTargetDirs() {
    const configured = parseDocList(TARGET_DIRS_CONFIG);
    const candidates = configured.length > 0 ? configured : ['app', 'lib', 'packs', 'engines'];
    const dirs = [];
    for (const raw of candidates) {
      const abs = path.resolve(PROJECT_ROOT, raw);
      const rel = path.relative(PROJECT_ROOT, abs);
      if (rel === '') {
        dirs.push('.');
        continue;
      }
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        app.log.warn(`ignoring target dir outside project root: ${raw}`);
        continue;
      }
      if (!existsSync(abs)) continue;
      dirs.push(rel.split(path.sep).join('/'));
    }
    return dirs.length > 0 ? dirs : ['.'];
  }

  function knowledgeFor(modules, overridePaths) {
    const paths = overridePaths !== undefined ? parseDocList(overridePaths) : KNOWLEDGE_PATHS;
    if (paths.length === 0) {
      return { text: '', sources: [], docs: [], warnings: [], framework: detectTestFramework(PROJECT_ROOT) };
    }
    const result = buildKnowledgeContext({ projectRoot: PROJECT_ROOT, paths, modules });
    for (const warning of result.warnings) {
      if (warnedKnowledge.has(warning)) continue;
      warnedKnowledge.add(warning);
      app.log.warn(warning);
    }
    return result;
  }

  let lastReport;
  if (Object.prototype.hasOwnProperty.call(options, 'initialReport')) lastReport = options.initialReport;
  else lastReport = loadReportFromDisk();
  let lastGeneratedAt = options.generatedAt ?? (lastReport ? new Date().toISOString() : null);
  let running = false;
  let aiRunning = false;
  let aiAbort = null;
  let cachedWorkbench = { key: null, html: null, gzip: null };
  let watcher = null;
  let watchTimer = null;

  function resetWorkbenchCache() {
    cachedWorkbench = { key: null, html: null, gzip: null };
  }

  function buildRubyEnv() {
    const gemHome = process.env.RUBY_BIN ? (process.env.GEM_HOME || DEFAULT_GEM_HOME) : DEFAULT_GEM_HOME;
    const gemPath = gemHome ? `${gemHome}:${gemHome}@global` : process.env.GEM_PATH;
    const rubyDir = path.isAbsolute(RUBY_BIN) ? `${path.dirname(RUBY_BIN)}:` : '';
    const gemBin = gemHome ? `${gemHome}/bin:` : '';
    const env = { ...process.env, PATH: `${rubyDir}${gemBin}${process.env.PATH || ''}` };
    // Ruby runs inside the project, so a relative load path would point at the project's own files.
    if (RUBYCRITIC_LIB) env.RUBYOPT = `-I${path.resolve(RUBYCRITIC_LIB)}`;
    if (gemHome) env.GEM_HOME = gemHome;
    if (gemPath) env.GEM_PATH = gemPath;
    return env;
  }

  function handleRunExit(code, stderr, stdout) {
    app.log.info('rubycritic exit code: ' + code);
    if (stdout) app.log.info('stdout: ' + stdout.slice(0, 300));
    if (stderr) app.log.warn('stderr: ' + stderr.slice(0, 500));
    running = false;
    if (code !== 0 || !existsSync(REPORT_PATH)) {
      broadcast({ type: 'error', message: `rubycritic failed (exit ${code}): ${stderr.slice(0, 500)}` });
      return;
    }
    try {
      lastReport = JSON.parse(readFileSync(REPORT_PATH, 'utf8'));
      lastGeneratedAt = new Date().toISOString();
      resetWorkbenchCache();
      broadcast({ type: 'report', report: lastReport, generatedAt: lastGeneratedAt });
    } catch (err) {
      broadcast({ type: 'error', message: 'Failed to parse report.json: ' + err.message });
    }
  }

  function runRubycritic() {
    if (running) return false;
    running = true;
    let settled = false;
    broadcast({ type: 'status', status: 'running' });

    let child;
    try {
      child = spawnRubycritic({
        rubyBin: RUBY_BIN,
        rubycriticBin: RUBYCRITIC_BIN,
        targets: resolveTargetDirs(),
        reportDir: REPORT_DIR,
        projectRoot: PROJECT_ROOT,
        env: buildRubyEnv(),
      });
    } catch (err) {
      running = false;
      app.log.error(err.message);
      broadcast({ type: 'error', message: err.message });
      return false;
    }

    let stderr = '';
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      running = false;
      app.log.error('spawn error: ' + err.message);
      broadcast({ type: 'error', message: 'Failed to spawn rubycritic: ' + err.message });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      handleRunExit(code, stderr, stdout);
    });
    return true;
  }

  function loadBaseline() {
    return readBaseline(BASELINE_PATH);
  }

  app.get('/healthz', async () => ({ ok: true, hasReport: Boolean(lastReport), running, aiRunning }));

  app.get('/api/status', async () => ({
    running,
    aiRunning,
    hasReport: Boolean(lastReport),
    hasBaseline: Boolean(loadBaseline()),
    generatedAt: lastGeneratedAt,
    projectRoot: PROJECT_ROOT,
    targetDirs: resolveTargetDirs(),
    knowledgePaths: [...KNOWLEDGE_PATHS],
    testFramework: detectTestFramework(PROJECT_ROOT),
  }));

  app.get('/api/report', async (req, reply) => {
    if (!lastReport) lastReport = loadReportFromDisk();
    if (!lastReport) return reply.code(404).send({ error: 'no report yet; POST /api/run' });
    return lastReport;
  });

  app.post('/api/run', async () => ({ started: runRubycritic(), running }));

  app.get('/api/baseline', async (req, reply) => {
    const baseline = loadBaseline();
    if (!baseline) return reply.code(404).send({ error: 'no baseline saved' });
    return { ...baselineSummary(baseline), path: BASELINE_PATH };
  });

  app.post('/api/baseline', async (req, reply) => {
    if (!lastReport) return reply.code(404).send({ error: 'no report yet' });
    const baseline = buildBaseline(lastReport, { createdAt: new Date().toISOString() });
    writeBaseline(BASELINE_PATH, baseline);
    return { ok: true, baseline: baselineSummary(baseline), path: BASELINE_PATH };
  });

  app.delete('/api/baseline', async () => ({ removed: removeBaseline(BASELINE_PATH) }));

  app.get('/api/gate', async (req, reply) => {
    if (!lastReport) return reply.code(404).send({ error: 'no report yet' });
    const thresholds = resolveThresholds(req.query || {}, process.env);
    const useBaseline = req.query?.useBaseline !== '0' && req.query?.useBaseline !== 'false';
    const baseline = useBaseline ? loadBaseline() : null;
    return buildGate(lastReport, thresholds, { baseline });
  });

  app.get('/api/sarif', async (req, reply) => {
    if (!lastReport) return reply.code(404).send({ error: 'no report yet' });
    const baseline = loadBaseline();
    const excludeBaseline = req.query?.newOnly === '1' || req.query?.excludeBaseline === '1';
    const sarif = buildSarif(lastReport, {
      toolVersion: options.toolVersion || '0.1.0',
      ...(baseline ? { baselineFingerprints: baselineFingerprintSet(baseline), baselineIdentityCounts: baseline.identityCounts } : {}),
      excludeBaseline,
    });
    reply.type('application/sarif+json; charset=utf-8');
    if (req.query?.download === '1') {
      reply.header('Content-Disposition', 'attachment; filename="rubycritic-report.sarif"');
    }
    return sarif;
  });

  app.post('/api/ai-review', async (req, reply) => {
    if (!lastReport) return reply.code(404).send({ error: 'no report yet' });
    if (aiRunning) return reply.code(409).send({ error: 'AI fix plan already running' });

    const mods = Array.isArray(lastReport.analysed_modules) ? lastReport.analysed_modules : [];
    const allFilesWithSmells = mods
      .filter((m) => (m.smells || []).length > 0)
      .sort((a, b) => (b.complexity || 0) * Math.max(1, b.churn || 0) - (a.complexity || 0) * Math.max(1, a.churn || 0));
    const parsedLimit = parseInt(req.query?.limit ?? '6', 10);
    const limit = Math.max(1, Math.min(Number.isNaN(parsedLimit) ? 6 : parsedLimit, allFilesWithSmells.length));
    const selected = allFilesWithSmells.slice(0, limit);
    if (selected.length === 0) {
      return {
        model: OPENCODE_MODEL,
        review: '# Actionable Fix Plan\n\nNo files with RubyCritic smells were found.',
        filesReviewed: 0,
        totalFiles: 0,
        cancelled: false,
      };
    }

    aiRunning = true;
    const controller = new AbortController();
    aiAbort = controller;
    const knowledge = knowledgeFor(selected);
    const totalBatches = Math.ceil(selected.length / 3);
    let filesDone = 0;
    let batchDone = 0;
    let cancelled = false;
    const batches = [];
    broadcastAi({ stage: 'start', batch: 0, batches: totalBatches, filesDone: 0, filesTotal: selected.length });
    try {
      for (let i = 0; i < selected.length; i += 3) {
        if (controller.signal.aborted) { cancelled = true; break; }
        const batch = selected.slice(i, i + 3);
        broadcastAi({ stage: 'batch-start', batch: batchDone, batches: totalBatches, filesDone, filesTotal: selected.length });
        const prompt = buildFixPrompt(PROJECT_ROOT, batch, {
          score: lastReport.score,
          maxLines: 120,
          knowledgeText: knowledge.text,
          testFramework: knowledge.framework,
        });
        const res = await runOpenCodeFn(prompt, {
          bin: OPENCODE_BIN,
          model: OPENCODE_MODEL,
          cwd: PROJECT_ROOT,
          signal: controller.signal,
          onWarn: (msg) => app.log.warn(msg),
        });
        if (res.cancelled || controller.signal.aborted) { cancelled = true; break; }
        if (res.ok) batches.push(res.text);
        else batches.push(`### Batch ${batchDone + 1} failed: ${res.error}`);
        filesDone += batch.length;
        batchDone++;
        broadcastAi({ stage: 'batch-done', batch: batchDone, batches: totalBatches, filesDone, filesTotal: selected.length });
      }
      const footer = cancelled
        ? `\n\n> Review cancelled after ${filesDone} of ${selected.length} files.`
        : '';
      const review = `# Actionable Fix Plan (${selected.length} top hotspots)\n\n${batches.join('\n\n---\n\n') || 'Review cancelled before any files were reviewed.'}${footer}`;
      broadcastAi({ stage: cancelled ? 'cancelled' : 'done', batch: batchDone, batches: totalBatches, filesDone, filesTotal: selected.length });
      return {
        model: OPENCODE_MODEL,
        review,
        filesReviewed: filesDone,
        totalFiles: allFilesWithSmells.length,
        cancelled,
        knowledgeSources: knowledge.sources,
        testFramework: knowledge.framework,
      };
    } finally {
      aiRunning = false;
      if (aiAbort === controller) aiAbort = null;
    }
  });

  app.post('/api/ai-review/cancel', async () => {
    if (!aiRunning || !aiAbort) return { cancelled: false };
    aiAbort.abort();
    return { cancelled: true };
  });

  app.post('/api/ai-review/file', async (req, reply) => {
    if (!lastReport) return reply.code(404).send({ error: 'no report yet' });
    if (aiRunning) return reply.code(409).send({ error: 'AI fix plan already running' });
    const filePath = req.query?.path || req.body?.path;
    if (!filePath) return reply.code(400).send({ error: 'path required' });
    const mods = Array.isArray(lastReport.analysed_modules) ? lastReport.analysed_modules : [];
    const mod = mods.find((m) => m.path === filePath);
    if (!mod) return reply.code(404).send({ error: 'file not found in report' });

    aiRunning = true;
    const controller = new AbortController();
    aiAbort = controller;
    try {
      const knowledge = knowledgeFor([mod]);
      const prompt = buildFixPrompt(PROJECT_ROOT, [mod], {
        score: lastReport.score,
        maxLines: 220,
        single: true,
        knowledgeText: knowledge.text,
        testFramework: knowledge.framework,
      });
      const res = await runOpenCodeFn(prompt, {
        bin: OPENCODE_BIN,
        model: OPENCODE_MODEL,
        cwd: PROJECT_ROOT,
        signal: controller.signal,
        onWarn: (msg) => app.log.warn(msg),
      });
      if (res.cancelled) return { model: OPENCODE_MODEL, path: filePath, cancelled: true, review: 'Review cancelled.' };
      if (!res.ok) return reply.code(500).send({ error: 'AI fix plan failed: ' + res.error });
      return {
        model: OPENCODE_MODEL,
        path: filePath,
        review: res.text,
        knowledgeSources: knowledge.sources,
        testFramework: knowledge.framework,
      };
    } finally {
      aiRunning = false;
      if (aiAbort === controller) aiAbort = null;
    }
  });

  app.register(async (fastify) => {
    // @fastify/websocket v10 passes (socket, request) directly instead of a connection wrapper.
    fastify.get('/ws', { websocket: true }, (socket, req) => {
      // The report is sent on connect, so a page on another origin must not be able to open this socket.
      if (hostRefused(req.headers, ALLOWED_HOSTS) || originRefused(req.headers, ALLOWED_ORIGINS)) {
        socket.close(1008, 'forbidden origin');
        return;
      }
      clients.add(socket);
      if (lastReport) {
        socket.send(JSON.stringify({ type: 'report', report: lastReport, generatedAt: lastGeneratedAt, initial: true }));
      }
      socket.on('close', () => clients.delete(socket));
    });
  });

  function renderWorkbench() {
    const key = lastGeneratedAt || 'none';
    if (cachedWorkbench.key === key && cachedWorkbench.html) return cachedWorkbench;
    let html = readFileSync(WORKBENCH_PATH, 'utf8');
    if (lastReport) {
      const seed = buildSeedData(lastReport, { repoName: PROJECT_NAME, reportDir: REPORT_DIR });
      const start = html.indexOf(SEED_START);
      const end = html.indexOf(SEED_END);
      if (start >= 0 && end > start) {
        html = `${html.slice(0, start)}${SEED_START}\n${seed}\n${html.slice(end)}`;
      }
    }
    const reload = `<script>
(function(){
  try {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(proto + '//' + location.host + '/ws');
    ws.onmessage = (e) => {
      try {
        const m = JSON.parse(e.data);
        if (m.type === 'report' && !m.initial) location.reload();
        if (m.type === 'status') {
          const dot = document.getElementById('sideStatusDot');
          const txt = document.getElementById('sideStatusTxt');
          if (dot) dot.className = 'dot ' + (m.status === 'running' ? 'dot-run' : 'dot-ok');
          if (txt) txt.textContent = m.status === 'running' ? 'analyzing\u2026' : 'provider ok';
        }
        if (m.type === 'ai-progress' && typeof window.updateAiProgress === 'function') {
          window.updateAiProgress(m);
        }
        if (m.type === 'error') {
          const dot = document.getElementById('sideStatusDot');
          const txt = document.getElementById('sideStatusTxt');
          if (dot) dot.className = 'dot dot-off';
          if (txt) txt.textContent = 'run error';
        }
      } catch {}
    };
  } catch {}
})();
</script>`;
    const body = html.replace('</body>', reload + '</body>');
    cachedWorkbench = { key, html: body, gzip: gzipSync(body) };
    return cachedWorkbench;
  }

  app.get('/', async (req, reply) => {
    const { html, gzip } = renderWorkbench();
    const accept = String(req.headers['accept-encoding'] || '');
    reply.header('Vary', 'Accept-Encoding').type('text/html; charset=utf-8');
    if (accept.includes('gzip')) {
      return reply.header('Content-Encoding', 'gzip').send(gzip);
    }
    return reply.send(html);
  });

  async function start() {
    await app.listen({ port: PORT, host: '127.0.0.1' });
    app.log.info(`rubycritic-live on http://127.0.0.1:${PORT}`);
    app.log.info(`targets: ${resolveTargetDirs().join(', ')}${KNOWLEDGE_PATHS.length ? `; knowledge: ${KNOWLEDGE_PATHS.join(', ')}` : ''}`);
    if (options.watch !== false) {
      const watchPaths = resolveTargetDirs().map((d) => path.join(PROJECT_ROOT, d));
      watcher = chokidar.watch(watchPaths, { ignored: /(node_modules|\.git|tmp\/rubycritic)/, ignoreInitial: true });
      watcher.on('all', () => {
        clearTimeout(watchTimer);
        watchTimer = setTimeout(runRubycritic, 1500);
      });
    }
    if (options.autoRun !== false) runRubycritic();
    return app;
  }

  async function close() {
    clearTimeout(watchTimer);
    if (watcher) {
      await watcher.close();
      watcher = null;
    }
    await app.close();
  }

  return {
    app,
    start,
    close,
    runRubycritic,
    state: () => ({
      running,
      aiRunning,
      lastReport,
      lastGeneratedAt,
      projectRoot: PROJECT_ROOT,
      targetDirs: resolveTargetDirs(),
      knowledgePaths: [...KNOWLEDGE_PATHS],
    }),
  };
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isEntry) {
  const cli = parseCliArgs(process.argv.slice(2));
  if (cli.help) {
    console.log(USAGE);
    process.exit(0);
  }
  if (cli.errors.length > 0) {
    console.error(cli.errors.join('\n'));
    console.error(`\n${USAGE}`);
    process.exit(1);
  }
  const server = await createServer({ cli });
  await server.start();
}
