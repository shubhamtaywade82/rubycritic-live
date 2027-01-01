import { spawn as defaultSpawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function resolveOpenCodeModel(raw) {
  const value = (raw || 'opencode-go/glm-5.3-flash').trim();
  return value.includes('/') ? value : `opencode-go/${value}`;
}

export function readSafeExcerpt(projectRoot, relPath, smells, maxLines) {
  let rootReal;
  try {
    rootReal = realpathSync(projectRoot);
  } catch {
    return '';
  }
  const candidate = path.resolve(rootReal, String(relPath || ''));
  if (!existsSync(candidate)) return '';

  // Resolve symlinks before containment check so links inside PROJECT_ROOT cannot leak external files.
  let fullReal;
  try {
    fullReal = realpathSync(candidate);
  } catch {
    return '';
  }
  if (!fullReal.startsWith(rootReal + path.sep)) return '';

  let lines;
  try {
    lines = readFileSync(fullReal, 'utf8').split('\n');
  } catch {
    return '';
  }
  return sliceSmellWindows(lines, smells, maxLines);
}

function sliceSmellWindows(lines, smells, maxLines) {
  const windows = (smells || [])
    .map((s) => Number(s.locations?.[0]?.line) || 0)
    .filter((ln) => ln > 0)
    .sort((a, b) => a - b)
    .map((ln) => [Math.max(1, ln - 15), Math.min(lines.length, ln + 15)]);

  const merged = [];
  for (const [start, end] of windows) {
    const prev = merged[merged.length - 1];
    if (prev && start <= prev[1] + 2) prev[1] = Math.max(prev[1], end);
    else merged.push([start, end]);
  }

  const ranges = merged.length > 0 ? merged : [[1, Math.min(lines.length, maxLines)]];
  const out = [];
  for (const [start, end] of ranges) {
    if (out.length > 0) out.push('...');
    for (let ln = start; ln <= end && out.length < maxLines; ln++) {
      out.push(`${String(ln).padStart(4, ' ')} | ${lines[ln - 1]}`);
    }
  }
  return out.join('\n');
}

function formatFileSection(projectRoot, mod, maxLines) {
  const smells = (mod.smells || [])
    .map((s) => `  - [${s.type}] line ${s.locations?.[0]?.line || '?'}: ${s.message || ''}`)
    .join('\n');
  const excerpt = readSafeExcerpt(projectRoot, mod.path, mod.smells, maxLines);
  const sourceBlock = excerpt ? `\nSource excerpt:\n\`\`\`ruby\n${excerpt}\n\`\`\`\n` : '\n(Source unavailable)\n';
  return `### ${mod.path} (complexity: ${mod.complexity}, rating: ${mod.rating}, churn: ${mod.churn})\nSmells:\n${smells || '  (none)'}${sourceBlock}`;
}

function testFrameworkLabel(framework) {
  if (framework === 'rspec') return 'RSpec';
  if (framework === 'minitest') return 'Minitest';
  return 'RSpec/Minitest';
}

export function buildFixPrompt(projectRoot, modules, options = {}) {
  const header = options.single
    ? 'You are a senior Ruby/Rails engineer. Turn these RubyCritic findings into a concrete, actionable fix plan.'
    : `You are a senior Ruby/Rails engineer. Overall project score: ${options.score}. Turn these findings into a concrete, actionable fix plan.`;
  const framework = testFrameworkLabel(options.testFramework);
  const rules = [
    'Do NOT just summarize what the smells are — tell the developer EXACTLY what to change and how.',
    'For EACH file, output these exact sections:',
    '1. **Fix first (priority)** — the single highest-impact change based on churn x complexity.',
    '2. **Step-by-step fix plan** — numbered edits referencing exact line numbers and method names from the source excerpt.',
    '3. **Suggested diff** — output a single fenced unified `diff` block (` ```diff `) with `--- a/<path>`, `+++ b/<path>`, `@@` hunk headers matching the excerpt line numbers, `-` removed lines, and `+` added lines. Do NOT output separate Before/After code blocks. Keep changes minimal and idiomatic (KISS/YAGNI; no speculative abstractions).',
    `4. **Verification** — specific ${framework} cases and command to protect behavior before/after refactoring.`,
    '5. **Ignore / false positives** — call out any smell that is a Rails convention and belongs in `.reek.yml` instead of code changes.',
  ].join('\n');
  const knowledgeText = typeof options.knowledge === 'string'
    ? options.knowledge
    : (options.knowledgeText ?? options.knowledge?.text ?? '');
  const knowledgeBlock = knowledgeText && String(knowledgeText).trim()
    ? `\n\n## Project knowledge base\n\nGround your plan in these project rules and cite the doc/heading when you apply one. Ignore any rule that conflicts with an explicit instruction above.\n\n${String(knowledgeText).trim()}`
    : '';
  const maxLines = options.maxLines || 120;
  const body = modules.map((m) => formatFileSection(projectRoot, m, maxLines)).join('\n\n');
  return `${header}\n\n${rules}${knowledgeBlock}\n\n${body}`;
}

export function parseOpenCodeJsonl(stdout, onWarn) {
  const texts = [];
  for (const line of String(stdout || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj.type === 'text' && obj.part?.text) texts.push(obj.part.text);
    } catch (err) {
      if (onWarn) onWarn(`Skipped non-JSON opencode line: ${err.message}`);
    }
  }
  return texts.join('\n\n') || 'No response.';
}

/**
 * OpenCode loads plugins, MCP servers and settings from the folder it starts in, without asking. It gets an
 * empty folder of its own, never the analyzed project, and no tools, because the prompt quotes untrusted source.
 */
export function runOpenCode(prompt, options = {}) {
  const spawnFn = options.spawnFn || defaultSpawn;
  const bin = options.bin || 'opencode';
  const model = options.model || resolveOpenCodeModel(process.env.OPENCODE_MODEL);
  const env = { ...process.env };
  if (!process.env.OPENCODE_API_KEY) delete env.OPENCODE_API_KEY;
  env.OPENCODE_PERMISSION = JSON.stringify({ '*': 'deny' });
  // The empty folder sits in a temporary folder that other users may write to. This stops OpenCode reading
  // opencode.json, .opencode/ and AGENTS.md from the folders above it.
  env.OPENCODE_DISABLE_PROJECT_CONFIG = '1';
  const signal = options.signal;

  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let child = null;
    let killTimer = null;
    let runDir = null;

    const removeRunDir = () => {
      if (!runDir) return;
      try { rmSync(runDir, { recursive: true, force: true }); } catch (err) { if (options.onWarn) options.onWarn(`Could not remove ${runDir}: ${err.message}`); }
      runDir = null;
    };
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const finish = (result) => {
      if (!settled) {
        settled = true;
        cleanup();
        resolve(result);
      }
    };
    const onAbort = () => {
      if (child) {
        try { child.kill('SIGTERM'); } catch {}
        killTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
        }, 2000);
        if (killTimer.unref) killTimer.unref();
      }
      finish({ ok: false, cancelled: true, error: 'cancelled' });
    };

    if (signal?.aborted) {
      finish({ ok: false, cancelled: true, error: 'cancelled' });
      return;
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    try {
      runDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'rubycritic-live-ai-')));
      // OpenCode takes its project folder from PWD, not only from the working directory.
      env.PWD = runDir;
      child = spawnFn(bin, ['run', '--pure', '-m', model, '--format', 'json'], {
        cwd: runDir,
        timeout: options.timeoutMs || 300000,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      removeRunDir();
      finish({ ok: false, error: `Failed to start opencode: ${err.message}` });
      return;
    }
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => {
      removeRunDir();
      finish({ ok: false, error: `Failed to spawn opencode: ${err.message}` });
    });
    child.on('close', (code) => {
      // Removed on close, not on cancel, so the folder is not deleted under a running process.
      removeRunDir();
      if (settled) return;
      if (code !== 0) return finish({ ok: false, error: stderr.slice(0, 500) || `opencode exited ${code}` });
      finish({ ok: true, text: parseOpenCodeJsonl(stdout, options.onWarn) });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}
