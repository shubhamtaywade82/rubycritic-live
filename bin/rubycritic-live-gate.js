#!/usr/bin/env node
// CI quality gate. Runs RubyCritic once, then either records an identity baseline or fails when a smell is new.
// Exit codes: 0 pass, 1 regression (new smells), 2 error. An error never counts as a pass.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildGate, isCounts, resolveThresholds } from '../server/quality.js';
import { baselineSummary, buildBaseline, readBaseline, writeBaseline } from '../server/baseline.js';
import { runRubycriticReport } from '../server/rubycritic-report.js';

export const EXIT = Object.freeze({ PASS: 0, REGRESSION: 1, ERROR: 2 });

const USAGE = `Usage:
  rubycritic-live-gate baseline --project <dir> --baseline <file> [--targets app,lib] [--rubycritic <bin>]
  rubycritic-live-gate check    --project <dir> --baseline <file> [--targets app,lib] [--rubycritic <bin>]

Exit codes: 0 pass, 1 new smells, 2 error (usage, missing or stale baseline, RubyCritic failure).
`;

const FLAGS = Object.freeze({
  '--project': 'project',
  '--baseline': 'baseline',
  '--targets': 'targets',
  '--rubycritic': 'rubycritic',
});

class UsageError extends Error {}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (command !== 'baseline' && command !== 'check') throw new UsageError(`unknown command: ${command ?? '(none)'}`);
  const opts = { command, project: null, baseline: null, targets: [], rubycritic: 'rubycritic' };
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    const key = FLAGS[flag];
    if (!key) throw new UsageError(`unknown argument: ${flag}`);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${flag} needs a value`);
    if (key === 'targets') opts.targets = value.split(',').map((dir) => dir.trim()).filter(Boolean);
    else opts[key] = value;
    i += 1;
  }
  if (!opts.project) throw new UsageError('--project is required');
  if (!opts.baseline) throw new UsageError('--baseline is required');
  return opts;
}

function baselineProblem(baseline, version) {
  if (!baseline) return 'no baseline at the given path; create one with the baseline command';
  if (!isCounts(baseline.identityCounts)) {
    return 'baseline has no identity counts (saved before identity matching); re-create it with the baseline command';
  }
  if (baseline.rubycriticVersion !== version) {
    return `RubyCritic version changed (baseline ${baseline.rubycriticVersion ?? 'unknown'}, now ${version ?? 'unknown'}); `
      + 'smell messages can change between versions, so re-create the baseline with the pinned version';
  }
  return null;
}

function runBaseline(opts, report, version, io) {
  const baseline = { ...buildBaseline(report, { createdAt: new Date().toISOString() }), rubycriticVersion: version };
  writeBaseline(opts.baseline, baseline);
  io.out(`${JSON.stringify({ ok: true, path: opts.baseline, baseline: baselineSummary(baseline) }, null, 2)}\n`);
  return EXIT.PASS;
}

function runCheck(opts, report, version, io) {
  const baseline = readBaseline(opts.baseline);
  const problem = baselineProblem(baseline, version);
  if (problem) {
    io.err(`error: ${problem}\n`);
    return EXIT.ERROR;
  }
  const gate = buildGate(report, resolveThresholds({}, process.env), { baseline });
  const summary = {
    pass: gate.pass,
    status: gate.status,
    rubycriticVersion: version,
    baseline: gate.baseline,
    violations: gate.violations.map(({ id, metric, actual, threshold, message }) => ({ id, metric, actual, threshold, message })),
    newSmells: gate.violations.find((violation) => violation.id === 'new-smells')?.findings ?? [],
  };
  io.out(`${JSON.stringify(summary, null, 2)}\n`);
  return gate.pass ? EXIT.PASS : EXIT.REGRESSION;
}

export async function main(argv, io = defaultIo()) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    io.err(`error: ${error.message}\n\n${USAGE}`);
    return EXIT.ERROR;
  }
  opts.project = path.resolve(opts.project);
  opts.baseline = path.resolve(opts.baseline);
  try {
    const report = await runRubycriticReport({ projectRoot: opts.project, targets: opts.targets, rubycritic: opts.rubycritic });
    const version = report?.metadata?.rubycritic?.version ?? null;
    return opts.command === 'baseline' ? runBaseline(opts, report, version, io) : runCheck(opts, report, version, io);
  } catch (error) {
    io.err(`error: ${error.message}\n`);
    return EXIT.ERROR;
  }
}

function defaultIo() {
  return {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  };
}

const isEntrypoint = process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
