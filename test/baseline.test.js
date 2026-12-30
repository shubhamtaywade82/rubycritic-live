import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  baselineFilePath,
  baselineFingerprintSet,
  baselineSummary,
  buildBaseline,
  readBaseline,
  removeBaseline,
  writeBaseline,
} from '../server/baseline.js';

const report = {
  score: 78,
  analysed_modules: [
    {
      path: 'app/services/alpha.rb',
      rating: 'B',
      complexity: 40,
      smells: [
        { type: 'FeatureEnvy', context: 'Alpha#call', message: 'has feature envy', locations: [{ path: 'app/services/alpha.rb', line: 12 }] },
        { type: 'HighComplexity', context: 'Alpha#call', message: 'has a flog score of 40', locations: [{ path: 'app/services/alpha.rb', line: 12 }] },
      ],
    },
    {
      path: 'app/services/beta.rb',
      rating: 'A',
      complexity: 10,
      smells: [],
    },
  ],
};

test('buildBaseline captures fingerprints, complexity, and summary counts', () => {
  const baseline = buildBaseline(report, { createdAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(baseline.version, 2);
  assert.deepEqual(baseline.identityCounts, {
    '["HighComplexity","app/services/alpha.rb","Alpha#call","has a flog score of #"]': 1,
    '["FeatureEnvy","app/services/alpha.rb","Alpha#call","has feature envy"]': 1,
  });
  assert.equal(baseline.createdAt, '2026-01-01T00:00:00.000Z');
  assert.equal(baseline.score, 78);
  assert.equal(baseline.totalSmells, 2);
  assert.equal(baseline.maxComplexity, 40);
  assert.equal(baseline.smellFingerprints.length, 2);
  assert.deepEqual(baseline.complexityByFile, {
    'app/services/alpha.rb': 40,
    'app/services/beta.rb': 10,
  });

  const summary = baselineSummary(baseline);
  assert.equal(summary.fingerprintCount, 2);
  assert.equal(summary.mode, 'identity');
  assert.equal(summary.trackedFiles, 2);
  assert.equal(summary.createdAt, '2026-01-01T00:00:00.000Z');
  assert.equal(baselineSummary(null), null);
});

test('baseline files round-trip and reject corrupt content', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-baseline-'));
  try {
    const file = baselineFilePath(tmp);
    assert.equal(readBaseline(file), null);
    const baseline = buildBaseline(report);
    writeBaseline(file, baseline);
    const loaded = readBaseline(file);
    assert.deepEqual(loaded.smellFingerprints, baseline.smellFingerprints);
    assert.equal(baselineFingerprintSet(loaded).size, 2);
    assert.equal(removeBaseline(file), true);
    assert.equal(removeBaseline(file), false);

    fs.writeFileSync(file, '{not json');
    assert.equal(readBaseline(file), null);
    fs.writeFileSync(file, JSON.stringify({ version: 1 }));
    assert.equal(readBaseline(file), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
