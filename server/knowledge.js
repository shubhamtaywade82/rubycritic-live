import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const MARKDOWN_EXT = /\.(md|markdown|mdx|txt)$/i;
const IGNORED_DIRS = new Set(['.git', 'node_modules', 'tmp', 'vendor', 'dist']);
const MAX_DIR_DEPTH = 4;

export const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
export const DEFAULT_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
export const DEFAULT_GROUNDING_MAX_CHARS = 6000;

/** Split a comma-separated doc list (also accepts an array of paths). */
export function parseDocList(value) {
  if (Array.isArray(value)) return value.flatMap(parseDocList);
  return String(value ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

export function resolveKnowledgeFiles(projectRoot, paths = []) {
  const files = [];
  const warnings = [];
  const seen = new Set();

  const addFile = (abs) => {
    const resolved = path.resolve(abs);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    files.push(resolved);
  };

  const visitDir = (dir, depth = 0) => {
    if (depth > MAX_DIR_DEPTH) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      warnings.push(`knowledge directory unreadable: ${dir}: ${err.message}`);
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) visitDir(abs, depth + 1);
      } else if (entry.isFile() && MARKDOWN_EXT.test(entry.name)) {
        addFile(abs);
      }
    }
  };

  for (const raw of parseDocList(paths)) {
    const abs = path.isAbsolute(raw) ? raw : path.resolve(projectRoot, raw);
    if (!existsSync(abs)) {
      warnings.push(`knowledge doc not found: ${raw}`);
      continue;
    }
    let info;
    try {
      info = statSync(abs);
    } catch (err) {
      warnings.push(`knowledge path unreadable: ${raw}: ${err.message}`);
      continue;
    }
    if (info.isDirectory()) {
      visitDir(abs);
    } else if (info.isFile() && MARKDOWN_EXT.test(abs)) {
      addFile(abs);
    } else {
      warnings.push(`knowledge path is not a markdown/text file or directory: ${raw}`);
    }
  }
  return { files, warnings };
}

/** Load markdown/text docs from files or directories, bounded by per-file and total size. */
export function loadKnowledgeDocs({
  projectRoot,
  paths = [],
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
} = {}) {
  const { files, warnings } = resolveKnowledgeFiles(projectRoot, paths);
  const docs = [];
  let total = 0;
  for (const file of files) {
    let info;
    try {
      info = statSync(file);
    } catch (err) {
      warnings.push(`knowledge doc unreadable: ${file}: ${err.message}`);
      continue;
    }
    if (info.size > maxFileBytes) {
      warnings.push(`knowledge doc skipped (larger than ${maxFileBytes} bytes): ${path.basename(file)}`);
      continue;
    }
    if (total + info.size > maxTotalBytes) {
      warnings.push(`knowledge doc skipped (total size budget exceeded): ${path.basename(file)}`);
      continue;
    }
    try {
      const text = readFileSync(file, 'utf8');
      total += text.length;
      docs.push({ name: path.basename(file), path: file, text });
    } catch (err) {
      warnings.push(`knowledge doc unreadable: ${file}: ${err.message}`);
    }
  }
  return { docs, warnings };
}

/** Split markdown into heading-delimited sections, ignoring headings inside fenced code blocks. */
export function splitMarkdownSections(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const sections = [];
  let current = { heading: '', lines: [] };
  let inFence = false;

  const push = () => {
    if (!current.heading && !current.lines.some((line) => line.trim())) return;
    sections.push({
      heading: current.heading || 'Introduction',
      body: current.lines.join('\n').trim(),
    });
  };

  for (const line of lines) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    const match = !inFence && line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (match) {
      push();
      current = { heading: match[2].trim(), lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  push();
  return sections;
}

const SMELL_KEYWORDS = {
  highcomplexity: ['complexity', 'method length', 'small method', 'extract method', 'flog'],
  toomanystatements: ['method length', 'statements', 'small method', 'extract method'],
  featureenvy: ['feature envy', 'move method', 'encapsulation', 'tell don\'t ask'],
  dataclump: ['data clump', 'parameter object', 'value object', 'introduce parameter object'],
  longparameterlist: ['parameter', 'argument', 'parameter object', 'keyword arguments'],
  nestedconditionals: ['nested', 'guard clause', 'conditional', 'complexity'],
  repeatedconditional: ['conditional', 'polymorphism', 'strategy', 'replace conditional'],
  simulatedpolymorphism: ['polymorphism', 'conditional', 'strategy'],
  controlparameter: ['control parameter', 'flag argument', 'polymorphism', 'boolean'],
  booleanparameter: ['boolean parameter', 'flag argument', 'polymorphism'],
  duplicatecode: ['duplication', 'duplicate', 'extract method', 'dry'],
  duplicatemethodcall: ['duplicate call', 'memoize', 'local variable', 'query'],
  utilityfunction: ['utility function', 'module', 'namespace', 'move method'],
  instancevariableassumption: ['instance variable', 'encapsulation', 'initialize', 'nil'],
  irresponsiblemodule: ['documentation', 'naming', 'module'],
  uncommunicativemethodname: ['naming', 'name', 'descriptive'],
  uncommunicativemodulename: ['naming', 'name', 'descriptive'],
  uncommunicativeparametername: ['naming', 'name', 'descriptive'],
  uncommunicativevariablename: ['naming', 'name', 'descriptive'],
  nilcheck: ['nil', 'null object', 'safe navigation'],
  primadonnamethod: ['public method', 'private', 'encapsulation', 'interface'],
  manualdispatch: ['dispatch', 'polymorphism', 'case', 'strategy'],
  missingafemethod: ['public method', 'private', 'safe method'],
  moduleinitialize: ['module', 'initialize', 'setup'],
  attribute: ['attribute', 'accessor', 'encapsulation'],
  classvariable: ['class variable', 'state', 'global'],
  toomanyconstants: ['constants', 'class size', 'cohesion', 'extract class'],
  toomanyinstancevariables: ['instance variable', 'class size', 'cohesion', 'extract class'],
  toomanymethods: ['class size', 'cohesion', 'extract class', 'single responsibility'],
  unusedparameters: ['unused', 'remove', 'parameter'],
  unusedprivatemethod: ['unused', 'dead code', 'remove'],
  longyieldlist: ['yield', 'block', 'parameter'],
};

const GENERAL_KEYWORDS = [
  'complexity',
  'small method',
  'refactor',
  'rails',
  'convention',
  'reek',
  'single responsibility',
  'test',
  'rspec',
  'minitest',
  'verification',
];

function keywordsForModules(modules, extraKeywords = []) {
  const keywords = new Set(extraKeywords);
  for (const mod of modules || []) {
    for (const smell of mod?.smells || []) {
      const type = String(smell?.type || '').toLowerCase().replace(/[^a-z]/g, '');
      const mapped = SMELL_KEYWORDS[type];
      if (mapped) mapped.forEach((keyword) => keywords.add(keyword));
      if (smell?.message) {
        for (const word of String(smell.message).toLowerCase().match(/[a-z]{4,}/g) || []) keywords.add(word);
      }
    }
  }
  for (const keyword of GENERAL_KEYWORDS) keywords.add(keyword);
  return [...keywords];
}

function scoreSection(section, keywords) {
  const heading = section.heading.toLowerCase();
  const body = section.body.toLowerCase();
  let score = 0;
  for (const keyword of keywords) {
    const needle = keyword.toLowerCase();
    if (needle.length < 3) continue;
    if (heading.includes(needle)) score += 6;
    let index = 0;
    let hits = 0;
    while (hits < 3 && (index = body.indexOf(needle, index)) !== -1) {
      hits += 1;
      index += needle.length;
    }
    score += hits;
  }
  return score;
}

/**
 * Pick relevant markdown sections from the loaded docs for the given RubyCritic modules.
 * Returns prompt-ready grounding text plus the selected source/heading pairs.
 */
export function selectKnowledgeExcerpts(docs, modules = [], options = {}) {
  const maxChars = options.maxChars ?? DEFAULT_GROUNDING_MAX_CHARS;
  const perSectionChars = options.perSectionChars ?? 1400;
  const maxSectionsPerDoc = options.maxSectionsPerDoc ?? 3;
  const keywords = keywordsForModules(modules, options.keywords || []);
  const picks = [];

  for (const doc of docs || []) {
    const sections = splitMarkdownSections(doc.text)
      .map((section, index) => ({ ...section, index, score: scoreSection(section, keywords) }))
      .filter((section) => section.body.trim().length > 0)
      .filter((section) => !/^(contents|table of contents|toc|index)$/i.test(section.heading.trim()));
    const scored = sections
      .filter((section) => section.score > 0)
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, maxSectionsPerDoc);
    const chosen = scored.length > 0 ? scored : sections.slice(0, 1);
    for (const section of chosen) {
      picks.push({ doc: doc.name, heading: section.heading, body: section.body, score: section.score });
    }
  }

  picks.sort((a, b) => b.score - a.score);
  const parts = [];
  const sources = [];
  let used = 0;
  for (const pick of picks) {
    if (used >= maxChars) break;
    const limit = Math.min(perSectionChars, maxChars - used);
    if (limit < 120) break;
    const body = pick.body.length > limit ? `${pick.body.slice(0, limit).trimEnd()}\n...` : pick.body;
    const block = `### ${pick.doc} — ${pick.heading}\n${body}`;
    parts.push(block);
    sources.push({ doc: pick.doc, heading: pick.heading });
    used += block.length + 2;
  }

  return {
    text: parts.join('\n\n'),
    sources,
  };
}

/**
 * Infer whether the project tests with RSpec or Minitest from directory layout and Gemfile.
 * Directory layout wins when both gems are declared, which is common in Rails apps.
 */
export function detectTestFramework(projectRoot) {
  const hasDir = (name) => {
    try {
      return statSync(path.join(projectRoot, name)).isDirectory();
    } catch {
      return false;
    }
  };
  let gemfile = '';
  try {
    gemfile = readFileSync(path.join(projectRoot, 'Gemfile'), 'utf8');
  } catch {
    gemfile = '';
  }
  const hasRspecGem = /\brspec(?:-rails)?\b/i.test(gemfile);
  const hasMinitestGem = /\bminitest\b/i.test(gemfile);
  const hasSpec = hasDir('spec');
  const hasTest = hasDir('test');

  const rspec = hasSpec || hasRspecGem;
  const minitest = hasTest || hasMinitestGem;
  if (rspec && !minitest) return 'rspec';
  if (minitest && !rspec) return 'minitest';
  if (hasSpec && !hasTest) return 'rspec';
  if (hasTest && !hasSpec) return 'minitest';
  if (hasRspecGem && !hasMinitestGem) return 'rspec';
  if (hasMinitestGem && !hasRspecGem) return 'minitest';
  return 'unknown';
}

/** Classify a knowledge doc as an RSpec guide, a Minitest guide, or generic. */
export function classifyDocFramework(doc) {
  const name = `${doc?.name || ''} ${doc?.path || ''}`.toLowerCase();
  const hasRspec = /rspec/.test(name);
  const hasMinitest = /minitest/.test(name);
  if (hasRspec && !hasMinitest) return 'rspec';
  if (hasMinitest && !hasRspec) return 'minitest';
  return 'generic';
}

/**
 * Drop test-framework guides that do not match the project when a framework is known.
 * Generic docs (handbook, design patterns, architecture) are always kept.
 */
export function filterDocsByFramework(docs, framework) {
  if (framework !== 'rspec' && framework !== 'minitest') return docs;
  return docs.filter((doc) => {
    const kind = classifyDocFramework(doc);
    return kind === 'generic' || kind === framework;
  });
}

/**
 * Load knowledge docs, select the framework guide and relevant sections for the given
 * RubyCritic modules, and return prompt-ready text plus provenance.
 */
export function buildKnowledgeContext({
  projectRoot,
  paths = [],
  modules = [],
  framework,
  maxChars,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  extraKeywords = [],
} = {}) {
  const loaded = loadKnowledgeDocs({ projectRoot, paths, maxFileBytes, maxTotalBytes });
  const detected = framework || detectTestFramework(projectRoot);
  const docs = filterDocsByFramework(loaded.docs, detected);
  const keywords = [...extraKeywords];
  if (detected !== 'unknown') keywords.push(detected);
  const selection = selectKnowledgeExcerpts(docs, modules, { maxChars, keywords });
  return {
    text: selection.text,
    sources: selection.sources,
    docs: docs.map((doc) => doc.name),
    warnings: loaded.warnings,
    framework: detected,
  };
}
