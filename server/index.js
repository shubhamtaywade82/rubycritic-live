import Fastify from 'fastify';
import fastifyWs from '@fastify/websocket';
import fastifyCors from '@fastify/cors';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import chokidar from 'chokidar';
import { buildSeedData } from './seed.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 4310;
const RUBYCRITIC = process.env.RUBYCRITIC_BIN || '/home/nemesis/projects/ai-agents/rubycritic/bin/rubycritic';
const RUBYCRITIC_LIB = process.env.RUBYCRITIC_LIB || '/home/nemesis/projects/ai-agents/rubycritic/lib';
const REPORTS_BASE = process.env.REPORTS_BASE || path.join(os.homedir(), '.rfe-live', 'reports');
const PROJECT_ROOT = process.env.PROJECT_ROOT || process.cwd();
const PROJECT_NAME = process.env.PROJECT_NAME || path.basename(PROJECT_ROOT);
const REPORT_DIR = path.join(REPORTS_BASE, 'current');
const REPORT_PATH = path.join(REPORT_DIR, 'report.json');
const WORKBENCH_PATH = path.join(__dirname, '..', 'workbench.html');
const SEED_START = '/* ============================== SEED DATA ============================== */';
const SEED_END = '/* ============================== STATE ============================== */';
const RUBY_BIN = process.env.RUBY_BIN || '/home/nemesis/.rvm/rubies/ruby-4.0.10/bin/ruby';
const RUBY_DIR = path.dirname(RUBY_BIN);
// Pair RVM ruby binary with its own gemset so a caller shell's RUBY/GEM_HOME cannot cause Gem::ConflictError.
const RVM_MATCH = RUBY_BIN.match(/^(.*\/\.rvm)\/rubies\/([^/]+)\/bin\/ruby$/);
const DEFAULT_GEM_HOME = RVM_MATCH ? `${RVM_MATCH[1]}/gems/${RVM_MATCH[2]}` : undefined;

const app = Fastify({ logger: true });
await app.register(fastifyCors, { origin: true });
await app.register(fastifyWs);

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
  const dirs = ['app', 'lib'].filter((d) => existsSync(path.join(PROJECT_ROOT, d)));
  return dirs.length > 0 ? dirs : ['.'];
}

let lastReport = loadReportFromDisk();
let lastGeneratedAt = lastReport ? new Date().toISOString() : null;
let running = false;
let cachedWorkbench = null;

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
    cachedWorkbench = null;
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

  const targetDirs = resolveTargetDirs();
  const gemHome = process.env.RUBY_BIN ? (process.env.GEM_HOME || DEFAULT_GEM_HOME) : DEFAULT_GEM_HOME;
  const gemPath = gemHome ? `${gemHome}:${gemHome}@global` : process.env.GEM_PATH;
  const env = {
    ...process.env,
    RUBYOPT: `-I${RUBYCRITIC_LIB}`,
    PATH: `${RUBY_DIR}:${gemHome ? `${gemHome}/bin:` : ''}${process.env.PATH || ''}`,
  };
  if (gemHome) env.GEM_HOME = gemHome;
  if (gemPath) env.GEM_PATH = gemPath;
  const child = spawn(RUBY_BIN, [RUBYCRITIC, ...targetDirs, '-f', 'json', '--no-browser', '--path', REPORT_DIR], {
    cwd: PROJECT_ROOT,
    env,
    timeout: 300000,
  });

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

app.get('/api/status', async () => ({
  running,
  hasReport: Boolean(lastReport),
  generatedAt: lastGeneratedAt,
  projectRoot: PROJECT_ROOT,
}));

app.get('/api/report', async (req, reply) => {
  if (!lastReport) lastReport = loadReportFromDisk();
  if (!lastReport) return reply.code(404).send({ error: 'no report yet; POST /api/run' });
  return lastReport;
});

app.post('/api/run', async () => ({ started: runRubycritic(), running }));

app.register(async (fastify) => {
  // @fastify/websocket v10 passes (socket, request) directly instead of a connection wrapper.
  fastify.get('/ws', { websocket: true }, (socket) => {
    clients.add(socket);
    if (lastReport) {
      socket.send(JSON.stringify({ type: 'report', report: lastReport, generatedAt: lastGeneratedAt, initial: true }));
    }
    socket.on('close', () => clients.delete(socket));
  });
});

function renderWorkbench() {
  if (cachedWorkbench) return cachedWorkbench;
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
          if (txt) txt.textContent = m.status === 'running' ? 'analyzing…' : 'provider ok';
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
  cachedWorkbench = { html: body, gzip: gzipSync(body) };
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

let watchTimer = null;
const watchPaths = resolveTargetDirs().map((d) => path.join(PROJECT_ROOT, d));
const watcher = chokidar.watch(watchPaths, { ignored: /(node_modules|\.git|tmp\/rubycritic)/, ignoreInitial: true });
watcher.on('all', () => {
  clearTimeout(watchTimer);
  watchTimer = setTimeout(runRubycritic, 1500);
});

app.listen({ port: PORT, host: '127.0.0.1' }).then(() => {
  app.log.info(`rubycritic-live on http://127.0.0.1:${PORT}`);
  runRubycritic();
});