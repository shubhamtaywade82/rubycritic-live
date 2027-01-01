import { spawn } from 'node:child_process';
import {
  accessSync, closeSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync,
  readFileSync, readSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The analyzed project is untrusted input. It must not choose the program or the configuration of a run.

export class RubycriticNotFoundError extends Error {
  constructor(name) {
    super(`RubyCritic not found: no Ruby script named "${name}" on PATH outside the project. Set RUBYCRITIC_BIN to its full path.`);
    this.name = 'RubycriticNotFoundError';
  }
}

function realpathOrSelf(dir) {
  try {
    return realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

/** PATH entries that cannot point into the project: absolute, and outside it. */
function trustedPath(value, projectRoot) {
  const root = realpathOrSelf(projectRoot);
  return String(value || '')
    .split(path.delimiter)
    .filter((entry) => path.isAbsolute(entry) && !isInside(root, realpathOrSelf(entry)));
}

// The command runs as `ruby <script>`, so a shell shim on PATH cannot be used.
function isRubyScript(file) {
  let fd;
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    fd = openSync(file, 'r');
    const head = Buffer.alloc(128);
    const length = readSync(fd, head, 0, head.length, 0);
    const firstLine = head.toString('utf8', 0, length).split('\n')[0];
    return firstLine.startsWith('#!') && firstLine.includes('ruby');
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * A value with a slash is a path the operator chose, resolved from the server's own directory. A bare name is
 * looked up on PATH here, because `ruby rubycritic` would load a file of that name from the project.
 */
function resolveScript(command, searchPath) {
  if (command.includes('/') || command.includes(path.sep)) return path.resolve(command);
  for (const dir of searchPath) {
    const candidate = path.join(dir, command);
    if (isRubyScript(candidate)) return candidate;
  }
  throw new RubycriticNotFoundError(command);
}

/** The nearest entry of this name in `dir` or a folder above it, or null. */
function findUp(dir, name) {
  for (let current = dir; ; current = path.dirname(current)) {
    const candidate = path.join(current, name);
    if (existsSync(candidate)) return candidate;
    if (current === path.dirname(current)) return null;
  }
}

/** Gives the run folder the repository's history, so churn is still measured. Returns extra environment. */
function linkHistory(dotGit, runRoot) {
  const link = path.join(runRoot, '.git');
  if (statSync(dotGit).isDirectory()) {
    symlinkSync(dotGit, link, 'dir');
    return {};
  }
  // A linked worktree or submodule: `.git` is a file that names the real folder, possibly by a relative path.
  const gitDir = readFileSync(dotGit, 'utf8').replace(/^gitdir:\s*/, '').trim();
  writeFileSync(link, `gitdir: ${path.resolve(path.dirname(dotGit), gitDir)}\n`);
  return { GIT_WORK_TREE: runRoot };
}

/**
 * RubyCritic and the gems it loads read files from the folder they start in, and some of those are code
 * (`.simplecov`) or reach a shell (`.rubycritic.yml`). So it starts in a private folder that holds only links to
 * the directories to analyze, a link to the git history and the Reek settings. Paths relative to the
 * project stay the same.
 */
function prepareRunDir(projectRoot, requested, home) {
  const project = realpathSync(projectRoot);
  const runRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'rubycritic-live-run-')));
  try {
    const dotGit = findUp(project, '.git');
    const cwd = path.join(runRoot, dotGit ? path.relative(path.dirname(dotGit), project) : '');
    mkdirSync(cwd, { recursive: true });
    // SimpleCov runs the first .simplecov it finds going up from here, so an empty one ends the search.
    writeFileSync(path.join(cwd, '.simplecov'), '');
    const gitEnv = dotGit ? linkHistory(dotGit, runRoot) : {};

    // Reek takes the first .reek.yml going up from here, then the one in HOME. The run folder is inside a temporary
    // folder that other users may write to, so a file here ends the search: the project's, else yours, else empty.
    const yours = path.join(home, '.reek.yml');
    const reek = findUp(project, '.reek.yml') || (existsSync(yours) ? yours : null);
    if (reek) copyFileSync(reek, path.join(cwd, '.reek.yml'));
    else writeFileSync(path.join(cwd, '.reek.yml'), '');

    // RubyCritic does not follow links below a target, so "the whole project" becomes its visible entries.
    const targets = requested.flatMap((target) => (target === '.'
      ? readdirSync(project, { withFileTypes: true })
        .filter((entry) => !entry.name.startsWith('.') && (entry.isDirectory() || entry.name.endsWith('.rb')))
        .map((entry) => entry.name)
      : [target]));
    for (const target of targets) {
      const link = path.join(cwd, target);
      if (existsSync(link)) continue;
      mkdirSync(path.dirname(link), { recursive: true });
      symlinkSync(path.join(project, target), link);
    }
    return { runRoot, cwd, targets, gitEnv };
  } catch (err) {
    rmSync(runRoot, { recursive: true, force: true });
    throw err;
  }
}

/** Starts RubyCritic on the target directories of a project and returns the child process. */
export function spawnRubycritic({ rubyBin, rubycriticBin, targets, reportDir, projectRoot, env }) {
  const searchPath = trustedPath(env.PATH, projectRoot);
  const script = resolveScript(rubycriticBin, searchPath);
  const ruby = rubyBin.includes('/') || rubyBin.includes(path.sep) ? path.resolve(rubyBin) : rubyBin;
  const out = path.resolve(reportDir);
  const run = prepareRunDir(projectRoot, targets, env.HOME || os.homedir());
  const childEnv = { ...env, ...run.gitEnv, PATH: searchPath.join(path.delimiter), PWD: run.cwd };
  delete childEnv.RUBYGEMS_GEMDEPS;

  // Removes the links only; rm does not follow them into the project.
  const removeRunDir = () => rmSync(run.runRoot, { recursive: true, force: true });
  let child;
  try {
    child = spawn(ruby, [script, ...run.targets, '-f', 'json', '--no-browser', '--path', out], {
      cwd: run.cwd,
      env: childEnv,
      timeout: 300000,
    });
  } catch (err) {
    removeRunDir();
    throw err;
  }
  child.once('error', removeRunDir);
  child.once('close', removeRunDir);
  return child;
}
