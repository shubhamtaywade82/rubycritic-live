import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from '../bin/rubycritic-live-gate.js';

const CLI = fileURLToPath(new URL('../bin/rubycritic-live-gate.js', import.meta.url));
const FILE = 'app/services/alpha.rb';

function smell(message, { context = 'Alpha#call', type = 'HighComplexity', line = 2 } = {}) {
  return { type, context, message, locations: [{ path: FILE, line }] };
}

function report(smells, { complexity = 60, version = '5.0.0' } = {}) {
  return {
    score: 58.7,
    metadata: { rubycritic: { version } },
    analysed_modules: [{ path: FILE, name: 'Alpha', rating: 'C', complexity, churn: 10, methods_count: 2, smells }],
  };
}

// Stands in for the rubycritic binary: copies FAKE_REPORT into the --path directory, or fails on demand.
function fakeRubycritic(dir) {
  const bin = path.join(dir, 'fake-rubycritic.mjs');
  fs.writeFileSync(bin, [
    '#!/usr/bin/env node',
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "if (process.env.FAKE_RUBYCRITIC_FAIL) { console.error('simulated failure'); process.exit(3); }",
    'const args = process.argv.slice(2);',
    "const out = args[args.indexOf('--path') + 1];",
    'fs.mkdirSync(out, { recursive: true });',
    "fs.copyFileSync(process.env.FAKE_REPORT, path.join(out, 'report.json'));",
    '',
  ].join('\n'));
  fs.chmodSync(bin, 0o755);
  return bin;
}

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-gate-cli-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const project = path.join(tmp, 'project');
  fs.mkdirSync(path.join(project, 'app', 'services'), { recursive: true });
  return { tmp, project, baseline: path.join(tmp, 'baseline.json'), fake: fakeRubycritic(tmp), reports: 0 };
}

function cli(command, fx, { report: data, env = {} } = {}) {
  const args = [CLI, command, '--project', fx.project, '--baseline', fx.baseline, '--rubycritic', fx.fake];
  const childEnv = { ...process.env, ...env };
  if (data) {
    fx.reports += 1;
    const file = path.join(fx.tmp, `report-${fx.reports}.json`);
    fs.writeFileSync(file, JSON.stringify(data));
    childEnv.FAKE_REPORT = file;
  }
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', env: childEnv });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

test('baseline records identity counts stamped with the RubyCritic version', (t) => {
  const fx = fixture(t);
  const run = cli('baseline', fx, { report: report([smell('has a flog score of 80')], { complexity: 80 }) });
  assert.equal(run.code, 0, run.err);
  assert.equal(JSON.parse(run.out).ok, true);
  const saved = JSON.parse(fs.readFileSync(fx.baseline, 'utf8'));
  assert.equal(saved.version, 2);
  assert.equal(saved.rubycriticVersion, '5.0.0');
  assert.deepEqual(Object.values(saved.identityCounts), [1]);
});

test('check passes a metric-only improvement', (t) => {
  const fx = fixture(t);
  assert.equal(cli('baseline', fx, { report: report([smell('has a flog score of 80')], { complexity: 80 }) }).code, 0);
  const run = cli('check', fx, { report: report([smell('has a flog score of 60')], { complexity: 60 }) });
  assert.equal(run.code, 0, run.err);
  const summary = JSON.parse(run.out);
  assert.equal(summary.pass, true);
  assert.equal(summary.baseline.mode, 'identity');
  assert.equal(summary.baseline.newSmellCount, 0);
  assert.equal(summary.baseline.resolvedSmellCount, 0);
});

test('check exits 1 and lists a smell that is new', (t) => {
  const fx = fixture(t);
  assert.equal(cli('baseline', fx, { report: report([smell('has a flog score of 80')]) }).code, 0);
  const after = report([smell('has a flog score of 80'), smell('has a flog score of 40', { context: 'Alpha#other' })]);
  const run = cli('check', fx, { report: after });
  assert.equal(run.code, 1, run.err);
  const summary = JSON.parse(run.out);
  assert.equal(summary.pass, false);
  assert.deepEqual(summary.violations.map((v) => v.id), ['new-smells']);
  assert.deepEqual(summary.newSmells.map((s) => s.context), ['Alpha#other']);
});

test('check refuses to pass without a baseline', (t) => {
  const fx = fixture(t);
  const run = cli('check', fx, { report: report([]) });
  assert.equal(run.code, 2);
  assert.match(run.err, /no baseline/);
  assert.equal(run.out, '');
});

test('check refuses a fingerprint-only baseline', (t) => {
  const fx = fixture(t);
  assert.equal(cli('baseline', fx, { report: report([smell('has a flog score of 80')]) }).code, 0);
  const saved = JSON.parse(fs.readFileSync(fx.baseline, 'utf8'));
  delete saved.identityCounts;
  fs.writeFileSync(fx.baseline, JSON.stringify(saved));
  const run = cli('check', fx, { report: report([smell('has a flog score of 80')]) });
  assert.equal(run.code, 2);
  assert.match(run.err, /no identity counts/);
});

test('check refuses when the RubyCritic version changed', (t) => {
  const fx = fixture(t);
  assert.equal(cli('baseline', fx, { report: report([smell('has a flog score of 80')], { version: '5.0.0' }) }).code, 0);
  const run = cli('check', fx, { report: report([smell('has a flog score of 80')], { version: '5.1.0' }) });
  assert.equal(run.code, 2);
  assert.match(run.err, /RubyCritic version changed \(baseline 5\.0\.0, now 5\.1\.0\)/);
});

test('a RubyCritic failure is an error, never a pass', (t) => {
  const fx = fixture(t);
  assert.equal(cli('baseline', fx, { report: report([]) }).code, 0);
  const run = cli('check', fx, { report: report([]), env: { FAKE_RUBYCRITIC_FAIL: '1' } });
  assert.equal(run.code, 2);
  assert.match(run.err, /rubycritic failed \(3\): simulated failure/);
  assert.equal(run.out, '');
});

test('no target directories is a configuration error', (t) => {
  const fx = fixture(t);
  fs.rmSync(path.join(fx.project, 'app'), { recursive: true });
  const run = cli('baseline', fx, { report: report([]) });
  assert.equal(run.code, 2);
  assert.match(run.err, /no target directories/);
});

test('an unknown command exits 2 and prints usage', () => {
  const run = spawnSync(process.execPath, [CLI, 'bogus'], { encoding: 'utf8' });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /unknown command: bogus/);
  assert.match(run.stderr, /Usage:/);
});

test('parseArgs rejects a flag without a value and a missing required flag', () => {
  assert.throws(() => parseArgs(['check', '--project']), /--project needs a value/);
  assert.throws(() => parseArgs(['check', '--project', '.']), /--baseline is required/);
  assert.deepEqual(
    parseArgs(['baseline', '--project', '.', '--baseline', 'b.json', '--targets', 'app, lib']).targets,
    ['app', 'lib'],
  );
});
