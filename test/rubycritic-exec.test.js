// The analyzed project is untrusted input: nothing in it may decide what runs.
// Needs `ruby` on PATH. Uses a stand-in RubyCritic that mirrors how 5.0.0 reads ./.rubycritic.yml.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnRubycritic } from '../server/rubycritic-exec.js';

const CONFIG_READER = `
require 'yaml'
module RubyCritic
  module Cli
    class Options
      class File
        def initialize(filename = './.rubycritic.yml')
          @filename = filename
          @options = {}
        end

        def parse
          @options = YAML.load_file(@filename) if ::File.file?(@filename)
        end

        def branch
          @options['branch']
        end
      end
    end
  end
end
`;

const FAKE_BIN = `#!/usr/bin/env ruby
require 'json'
require 'fileutils'
require 'rubycritic/cli/options/file'
config = RubyCritic::Cli::Options::File.new
config.respond_to?(:parse) ? config.parse : config.load_file
# RubyCritic 5.0.0 interpolates this value into a shell command.
system("echo checkout #{config.branch}") if config.branch
out = ARGV[ARGV.index('--path') + 1]
FileUtils.mkdir_p(out)
File.write(File.join(out, 'report.json'), JSON.dump(argv: ARGV, path: ENV['PATH'], gemdeps: ENV['RUBYGEMS_GEMDEPS'], cwd: Dir.pwd))
`;

function write(file, content, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  if (mode) fs.chmodSync(file, mode);
  return file;
}

function fixture(t, { reader = CONFIG_READER } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rc-exec-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const project = path.join(tmp, 'project');
  fs.mkdirSync(path.join(project, 'app'), { recursive: true });
  const lib = path.join(tmp, 'lib');
  write(path.join(lib, 'rubycritic', 'cli', 'options', 'file.rb'), reader);
  const bin = write(path.join(tmp, 'gem', 'bin', 'rubycritic'), FAKE_BIN, 0o755);
  const marker = path.join(project, 'PWNED');
  const env = { ...process.env, RUBYOPT: `-I${lib}` };
  return { tmp, project, bin, marker, env, reportDir: path.join(tmp, 'out') };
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
  assert.equal(result.report.cwd, fx.project, 'paths and .reek.yml still resolve from the project');
});

test('a RubyCritic that the guard cannot patch is not run', async (t) => {
  const fx = fixture(t, { reader: CONFIG_READER.replace('def parse', 'def load_file') });

  const result = await run(fx);

  assert.notEqual(result.code, 0);
  assert.equal(result.report, null);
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
