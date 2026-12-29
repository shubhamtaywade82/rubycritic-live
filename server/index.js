import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWs from '@fastify/websocket';
import fastifyCors from '@fastify/cors';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import chokidar from 'chokidar';

const PORT = process.env.PORT || 4310;
const RUBYCRITIC = process.env.RUBYCRITIC_BIN || '/home/nemesis/projects/ai-agents/rubycritic/bin/rubycritic';
const RUBYCRITIC_LIB = process.env.RUBYCRITIC_LIB || '/home/nemesis/projects/ai-agents/rubycritic/lib';
const REPORTS_BASE = process.env.REPORTS_BASE || path.join(os.homedir(), '.rfe-live', 'reports');
const PROJECT_ROOT = process.env.PROJECT_ROOT || process.cwd();

const app = Fastify({ logger: true });
await app.register(fastifyCors, { origin: true });
await app.register(fastifyWs);

mkdirSync(REPORTS_BASE, { recursive: true });

const clients = new Set();
function broadcast(msg) {
  const data = JSON.stringify(msg);
  for (const c of clients) {
    try { c.send(data); } catch {}
  }
}

let lastReport = null;
let running = false;

async function runRubycritic() {
  if (running) return;
  running = true;
  broadcast({ type: 'status', status: 'running' });
  const reportDir = path.join(REPORTS_BASE, 'current');
  mkdirSync(reportDir, { recursive: true });
  const args = ['-I' + RUBYCRITIC_LIB, RUBYCRITIC, 'app', 'lib', '-f', 'json', '--no-browser', '--path', reportDir];
  // rubycritic binary is ruby script; invoke via ruby
  const rubyBin = process.env.RUBY_BIN || 'ruby';
  const child = spawn(rubyBin, [RUBYCRITIC, 'app', 'lib', '-f', 'json', '--no-browser', '--path', reportDir], {
    cwd: PROJECT_ROOT,
    env: {
      ...process.env,
      RUBYOPT: `-I${RUBYCRITIC_LIB}`,
      GEM_HOME: process.env.GEM_HOME || '/home/nemesis/.rvm/gems/ruby-4.0.10',
      GEM_PATH: process.env.GEM_PATH || '/home/nemesis/.rvm/gems/ruby-4.0.10:/home/nemesis/.rvm/gems/ruby-4.0.10@global',
      PATH: (process.env.PATH || '') + ':/home/nemesis/.rvm/rubies/ruby-4.0.10/bin:/home/nemesis/.rvm/gems/ruby-4.0.10/bin',
    },
    timeout: 300000,
  });
  let stderr = '', stdout = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  child.on('error', (e) => { app.log.error('spawn error: ' + e.message); });
  child.on('close', (code) => {
    app.log.info('rubycritic exit code: ' + code);
    if (stdout) app.log.info('stdout: ' + stdout.slice(0, 300));
    if (stderr) app.log.warn('stderr: ' + stderr.slice(0, 500));
    running = false;
    const reportPath = path.join(reportDir, 'report.json');
    if (code === 0 && existsSync(reportPath)) {
      try {
        lastReport = JSON.parse(readFileSync(reportPath, 'utf8'));
        broadcast({ type: 'report', report: lastReport, generatedAt: new Date().toISOString() });
      } catch (e) {
        broadcast({ type: 'error', message: 'Failed to parse report.json: ' + e.message });
      }
    } else {
      broadcast({ type: 'error', message: 'rubycritic failed (exit ' + code + '): ' + stderr.slice(0, 500) });
    }
  });
}

app.get('/api/status', async () => ({ running, hasReport: !!lastReport, projectRoot: PROJECT_ROOT }));

app.get('/api/report', async (req, reply) => {
  if (!lastReport) {
    // try loading from disk
    const reportPath = path.join(REPORTS_BASE, 'current', 'report.json');
    if (existsSync(reportPath)) {
      try { lastReport = JSON.parse(readFileSync(reportPath, 'utf8')); } catch {}
    }
  }
  if (!lastReport) return reply.code(404).send({ error: 'no report yet; POST /api/run' });
  return lastReport;
});

app.post('/api/run', async () => {
  runRubycritic();
  return { started: true };
});

app.register(async (fastify) => {
  fastify.get('/ws', { websocket: true }, (connection) => {
    clients.add(connection.socket);
    if (lastReport) connection.socket.send(JSON.stringify({ type: 'report', report: lastReport }));
    connection.socket.on('close', () => clients.delete(connection.socket));
  });
});

// Serve built frontend in production
const distDir = path.join(process.cwd(), 'dist');
if (existsSync(distDir)) {
  await app.register(fastifyStatic, { root: distDir, prefix: '/' });
  app.setNotFoundHandler(async (req, reply) => reply.sendFile('index.html'));
}

// File watcher: re-run on code changes (debounced)
let watchTimer = null;
const watcher = chokidar.watch(path.join(PROJECT_ROOT, 'app'), { ignored: /node_modules/, ignoreInitial: true });
watcher.on('all', () => {
  clearTimeout(watchTimer);
  watchTimer = setTimeout(() => runRubycritic(), 1500);
});

app.listen({ port: PORT, host: '127.0.0.1' }).then(() => {
  app.log.info(`rubycritic-live on http://127.0.0.1:${PORT}`);
  // initial run
  runRubycritic();
});