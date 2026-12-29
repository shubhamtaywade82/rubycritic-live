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
// Load .env
import { readFileSync as _rf } from 'node:fs';
try {
  const _env = _rf(new URL('../.env', import.meta.url), 'utf8');
  for (const line of _env.split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
  }
} catch {}


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 4310;
const RUBYCRITIC = process.env.RUBYCRITIC_BIN || '/home/nemesis/projects/ai-agents/rubycritic/bin/rubycritic';
const RUBYCRITIC_LIB = process.env.RUBYCRITIC_LIB || '/home/nemesis/projects/ai-agents/rubycritic/lib';
const REPORTS_BASE = process.env.REPORTS_BASE || path.join(os.homedir(), '.rfe-live', 'reports');
const PROJECT_ROOT = process.env.PROJECT_ROOT || process.cwd();
let _m = process.env.OPENCODE_MODEL || 'opencode-go/glm-5.3-flash';
if (!_m.includes('/')) _m = 'opencode-go/' + _m;
const OPENCODE_MODEL = _m;
const OPENCODE_BIN = process.env.OPENCODE_BIN || 'opencode';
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
    cachedWorkbench = { key: null, html: null };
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

function readSafeExcerpt(relPath, smells, maxLines) {
  const root = path.resolve(PROJECT_ROOT);
  const full = path.resolve(root, String(relPath || ''));
  if (!full.startsWith(root + path.sep) || !existsSync(full)) return '';
  let lines;
  try { lines = readFileSync(full, 'utf8').split('\n'); } catch { return ''; }
  const windows = (smells || [])
    .map((s) => Number(s.locations?.[0]?.line) || 0)
    .filter((ln) => ln > 0)
    .sort((a, b) => a - b)
    .map((ln) => [Math.max(1, ln - 15), Math.min(lines.length, ln + 15)]);
  const merged = [];
  for (const [start, end] of windows) {
    const prev = merged[merged.length - 1];
    if (prev && start <= prev[1] + 2) prev[1] = Math.max(prev[1], end);
    else merged.push([start, end]);
  }
  const ranges = merged.length > 0 ? merged : [[1, Math.min(lines.length, maxLines)]];
  const out = [];
  for (const [start, end] of ranges) {
    if (out.length > 0) out.push('...');
    for (let ln = start; ln <= end && out.length < maxLines; ln++) {
      out.push(`${String(ln).padStart(4, ' ')} | ${lines[ln - 1]}`);
    }
  }
  return out.join('\n');
}

function formatFileSection(mod, maxLines) {
  const smells = (mod.smells || [])
    .map((s) => `  - [${s.type}] line ${s.locations?.[0]?.line || '?'}: ${s.message || ''}`)
    .join('\n');
  const excerpt = readSafeExcerpt(mod.path, mod.smells, maxLines);
  const sourceBlock = excerpt ? `\nSource excerpt:\n\`\`\`ruby\n${excerpt}\n\`\`\`\n` : '\n(Source unavailable)\n';
  return `### ${mod.path} (complexity: ${mod.complexity}, rating: ${mod.rating}, churn: ${mod.churn})\nSmells:\n${smells || '  (none)'}${sourceBlock}`;
}

function buildFixPrompt(modules, options) {
  const header = options.single
    ? 'You are a senior Ruby/Rails engineer. Turn these RubyCritic findings into a concrete, actionable fix plan.'
    : `You are a senior Ruby/Rails engineer. Overall project score: ${options.score}. Turn these findings into a concrete, actionable fix plan.`;
  const rules = [
    'Do NOT just summarize what the smells are — tell the developer EXACTLY what to change and how.',
    'For EACH file, output these exact sections:',
    '1. **Fix first (priority)** — the single highest-impact change based on churn x complexity.',
    '2. **Step-by-step fix plan** — numbered edits referencing exact line numbers and method names from the source excerpt.',
    '3. **Suggested diff** — output a single fenced unified `diff` block (` ```diff `) with `--- a/<path>`, `+++ b/<path>`, `@@` hunk headers matching the excerpt line numbers, `-` removed lines, and `+` added lines. Do NOT output separate Before/After code blocks. Keep changes minimal and idiomatic (KISS/YAGNI; no speculative abstractions).',
    '4. **Verification** — specific RSpec/Minitest cases and command to protect behavior before/after refactoring.',
    '5. **Ignore / false positives** — call out any smell that is a Rails convention and belongs in `.reek.yml` instead of code changes.',
  ].join('\n');
  const body = modules.map((m) => formatFileSection(m, options.maxLines)).join('\n\n');
  return `${header}\n\n${rules}\n\n${body}`;
}

function parseOpenCodeJsonl(stdout) {
  const texts = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj.type === 'text' && obj.part?.text) texts.push(obj.part.text);
    } catch {}
  }
  return texts.join('\n\n') || 'No response.';
}

async function runOpenCode(prompt) {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    const finish = (result) => { if (!settled) { settled = true; resolve(result); } };
    const child = spawn(OPENCODE_BIN, ['run', '-m', OPENCODE_MODEL, '--format', 'json', prompt], {
      cwd: PROJECT_ROOT,
      timeout: 300000,
      env: { ...process.env, OPENCODE_API_KEY: process.env.OPENCODE_API_KEY || '' },
    });
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => finish({ ok: false, error: 'Failed to spawn opencode: ' + err.message }));
    child.on('close', (code) => {
      if (code !== 0) return finish({ ok: false, error: stderr.slice(0, 500) || `opencode exited ${code}` });
      finish({ ok: true, text: parseOpenCodeJsonl(stdout) });
    });
  });
}

app.post('/api/ai-review', async (req, reply) => {
  if (!lastReport) return reply.code(404).send({ error: 'no report yet' });
  const mods = lastReport.analysed_modules || [];
  // Prioritize refactor-first hotspots (churn x complexity) with complexity tiebreaker.
  const allFilesWithSmells = mods
    .filter((m) => (m.smells || []).length > 0)
    .sort((a, b) => (b.complexity || 0) * Math.max(1, b.churn || 0) - (a.complexity || 0) * Math.max(1, a.churn || 0));
  const limit = Math.min(parseInt(req.query?.limit || '6', 10) || 6, allFilesWithSmells.length);
  const filesWithSmells = allFilesWithSmells.slice(0, limit);
  const allReviews = [];
  const batchSize = 3;

  for (let i = 0; i < filesWithSmells.length; i += batchSize) {
    const batch = filesWithSmells.slice(i, i + batchSize);
    const prompt = buildFixPrompt(batch, { score: lastReport.score, maxLines: 120, single: false });
    const res = await runOpenCode(prompt);
    if (!res.ok) allReviews.push(`### Batch ${Math.floor(i / batchSize) + 1} failed: ${res.error}`);
    else allReviews.push(res.text);
  }

  const review = `# Actionable Fix Plan (${filesWithSmells.length} top hotspots)\n\n${allReviews.join('\n\n---\n\n')}`;
  return { model: OPENCODE_MODEL, review, filesReviewed: filesWithSmells.length, totalFiles: allFilesWithSmells.length };
});

app.post('/api/ai-review/file', async (req, reply) => {
  if (!lastReport) return reply.code(404).send({ error: 'no report yet' });
  const filePath = req.query?.path || req.body?.path;
  if (!filePath) return reply.code(400).send({ error: 'path required' });
  const mod = (lastReport.analysed_modules || []).find((m) => m.path === filePath);
  if (!mod) return reply.code(404).send({ error: 'file not found in report' });
  const prompt = buildFixPrompt([mod], { score: lastReport.score, maxLines: 220, single: true });
  const res = await runOpenCode(prompt);
  if (!res.ok) return reply.code(500).send({ error: 'AI fix plan failed: ' + res.error });
  return { model: OPENCODE_MODEL, path: filePath, review: res.text };
});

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

let cachedWorkbench = { key: null, html: null, gzip: null };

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
  const aiUi = `<script src="https://cdn.jsdelivr.net/npm/marked/marked.min.js"></script>\n<script>
(function(){
  function showAiModal(title, content) {
    const modal = document.createElement('div');
    modal.style.cssText = 'position:fixed;inset:0;z-index:1000;background:rgba(1,4,9,.78);display:flex;align-items:center;justify-content:center;padding:20px';
    const style = document.createElement('style');
    style.textContent = '.ai-md h1,.ai-md h2,.ai-md h3{color:#79c0ff;margin:16px 0 8px;font-family:var(--disp,system-ui)} .ai-md h1{font-size:20px} .ai-md h2{font-size:17px} .ai-md h3{font-size:15px} .ai-md p{margin:8px 0} .ai-md code{background:#0b0f14;padding:2px 6px;border-radius:4px;font-family:var(--mono,monospace);font-size:12px;color:#8cd465} .ai-md pre{background:#0b0f14;border:1px solid #262d37;padding:12px;border-radius:8px;overflow-x:auto;margin:10px 0} .ai-md pre code{background:none;padding:0;color:#e6edf3;display:block} .ai-md .df-add{background:rgba(63,185,80,.14);color:#7ee787;display:block;padding:0 6px;margin:0 -6px} .ai-md .df-del{background:rgba(248,81,73,.14);color:#ffa198;display:block;padding:0 6px;margin:0 -6px} .ai-md .df-hdr{color:#79c0ff;display:block;padding:0 6px;margin:0 -6px;font-weight:600} .ai-md ul,.ai-md ol{margin:8px 0 8px 20px} .ai-md li{margin:4px 0} .ai-md strong{color:#e3b341} .ai-md hr{border:none;border-top:1px solid #262d37;margin:16px 0}';
    const box = document.createElement('div');
    box.classList.add('ai-md');
    box.style.cssText = 'background:#161b22;color:#e6edf3;border:1px solid #323b48;border-radius:12px;width:min(920px,96vw);max-height:85vh;overflow:auto;padding:24px 28px;font-family:var(--body,system-ui,sans-serif);font-size:14px;line-height:1.65;box-shadow:0 20px 50px rgba(1,4,9,.65)';
    const hdr = document.createElement('div');
    hdr.style.cssText = 'display:flex;align-items:center;gap:10px;border-bottom:1px solid #262d37;padding-bottom:12px;margin-bottom:14px';
    const hTitle = document.createElement('b');
    hTitle.textContent = title;
    hTitle.style.cssText = 'font-size:14px;color:#e6edf3;margin-right:auto;font-family:var(--mono,monospace)';
    const copyBtn = document.createElement('button');
    copyBtn.textContent = 'Copy plan';
    copyBtn.style.cssText = 'padding:6px 12px;background:#242c38;color:#e6edf3;border:1px solid #323b48;border-radius:7px;cursor:pointer;font-size:12px';
    copyBtn.onclick = () => { navigator.clipboard?.writeText(content); copyBtn.textContent = 'Copied'; setTimeout(() => { copyBtn.textContent = 'Copy plan'; }, 1500); };
    const closeBtn = document.createElement('button');
    closeBtn.textContent = 'Close';
    closeBtn.style.cssText = 'padding:6px 12px;background:#1f6feb;color:#fff;border:none;border-radius:7px;cursor:pointer;font-size:12px;font-weight:600';
    closeBtn.onclick = () => modal.remove();
    hdr.append(hTitle, copyBtn, closeBtn);
    const body = document.createElement('div');
    if (window.marked) body.innerHTML = window.marked.parse(content);
    else body.textContent = content;
    body.querySelectorAll('pre code.language-diff').forEach((el) => {
      const lines = (el.textContent || '').split('\\n');
      el.textContent = '';
      for (const line of lines) {
        const span = document.createElement('span');
        if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) span.className = 'df-hdr';
        else if (line.startsWith('+')) span.className = 'df-add';
        else if (line.startsWith('-')) span.className = 'df-del';
        span.textContent = line + '\\n';
        el.appendChild(span);
      }
    });
    box.append(hdr, body);
    modal.append(style, box);
    modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
    document.body.appendChild(modal);
  }
  async function requestFixPlan(url, label, trigger) {
    const prev = trigger.textContent;
    trigger.textContent = 'Building fix plan…';
    trigger.disabled = true;
    try {
      const r = await fetch(url, { method: 'POST' });
      const d = await r.json();
      showAiModal(label, d.review || d.error || 'No response.');
    } catch (e) {
      showAiModal(label + ' (error)', 'AI fix plan failed: ' + e.message);
    } finally {
      trigger.textContent = prev;
      trigger.disabled = false;
    }
  }
  try {
    const btn = document.createElement('button');
    btn.textContent = 'AI Fix Plan';
    btn.style.cssText = 'position:fixed;bottom:20px;left:20px;z-index:999;background:linear-gradient(115deg,#2f81f7,#1f6feb);color:#fff;border:none;padding:10px 16px;border-radius:9px;cursor:pointer;font-weight:700;font-size:12.5px;box-shadow:0 4px 18px rgba(31,111,235,.35)';
    btn.addEventListener('click', () => requestFixPlan('/api/ai-review', 'AI Fix Plan · Top Hotspots', btn));
    document.body.appendChild(btn);

    // Add a per-file "AI Fix Plan" button inside the file detail drawer footer when opened.
    const mo = new MutationObserver(() => {
      const foot = document.querySelector('#drawer .dw-foot');
      const pathEl = document.querySelector('#drawer .dw-path span');
      if (!foot || !pathEl || foot.querySelector('#dwAiFix')) return;
      const b = document.createElement('button');
      b.id = 'dwAiFix';
      b.className = 'btn btn-primary btn-sm';
      b.textContent = 'AI Fix Plan';
      b.addEventListener('click', () => requestFixPlan('/api/ai-review/file?path=' + encodeURIComponent(pathEl.textContent.trim()), 'AI Fix Plan · ' + pathEl.textContent.trim(), b));
      foot.insertBefore(b, foot.firstChild);
    });
    mo.observe(document.body, { childList: true, subtree: true });
  } catch {}
})();
</script>`;
  const body = html.replace('</body>', reload + aiUi + '</body>');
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