import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  buildFixPrompt,
  parseOpenCodeJsonl,
  readSafeExcerpt,
  resolveOpenCodeModel,
  runOpenCode,
} from '../server/ai-review.js';

test('resolveOpenCodeModel prefixes bare model names and preserves explicit providers', () => {
  assert.equal(resolveOpenCodeModel(''), 'opencode-go/glm-5.3-flash');
  assert.equal(resolveOpenCodeModel('glm-5.3-flash'), 'opencode-go/glm-5.3-flash');
  assert.equal(resolveOpenCodeModel('anthropic/claude-sonnet'), 'anthropic/claude-sonnet');
});

test('readSafeExcerpt extracts merged smell windows and blocks traversal and symlink escapes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-ai-root-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-ai-out-'));
  try {
    const appDir = path.join(root, 'app');
    fs.mkdirSync(appDir, { recursive: true });
    const target = path.join(appDir, 'sample.rb');
    fs.writeFileSync(target, Array.from({ length: 40 }, (_, i) => `line_${i + 1}`).join('\n'));
    const secret = path.join(outside, 'secret.txt');
    fs.writeFileSync(secret, 'TOP_SECRET');
    fs.symlinkSync(secret, path.join(appDir, 'escape.rb'));

    const excerpt = readSafeExcerpt(root, 'app/sample.rb', [
      { locations: [{ line: 5 }] },
      { locations: [{ line: 10 }] },
    ], 50);
    assert.match(excerpt, /   1 \| line_1/);
    assert.match(excerpt, /  25 \| line_25/);

    assert.equal(readSafeExcerpt(root, '../outside/secret.txt', [], 20), '');
    assert.equal(readSafeExcerpt(root, 'app/escape.rb', [], 20), '');
    assert.equal(readSafeExcerpt(root, 'app/missing.rb', [], 20), '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('buildFixPrompt requests unified diff blocks with source excerpt', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-ai-prompt-'));
  try {
    const file = path.join(root, 'app.rb');
    fs.writeFileSync(file, 'def foo\n  1 + 1\nend\n');
    const prompt = buildFixPrompt(root, [{
      path: 'app.rb', complexity: 12, rating: 'C', churn: 4,
      smells: [{ type: 'HighComplexity', message: 'too complex', locations: [{ line: 1 }] }],
    }], { score: 65, single: true });

    assert.match(prompt, /```diff/);
    assert.match(prompt, /--- a\/<path>/);
    assert.match(prompt, /def foo/);
    assert.match(prompt, /Do NOT output separate Before\/After/);
    assert.match(prompt, /specific RSpec\/Minitest cases/);
    assert.doesNotMatch(prompt, /Project knowledge base/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildFixPrompt injects knowledge grounding and framework-specific verification', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-ai-grounding-'));
  try {
    const file = path.join(root, 'app.rb');
    fs.writeFileSync(file, 'def foo\n  1 + 1\nend\n');
    const knowledgeText = '### ruby-rails-handbook.md — Complexity\nExtract method when flog is high.';
    const prompt = buildFixPrompt(root, [{
      path: 'app.rb', complexity: 12, rating: 'C', churn: 4,
      smells: [{ type: 'HighComplexity', message: 'too complex', locations: [{ line: 1 }] }],
    }], { score: 65, single: true, knowledgeText, testFramework: 'rspec' });

    assert.match(prompt, /## Project knowledge base/);
    assert.match(prompt, /ruby-rails-handbook\.md — Complexity/);
    assert.match(prompt, /Extract method when flog is high/);
    assert.match(prompt, /specific RSpec cases/);
    assert.doesNotMatch(prompt, /RSpec\/Minitest cases/);
    assert.ok(prompt.indexOf('Project knowledge base') < prompt.indexOf('### app.rb'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('parseOpenCodeJsonl extracts text parts and reports malformed lines', () => {
  const warnings = [];
  const stdout = [
    'not-json',
    JSON.stringify({ type: 'status', text: 'ignore' }),
    JSON.stringify({ type: 'text', part: { text: 'first' } }),
    JSON.stringify({ type: 'text', part: { text: 'second' } }),
  ].join('\n');

  const out = parseOpenCodeJsonl(stdout, (w) => warnings.push(w));
  assert.equal(out, 'first\n\nsecond');
  assert.equal(warnings.length, 1);
  assert.equal(parseOpenCodeJsonl(''), 'No response.');
});

test('runOpenCode pipes prompt via stdin instead of CLI arguments', async () => {
  let capturedArgs;
  let capturedStdin = '';
  const fakeSpawn = (bin, args) => {
    capturedArgs = { bin, args };
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.stdin.on('data', (chunk) => { capturedStdin += chunk.toString(); });
    child.stdin.on('end', () => {
      child.stdout.end(JSON.stringify({ type: 'text', part: { text: 'ok-diff' } }) + '\n');
      child.emit('close', 0);
    });
    return child;
  };

  const res = await runOpenCode('PROMPT_BODY', { spawnFn: fakeSpawn, bin: 'opencode', model: 'm/1' });
  assert.deepEqual(res, { ok: true, text: 'ok-diff' });
  assert.equal(capturedStdin, 'PROMPT_BODY');
  assert.equal(capturedArgs.args.includes('PROMPT_BODY'), false);
});

test('runOpenCode returns clean error on spawn failure', async () => {
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    process.nextTick(() => child.emit('error', new Error('ENOENT')));
    return child;
  };

  const res = await runOpenCode('hi', { spawnFn: fakeSpawn });
  assert.equal(res.ok, false);
  assert.match(res.error, /ENOENT/);
});

test('runOpenCode aborts the child process and returns cancelled', async () => {
  let killedWith = null;
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = (sig) => { killedWith = sig; process.nextTick(() => child.emit('close', null)); return true; };
    return child;
  };

  const controller = new AbortController();
  const pending = runOpenCode('PROMPT', { spawnFn: fakeSpawn, signal: controller.signal });
  controller.abort();
  const res = await pending;
  assert.deepEqual(res, { ok: false, cancelled: true, error: 'cancelled' });
  assert.equal(killedWith, 'SIGTERM');

  const already = await runOpenCode('PROMPT', { spawnFn: fakeSpawn, signal: controller.signal });
  assert.equal(already.cancelled, true);
});

// OpenCode loads plugins and config from the folder it starts in, so it must never start in the analyzed project.
test('runOpenCode never starts OpenCode inside the project, and gives it no tools', async (t) => {
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rc-ai-project-')));
  const inheritedPwd = process.env.PWD;
  process.env.PWD = project;
  t.after(() => {
    if (inheritedPwd === undefined) delete process.env.PWD;
    else process.env.PWD = inheritedPwd;
    fs.rmSync(project, { recursive: true, force: true });
  });

  let captured;
  let existedAtSpawn = false;
  const fakeSpawn = (bin, args, options) => {
    captured = { args, options };
    existedAtSpawn = fs.existsSync(options.cwd) && fs.readdirSync(options.cwd).length === 0;
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    process.nextTick(() => child.emit('close', 0));
    return child;
  };

  await runOpenCode('PROMPT', { spawnFn: fakeSpawn, cwd: project });

  const { args, options } = captured;
  assert.notEqual(options.cwd, project);
  assert.equal(path.relative(project, options.cwd).startsWith('..'), true, 'the run folder is outside the project');
  assert.equal(existedAtSpawn, true, 'the run folder exists and is empty');
  // OpenCode takes its project folder from PWD, so the inherited value matters as much as cwd.
  assert.equal(options.env.PWD, options.cwd);
  assert.ok(args.includes('--pure'), 'external plugins are off');
  assert.deepEqual(JSON.parse(options.env.OPENCODE_PERMISSION), { '*': 'deny' });
  // Without this, OpenCode reads opencode.json and AGENTS.md from the folders above the run folder.
  assert.equal(options.env.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
  assert.equal(fs.existsSync(options.cwd), false, 'the run folder is removed afterwards');
});
