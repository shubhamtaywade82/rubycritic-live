import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { collectReportFindings, identityCounts, isCounts } from './quality.js';

export const BASELINE_VERSION = 2;

export function baselineFilePath(reportsBase) {
  return path.join(reportsBase, 'baseline.json');
}

export function buildBaseline(report, options = {}) {
  const state = collectReportFindings(report);
  return {
    version: BASELINE_VERSION,
    createdAt: options.createdAt || new Date().toISOString(),
    score: state.score,
    totalSmells: state.totalSmells,
    maxComplexity: state.maxComplexity,
    identityCounts: identityCounts(report),
    smellFingerprints: [...state.smellFingerprints.keys()].sort(),
    complexityByFile: state.complexityByFile,
  };
}

export function baselineSummary(baseline) {
  if (!baseline) return null;
  return {
    version: baseline.version || BASELINE_VERSION,
    createdAt: baseline.createdAt || null,
    score: Number(baseline.score) || 0,
    totalSmells: Number(baseline.totalSmells) || 0,
    maxComplexity: Number(baseline.maxComplexity) || 0,
    mode: isCounts(baseline.identityCounts) ? 'identity' : 'fingerprint',
    fingerprintCount: Array.isArray(baseline.smellFingerprints) ? baseline.smellFingerprints.length : 0,
    trackedFiles: baseline.complexityByFile && typeof baseline.complexityByFile === 'object'
      ? Object.keys(baseline.complexityByFile).length
      : 0,
  };
}

export function readBaseline(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.smellFingerprints)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeBaseline(filePath, baseline) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(baseline, null, 2) + '\n');
  return baseline;
}

export function removeBaseline(filePath) {
  if (!existsSync(filePath)) return false;
  rmSync(filePath);
  return true;
}

export function baselineFingerprintSet(baseline) {
  return new Set(Array.isArray(baseline?.smellFingerprints) ? baseline.smellFingerprints : []);
}
