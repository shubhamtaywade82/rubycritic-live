import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSeedData, mapReport } from '../server/seed.js';

function fixtureReport() {
  const smells = Array.from({ length: 600 }, (_, i) => ({
    type: 'FeatureEnvy',
    context: 'User#call',
    message: 'has feature envy',
    locations: [{ path: 'app/models/user.rb', line: i + 1 }],
  }));
  return {
    score: 88.2,
    metadata: { rubycritic: { version: '5.0.0' } },
    analysed_modules: [
      { path: 'app/models/user.rb', rating: 'B', complexity: 12, churn: 3, methods_count: 4, smells },
      { path: 'app/services/clean.rb', rating: 'A', complexity: 2, churn: 0, methods_count: 1, smells: [] },
    ],
  };
}

test('mapReport normalizes modules and caps smells at 500', () => {
  const { files, smells, smellTypes } = mapReport(fixtureReport());
  assert.equal(files.length, 2);
  assert.equal(files[0][0], 'app/models/user.rb');
  assert.equal(files[0][1], 82);
  assert.equal(files[0][2], 12);
  assert.equal(files[0][5], 3);
  assert.equal(files[0][9], 'B');
  assert.equal(smells.length, 500);
  assert.equal(smells[0].path, 'app/models/user.rb');
  assert.equal(smells[0].sev, 'medium');
  assert.equal(smellTypes.FeatureEnvy.sev, 'medium');
});

test('mapReport classifies smell severities', () => {
  const { smellTypes } = mapReport({
    analysed_modules: [
      {
        path: 'app/a.rb',
        rating: 'C',
        smells: [
          { type: 'HighComplexity', locations: [{ line: 1 }] },
          { type: 'InstanceVariableAssumption', locations: [{ line: 2 }] },
          { type: 'UtilityFunction', locations: [{ line: 3 }] },
        ],
      },
    ],
  });
  assert.equal(smellTypes.HighComplexity.sev, 'high');
  assert.equal(smellTypes.InstanceVariableAssumption.sev, 'low');
  assert.equal(smellTypes.UtilityFunction.sev, 'medium');
});

test('buildSeedData emits project data and escapes script-closing strings', () => {
  const report = fixtureReport();
  const seed = buildSeedData(report, {
    repoName: 'evil</script><script>alert(1)</script>',
    reportDir: '/tmp/reports/current',
  });
  assert.match(seed, /const CURRENT_SCORE = 88\.2/);
  assert.match(seed, /app\/models\/user\.rb/);
  assert.match(seed, /\/tmp\/reports\/current/);
  assert.equal(seed.includes('evil</script>'), false);
  assert.ok(seed.includes('const ALL_SMELLS ='));
});

test('buildSeedData handles empty reports without throwing', () => {
  const seed = buildSeedData(null, { repoName: 'empty' });
  assert.match(seed, /const CURRENT_SCORE = 0/);
  assert.match(seed, /const FILES = \[\]/);
});
