import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  appendHistory,
  computeRubyCriticScore,
  getAiCacheEntry,
  hashFileContent,
  mergeIncrementalReport,
  projectSlug,
  readJson,
  reportPaths,
  saveAiCacheEntry,
  writeJsonAtomic,
} from '../server/store.js';

test('projectSlug produces stable, distinct slugs for different roots with the same basename', () => {
  const s1 = projectSlug('/tmp/a/myapp');
  const s2 = projectSlug('/tmp/b/myapp');
  assert.match(s1, /^myapp-[0-9a-f]{8}$/);
  assert.equal(s1, projectSlug('/tmp/a/myapp'));
  assert.notEqual(s1, s2);
});

test('writeJsonAtomic and readJson round-trip data and return fallback when missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-store-'));
  try {
    const file = path.join(dir, 'nested', 'state.json');
    assert.equal(readJson(file, null), null);
    writeJsonAtomic(file, { ok: true, count: 3 });
    assert.deepEqual(readJson(file), { ok: true, count: 3 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('computeRubyCriticScore matches RubyCritic cost-limited formula', () => {
  assert.equal(computeRubyCriticScore([]), 0);
  assert.equal(computeRubyCriticScore([{ cost: 0 }, { cost: 0 }]), 100);
  assert.equal(computeRubyCriticScore([{ cost: 8 }]), 50);
  assert.equal(computeRubyCriticScore([{ cost: 999 }]), -100);
});

test('mergeIncrementalReport updates changed files, deletes removed files, and keeps untouched modules', () => {
  const base = {
    metadata: { rubycritic: { version: '5.0.0' } },
    analysed_modules: [
      { path: 'app/a.rb', cost: 4, smells: [] },
      { path: 'app/b.rb', cost: 8, smells: [] },
      { path: 'app/c.rb', cost: 2, smells: [] },
    ],
  };
  const partial = {
    analysed_modules: [
      { path: 'app/a.rb', cost: 0, smells: [] },
      { path: 'app/d.rb', cost: 0, smells: [] },
    ],
  };
  const merged = mergeIncrementalReport(base, partial, ['app/b.rb']);
  const paths = merged.analysed_modules.map((m) => m.path).sort();
  assert.deepEqual(paths, ['app/a.rb', 'app/c.rb', 'app/d.rb']);
  assert.equal(merged.analysed_modules.find((m) => m.path === 'app/a.rb').cost, 0);
  assert.equal(merged.score, computeRubyCriticScore(merged.analysed_modules));
});

test('appendHistory caps entries to maxEntries', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-hist-'));
  try {
    const { historyPath } = reportPaths(dir, '/tmp/demo');
    for (let i = 1; i <= 5; i++) appendHistory(historyPath, { date: `Day ${i}`, score: i * 10, commit: `c${i}` }, 3);
    const list = readJson(historyPath);
    assert.equal(list.length, 3);
    assert.deepEqual(list.map((h) => h.commit), ['c3', 'c4', 'c5']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hashFileContent blocks traversal and symlink escapes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-hash-root-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-hash-out-'));
  try {
    fs.writeFileSync(path.join(root, 'ok.rb'), 'class Ok; end\n');
    const secret = path.join(outside, 'secret.rb');
    fs.writeFileSync(secret, 'secret');
    fs.symlinkSync(secret, path.join(root, 'link.rb'));

    assert.match(hashFileContent(root, 'ok.rb'), /^[0-9a-f]{16}$/);
    assert.equal(hashFileContent(root, '../secret.rb'), null);
    assert.equal(hashFileContent(root, 'link.rb'), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('AI cache stores entries and evicts oldest beyond maxEntries', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-aicache-'));
  try {
    const cachePath = path.join(dir, 'ai-cache.json');
    saveAiCacheEntry(cachePath, 'k1', { review: 'r1' }, 2);
    saveAiCacheEntry(cachePath, 'k2', { review: 'r2' }, 2);
    saveAiCacheEntry(cachePath, 'k3', { review: 'r3' }, 2);
    assert.equal(getAiCacheEntry(cachePath, 'k1'), null);
    assert.equal(getAiCacheEntry(cachePath, 'k2').review, 'r2');
    assert.equal(getAiCacheEntry(cachePath, 'k3').review, 'r3');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server caches per-file AI Fix Plans by content hash and honors ?fresh=1', async () => {
  const { createServer } = await import('../server/index.js');
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-srv-proj-'));
  const reportsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-srv-rep-'));
  let calls = 0;
  try {
    fs.mkdirSync(path.join(projectDir, 'app'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'app', 'demo.rb'), 'class Demo\nend\n');
    const server = await createServer({
      logger: false,
      loadEnv: false,
      watch: false,
      autoRun: false,
      projectRoot: projectDir,
      reportsBase: reportsDir,
      initialReport: {
        score: 90,
        metadata: { rubycritic: { version: '5.0.0' } },
        analysed_modules: [{ path: 'app/demo.rb', rating: 'A', complexity: 2, churn: 1, cost: 0, smells: [] }],
      },
      runOpenCodeFn: async () => {
        calls++;
        return { ok: true, text: `plan-${calls}` };
      },
    });
    try {
      const r1 = await server.app.inject({ method: 'POST', url: '/api/ai-review/file?path=app/demo.rb' });
      assert.equal(r1.json().cached, false);
      assert.equal(r1.json().review, 'plan-1');

      const r2 = await server.app.inject({ method: 'POST', url: '/api/ai-review/file?path=app/demo.rb' });
      assert.equal(r2.json().cached, true);
      assert.equal(r2.json().review, 'plan-1');
      assert.equal(calls, 1);

      const r3 = await server.app.inject({ method: 'POST', url: '/api/ai-review/file?path=app/demo.rb&fresh=1' });
      assert.equal(r3.json().cached, false);
      assert.equal(r3.json().review, 'plan-2');
      assert.equal(calls, 2);
    } finally {
      await server.close();
    }
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(reportsDir, { recursive: true, force: true });
  }
});

test('buildSeedData renders multi-point TREND history when provided', async () => {
  const { buildSeedData } = await import('../server/seed.js');
  const js = buildSeedData(
    { score: 75, analysed_modules: [] },
    {
      repoName: 'demo',
      history: [
        { date: 'Dec 1', score: 62.5, commit: 'aaa1111' },
        { date: 'Dec 2', score: 75, commit: 'bbb2222' },
      ],
    }
  );
  assert.match(js, /"date":"Dec 1","score":62.5,"commit":"aaa1111"/);
  assert.match(js, /"date":"Dec 2","score":75,"commit":"bbb2222"/);
});
