import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_THRESHOLDS, buildGate, buildSarif, resolveThresholds, smellFingerprint } from '../server/quality.js';
import { buildBaseline, baselineFingerprintSet } from '../server/baseline.js';

const report = {
  score: 58.7,
  metadata: { rubycritic: { version: '5.0.0' } },
  analysed_modules: [
    {
      path: './app/services/alpha.rb',
      rating: 'C',
      complexity: 80,
      smells: [
        { type: 'HighComplexity', context: 'Alpha#call', message: 'has a flog score of 80', locations: [{ path: 'app/services/alpha.rb', line: 12 }], cost: 4.2, score: 80 },
        { type: 'FeatureEnvy', context: 'Alpha#call', message: 'has feature envy', locations: [{ path: 'app/services/alpha.rb', line: 20 }] },
      ],
    },
    {
      path: 'app/services/beta.rb',
      rating: 'A',
      complexity: 20,
      smells: [],
    },
  ],
};

test('resolveThresholds reads defaults, env, and query overrides', () => {
  assert.deepEqual(resolveThresholds({}, {}), DEFAULT_THRESHOLDS);
  assert.deepEqual(
    resolveThresholds({ minScore: '40' }, { QUALITY_GATE_MAX_SMELLS: '10', QUALITY_GATE_MAX_COMPLEXITY: '25' }),
    { minScore: 40, maxSmells: 10, maxComplexity: 25 },
  );
  assert.deepEqual(resolveThresholds({ minScore: 'nope', maxSmells: '-2' }, {}), DEFAULT_THRESHOLDS);
});

test('buildGate fails on score and complexity violations', () => {
  const gate = buildGate(report, DEFAULT_THRESHOLDS);
  assert.equal(gate.pass, false);
  assert.equal(gate.status, 'fail');
  assert.equal(gate.metrics.files, 2);
  assert.equal(gate.metrics.totalSmells, 2);
  assert.equal(gate.metrics.maxComplexity, 80);
  assert.equal(gate.metrics.highComplexityFiles, 1);
  assert.deepEqual(gate.violations.map((v) => v.id), ['score', 'complexity']);
  assert.equal(gate.violations[1].files[0].path, 'app/services/alpha.rb');
});

test('buildGate passes when all thresholds are met', () => {
  const gate = buildGate(report, { minScore: 10, maxSmells: 10, maxComplexity: 100 });
  assert.equal(gate.pass, true);
  assert.equal(gate.status, 'pass');
  assert.deepEqual(gate.violations, []);
});

test('buildGate flags total smell count above threshold', () => {
  const gate = buildGate(report, { minScore: 0, maxSmells: 1, maxComplexity: 100 });
  assert.equal(gate.pass, false);
  assert.deepEqual(gate.violations.map((v) => v.id), ['smells']);
  assert.equal(gate.violations[0].actual, 2);
});

test('buildSarif produces SARIF 2.1.0 with rules, results, locations and fingerprints', () => {
  const sarif = buildSarif(report, { toolVersion: '9.9.9' });
  assert.equal(sarif.version, '2.1.0');
  assert.equal(sarif.runs.length, 1);
  const run = sarif.runs[0];
  assert.equal(run.tool.driver.name, 'rubycritic-live');
  assert.equal(run.tool.driver.version, '9.9.9');
  assert.deepEqual(run.tool.driver.rules.map((r) => r.id), ['FeatureEnvy', 'HighComplexity']);
  assert.equal(run.results.length, 2);

  const high = run.results.find((r) => r.ruleId === 'HighComplexity');
  assert.equal(high.level, 'error');
  assert.equal(high.locations[0].physicalLocation.artifactLocation.uri, 'app/services/alpha.rb');
  assert.equal(high.locations[0].physicalLocation.region.startLine, 12);
  assert.match(high.partialFingerprints.primaryLocationLineHash, /^[0-9a-f]{8,}$/);
  assert.equal(run.tool.driver.rules[high.ruleIndex].id, 'HighComplexity');

  const envy = run.results.find((r) => r.ruleId === 'FeatureEnvy');
  assert.equal(envy.level, 'warning');
  assert.notEqual(envy.partialFingerprints.primaryLocationLineHash, high.partialFingerprints.primaryLocationLineHash);
});

test('buildSarif handles reports without modules', () => {
  const sarif = buildSarif({ score: 0 });
  assert.equal(sarif.runs[0].results.length, 0);
  assert.equal(sarif.runs[0].tool.driver.rules.length, 0);
});

test('smellFingerprint is line-independent and sensitive to type, file, context and message', () => {
  const base = { type: 'FeatureEnvy', context: 'Alpha#call', message: 'has feature envy', locations: [{ path: 'app/services/alpha.rb', line: 20 }] };
  const moved = { ...base, locations: [{ path: './app/services/alpha.rb', line: 99 }] };
  assert.equal(smellFingerprint(base), smellFingerprint(moved));
  assert.equal(smellFingerprint(base), smellFingerprint({ ...base }, 'app/services/alpha.rb'));
  assert.notEqual(smellFingerprint(base), smellFingerprint({ ...base, message: 'other' }));
  assert.notEqual(smellFingerprint(base), smellFingerprint({ ...base, type: 'UtilityFunction' }));
});

test('buildGate ratchets against a baseline: accepts existing debt and fails on regressions', () => {
  const thresholds = { minScore: 70, maxSmells: 1, maxComplexity: 50 };
  const baseline = buildBaseline(report, { createdAt: '2026-01-01T00:00:00.000Z' });
  const same = buildGate(report, thresholds, { baseline });
  assert.equal(same.pass, true);
  assert.equal(same.status, 'pass');
  assert.equal(same.baseline.active, true);
  assert.equal(same.baseline.newSmellCount, 0);
  assert.equal(same.baseline.resolvedSmellCount, 0);
  assert.equal(same.absolute.pass, false);

  const regressed = {
    ...report,
    score: 50,
    analysed_modules: [
      {
        ...report.analysed_modules[0],
        complexity: 95,
        smells: [
          ...report.analysed_modules[0].smells,
          { type: 'DuplicateMethodCall', context: 'Alpha#call', message: 'calls x twice', locations: [{ path: 'app/services/alpha.rb', line: 30 }] },
        ],
      },
      {
        ...report.analysed_modules[1],
        complexity: 60,
      },
    ],
  };
  const gate = buildGate(regressed, thresholds, { baseline });
  assert.equal(gate.pass, false);
  assert.deepEqual(gate.violations.map((v) => v.id), ['score-regression', 'new-smells', 'complexity-regression', 'new-complexity-files']);
  assert.equal(gate.baseline.newSmellCount, 1);
  assert.equal(gate.baseline.newComplexityFileCount, 1);
  assert.equal(gate.baseline.createdAt, '2026-01-01T00:00:00.000Z');

  const improved = {
    ...report,
    score: 90,
    analysed_modules: [{ ...report.analysed_modules[0], complexity: 20, smells: [] }, report.analysed_modules[1]],
  };
  const pass = buildGate(improved, thresholds, { baseline });
  assert.equal(pass.pass, true);
  assert.equal(pass.baseline.resolvedSmellCount, 2);
});

test('buildSarif annotates and can exclude baseline findings', () => {
  const baseline = buildBaseline(report);
  const set = baselineFingerprintSet(baseline);
  const annotated = buildSarif(report, { baselineFingerprints: set });
  assert.equal(annotated.runs[0].properties.baselineActive, true);
  assert.equal(annotated.runs[0].results.length, 2);
  assert.ok(annotated.runs[0].results.every((r) => r.properties.baselined === true));

  const filtered = buildSarif(report, { baselineFingerprints: set, excludeBaseline: true });
  assert.equal(filtered.runs[0].results.length, 0);
  assert.equal(filtered.runs[0].properties.baselineActive, true);

  const partial = buildSarif(
    { ...report, analysed_modules: [{ ...report.analysed_modules[0], smells: [...report.analysed_modules[0].smells, { type: 'NewSmell', context: 'Alpha#call', message: 'new', locations: [{ path: 'app/services/alpha.rb', line: 40 }] }] }] },
    { baselineFingerprints: set, excludeBaseline: true },
  );
  assert.deepEqual(partial.runs[0].results.map((r) => r.ruleId), ['NewSmell']);
  assert.equal(partial.runs[0].results[0].properties.baselined, false);
});
