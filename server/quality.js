function normalizePath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function sevFor(type) {
  const t = String(type || '').toLowerCase();
  if (/complex|cyclomatic|complexity/.test(t)) return 'high';
  if (/smell|envy|clump|duplicate/.test(t)) return 'medium';
  if (/variable|nil|instance/.test(t)) return 'low';
  return 'medium';
}

function shortHash(input) {
  let h1 = 5381;
  let h2 = 52711;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = ((h1 * 33) ^ c) >>> 0;
    h2 = ((h2 * 33) ^ c) >>> 0;
  }
  return (h1.toString(16) + h2.toString(16)).slice(0, 16);
}

function modulesOf(report) {
  return Array.isArray(report?.analysed_modules) ? report.analysed_modules : [];
}

function scoreOf(report) {
  const raw = report?.score;
  return typeof raw === 'number' ? raw : parseFloat(raw) || 0;
}

/** Line-independent smell identity shared by baselines and SARIF partial fingerprints. */
export function smellFingerprint(smell, fallbackPath = '') {
  const type = String(smell?.type || 'Smell');
  const file = normalizePath(smell?.locations?.[0]?.path || fallbackPath);
  const context = String(smell?.context || '');
  const message = String(smell?.message || '');
  return shortHash(`${type}|${file}|${context}|${message}`);
}

export const DEFAULT_THRESHOLDS = Object.freeze({
  minScore: 70,
  maxSmells: 500,
  maxComplexity: 50,
});

function readNumber(query, env, key, envKey, fallback) {
  const raw = query?.[key] ?? env?.[envKey];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function resolveThresholds(query = {}, env = process.env) {
  return {
    minScore: readNumber(query, env, 'minScore', 'QUALITY_GATE_MIN_SCORE', DEFAULT_THRESHOLDS.minScore),
    maxSmells: readNumber(query, env, 'maxSmells', 'QUALITY_GATE_MAX_SMELLS', DEFAULT_THRESHOLDS.maxSmells),
    maxComplexity: readNumber(query, env, 'maxComplexity', 'QUALITY_GATE_MAX_COMPLEXITY', DEFAULT_THRESHOLDS.maxComplexity),
  };
}

export function collectReportFindings(report) {
  const mods = modulesOf(report);
  const smellFingerprints = new Map();
  const complexityByFile = {};
  let totalSmells = 0;
  let maxComplexity = 0;
  for (const mod of mods) {
    const file = normalizePath(mod.path);
    const complexity = Number(mod.complexity) || 0;
    if (complexity > 0) complexityByFile[file] = Math.max(complexityByFile[file] ?? 0, complexity);
    if (complexity > maxComplexity) maxComplexity = complexity;
    for (const smell of mod.smells || []) {
      totalSmells += 1;
      const fp = smellFingerprint(smell, mod.path);
      if (!smellFingerprints.has(fp)) {
        const line = Number(smell.locations?.[0]?.line) || null;
        smellFingerprints.set(fp, {
          fingerprint: fp,
          type: smell.type || 'Smell',
          path: normalizePath(smell.locations?.[0]?.path || mod.path),
          line,
          context: smell.context || '',
          message: smell.message || '',
        });
      }
    }
  }
  return {
    mods,
    score: scoreOf(report),
    totalSmells,
    maxComplexity,
    smellFingerprints,
    complexityByFile,
  };
}

function absoluteGate(report, thresholds) {
  const mods = modulesOf(report);
  const score = scoreOf(report);
  let totalSmells = 0;
  let highestComplexity = 0;
  const complexFiles = [];
  for (const mod of mods) {
    totalSmells += (mod.smells || []).length;
    const complexity = Number(mod.complexity) || 0;
    if (complexity > highestComplexity) highestComplexity = complexity;
    if (complexity > thresholds.maxComplexity) {
      complexFiles.push({ path: normalizePath(mod.path), complexity, rating: mod.rating || null });
    }
  }
  complexFiles.sort((a, b) => b.complexity - a.complexity || a.path.localeCompare(b.path));

  const violations = [];
  if (score < thresholds.minScore) {
    violations.push({
      id: 'score',
      metric: 'score',
      actual: score,
      threshold: thresholds.minScore,
      severity: 'error',
      message: `Project score ${score} is below minimum ${thresholds.minScore}`,
    });
  }
  if (totalSmells > thresholds.maxSmells) {
    violations.push({
      id: 'smells',
      metric: 'totalSmells',
      actual: totalSmells,
      threshold: thresholds.maxSmells,
      severity: 'error',
      message: `Total smells ${totalSmells} exceeds maximum ${thresholds.maxSmells}`,
    });
  }
  if (complexFiles.length > 0) {
    violations.push({
      id: 'complexity',
      metric: 'maxComplexity',
      actual: highestComplexity,
      threshold: thresholds.maxComplexity,
      severity: 'error',
      message: `${complexFiles.length} file(s) exceed max complexity ${thresholds.maxComplexity} (highest: ${highestComplexity})`,
      files: complexFiles.slice(0, 10),
    });
  }

  return {
    pass: violations.length === 0,
    status: violations.length === 0 ? 'pass' : 'fail',
    score,
    thresholds,
    metrics: {
      files: mods.length,
      score,
      totalSmells,
      maxComplexity: highestComplexity,
      highComplexityFiles: complexFiles.length,
    },
    violations,
  };
}

/**
 * Absolute gate by default. When a baseline snapshot is provided, the gate
 * ratchets: pre-existing debt is accepted and only regressions fail.
 */
export function buildGate(report, thresholds = DEFAULT_THRESHOLDS, options = {}) {
  const absolute = absoluteGate(report, thresholds);
  const baseline = options?.baseline;
  if (!baseline || typeof baseline !== 'object') {
    return { ...absolute, baseline: { active: false } };
  }

  const state = collectReportFindings(report);
  const baseFingerprints = new Set(Array.isArray(baseline.smellFingerprints) ? baseline.smellFingerprints : []);
  const baseComplexity = baseline.complexityByFile && typeof baseline.complexityByFile === 'object'
    ? baseline.complexityByFile
    : {};
  const baseScore = Number(baseline.score) || 0;
  const baseMaxComplexity = Number(baseline.maxComplexity) || 0;

  const newSmells = [];
  for (const [fp, detail] of state.smellFingerprints) {
    if (!baseFingerprints.has(fp)) newSmells.push(detail);
  }
  let resolvedSmellCount = 0;
  for (const fp of baseFingerprints) {
    if (!state.smellFingerprints.has(fp)) resolvedSmellCount += 1;
  }

  const newComplexityFiles = [];
  for (const [file, complexity] of Object.entries(state.complexityByFile)) {
    if (complexity <= thresholds.maxComplexity) continue;
    const previous = Number(baseComplexity[file]) || 0;
    if (previous <= thresholds.maxComplexity && complexity > previous) {
      newComplexityFiles.push({ path: file, complexity, baselineComplexity: previous });
    }
  }
  newComplexityFiles.sort((a, b) => b.complexity - a.complexity || a.path.localeCompare(b.path));

  const violations = [];
  if (state.score < baseScore) {
    violations.push({
      id: 'score-regression',
      metric: 'score',
      actual: state.score,
      threshold: baseScore,
      severity: 'error',
      message: `Project score regressed from ${baseScore} to ${state.score}`,
    });
  }
  if (newSmells.length > 0) {
    violations.push({
      id: 'new-smells',
      metric: 'newSmells',
      actual: newSmells.length,
      threshold: 0,
      severity: 'error',
      message: `${newSmells.length} new smell(s) not present in the baseline`,
      findings: newSmells.slice(0, 10),
    });
  }
  if (state.maxComplexity > baseMaxComplexity) {
    violations.push({
      id: 'complexity-regression',
      metric: 'maxComplexity',
      actual: state.maxComplexity,
      threshold: baseMaxComplexity,
      severity: 'error',
      message: `Max complexity regressed from ${baseMaxComplexity} to ${state.maxComplexity}`,
    });
  }
  if (newComplexityFiles.length > 0) {
    violations.push({
      id: 'new-complexity-files',
      metric: 'newComplexityFiles',
      actual: newComplexityFiles.length,
      threshold: 0,
      severity: 'error',
      message: `${newComplexityFiles.length} file(s) newly exceed max complexity ${thresholds.maxComplexity}`,
      files: newComplexityFiles.slice(0, 10),
    });
  }

  return {
    pass: violations.length === 0,
    status: violations.length === 0 ? 'pass' : 'fail',
    score: state.score,
    thresholds,
    metrics: absolute.metrics,
    violations,
    baseline: {
      active: true,
      createdAt: baseline.createdAt || null,
      score: baseScore,
      totalSmells: Number(baseline.totalSmells) || 0,
      maxComplexity: baseMaxComplexity,
      newSmellCount: newSmells.length,
      resolvedSmellCount,
      newComplexityFileCount: newComplexityFiles.length,
    },
    absolute: {
      pass: absolute.pass,
      status: absolute.status,
      violations: absolute.violations,
    },
  };
}

function sarifLevel(type) {
  const sev = sevFor(type);
  if (sev === 'high') return 'error';
  if (sev === 'low') return 'note';
  return 'warning';
}

export function buildSarif(report, options = {}) {
  const mods = modulesOf(report);
  const ruleTypes = new Map();
  const results = [];
  const baselineSet = options.baselineFingerprints instanceof Set
    ? options.baselineFingerprints
    : Array.isArray(options.baselineFingerprints)
      ? new Set(options.baselineFingerprints)
      : null;

  for (const mod of mods) {
    for (const smell of mod.smells || []) {
      const type = smell.type || 'Smell';
      const fp = smellFingerprint(smell, mod.path);
      const baselined = Boolean(baselineSet && baselineSet.has(fp));
      if (options.excludeBaseline && baselined) continue;
      if (!ruleTypes.has(type)) {
        ruleTypes.set(type, {
          id: type,
          name: type,
          shortDescription: { text: type },
          fullDescription: { text: `${type} reported by RubyCritic` },
          defaultConfiguration: { level: sarifLevel(type) },
        });
      }
      const loc = (smell.locations && smell.locations[0]) || {};
      const line = Number(loc.line) > 0 ? Number(loc.line) : 1;
      const uri = normalizePath(loc.path || mod.path);
      const context = String(smell.context || '');
      const message = String(smell.message || `${type} in ${uri}`);
      const properties = {
        context,
        cost: smell.cost ?? null,
        score: smell.score ?? null,
        rating: mod.rating || null,
      };
      if (baselineSet) properties.baselined = baselined;
      results.push({
        ruleId: type,
        ruleIndex: 0,
        level: sarifLevel(type),
        message: { text: message },
        locations: [
          {
            physicalLocation: {
              artifactLocation: { uri, uriBaseId: '%SRCROOT%' },
              region: { startLine: line },
            },
          },
        ],
        partialFingerprints: {
          primaryLocationLineHash: fp,
        },
        properties,
      });
    }
  }

  const rules = [...ruleTypes.values()].sort((a, b) => a.id.localeCompare(b.id));
  const ruleIndex = new Map(rules.map((rule, index) => [rule.id, index]));
  for (const result of results) result.ruleIndex = ruleIndex.get(result.ruleId) ?? 0;

  return {
    $schema: 'https://raw.githubusercontent.com/oasis-tcs/sarif-spec/master/Schemata/sarif-schema-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'rubycritic-live',
            version: options.toolVersion || '0.1.0',
            informationUri: 'https://github.com/shubhamtaywade82/rubycritic-live',
            rules,
          },
        },
        automationDetails: { id: 'rubycritic-live' },
        columnKind: 'utf16CodeUnits',
        properties: {
          score: scoreOf(report),
          files: mods.length,
          rubycriticVersion: report?.metadata?.rubycritic?.version || null,
          baselineActive: Boolean(baselineSet),
        },
        results,
      },
    ],
  };
}
