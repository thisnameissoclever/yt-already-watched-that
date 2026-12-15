const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "content-script.js"), "utf8");

async function loadScheduler(visibilityState = "visible") {
  const frames = new Map();
  const timers = new Map();
  const listeners = new Map();
  const errors = [];
  let onMutation;
  let nextId = 0;
  let scans = 0;

  function register(queue, callback) {
    const id = ++nextId;
    queue.set(id, callback);
    return id;
  }

  function runNext(queue) {
    const [id, callback] = queue.entries().next().value ?? [];
    assert.ok(callback, "a callback should be pending");
    queue.delete(id);
    callback();
  }

  const document = {
    visibilityState,
    documentElement: { nodeType: 1, matches: () => false },
    getElementById() { scans++; return {}; },
    createTreeWalker: () => ({ nextNode: () => null }),
    addEventListener: (event, listener) => listeners.set(event, listener),
  };
  vm.runInNewContext(source, {
    document,
    console: { error: (...args) => errors.push(args) },
    location: new URL("https://www.youtube.com/"),
    performance: { now: () => 0 },
    Node: { ELEMENT_NODE: 1 },
    NodeFilter: { SHOW_ELEMENT: 1 },
    IntersectionObserver: class {},
    MutationObserver: class {
      constructor(callback) { onMutation = callback; }
      observe() {}
    },
    addEventListener() {},
    requestAnimationFrame: (callback) => register(frames, callback),
    cancelAnimationFrame: (id) => frames.delete(id),
    setTimeout: (callback) => register(timers, callback),
    clearTimeout: (id) => timers.delete(id),
    YAWTSettings: {
      DEFAULT_SETTINGS: {},
      getPageScope: () => "home",
      readSettings: async () => ({ enabledGlobally: false, showShortsPublishDates: false }),
      subscribeToSettingsChanges() {},
    },
    YAWTWatchedShorts: { loadRecord: async () => ({ percents: {} }) },
    chrome: { runtime: { onMessage: { addListener() {} } }, storage: { onChanged: { addListener() {} } } },
  }, { filename: "content-script.js" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(errors, []);
  return {
    frames, timers,
    get scans() { return scans; },
    frame: () => runNext(frames),
    timer: () => runNext(timers),
    mutate: () => onMutation([]),
    show(state) {
      document.visibilityState = state;
      listeners.get("visibilitychange")();
    },
  };
}

test("foreground scan scheduling coalesces changes and scans only in a task after the frame callback", async () => {
  const scheduler = await loadScheduler();
  scheduler.mutate();
  assert.equal(scheduler.frames.size, 1);
  assert.equal(scheduler.timers.size, 0);
  assert.equal(scheduler.scans, 0);
  scheduler.frame();
  scheduler.mutate();
  assert.equal(scheduler.frames.size, 0);
  assert.equal(scheduler.timers.size, 1);
  assert.equal(scheduler.scans, 0);
  scheduler.timer();
  assert.equal(scheduler.scans, 1);
  assert.equal(scheduler.timers.size, 0);
});

test("a background timer waits for a frame if its document becomes visible", async () => {
  const scheduler = await loadScheduler("hidden");
  assert.equal(scheduler.timers.size, 1);
  assert.equal(scheduler.frames.size, 0);
  scheduler.show("visible");
  scheduler.timer();
  assert.equal(scheduler.scans, 0);
  assert.equal(scheduler.frames.size, 1);
  scheduler.frame();
  assert.equal(scheduler.scans, 0);
  scheduler.timer();
  assert.equal(scheduler.scans, 1);
});

test("a scan waiting for a frame switches to a timer when its document becomes hidden", async () => {
  const scheduler = await loadScheduler();
  assert.equal(scheduler.frames.size, 1);
  scheduler.show("hidden");
  assert.equal(scheduler.frames.size, 0);
  assert.equal(scheduler.timers.size, 1);
  scheduler.timer();
  assert.equal(scheduler.scans, 1);
  assert.equal(scheduler.frames.size, 0);
});

test("returning to the foreground after a frame queues a fresh rendering opportunity", async () => {
  const scheduler = await loadScheduler();
  scheduler.frame();
  scheduler.show("hidden");
  scheduler.mutate();
  scheduler.show("visible");
  scheduler.timer();
  assert.equal(scheduler.scans, 0);
  assert.equal(scheduler.frames.size, 1);
  scheduler.frame();
  scheduler.timer();
  assert.equal(scheduler.scans, 1);
});
