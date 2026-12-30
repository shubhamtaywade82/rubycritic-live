import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGate, buildSarif, DEFAULT_THRESHOLDS, identityCounts, smellIdentity } from '../server/quality.js';
import { baselineSummary, buildBaseline } from '../server/baseline.js';

const FILE = 'app/services/alpha.rb';
const IDENTITY = JSON.stringify(['HighComplexity', FILE, 'Alpha#call', 'has a flog score of #']);

function smell(message, { context = 'Alpha#call', type = 'HighComplexity', line = 2 } = {}) {
  return { type, context, message, locations: [{ path: FILE, line }] };
}

function report(smells, { complexity = 60, score = 58.7 } = {}) {
  return {
    score,
    analysed_modules: [{ path: FILE, name: 'Alpha', rating: 'C', complexity, churn: 10, methods_count: 2, smells }],
  };
}

// A baseline as written before identity matching existed: version 1, fingerprints only.
function legacyBaseline(current) {
  const baseline = { ...buildBaseline(current), version: 1 };
  delete baseline.identityCounts;
  return baseline;
}

test('smellIdentity ignores the line and numeric metrics, and keeps type, file, method and quoted names', () => {
  const id = smellIdentity(smell('has a flog score of 80'), FILE);
  assert.equal(id, IDENTITY);
  assert.equal(id, smellIdentity(smell('has a flog score of 60', { line: 99 }), FILE));
  assert.notEqual(id, smellIdentity(smell('has a flog score of 80', { context: 'Alpha#other' }), FILE));
  assert.notEqual(id, smellIdentity(smell('has a flog score of 80', { type: 'FeatureEnvy' }), FILE));
  const named = (name) => smellIdentity(smell(`has the variable name '${name}'`, { type: 'UncommunicativeVariableName' }), FILE);
  assert.notEqual(named('x1'), named('x2'));
  assert.equal(named('x1'), named('x1'));
});

test('identityCounts counts duplicate identities instead of collapsing them', () => {
  assert.deepEqual(identityCounts(report([smell('has a flog score of 80'), smell('has a flog score of 40')])), { [IDENTITY]: 2 });
  assert.deepEqual(identityCounts(report([])), {});
});

test('buildBaseline writes version 2 with identity counts and keeps the fingerprints', () => {
  const baseline = buildBaseline(report([smell('has a flog score of 80')]));
  assert.equal(baseline.version, 2);
  assert.deepEqual(baseline.identityCounts, { [IDENTITY]: 1 });
  assert.equal(baseline.smellFingerprints.length, 1);
  assert.equal(baselineSummary(baseline).mode, 'identity');
  assert.equal(baselineSummary(legacyBaseline(report([smell('a')]))).mode, 'fingerprint');
});

test('identity ratchet: a metric-only improvement is neither a new nor a resolved smell', () => {
  const before = report([smell('has a flog score of 80')], { complexity: 80 });
  const after = report([smell('has a flog score of 60')], { complexity: 60 });
  const gate = buildGate(after, DEFAULT_THRESHOLDS, { baseline: buildBaseline(before) });
  assert.equal(gate.baseline.mode, 'identity');
  assert.equal(gate.baseline.newSmellCount, 0);
  assert.equal(gate.baseline.resolvedSmellCount, 0);
  assert.equal(gate.pass, true, JSON.stringify(gate.violations));
});

test('identity ratchet: a different variable name in the same method is a new smell, not a duplicate', () => {
  const named = (name, line) => smell(`has the variable name '${name}'`, { type: 'UncommunicativeVariableName', line });
  const gate = buildGate(report([named('x', 8)]), DEFAULT_THRESHOLDS, { baseline: buildBaseline(report([named('i', 6)])) });
  assert.equal(gate.pass, false);
  assert.equal(gate.baseline.newSmellCount, 1);
  assert.equal(gate.baseline.resolvedSmellCount, 1);
});

test('identity ratchet: a second occurrence of an accepted identity is a new smell', () => {
  const before = report([smell('has a flog score of 80')]);
  const after = report([smell('has a flog score of 80'), smell('has a flog score of 40', { line: 9 })]);
  const gate = buildGate(after, DEFAULT_THRESHOLDS, { baseline: buildBaseline(before) });
  const violation = gate.violations.find((v) => v.id === 'new-smells');
  assert.equal(gate.pass, false);
  assert.equal(violation.actual, 1);
  assert.equal(violation.findings[0].line, 9);
});

test('identity ratchet: a smell in a method the baseline did not record fails', () => {
  const before = report([smell('has a flog score of 80')]);
  const after = report([smell('has a flog score of 80'), smell('has a flog score of 40', { context: 'Alpha#other' })]);
  const gate = buildGate(after, DEFAULT_THRESHOLDS, { baseline: buildBaseline(before) });
  assert.equal(gate.pass, false);
  assert.equal(gate.violations.find((v) => v.id === 'new-smells').findings[0].context, 'Alpha#other');
});

test('identity ratchet: a removed smell is counted as resolved and passes', () => {
  const before = report([smell('has a flog score of 80')], { complexity: 80 });
  const gate = buildGate(report([], { complexity: 40 }), DEFAULT_THRESHOLDS, { baseline: buildBaseline(before) });
  assert.equal(gate.pass, true);
  assert.equal(gate.baseline.resolvedSmellCount, 1);
});

test('a fingerprint-only baseline keeps the old matching until it is saved again', () => {
  const before = report([smell('has a flog score of 80')], { complexity: 80 });
  const after = report([smell('has a flog score of 60')], { complexity: 60 });
  const gate = buildGate(after, DEFAULT_THRESHOLDS, { baseline: legacyBaseline(before) });
  assert.equal(gate.baseline.mode, 'fingerprint');
  assert.equal(gate.pass, false);
  assert.equal(gate.baseline.newSmellCount, 1);
  assert.equal(gate.baseline.resolvedSmellCount, 1);
});

test('a malformed identityCounts field falls back to fingerprint matching', () => {
  const before = report([smell('has a flog score of 80')]);
  const baseline = { ...legacyBaseline(before), identityCounts: [] };
  assert.equal(buildGate(before, DEFAULT_THRESHOLDS, { baseline }).baseline.mode, 'fingerprint');
});

test('SARIF baselined flag follows identity, so a metric-only change stays baselined', () => {
  const before = report([smell('has a flog score of 80')]);
  const after = report([smell('has a flog score of 60'), smell('has a flog score of 40', { context: 'Alpha#other' })]);
  const counts = buildBaseline(before).identityCounts;
  const sarif = buildSarif(after, { baselineIdentityCounts: counts });
  const [kept, added] = sarif.runs[0].results;
  assert.equal(kept.properties.baselined, true);
  assert.equal(added.properties.baselined, false);
  assert.equal(sarif.runs[0].properties.baselineActive, true);
  const newOnly = buildSarif(after, { baselineIdentityCounts: counts, excludeBaseline: true });
  assert.deepEqual(newOnly.runs[0].results.map((r) => r.message.text), ['has a flog score of 40']);
});
