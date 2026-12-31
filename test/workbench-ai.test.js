// An AI review sends project source to a model, so only a click may start one.
// Runs the dashboard script against a minimal stand-in for the browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../workbench.html', import.meta.url), 'utf8');
const script = html.slice(html.indexOf('<script>') + '<script>'.length, html.lastIndexOf('</script>'));

function element() {
  const listeners = {};
  return {
    listeners,
    innerHTML: '',
    textContent: '',
    value: '',
    offsetWidth: 0,
    offsetHeight: 0,
    style: {},
    dataset: {},
    children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener(type, handler) { (listeners[type] ??= []).push(handler); },
    appendChild() {},
    remove() {},
    focus() {},
    setAttribute() {},
    getAttribute: () => null,
    querySelector: () => element(),
    querySelectorAll: () => [],
    closest: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
  };
}

async function openDashboard() {
  const requests = [];
  const timers = [];
  const elements = new Map();
  const select = (selector) => {
    if (!elements.has(selector)) elements.set(selector, element());
    return elements.get(selector);
  };
  const context = {
    document: {
      querySelector: select,
      getElementById: (id) => select(`#${id}`),
      querySelectorAll: () => [],
      createElement: element,
      addEventListener() {},
      body: element(),
      documentElement: element(),
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: async (url, init) => {
      requests.push(`${init?.method || 'GET'} ${url}`);
      return { json: async () => ({ model: 'm', review: 'plan text', filesReviewed: 1, totalFiles: 1 }) };
    },
    setTimeout: (handler) => { timers.push(handler); return timers.length; },
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    performance: { now: () => 0 },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
    scrollTo() {},
    innerWidth: 1280,
    innerHeight: 800,
    navigator: {},
    location: { protocol: 'http:', host: '127.0.0.1:4310', hash: '' },
    console,
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(script, context);
  // Let every delayed task run, including the ones they schedule.
  for (let round = 0; round < 5 && timers.length > 0; round += 1) {
    for (const handler of timers.splice(0)) await handler();
  }
  return { requests, select };
}

const aiRequests = (requests) => requests.filter((request) => request.includes('/api/ai-review'));

test('opening the dashboard starts no AI review', async () => {
  const page = await openDashboard();

  assert.equal(page.select('#viewRoot').innerHTML.includes('AI Review (OpenCode Go)'), true, 'the overview rendered');
  assert.deepEqual(aiRequests(page.requests), []);
});

test('the overview button starts one review and shows it as text', async () => {
  const page = await openDashboard();
  const click = page.select('#ovAiBtn').listeners.click;
  assert.equal(click?.length, 1, 'the overview has a button that starts the review');

  await click[0]();

  assert.deepEqual(aiRequests(page.requests), ['POST /api/ai-review?limit=3']);
  assert.match(page.select('#ovAiResult').textContent, /plan text/);
});
