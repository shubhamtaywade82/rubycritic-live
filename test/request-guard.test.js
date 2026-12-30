import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server/index.js';
import { bodyTypeRefused, hostRefused, originRefused } from '../server/request-guard.js';

const ALLOWED_HOSTS = new Set(['127.0.0.1:4310', 'localhost:4310']);
const ALLOWED_ORIGINS = new Set(['http://127.0.0.1:4310', 'http://localhost:4310']);
const LOCAL = { host: '127.0.0.1:4310' };
const ATTACKER_ORIGIN = 'https://evil.example';

test('hostRefused allows listed hosts and requests with no Host header', () => {
  assert.equal(hostRefused({ host: '127.0.0.1:4310' }, ALLOWED_HOSTS), false);
  assert.equal(hostRefused({ host: 'LOCALHOST:4310' }, ALLOWED_HOSTS), false);
  assert.equal(hostRefused({ host: 'evil.example:4310' }, ALLOWED_HOSTS), true);
  assert.equal(hostRefused({ host: 'localhost:80' }, ALLOWED_HOSTS), true);
  assert.equal(hostRefused({}, ALLOWED_HOSTS), false);
});

test('originRefused refuses only a present Origin that is not listed', () => {
  assert.equal(originRefused({}, ALLOWED_ORIGINS), false);
  assert.equal(originRefused({ origin: 'http://127.0.0.1:4310' }, ALLOWED_ORIGINS), false);
  assert.equal(originRefused({ origin: ATTACKER_ORIGIN }, ALLOWED_ORIGINS), true);
  assert.equal(originRefused({ origin: 'null' }, ALLOWED_ORIGINS), true);
});

test('bodyTypeRefused flags the body types a browser sends without a preflight', () => {
  assert.equal(bodyTypeRefused({}), false);
  assert.equal(bodyTypeRefused({ 'content-type': 'application/json' }), false);
  assert.equal(bodyTypeRefused({ 'content-type': 'text/plain; charset=utf-8' }), true);
  assert.equal(bodyTypeRefused({ 'content-type': 'application/x-www-form-urlencoded' }), true);
  assert.equal(bodyTypeRefused({ 'content-type': 'multipart/form-data; boundary=x' }), true);
});

async function makeServer(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-guard-'));
  const reportsBase = path.join(tmp, 'reports');
  fs.mkdirSync(path.join(tmp, 'app', 'services'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'app', 'services', 'alpha.rb'), 'class Alpha\n  def call; 1 + 1; end\nend\n');
  const report = {
    score: 58.7,
    metadata: { rubycritic: { version: '5.0.0' } },
    analysed_modules: [
      {
        path: 'app/services/alpha.rb',
        name: 'Alpha',
        rating: 'C',
        complexity: 80,
        churn: 10,
        methods_count: 2,
        smells: [
          {
            type: 'HighComplexity',
            context: 'Alpha#call',
            message: 'has a flog score of 80',
            locations: [{ path: 'app/services/alpha.rb', line: 2 }],
          },
        ],
      },
    ],
  };
  let aiCalls = 0;
  const server = await createServer({
    port: 4310,
    projectRoot: tmp,
    reportsBase,
    baselinePath: path.join(reportsBase, 'baseline.json'),
    initialReport: report,
    generatedAt: '2026-01-01T00:00:00.000Z',
    autoRun: false,
    watch: false,
    logger: false,
    loadEnv: false,
    runOpenCodeFn: async () => {
      aiCalls += 1;
      return { ok: true, text: 'stub' };
    },
  });
  t.after(async () => {
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return { app: server.app, aiCalls: () => aiCalls };
}

test('a cross-site POST cannot create a baseline, and the handler does not run', async (t) => {
  const { app } = await makeServer(t);
  const res = await app.inject({ method: 'POST', url: '/api/baseline', headers: { ...LOCAL, origin: ATTACKER_ORIGIN } });
  assert.equal(res.statusCode, 403);
  assert.deepEqual(res.json(), { error: 'forbidden origin' });
  const baseline = await app.inject({ method: 'GET', url: '/api/baseline', headers: LOCAL });
  assert.equal(baseline.statusCode, 404);
});

test('a cross-site DELETE cannot remove the baseline', async (t) => {
  const { app } = await makeServer(t);
  const saved = await app.inject({ method: 'POST', url: '/api/baseline', headers: LOCAL });
  assert.equal(saved.statusCode, 200);
  const removed = await app.inject({ method: 'DELETE', url: '/api/baseline', headers: { ...LOCAL, origin: ATTACKER_ORIGIN } });
  assert.equal(removed.statusCode, 403);
  const still = await app.inject({ method: 'GET', url: '/api/baseline', headers: LOCAL });
  assert.equal(still.statusCode, 200);
});

test('a cross-site request cannot start a RubyCritic run, an AI review, or a cancel', async (t) => {
  const { app, aiCalls } = await makeServer(t);
  const cross = { ...LOCAL, origin: ATTACKER_ORIGIN };
  assert.equal((await app.inject({ method: 'POST', url: '/api/run', headers: cross })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/ai-review', headers: cross })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/ai-review/file?path=app%2Fservices%2Falpha.rb', headers: cross })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/ai-review/cancel', headers: cross })).statusCode, 403);
  assert.equal(aiCalls(), 0);
  const health = await app.inject({ method: 'GET', url: '/healthz', headers: LOCAL });
  assert.equal(health.json().running, false);
  assert.equal(health.json().aiRunning, false);
});

test('a text/plain body is refused on a state-changing route, even with no Origin', async (t) => {
  const { app } = await makeServer(t);
  const res = await app.inject({
    method: 'POST',
    url: '/api/baseline',
    headers: { ...LOCAL, 'content-type': 'text/plain' },
    payload: 'x',
  });
  assert.equal(res.statusCode, 415);
  const baseline = await app.inject({ method: 'GET', url: '/api/baseline', headers: LOCAL });
  assert.equal(baseline.statusCode, 404);
});

test('a foreign Host is refused on every route, so a rebound page cannot read the report', async (t) => {
  const { app } = await makeServer(t);
  const foreign = { host: 'attacker.example:4310' };
  const routes = [
    ['GET', '/'],
    ['GET', '/healthz'],
    ['GET', '/api/status'],
    ['GET', '/api/report'],
    ['GET', '/api/baseline'],
    ['GET', '/api/gate'],
    ['GET', '/api/sarif'],
    ['POST', '/api/baseline'],
    ['DELETE', '/api/baseline'],
    ['POST', '/api/ai-review/cancel'],
  ];
  for (const [method, url] of routes) {
    const res = await app.inject({ method, url, headers: foreign });
    assert.equal(res.statusCode, 403, `${method} ${url} must be refused for a foreign Host`);
  }
});

test('same-origin, Vite dev and non-browser requests still work', async (t) => {
  const { app } = await makeServer(t);
  const sameOrigin = await app.inject({
    method: 'POST',
    url: '/api/baseline',
    headers: { ...LOCAL, origin: 'http://127.0.0.1:4310' },
  });
  assert.equal(sameOrigin.statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/status', headers: LOCAL })).statusCode, 200);
  const dev = await app.inject({
    method: 'GET',
    url: '/api/status',
    headers: { host: 'localhost:5173', origin: 'http://localhost:5173' },
  });
  assert.equal(dev.statusCode, 200);
  const noOrigin = await app.inject({ method: 'DELETE', url: '/api/baseline', headers: LOCAL });
  assert.equal(noOrigin.statusCode, 200);
});
