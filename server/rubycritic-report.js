import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const DEFAULT_TARGETS = ['app', 'lib'];

export class RubycriticRunError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RubycriticRunError';
  }
}

/** Requested target directories that exist under the project, in the order given. Throws when none do. */
export function resolveCliTargets(projectRoot, requested) {
  const candidates = requested && requested.length > 0 ? requested : DEFAULT_TARGETS;
  const dirs = candidates.filter((dir) => existsSync(path.join(projectRoot, dir)));
  if (dirs.length === 0) {
    throw new RubycriticRunError(`no target directories under ${projectRoot} (looked for ${candidates.join(', ')})`);
  }
  return dirs;
}

/**
 * Runs RubyCritic once into a temporary directory and returns the parsed JSON report. The argument
 * vector matches the server's runner, but this path never touches the server's report slot.
 */
export async function runRubycriticReport({ projectRoot, targets, rubycritic = 'rubycritic', timeoutMs = 300000 }) {
  if (!existsSync(projectRoot)) throw new RubycriticRunError(`project directory not found: ${projectRoot}`);
  const dirs = resolveCliTargets(projectRoot, targets);
  const outDir = await mkdtemp(path.join(os.tmpdir(), 'rubycritic-live-gate-'));
  try {
    try {
      await execFileAsync(rubycritic, [...dirs, '-f', 'json', '--no-browser', '--path', outDir], {
        cwd: projectRoot,
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
      });
    } catch (error) {
      const code = error.code ?? error.signal ?? 'unknown';
      const detail = String(error.stderr || error.message || '').trim().slice(0, 2000);
      throw new RubycriticRunError(`rubycritic failed (${code}): ${detail}`);
    }
    const reportPath = path.join(outDir, 'report.json');
    if (!existsSync(reportPath)) throw new RubycriticRunError(`rubycritic wrote no report.json in ${outDir}`);
    return JSON.parse(await readFile(reportPath, 'utf8'));
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
}
