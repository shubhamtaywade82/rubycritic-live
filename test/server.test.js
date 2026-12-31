import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, parseCliArgs } from '../server/index.js';

// The local host, as a browser sends it. The server refuses any other Host.
const LOCAL = { host: '127.0.0.1:4310' };

function makeFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-server-'));
  const projectRoot = path.join(tmp, 'project');
  fs.mkdirSync(path.join(projectRoot, 'app', 'services'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, 'app', 'services', 'alpha.rb'), 'class Alpha\n  def call; 1 + 1; end\nend\n');
  const reportsBase = path.join(tmp, 'reports');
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
          { type: 'HighComplexity', context: 'Alpha#call', message: 'has a flog score of 80', locations: [{ path: 'app/services/alpha.rb', line: 2 }] },
          { type: 'FeatureEnvy', context: 'Alpha#call', message: 'has feature envy', locations: [{ path: 'app/services/alpha.rb', line: 2 }] },
        ],
      },
      {
        path: 'app/services/beta.rb',
        name: 'Beta',
        rating: 'A',
        complexity: 10,
        churn: 1,
        methods_count: 1,
        smells: [
          { type: 'UtilityFunction', context: 'Beta#call', message: 'is a utility function', locations: [{ path: 'app/services/beta.rb', line: 1 }] },
        ],
      },
    ],
  };
  return { tmp, projectRoot, reportsBase, report };
}

function baseOptions(fixture, overrides = {}) {
  return {
    projectRoot: fixture.projectRoot,
    reportsBase: fixture.reportsBase,
    projectName: 'fixture-app',
    initialReport: fixture.report,
    generatedAt: '2026-01-01T00:00:00.000Z',
    autoRun: false,
    watch: false,
    logger: false,
    loadEnv: false,
    opencodeModel: 'test-model',
    runOpenCodeFn: async () => ({ ok: true, text: '### Plan\n```diff\n--- a/app/services/alpha.rb\n+++ b/app/services/alpha.rb\n```' }),
    ...overrides,
  };
}

test('parseCliArgs parses project, port, help and reports errors', () => {
  assert.deepEqual(parseCliArgs(['--project', '/tmp/p', '--port', '5000']), { project: '/tmp/p', port: 5000, help: false, errors: [] });
  assert.deepEqual(parseCliArgs(['--project=/tmp/q', '--port=0']), { project: '/tmp/q', port: 0, help: false, errors: [] });
  assert.equal(parseCliArgs(['--help']).help, true);
  assert.ok(parseCliArgs(['--nope']).errors.length > 0);
  assert.ok(parseCliArgs(['--port', 'abc']).errors.length > 0);
  assert.ok(parseCliArgs(['--project']).errors.length > 0);
});

test('parseCliArgs accepts repeatable targets and knowledge options', () => {
  assert.deepEqual(parseCliArgs(['--targets', 'app,packs', '--targets', 'engines', '--knowledge=docs/handbook.md']), {
    project: null,
    port: null,
    help: false,
    errors: [],
    targets: 'app,packs,engines',
    knowledge: 'docs/handbook.md',
  });
  assert.ok(parseCliArgs(['--targets']).errors.length > 0);
  assert.ok(parseCliArgs(['--knowledge=']).errors.length > 0);
});

test('target dirs are configurable, contained to project root, and reported in status', async (t) => {
  const fixture = makeFixture();
  fs.mkdirSync(path.join(fixture.projectRoot, 'packs', 'billing'), { recursive: true });
  fs.mkdirSync(path.join(fixture.projectRoot, 'engines', 'webhooks'), { recursive: true });
  fs.writeFileSync(path.join(fixture.projectRoot, 'packs', 'billing', 'invoice.rb'), 'class Invoice; end\n');
  const outside = path.join(fixture.tmp, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  const server = await createServer(baseOptions(fixture, {
    targetDirs: 'app, packs, engines, ../outside',
  }));
  t.after(async () => {
    await server.close();
    fs.rmSync(fixture.tmp, { recursive: true, force: true });
  });

  const status = await server.app.inject({ headers: LOCAL, method: 'GET', url: '/api/status' });
  assert.deepEqual(status.json().targetDirs, ['app', 'packs', 'engines']);
  assert.deepEqual(server.state().targetDirs, ['app', 'packs', 'engines']);
  assert.deepEqual(status.json().knowledgePaths, []);

  const auto = await createServer(baseOptions(fixture));
  t.after(async () => { await auto.close(); });
  const autoStatus = await auto.app.inject({ headers: LOCAL, method: 'GET', url: '/api/status' });
  assert.deepEqual(autoStatus.json().targetDirs, ['app', 'packs', 'engines']);
});

test('AI fix plans are grounded in selected knowledge docs and test framework', async (t) => {
  const fixture = makeFixture();
  fs.mkdirSync(path.join(fixture.projectRoot, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(fixture.projectRoot, 'spec'), { recursive: true });
  fs.writeFileSync(path.join(fixture.projectRoot, 'Gemfile'), 'gem "rspec-rails"\n');
  fs.writeFileSync(path.join(fixture.projectRoot, 'docs', 'ruby-rails-handbook.md'), [
    '# Complexity',
    'Extract method when a method has a high flog score. Keep methods small.',
    '',
    '# Feature envy',
    'Move method to the object that owns the data.',
  ].join('\n'));
  fs.writeFileSync(path.join(fixture.projectRoot, 'docs', 'RSPEC-guide.md'), [
    '# RSpec verification',
    'Write a focused RSpec example before refactoring and run bundle exec rspec.',
  ].join('\n'));
  fs.writeFileSync(path.join(fixture.projectRoot, 'docs', 'MINITEST-guide.md'), [
    '# Minitest verification',
    'Use Minitest::Test and run bundle exec rake test.',
  ].join('\n'));

  const calls = [];
  const server = await createServer(baseOptions(fixture, {
    knowledgeDocs: 'docs',
    runOpenCodeFn: async (prompt, opts) => {
      calls.push({ prompt, opts });
      return { ok: true, text: '### Fix\n```diff\n--- a/x\n+++ b/x\n```' };
    },
  }));
  t.after(async () => {
    await server.close();
    fs.rmSync(fixture.tmp, { recursive: true, force: true });
  });

  const status = await server.app.inject({ headers: LOCAL, method: 'GET', url: '/api/status' });
  assert.deepEqual(status.json().knowledgePaths, ['docs']);
  assert.equal(status.json().testFramework, 'rspec');

  const fileReview = await server.app.inject({ headers: LOCAL, method: 'POST', url: '/api/ai-review/file?path=app%2Fservices%2Falpha.rb' });
  assert.equal(fileReview.statusCode, 200);
  const body = fileReview.json();
  assert.equal(body.testFramework, 'rspec');
  assert.ok(body.knowledgeSources.some((s) => s.doc === 'ruby-rails-handbook.md'));
  assert.ok(body.knowledgeSources.some((s) => s.doc === 'RSPEC-guide.md'));
  assert.ok(body.knowledgeSources.every((s) => s.doc !== 'MINITEST-guide.md'));

  assert.equal(calls.length, 1);
  const prompt = calls[0].prompt;
  assert.match(prompt, /## Project knowledge base/);
  assert.match(prompt, /ruby-rails-handbook\.md/);
  assert.match(prompt, /RSPEC-guide\.md/);
  assert.match(prompt, /specific RSpec cases/);
  assert.doesNotMatch(prompt, /MINITEST-guide\.md/);

  const review = await server.app.inject({ headers: LOCAL, method: 'POST', url: '/api/ai-review?limit=1' });
  assert.equal(review.statusCode, 200);
  assert.ok(review.json().knowledgeSources.length > 0);
  assert.match(calls[1].prompt, /## Project knowledge base/);
});

test('API serves status, report, gate, SARIF and rendered workbench', async (t) => {
  const fixture = makeFixture();
  const server = await createServer(baseOptions(fixture));
  t.after(async () => {
    await server.close();
    fs.rmSync(fixture.tmp, { recursive: true, force: true });
  });

  const status = await server.app.inject({ headers: LOCAL, method: 'GET', url: '/api/status' });
  assert.equal(status.statusCode, 200);
  assert.equal(status.json().hasReport, true);
  assert.equal(status.json().hasBaseline, false);
  assert.equal(status.json().projectRoot, fixture.projectRoot);
  assert.equal(status.json().running, false);
  assert.equal(status.headers['x-content-type-options'], 'nosniff');
  assert.equal(status.headers['x-frame-options'], 'DENY');
  assert.equal(status.headers['referrer-policy'], 'no-referrer');

  const health = await server.app.inject({ headers: LOCAL, method: 'GET', url: '/healthz' });
  assert.equal(health.statusCode, 200);
  assert.deepEqual(health.json(), { ok: true, hasReport: true, running: false, aiRunning: false });

  const report = await server.app.inject({ headers: LOCAL, method: 'GET', url: '/api/report' });
  assert.equal(report.statusCode, 200);
  assert.equal(report.json().score, 58.7);

  const gateFail = await server.app.inject({ headers: LOCAL, method: 'GET', url: '/api/gate' });
  assert.equal(gateFail.statusCode, 200);
  assert.equal(gateFail.json().pass, false);
  assert.deepEqual(gateFail.json().violations.map((v) => v.id), ['score', 'complexity']);

  const gatePass = await server.app.inject({ headers: LOCAL, method: 'GET', url: '/api/gate?minScore=10&maxSmells=10&maxComplexity=100' });
  assert.equal(gatePass.json().pass, true);

  const sarif = await server.app.inject({ headers: LOCAL, method: 'GET', url: '/api/sarif?download=1' });
  assert.equal(sarif.statusCode, 200);
  assert.match(String(sarif.headers['content-type']), /application\/sarif\+json/);
  assert.match(String(sarif.headers['content-disposition']), /attachment; filename="rubycritic-report\.sarif"/);
  assert.equal(sarif.json().version, '2.1.0');
  assert.equal(sarif.json().runs[0].results.length, 3);

  const home = await server.app.inject({ headers: LOCAL, method: 'GET', url: '/' });
  assert.equal(home.statusCode, 200);
  assert.match(home.body, /CURRENT_SCORE = 58\.7/);
  assert.match(home.body, /fixture-app/);
  assert.match(home.body, /app\/services\/alpha\.rb/);
  assert.match(home.body, /ai-progress/);
});

test('AI review endpoints generate plans, validate paths, and report status', async (t) => {
  const fixture = makeFixture();
  const calls = [];
  const server = await createServer(baseOptions(fixture, {
    runOpenCodeFn: async (prompt, opts) => {
      calls.push({ prompt, opts });
      return { ok: true, text: '### Fix\n```diff\n--- a/x\n+++ b/x\n```' };
    },
  }));
  t.after(async () => {
    await server.close();
    fs.rmSync(fixture.tmp, { recursive: true, force: true });
  });

  const review = await server.app.inject({ headers: LOCAL, method: 'POST', url: '/api/ai-review?limit=1' });
  assert.equal(review.statusCode, 200);
  const body = review.json();
  assert.equal(body.model, 'opencode-go/test-model');
  assert.equal(body.filesReviewed, 1);
  assert.equal(body.totalFiles, 2);
  assert.equal(body.cancelled, false);
  assert.match(body.review, /### Fix/);
  assert.equal(calls.length, 1);
  assert.match(calls[0].prompt, /app\/services\/alpha\.rb/);
  assert.equal(calls[0].opts.model, 'opencode-go/test-model');
  assert.ok(calls[0].opts.signal instanceof AbortSignal);

  const fileReview = await server.app.inject({ headers: LOCAL, method: 'POST', url: '/api/ai-review/file?path=app%2Fservices%2Fbeta.rb' });
  assert.equal(fileReview.statusCode, 200);
  assert.equal(fileReview.json().path, 'app/services/beta.rb');
  assert.match(fileReview.json().review, /### Fix/);

  const missing = await server.app.inject({ headers: LOCAL, method: 'POST', url: '/api/ai-review/file' });
  assert.equal(missing.statusCode, 400);
  const unknown = await server.app.inject({ headers: LOCAL, method: 'POST', url: '/api/ai-review/file?path=nope.rb' });
  assert.equal(unknown.statusCode, 404);

  const cancelIdle = await server.app.inject({ headers: LOCAL, method: 'POST', url: '/api/ai-review/cancel' });
  assert.deepEqual(cancelIdle.json(), { cancelled: false });
});

test('AI review cancel aborts the active run and returns partial results', async (t) => {
  const fixture = makeFixture();
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const server = await createServer(baseOptions(fixture, {
    runOpenCodeFn: (prompt, opts) => new Promise((resolve) => {
      markStarted();
      opts.signal.addEventListener('abort', () => resolve({ ok: false, cancelled: true, error: 'cancelled' }));
    }),
  }));
  t.after(async () => {
    await server.close();
    fs.rmSync(fixture.tmp, { recursive: true, force: true });
  });

  const pending = server.app.inject({ headers: LOCAL, method: 'POST', url: '/api/ai-review?limit=2' });
  await started;
  const during = await server.app.inject({ headers: LOCAL, method: 'GET', url: '/api/status' });
  assert.equal(during.json().aiRunning, true);

  const cancel = await server.app.inject({ headers: LOCAL, method: 'POST', url: '/api/ai-review/cancel' });
  assert.deepEqual(cancel.json(), { cancelled: true });

  const res = await pending;
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().cancelled, true);
  assert.match(res.json().review, /Review cancelled after 0 of 2 files/);

  const after = await server.app.inject({ headers: LOCAL, method: 'GET', url: '/api/status' });
  assert.equal(after.json().aiRunning, false);
});

test('baseline endpoints persist a baseline and ratchet the gate and SARIF', async (t) => {
  const fixture = makeFixture();
  const server = await createServer(baseOptions(fixture));
  t.after(async () => {
    await server.close();
    fs.rmSync(fixture.tmp, { recursive: true, force: true });
  });

  const missing = await server.app.inject({ headers: LOCAL, method: 'GET', url: '/api/baseline' });
  assert.equal(missing.statusCode, 404);
  const noBaselineGate = await server.app.inject({ headers: LOCAL, method: 'GET', url: '/api/gate' });
  assert.equal(noBaselineGate.json().pass, false);
  assert.equal(noBaselineGate.json().baseline.active, false);

  const saved = await server.app.inject({ headers: LOCAL, method: 'POST', url: '/api/baseline' });
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.json().ok, true);
  assert.equal(saved.json().baseline.totalSmells, 3);
  assert.equal(saved.json().baseline.fingerprintCount, 3);

  const status = await server.app.inject({ headers: LOCAL, method: 'GET', url: '/api/status' });
  assert.equal(status.json().hasBaseline, true);

  const fetched = await server.app.inject({ headers: LOCAL, method: 'GET', url: '/api/baseline' });
  assert.equal(fetched.statusCode, 200);
  assert.equal(fetched.json().score, 58.7);
  assert.equal(fetched.json().totalSmells, 3);

  const ratcheted = await server.app.inject({ headers: LOCAL, method: 'GET', url: '/api/gate' });
  assert.equal(ratcheted.json().pass, true);
  assert.equal(ratcheted.json().baseline.active, true);
  assert.equal(ratcheted.json().baseline.newSmellCount, 0);

  const absolute = await server.app.inject({ headers: LOCAL, method: 'GET', url: '/api/gate?useBaseline=0' });
  assert.equal(absolute.json().pass, false);
  assert.equal(absolute.json().baseline.active, false);

  const annotated = await server.app.inject({ headers: LOCAL, method: 'GET', url: '/api/sarif' });
  assert.equal(annotated.json().runs[0].properties.baselineActive, true);
  assert.ok(annotated.json().runs[0].results.every((r) => r.properties.baselined === true));
  const newOnly = await server.app.inject({ headers: LOCAL, method: 'GET', url: '/api/sarif?newOnly=1' });
  assert.equal(newOnly.json().runs[0].results.length, 0);

  const removed = await server.app.inject({ headers: LOCAL, method: 'DELETE', url: '/api/baseline' });
  assert.deepEqual(removed.json(), { removed: true });
  const afterRemove = await server.app.inject({ headers: LOCAL, method: 'GET', url: '/api/status' });
  assert.equal(afterRemove.json().hasBaseline, false);
});

test('API returns 404 for report-backed endpoints when no report exists', async (t) => {
  const fixture = makeFixture();
  const server = await createServer(baseOptions(fixture, { initialReport: null }));
  t.after(async () => {
    await server.close();
    fs.rmSync(fixture.tmp, { recursive: true, force: true });
  });

  for (const url of ['/api/report', '/api/gate', '/api/sarif']) {
    const res = await server.app.inject({ headers: LOCAL, method: 'GET', url });
    assert.equal(res.statusCode, 404, url);
  }
  const noBaseline = await server.app.inject({ headers: LOCAL, method: 'POST', url: '/api/baseline' });
  assert.equal(noBaseline.statusCode, 404);
  const ai = await server.app.inject({ headers: LOCAL, method: 'POST', url: '/api/ai-review' });
  assert.equal(ai.statusCode, 404);
  const status = await server.app.inject({ headers: LOCAL, method: 'GET', url: '/api/status' });
  assert.equal(status.json().hasReport, false);
});
