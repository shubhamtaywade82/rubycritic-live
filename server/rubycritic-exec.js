import { spawn } from 'node:child_process';

/** Starts RubyCritic on the target directories of a project and returns the child process. */
export function spawnRubycritic({ rubyBin, rubycriticBin, targets, reportDir, projectRoot, env }) {
  return spawn(rubyBin, [rubycriticBin, ...targets, '-f', 'json', '--no-browser', '--path', reportDir], {
    cwd: projectRoot,
    env,
    timeout: 300000,
  });
}
