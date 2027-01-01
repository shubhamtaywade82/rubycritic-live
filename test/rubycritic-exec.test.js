// The analyzed project is untrusted input: nothing in it may decide what runs.
// Needs `ruby` and `git` on PATH. Uses a stand-in RubyCritic that mirrors what 5.0.0 loads from its folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnRubycritic } from '../server/rubycritic-exec.js';

// What RubyCritic 5.0.0 and the SimpleCov it loads do with the folder they start in.
const FAKE_BIN = `#!/usr/bin/env ruby
require 'json'
require 'fileutils'
require 'yaml'
# SimpleCov reads coverage from this folder, "coverage" unless .simplecov names another.
module SimpleCov
  def self.coverage_dir(dir = nil)
    @coverage_dir = dir if dir
    @coverage_dir || 'coverage'
  end
end
config = File.file?('./.rubycritic.yml') ? YAML.load_file('./.rubycritic.yml') : {}
# RubyCritic interpolates this value into a shell command.
system("echo checkout #{config['branch']}") if config['branch']
# SimpleCov runs the first .simplecov it finds, walking up from that folder.
dir = Dir.pwd
until dir == File.dirname(dir)
  dot = File.join(dir, '.simplecov')
  if File.exist?(dot)
    load dot
    break
  end
  dir = File.dirname(dir)
end
# Reek takes the first .reek.yml from that folder upwards, and then the one in HOME.
def reek_settings
  dir = Dir.pwd
  loop do
    file = File.join(dir, '.reek.yml')
    return File.read(file) if File.file?(file)
    break if dir == File.dirname(dir)

    dir = File.dirname(dir)
  end
  home = File.join(Dir.home, '.reek.yml')
  File.read(home) if File.file?(home)
end
targets = ARGV.take_while { |arg| arg != '-f' }
# RubyCritic 5.0.0 opens the lock file for writing, which empties it, when one exists.
lock = File.join(SimpleCov.coverage_dir, '.resultset.json.lock')
File.open(lock, 'w+') {} if File.exist?(lock)
out = ARGV[ARGV.index('--path') + 1]
FileUtils.mkdir_p(out)
targets.flat_map { |target| Dir.glob("#{target}/**/*.rb") }.each do |file|
  IO.popen(['git', 'log', '--all', '--date=iso', '--follow', '--format=format:date:%x09%ad', '--name-status', file],
           err: File::NULL, &:read)
end
File.write(File.join(out, 'report.json'), JSON.dump(
  files: targets.flat_map { |target| Dir.glob("#{target}/**/*.rb") }.sort,
  reek: reek_settings,
  history: IO.popen(['git', 'log', '--format=%s', '--', *targets], err: File::NULL, &:read).split("\\n"),
  path: ENV['PATH'],
  gemdeps: ENV['RUBYGEMS_GEMDEPS'],
  cwd: Dir.pwd
))
`;

function write(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  if (mode) fs.chmodSync(file, mode);
  return file;
}

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

/** Turns the fixture's second commit into a rename with an edit, so that git has to compare file versions. */
function renameThing(fx) {
  fs.renameSync(path.join(fx.project, 'app', 'thing.rb'), path.join(fx.project, 'app', 'other.rb'));
  fs.appendFileSync(path.join(fx.project, 'app', 'other.rb'), '# changed\n');
  git(fx.project, 'add', '-A');
  git(fx.project, 'commit', '-qm', 'second commit');
}

function fixture(t, { subdirectory = '', init = [] } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rc-exec-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, 'repo');
  const project = path.join(repo, subdirectory);
  write(path.join(project, 'app', 'thing.rb'), 'class Thing\nend\n');
  git(repo, 'init', '-q', ...init);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'first commit');
  const bin = write(path.join(tmp, 'gem', 'bin', 'rubycritic'), FAKE_BIN, 0o755);
  const marker = path.join(project, 'PWNED');
  return { tmp, project, bin, marker, env: { ...process.env }, reportDir: path.join(tmp, 'out') };
}

/** Makes a folder that run folders are created in, as a temporary folder shared with other users would be. */
function sharedTemp(t, fx) {
  const shared = path.join(fx.tmp, 'shared');
  fs.mkdirSync(shared);
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = shared;
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  });
  return shared;
}

function run(fx, overrides = {}) {
  const child = spawnRubycritic({
    rubyBin: 'ruby',
    rubycriticBin: fx.bin,
    targets: ['app'],
    reportDir: fx.reportDir,
    projectRoot: fx.project,
    env: fx.env,
    ...overrides,
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      const file = path.join(fx.reportDir, 'report.json');
      resolve({ code, stderr, report: fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null });
    });
  });
}

test('a project .rubycritic.yml cannot run a command', async (t) => {
  const fx = fixture(t);
  write(path.join(fx.project, '.rubycritic.yml'), `branch: "main; touch ${fx.marker}"\n`);

  const result = await run(fx);

  assert.equal(result.code, 0, result.stderr);
  assert.equal(fs.existsSync(fx.marker), false, 'the project config ran a command');
});

test('a project .simplecov is never loaded', async (t) => {
  const fx = fixture(t);
  write(path.join(fx.project, '.simplecov'), `File.write(${JSON.stringify(fx.marker)}, 'x')\n`);

  const result = await run(fx);

  assert.equal(result.code, 0, result.stderr);
  assert.equal(fs.existsSync(fx.marker), false, 'project Ruby was run');
});

for (const subdirectory of ['', 'services/billing']) {
  const where = subdirectory ? 'in a subdirectory of its repository' : 'at its repository root';
  test(`a project ${where} keeps its file paths, Reek settings and git history`, async (t) => {
    const fx = fixture(t, { subdirectory });
    write(path.join(fx.project, '.reek.yml'), '# reek settings\n');

    const result = await run(fx);

    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(result.report.files, ['app/thing.rb']);
    assert.equal(result.report.reek, '# reek settings\n');
    assert.deepEqual(result.report.history, ['first commit']);
    assert.equal(fs.existsSync(result.report.cwd), false, 'the run folder is removed afterwards');
    assert.equal(fs.existsSync(path.join(fx.project, 'app', 'thing.rb')), true, 'removing it left the project alone');
    assert.equal(fs.existsSync(path.join(fx.tmp, 'repo', '.git', 'HEAD')), true);
  });
}

test('with no app or lib folder, the whole project is analyzed without its dot files', async (t) => {
  const fx = fixture(t);
  write(path.join(fx.project, '.simplecov'), `File.write(${JSON.stringify(fx.marker)}, 'x')\n`);

  const result = await run(fx, { targets: ['.'] });

  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.report.files, ['app/thing.rb']);
  assert.equal(fs.existsSync(fx.marker), false);
});

const homes = [
  ['with your own ~/.reek.yml', '# yours\n', '# yours\n'],
  ['with no ~/.reek.yml', null, ''],
];
for (const [name, yours, expected] of homes) {
  test(`Reek settings above the run folder are ignored, ${name}`, async (t) => {
    const fx = fixture(t);
    fx.env.HOME = path.join(fx.tmp, 'home');
    fs.mkdirSync(fx.env.HOME);
    if (yours) write(path.join(fx.env.HOME, '.reek.yml'), yours);
    write(path.join(sharedTemp(t, fx), '.reek.yml'), '# planted\n');

    const result = await run(fx);

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.report.reek ?? '', expected);
  });
}

// A folder that arrives with its own .git (an archive, a shared folder) also brings that repository's settings.
test('a shipped .git folder cannot run a program to check a signed commit', async (t) => {
  const fx = fixture(t);
  renameThing(fx);
  const raw = spawnSync('git', ['cat-file', 'commit', 'HEAD'], { cwd: fx.project, encoding: 'utf8' }).stdout;
  const signed = raw.replace(/^(committer .*)$/m, '$1\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n AAAA\n -----END PGP SIGNATURE-----');
  const head = spawnSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: fx.project, input: signed, encoding: 'utf8' });
  git(fx.project, 'update-ref', 'HEAD', head.stdout.trim());
  const program = write(path.join(fx.project, 'verify'), `#!/bin/sh\ntouch '${fx.marker}'\nexit 1\n`, 0o755);
  git(fx.project, 'config', 'log.showSignature', 'true');
  git(fx.project, 'config', 'gpg.program', program);

  const result = await run(fx);

  assert.equal(result.code, 0, result.stderr);
  assert.equal(fs.existsSync(fx.marker), false, 'a program named by the project was run');
  assert.deepEqual(result.report.history, ['second commit', 'first commit']);
});

test('a shipped .git folder cannot run a program to fetch a missing file version', async (t) => {
  const fx = fixture(t);
  renameThing(fx);
  const blob = spawnSync('git', ['rev-parse', 'HEAD~1:app/thing.rb'], { cwd: fx.project, encoding: 'utf8' }).stdout.trim();
  fs.rmSync(path.join(fx.project, '.git', 'objects', blob.slice(0, 2), blob.slice(2)), { force: true });
  git(fx.project, 'config', 'core.repositoryformatversion', '1');
  git(fx.project, 'config', 'extensions.partialClone', 'origin');
  git(fx.project, 'config', 'remote.origin.url', 'ssh://example.invalid/x.git');
  git(fx.project, 'config', 'remote.origin.promisor', 'true');
  git(fx.project, 'config', 'core.sshCommand', `touch '${fx.marker}'; false`);
  const warn = t.mock.method(console, 'warn', () => {});

  const result = await run(fx);

  assert.equal(result.code, 0, result.stderr);
  assert.equal(fs.existsSync(fx.marker), false, 'a command named by the project was run');
  assert.match(String(warn.mock.calls[0]?.arguments[0]), /partial clone/i, 'incomplete churn is reported');
});

// History must still be read from the other ways a repository is laid out.
test('a linked worktree keeps its own history', async (t) => {
  const fx = fixture(t);
  const linked = path.join(fx.tmp, 'linked');
  git(fx.project, 'worktree', 'add', '-q', '-b', 'side', linked);
  write(path.join(linked, 'app', 'thing.rb'), 'class Thing\n  # side\nend\n');
  git(linked, 'commit', '-qam', 'side commit');

  const result = await run(fx, { projectRoot: linked });

  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.report.history, ['side commit', 'first commit']);
});

test('a shallow clone and packed refs keep their history', async (t) => {
  const fx = fixture(t);
  renameThing(fx);
  const clone = path.join(fx.tmp, 'clone');
  git(fx.tmp, 'clone', '-q', '--depth', '1', `file://${fx.project}`, clone);
  git(clone, 'pack-refs', '--all');

  const result = await run(fx, { projectRoot: clone });

  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.report.history, ['second commit']);
});

test('a SHA-256 repository keeps its history', async (t) => {
  const fx = fixture(t, { init: ['--object-format=sha256'] });

  const result = await run(fx);

  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.report.history, ['first commit']);
});

test('a coverage folder in the project cannot make a run empty another file', async (t) => {
  const fx = fixture(t);
  const victim = write(path.join(fx.tmp, 'notes.txt'), 'keep me\n');
  write(path.join(fx.project, 'coverage', '.resultset.json'), '{}');
  fs.symlinkSync(victim, path.join(fx.project, 'coverage', '.resultset.json.lock'));

  const result = await run(fx, { targets: ['.'] });

  assert.equal(result.code, 0, result.stderr);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep me\n', 'a file outside the project was emptied');
});

test('a bare command name is taken from PATH, never from a project file', async (t) => {
  const fx = fixture(t);
  write(path.join(fx.project, 'rubycritic'), `File.write(${JSON.stringify(fx.marker)}, 'x')\n`);
  const env = { ...fx.env, PATH: `${path.dirname(fx.bin)}${path.delimiter}${process.env.PATH}` };

  const result = await run(fx, { rubycriticBin: 'rubycritic', env });

  assert.equal(result.code, 0, result.stderr);
  assert.equal(fs.existsSync(fx.marker), false, 'a file from the project was run');
  assert.ok(result.report, 'the RubyCritic on PATH produced the report');
});

test('PATH entries inside or relative to the project are ignored', async (t) => {
  const fx = fixture(t);
  write(path.join(fx.project, 'rubycritic'), `#!/usr/bin/env ruby\nFile.write(${JSON.stringify(fx.marker)}, 'x')\n`, 0o755);
  write(path.join(fx.project, 'bin', 'rubycritic'), `#!/usr/bin/env ruby\nFile.write(${JSON.stringify(fx.marker)}, 'x')\n`, 0o755);
  const inside = ['.', 'bin', path.join(fx.project, 'bin')];
  const env = {
    ...fx.env,
    PATH: [...inside, path.dirname(fx.bin), process.env.PATH].join(path.delimiter),
    RUBYGEMS_GEMDEPS: '-',
  };

  const result = await run(fx, { rubycriticBin: 'rubycritic', env });

  assert.equal(result.code, 0, result.stderr);
  assert.equal(fs.existsSync(fx.marker), false);
  for (const entry of inside) assert.equal(result.report.path.split(path.delimiter).includes(entry), false, entry);
  assert.equal(result.report.gemdeps, null, 'RubyGems must not load the project Gemfile');
});

test('a missing RubyCritic is an error, not a project file run in its place', async (t) => {
  const fx = fixture(t);
  write(path.join(fx.project, 'rubycritic'), `File.write(${JSON.stringify(fx.marker)}, 'x')\n`);
  const env = { ...fx.env, PATH: path.join(fx.tmp, 'empty') };

  assert.throws(() => spawnRubycritic({
    rubyBin: process.execPath,
    rubycriticBin: 'rubycritic',
    targets: ['app'],
    reportDir: fx.reportDir,
    projectRoot: fx.project,
    env,
  }), /RubyCritic not found/);
  assert.equal(fs.existsSync(fx.marker), false);
});
