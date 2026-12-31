import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildKnowledgeContext,
  classifyDocFramework,
  detectTestFramework,
  filterDocsByFramework,
  loadKnowledgeDocs,
  parseDocList,
  selectKnowledgeExcerpts,
  splitMarkdownSections,
} from '../server/knowledge.js';

function tempProject() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-knowledge-'));
  return { tmp, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

test('parseDocList splits comma-separated values and flattens arrays', () => {
  assert.deepEqual(parseDocList('docs/a.md, docs/b.md ,, docs/c'), ['docs/a.md', 'docs/b.md', 'docs/c']);
  assert.deepEqual(parseDocList(['docs/a.md,docs/b.md', 'docs/c.md']), ['docs/a.md', 'docs/b.md', 'docs/c.md']);
  assert.deepEqual(parseDocList(''), []);
  assert.deepEqual(parseDocList(undefined), []);
});

test('loadKnowledgeDocs walks markdown files and reports missing paths', () => {
  const { tmp, cleanup } = tempProject();
  try {
    fs.mkdirSync(path.join(tmp, 'docs', 'nested'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'docs', 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'docs', 'handbook.md'), '# Handbook\n\nSmall methods win.\n');
    fs.writeFileSync(path.join(tmp, 'docs', 'nested', 'patterns.txt'), 'Design patterns guide.\n');
    fs.writeFileSync(path.join(tmp, 'docs', 'node_modules', 'skip.md'), 'ignored\n');
    fs.writeFileSync(path.join(tmp, 'docs', 'image.png'), 'not markdown\n');

    const loaded = loadKnowledgeDocs({ projectRoot: tmp, paths: ['docs', 'missing.md'] });
    assert.deepEqual(loaded.docs.map((d) => d.name).sort(), ['handbook.md', 'patterns.txt']);
    assert.ok(loaded.warnings.some((w) => /not found: missing\.md/.test(w)));
  } finally {
    cleanup();
  }
});

test('loadKnowledgeDocs enforces total budget and skips oversized files', () => {
  const { tmp, cleanup } = tempProject();
  try {
    fs.mkdirSync(path.join(tmp, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'docs', 'big.md'), '# Big\n' + 'x'.repeat(500));
    fs.writeFileSync(path.join(tmp, 'docs', 'small.md'), '# Small\n' + 'y'.repeat(50));
    const loaded = loadKnowledgeDocs({ projectRoot: tmp, paths: ['docs'], maxFileBytes: 200 });
    assert.deepEqual(loaded.docs.map((d) => d.name), ['small.md']);
    assert.ok(loaded.warnings.some((w) => /larger than 200 bytes\): big\.md/.test(w)));
  } finally {
    cleanup();
  }
});

test('splitMarkdownSections keeps fenced code headings inside the current section', () => {
  const sections = splitMarkdownSections([
    '# Intro',
    'Some intro.',
    '```markdown',
    '# Not a heading',
    '```',
    '## Rules',
    'Keep methods small.',
  ].join('\n'));
  assert.deepEqual(sections.map((s) => s.heading), ['Intro', 'Rules']);
  assert.match(sections[0].body, /# Not a heading/);
  assert.match(sections[1].body, /Keep methods small/);
});

test('detectTestFramework prefers directory layout then Gemfile', () => {
  const { tmp, cleanup } = tempProject();
  try {
    fs.writeFileSync(path.join(tmp, 'Gemfile'), 'gem "rails"\ngem "minitest"\n');
    assert.equal(detectTestFramework(tmp), 'minitest');

    fs.mkdirSync(path.join(tmp, 'spec'));
    assert.equal(detectTestFramework(tmp), 'rspec');

    fs.rmSync(path.join(tmp, 'spec'), { recursive: true });
    fs.rmSync(path.join(tmp, 'test'), { recursive: true, force: true });
    fs.mkdirSync(path.join(tmp, 'test'));
    assert.equal(detectTestFramework(tmp), 'minitest');

    fs.rmSync(path.join(tmp, 'test'), { recursive: true });
    fs.rmSync(path.join(tmp, 'Gemfile'));
    assert.equal(detectTestFramework(tmp), 'unknown');
  } finally {
    cleanup();
  }
});

test('classifyDocFramework and filterDocsByFramework select the matching test guide', () => {
  const docs = [
    { name: 'ruby-rails-handbook.md', path: '/k/ruby-rails-handbook.md', text: '# Handbook' },
    { name: 'rspec-style-guide.md', path: '/k/rspec-style-guide.md', text: '# RSpec' },
    { name: 'minitest-guide.md', path: '/k/minitest-guide.md', text: '# Minitest' },
  ];
  assert.equal(classifyDocFramework(docs[0]), 'generic');
  assert.equal(classifyDocFramework(docs[1]), 'rspec');
  assert.equal(classifyDocFramework(docs[2]), 'minitest');
  assert.deepEqual(filterDocsByFramework(docs, 'rspec').map((d) => d.name), [
    'ruby-rails-handbook.md',
    'rspec-style-guide.md',
  ]);
  assert.deepEqual(filterDocsByFramework(docs, 'minitest').map((d) => d.name), [
    'ruby-rails-handbook.md',
    'minitest-guide.md',
  ]);
  assert.equal(filterDocsByFramework(docs, 'unknown').length, 3);
});

test('selectKnowledgeExcerpts skips table-of-contents sections', () => {
  const docs = [{
    name: 'handbook.md',
    text: [
      '# Contents',
      '- Complexity and RSpec and naming',
      '',
      '# Complexity',
      'Extract method when flog is high.',
    ].join('\n'),
  }];
  const selected = selectKnowledgeExcerpts(docs, [
    { path: 'app/a.rb', smells: [{ type: 'HighComplexity', message: 'high complexity' }] },
  ]);
  assert.equal(selected.sources[0].heading, 'Complexity');
  assert.doesNotMatch(selected.text, /# Contents/);
});

test('selectKnowledgeExcerpts ranks smell-relevant sections and respects maxChars', () => {
  const docs = [
    {
      name: 'ruby-rails-handbook.md',
      text: [
        '# Naming',
        'Use descriptive names for classes and modules.',
        '',
        '# Complexity',
        'Extract method when a method is too long or has a high flog score. Keep methods small.',
        '',
        '# Database',
        'Add indexes for foreign keys and avoid N+1 queries.',
      ].join('\n'),
    },
  ];
  const modules = [
    {
      path: 'app/services/alpha.rb',
      smells: [{ type: 'HighComplexity', message: 'has a flog score of 80' }],
    },
  ];
  const selected = selectKnowledgeExcerpts(docs, modules, { maxChars: 400, perSectionChars: 200 });
  assert.equal(selected.sources[0].doc, 'ruby-rails-handbook.md');
  assert.equal(selected.sources[0].heading, 'Complexity');
  assert.match(selected.text, /Extract method when a method is too long/);
  assert.ok(selected.text.length <= 500);
});

test('buildKnowledgeContext loads docs, filters by test framework and grounds the prompt', () => {
  const { tmp, cleanup } = tempProject();
  try {
    fs.mkdirSync(path.join(tmp, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'spec'));
    fs.writeFileSync(path.join(tmp, 'Gemfile'), 'gem "rspec-rails"\n');
    fs.writeFileSync(path.join(tmp, 'docs', 'ruby-rails-handbook.md'), [
      '# Complexity',
      'Extract method when flog complexity is high. Keep methods small.',
    ].join('\n'));
    fs.writeFileSync(path.join(tmp, 'docs', 'rspec-guide.md'), [
      '# RSpec verification',
      'Write a failing example before refactoring and run bundle exec rspec.',
    ].join('\n'));
    fs.writeFileSync(path.join(tmp, 'docs', 'minitest-guide.md'), [
      '# Minitest verification',
      'Use Minitest::Test and run bundle exec rake test.',
    ].join('\n'));

    const context = buildKnowledgeContext({
      projectRoot: tmp,
      paths: ['docs'],
      modules: [{ path: 'app/a.rb', smells: [{ type: 'HighComplexity', message: 'high complexity' }] }],
    });
    assert.equal(context.framework, 'rspec');
    assert.deepEqual(context.docs.sort(), ['rspec-guide.md', 'ruby-rails-handbook.md']);
    assert.match(context.text, /ruby-rails-handbook\.md/);
    assert.match(context.text, /rspec-guide\.md/);
    assert.doesNotMatch(context.text, /minitest-guide\.md/);
  } finally {
    cleanup();
  }
});
