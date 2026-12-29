import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// Mirrors RubyCritic::AnalysedModulesCollection constants so incremental merges match full-run scores.
const COST_LIMIT = 32.0;
const MAX_SCORE = 100.0;
const ZERO_SCORE_COST = 16.0;
const COST_MULTIPLIER = MAX_SCORE / ZERO_SCORE_COST;

export function projectSlug(projectRoot) {
  const resolved = path.resolve(projectRoot || process.cwd());
  const base = path.basename(resolved).replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 40) || 'project';
  const hash = createHash('sha1').update(resolved).digest('hex').slice(0, 8);
  return `${base}-${hash}`;
}

export function reportPaths(reportsBase, projectRoot) {
  const dir = path.join(reportsBase, projectSlug(projectRoot));
  return {
    dir,
    incrementalDir: path.join(dir, 'incremental'),
    latestPath: path.join(dir, 'report.json'),
    metaPath: path.join(dir, 'meta.json'),
    historyPath: path.join(dir, 'history.json'),
    aiCachePath: path.join(dir, 'ai-cache.json'),
  };
}

export function readJson(filePath, fallback = null, onWarn = null) {
  if (!existsSync(filePath)) return fallback;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (err) {
    if (onWarn) onWarn(`Failed to read JSON ${filePath}: ${err.message}`);
    return fallback;
  }
}

export function writeJsonAtomic(filePath, data) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    writeFileSync(tmpPath, JSON.stringify(data), 'utf8');
    renameSync(tmpPath, filePath);
  } catch (err) {
    try { if (existsSync(tmpPath)) rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
}

export function computeRubyCriticScore(modules) {
  if (!Array.isArray(modules) || modules.length === 0) return 0;
  let total = 0;
  for (const mod of modules) {
    total += Math.min(COST_LIMIT, Math.max(0, Number(mod.cost) || 0));
  }
  return Math.round((MAX_SCORE - (total / modules.length) * COST_MULTIPLIER) * 100) / 100;
}

export function mergeIncrementalReport(baseReport, partialReport, removedPaths = []) {
  const byPath = new Map();
  for (const mod of baseReport?.analysed_modules || []) byPath.set(mod.path, mod);
  for (const removed of removedPaths) byPath.delete(removed);
  for (const mod of partialReport?.analysed_modules || []) byPath.set(mod.path, mod);
  const analysedModules = [...byPath.values()];
  return {
    metadata: partialReport?.metadata || baseReport?.metadata || {},
    analysed_modules: analysedModules,
    score: computeRubyCriticScore(analysedModules),
  };
}

export function appendHistory(historyPath, entry, maxEntries = 30) {
  const existing = readJson(historyPath, []);
  const list = Array.isArray(existing) ? existing : [];
  const next = [...list, entry].slice(-maxEntries);
  writeJsonAtomic(historyPath, next);
  return next;
}

export function getGitFingerprint(projectRoot) {
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const hash = createHash('sha256').update(`${head}\n${status}`).digest('hex').slice(0, 16);
    return { commit: head.slice(0, 7), dirty: status.length > 0, fingerprint: hash };
  } catch {
    return null;
  }
}

export function hashFileContent(projectRoot, relPath) {
  try {
    const rootReal = realpathSync(projectRoot);
    const candidate = path.resolve(rootReal, String(relPath || ''));
    if (!existsSync(candidate)) return null;
    const fullReal = realpathSync(candidate);
    if (!fullReal.startsWith(rootReal + path.sep)) return null;
    return createHash('sha256').update(readFileSync(fullReal)).digest('hex').slice(0, 16);
  } catch {
    return null;
  }
}

export function getAiCacheEntry(aiCachePath, key) {
  const cache = readJson(aiCachePath, {});
  if (!cache || typeof cache !== 'object' || Array.isArray(cache)) return null;
  if (Object.prototype.hasOwnProperty.call(cache, key)) return cache[key] || null;
  return null;
}

export function saveAiCacheEntry(aiCachePath, key, value, maxEntries = 50) {
  const existing = readJson(aiCachePath, {});
  const cache = existing && typeof existing === 'object' && !Array.isArray(existing) ? Object.create(null) : Object.create(null);
  if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
    for (const k of Object.keys(existing)) cache[k] = existing[k];
  }
  delete cache[key];
  Object.defineProperty(cache, key, { value: { ...value, savedAt: new Date().toISOString() }, writable: true, enumerable: true, configurable: true });
  const keys = Object.keys(cache);
  while (keys.length > maxEntries) {
    const oldest = keys.shift();
    if (oldest !== undefined) delete cache[oldest];
  }
  writeJsonAtomic(aiCachePath, cache);
}
