import { spawn } from 'node:child_process';
import { accessSync, closeSync, constants, openSync, readSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The analyzed project is untrusted input. It must not choose the program or the configuration of a run.
const GUARD = fileURLToPath(new URL('./ignore-repo-config.rb', import.meta.url));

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

/** Starts RubyCritic on the target directories of a project and returns the child process. */
export function spawnRubycritic({ rubyBin, rubycriticBin, targets, reportDir, projectRoot, env }) {
  const searchPath = trustedPath(env.PATH, projectRoot);
  const script = resolveScript(rubycriticBin, searchPath);
  const childEnv = { ...env, PATH: searchPath.join(path.delimiter) };
  // RubyGems would load a Gemfile from the working directory, which is the project.
  delete childEnv.RUBYGEMS_GEMDEPS;
  const ruby = rubyBin.includes('/') || rubyBin.includes(path.sep) ? path.resolve(rubyBin) : rubyBin;

  return spawn(ruby, ['-r', GUARD, script, ...targets, '-f', 'json', '--no-browser', '--path', reportDir], {
    cwd: projectRoot,
    env: childEnv,
    timeout: 300000,
  });
}
