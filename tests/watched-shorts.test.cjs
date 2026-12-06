const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { test } = require("node:test");

const auth = {
  cookieSource: () => "SAPISID=fixture-sapisid",
  origin: "https://www.youtube.com",
  clock: () => 1_700_000_000_000,
  cryptoImpl: crypto.webcrypto,
};

function expectedHash(timestamp, sapisid, origin) {
  return crypto.createHash("sha1").update(timestamp + " " + sapisid + " " + origin).digest("hex");
}

function loadWatchedShorts() {
  const context = { console, globalThis: null };
  context.globalThis = context;
  new Function("globalThis", fs.readFileSync(path.join(__dirname, "..", "history-parser.js"), "utf8"))(context);
  new Function(
    "globalThis",
    "console",
    fs.readFileSync(path.join(__dirname, "..", "watched-shorts.js"), "utf8"),
  )(context, console);
  return context.YAWTWatchedShorts;
}

test("nextPlaybackPercent stores the furthest point and a completed lap", () => {
  const api = loadWatchedShorts();
  assert.equal(api.nextPlaybackPercent(null, 0, 10), null);
  assert.equal(api.nextPlaybackPercent(null, 1, 0), null);
  assert.deepEqual(api.nextPlaybackPercent(null, 0.01, 10), { currentTime: 0.01, percent: 1 });

  const started = api.nextPlaybackPercent(null, 8, 10);
  assert.deepEqual(started, { currentTime: 8, percent: 80 });
  assert.deepEqual(api.nextPlaybackPercent(started, 7, 10), { currentTime: 7, percent: 80 });

  const nearEnd = api.nextPlaybackPercent(started, 9.8, 10);
  assert.equal(nearEnd.percent, 100);
  const looped = api.nextPlaybackPercent({ currentTime: 9.2, percent: 92 }, 0.2, 10);
  assert.equal(looped.percent, 100);
});

test("shouldWritePlayback writes a crossing, a finished lap, and a 2 second sample", () => {
  const api = loadWatchedShorts();
  assert.equal(api.PLAYBACK_WRITE_INTERVAL_MS, 2000);
  assert.equal(api.shouldWritePlayback({
    previousPercent: 80, nextPercent: 80, thresholdPercent: 70, elapsedMs: 5000,
  }), false);
  assert.equal(api.shouldWritePlayback({
    previousPercent: 0, nextPercent: 80, thresholdPercent: 70, elapsedMs: 0,
  }), true);
  assert.equal(api.shouldWritePlayback({
    previousPercent: 90, nextPercent: 100, thresholdPercent: 70, elapsedMs: 0,
  }), true);
  assert.equal(api.shouldWritePlayback({
    previousPercent: 10, nextPercent: 20, thresholdPercent: 70, elapsedMs: 1999,
  }), false);
  assert.equal(api.shouldWritePlayback({
    previousPercent: 10, nextPercent: 20, thresholdPercent: 70, elapsedMs: 2000,
  }), true);
});

function createChrome(initial = {}) {
  const data = structuredClone(initial);
  return {
    storage: {
      local: {
        async get(key) {
          return { [key]: structuredClone(data[key]) };
        },
        async set(values) {
          Object.assign(data, structuredClone(values));
        },
      },
    },
  };
}

function loadWatchedShortsWithChrome(chrome, navigator) {
  const context = { console, chrome, navigator, globalThis: null };
  context.globalThis = context;
  new Function("globalThis", fs.readFileSync(path.join(__dirname, "..", "history-parser.js"), "utf8"))(context);
  new Function(
    "globalThis",
    "console",
    "chrome",
    fs.readFileSync(path.join(__dirname, "..", "watched-shorts.js"), "utf8"),
  )(context, console, chrome);
  return context.YAWTWatchedShorts;
}

function historyPage(ids, token, day = "Today") {
  return { contents: [{ itemSectionRenderer: {
    header: { itemSectionHeaderRenderer: { title: { simpleText: day } } },
    contents: ids.map((id) => ({ videoRenderer: {
      videoId: id, navigationEndpoint: { reelWatchEndpoint: { videoId: id } },
    } })),
  } }, ...(token ? [{ continuationItemRenderer: {
    continuationEndpoint: { continuationCommand: { token } },
  } }] : [])] };
}

function createFetch(pages) {
  const requests = [];
  const headers = [];
  const fetchImpl = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    headers.push(init.headers);
    const page = pages.shift();
    if (!page) {
      return { ok: false, status: 500, async json() { throw new Error("no page"); } };
    }
    return page;
  };
  return { fetchImpl, requests, headers };
}

function okPage(json) {
  return { ok: true, status: 200, async json() { return json; } };
}

async function withSilentWarn(run) {
  const warn = console.warn;
  console.warn = () => {};
  try {
    return await run();
  } finally {
    console.warn = warn;
  }
}

test("notePlayback during an in-flight sync keeps the higher percent", async () => {
  const chrome = createChrome({
    watchedShorts: {
      percents: { ReelShort11: 40 },
      continuationToken: null,
      backfillComplete: true,
      lastRecentFetchAt: 0,
      syncLockUntil: 0,
    },
  });
  const api = loadWatchedShortsWithChrome(chrome);
  const fetchImpl = async () => {
    await api.notePlayback("ReelShort11", 90);
    await api.notePlayback("BadgeShort1", 25);
    return okPage(historyPage(["UrlShort111"], null));
  };

  const next = await api.syncHistory({
    ...auth,
    apiKey: "fixture",
    clientVersion: "fixture",
    reason: "startup",
    fetchImpl,
    now: 8_000,
  });

  assert.equal(next.percents.ReelShort11, 90);
  assert.equal(next.percents.BadgeShort1, 25);
  assert.equal(next.percents.UrlShort111, 100);
  assert.equal(next.syncLockUntil, 0);
});

test("turning history sync off stops the next page", async () => {
  const chrome = createChrome();
  const api = loadWatchedShortsWithChrome(chrome);
  let fetches = 0;
  const fetchImpl = async () => {
    fetches += 1;
    return okPage(historyPage(["ReelShort11"], "backfill-1"));
  };
  const next = await api.syncHistory({
    ...auth,
    apiKey: "fixture",
    clientVersion: "fixture",
    reason: "startup",
    fetchImpl,
    now: 1_000,
    shouldContinue: () => fetches === 0,
  });
  assert.equal(fetches, 1);
  assert.equal(next.percents.ReelShort11, 100);
  assert.equal(next.continuationToken, "backfill-1");
  assert.equal(next.backfillComplete, false);
});

test("queued playback saves keep both percents", async () => {
  const data = {
    watchedShorts: {
      percents: {},
      continuationToken: "saved-token",
      backfillComplete: false,
      lastRecentFetchAt: 5,
      syncLockUntil: 0,
    },
  };
  let releaseFirstGet;
  let gets = 0;
  const chrome = {
    storage: {
      local: {
        async get(key) {
          gets += 1;
          if (gets === 1) {
            await new Promise((resolve) => {
              releaseFirstGet = resolve;
            });
          }
          return { [key]: structuredClone(data[key]) };
        },
        async set(values) {
          Object.assign(data, structuredClone(values));
        },
      },
    },
  };
  const api = loadWatchedShortsWithChrome(chrome);
  const first = api.notePlayback("ReelShort11", 40);
  await new Promise((resolve) => setImmediate(resolve));
  const second = api.notePlayback("UrlShort111", 60);
  releaseFirstGet();
  await first;
  await second;
  assert.equal(data.watchedShorts.percents.ReelShort11, 40);
  assert.equal(data.watchedShorts.percents.UrlShort111, 60);
  assert.equal(data.watchedShorts.continuationToken, "saved-token");
});

function loadSettings() {
  const context = {
    console,
    chrome: {},
    location: { href: "https://www.youtube.com/" },
    globalThis: null,
  };
  context.globalThis = context;
  // Node 24 vm.createContext has no URL, and strict deepEqual rejects objects
  // created in that realm. Run in this realm and pass the context as globalThis.
  new Function(
    "globalThis",
    "console",
    fs.readFileSync(path.join(__dirname, "..", "settings.js"), "utf8"),
  )(context, console);
  return context.YAWTSettings;
}

test("Shorts tabs use the existing Subscriptions and channel scopes", () => {
  const { getPageScope } = loadSettings();
  assert.equal(getPageScope("https://www.youtube.com/feed/subscriptions/shorts"), "subscriptions");
  for (const path of ["/@name/shorts", "/channel/UC1234567890123456789012/shorts", "/user/name/shorts", "/c/name/shorts"]) {
    assert.equal(getPageScope("https://www.youtube.com" + path), "channelVideos");
  }
  assert.equal(getPageScope("https://www.youtube.com/@name/posts"), "unsupported");
  assert.equal(getPageScope("https://www.youtube.com/feed/history"), "unsupported");
  assert.equal(getPageScope("https://www.youtube.com/shorts/ReelShort11"), "unsupported");
});

test("history requests carry the SAPISIDHASH authorization and session headers", async () => {
  const api = loadWatchedShortsWithChrome(createChrome());
  const { fetchImpl, headers } = createFetch([
    okPage(historyPage(["ReelShort11"], "backfill-1")),
    okPage(historyPage(["UrlShort111"], null)),
  ]);
  await api.syncHistory({
    ...auth,
    apiKey: "fixture",
    clientVersion: "fixture",
    sessionIndex: "2",
    reason: "startup",
    fetchImpl,
    now: 1_000,
  });

  assert.equal(headers.length, 2);
  const expected = "SAPISIDHASH 1700000000_" +
    expectedHash(1700000000, "fixture-sapisid", "https://www.youtube.com");
  for (const sent of headers) {
    assert.equal(sent.authorization, expected);
    assert.equal(sent["x-origin"], "https://www.youtube.com");
    assert.equal(sent["x-goog-authuser"], "2");
    assert.equal(sent["x-goog-pageid"], undefined);
    assert.equal(sent["content-type"], "application/json");
  }
});

test("a delegated session id is sent as x-goog-pageid", async () => {
  const api = loadWatchedShortsWithChrome(createChrome());
  const { fetchImpl, headers } = createFetch([okPage(historyPage(["ReelShort11"], null))]);
  await api.syncHistory({
    ...auth,
    apiKey: "fixture",
    clientVersion: "fixture",
    delegatedSessionId: "brand-123",
    reason: "startup",
    fetchImpl,
    now: 1_000,
  });
  assert.equal(headers[0]["x-goog-pageid"], "brand-123");
  assert.equal(headers[0]["x-goog-authuser"], "0");
});

test("the __Secure-3PAPISID cookie is used when SAPISID is missing", async () => {
  const api = loadWatchedShortsWithChrome(createChrome());
  const { fetchImpl, headers } = createFetch([okPage(historyPage(["ReelShort11"], null))]);
  await api.syncHistory({
    ...auth,
    cookieSource: () => "a=b; __Secure-3PAPISID=secure-value; c=d",
    apiKey: "fixture",
    clientVersion: "fixture",
    reason: "startup",
    fetchImpl,
    now: 1_000,
  });
  assert.equal(headers[0].authorization, "SAPISIDHASH 1700000000_" +
    expectedHash(1700000000, "secure-value", "https://www.youtube.com"));
});

test("without a SAPISID cookie no request is sent and the record is unchanged", async () => {
  const saved = {
    percents: { ReelShort11: 100 },
    continuationToken: "saved-token",
    backfillComplete: false,
    lastRecentFetchAt: 0,
    syncLockUntil: 0,
  };
  const chrome = createChrome({ watchedShorts: saved });
  const api = loadWatchedShortsWithChrome(chrome);
  const { fetchImpl, requests } = createFetch([okPage(historyPage(["UrlShort111"], null))]);
  const next = await api.syncHistory({
    ...auth,
    cookieSource: () => "NID=abc; OTHERSAPISID=nope",
    apiKey: "fixture",
    clientVersion: "fixture",
    reason: "startup",
    fetchImpl,
    now: 1_000,
  });
  assert.equal(requests.length, 0);
  assert.deepEqual(next.percents, { ReelShort11: 100 });
  assert.equal(next.continuationToken, "saved-token");
  assert.equal(next.lastRecentFetchAt, 0);
  assert.equal(next.syncLockUntil, 0);
});


test("sync checkpoints bounded batches and observes cooldown across opens", async () => {
  const api = loadWatchedShortsWithChrome(createChrome());
  const pages = Array.from({length: 8}, (_, i) => okPage(historyPage(["P" + String(i).padStart(10, "0")], "next-" + i)));
  const {fetchImpl, requests} = createFetch(pages);
  const opts = { ...auth, apiKey: "fixture", clientVersion: "fixture", fetchImpl, now: 1_700_000_000_000 };
  let record = await api.syncHistory(opts);
  assert.equal(requests.length, api.HISTORY_PAGE_BUDGET);
  assert.equal(requests[0].context.client.hl, "en");
  assert.equal(requests[0].context.client.gl, "US");
  assert.equal(typeof requests[0].context.client.timeZone, "string");
  assert.equal(typeof requests[0].context.client.utcOffsetMinutes, "number");
  assert.equal(record.continuationToken, "next-3");
  await api.syncHistory({...opts, now: opts.now + 1_000});
  assert.equal(requests.length, api.HISTORY_PAGE_BUDGET);
  record = await api.syncHistory({...opts, now: opts.now + 31_000});
  assert.equal(requests.length, api.HISTORY_PAGE_BUDGET * 2);
  assert.equal(record.continuationToken, "next-7");
});

test("legacy contradictory completion and cursor reseeds from a dated head", async () => {
  const api = loadWatchedShortsWithChrome(createChrome({watchedShorts: {
    percents: {}, continuationToken: "old", backfillComplete: true,
    lastRecentFetchAt: 1_700_000_000_000, syncLockUntil: 0,
  }}));
  const {fetchImpl, requests} = createFetch([okPage(historyPage(["ReelShort11"], null))]);
  const record = await api.syncHistory({...auth, apiKey: "fixture", clientVersion: "fixture", fetchImpl, now: 1_700_000_001_000});
  assert.equal(requests[0].browseId, "FEhistory");
  assert.equal(record.backfillComplete, true);
  assert.equal(record.historyExhausted, true);
});

test("terminal coverage stays complete and a fresh open sends no requests", async () => {
  const api = loadWatchedShortsWithChrome(createChrome());
  const {fetchImpl, requests} = createFetch([okPage(historyPage(["ReelShort11"], null))]);
  const opts = {...auth, apiKey: "fixture", clientVersion: "fixture", fetchImpl, now: 1_700_000_000_000};
  const first = await api.syncHistory(opts);
  assert.equal(first.historyExhausted, true);
  await api.syncHistory({...opts, now: opts.now + 40_000});
  assert.equal(requests.length, 1);
});

test("a widened range revisits the boundary page and preserves prior ids", async () => {
  const api = loadWatchedShortsWithChrome(createChrome());
  const firstPage = {contents: [
    ...historyPage(["ReelShort11"], null, "Today").contents,
    ...historyPage(["UrlShort111"], null, "May 1, 2023").contents,
  ]};
  const {fetchImpl, requests} = createFetch([okPage(firstPage), okPage(firstPage)]);
  const opts = {...auth, apiKey: "fixture", clientVersion: "fixture", fetchImpl, now: Date.UTC(2023, 10, 14, 12)};
  const first = await api.syncHistory(opts);
  assert.equal(first.backfillComplete, true);
  assert.equal(first.boundaryHead, true);
  assert.equal(first.percents.UrlShort111, undefined);
  const wider = await api.syncHistory({...opts, now: opts.now + 1_000, historyMonths: 12, reason: "settings"});
  assert.equal(requests.length, 2);
  assert.equal(wider.percents.ReelShort11, 100);
  assert.equal(wider.percents.UrlShort111, 100);
});

test("recent refresh follows the prior head anchor across pages without replaying completed coverage", async () => {
  const api = loadWatchedShortsWithChrome(createChrome());
  const initial = createFetch([okPage(historyPage(["ReelShort11"], null))]);
  const opts = {...auth, apiKey: "fixture", clientVersion: "fixture", now: 1_700_000_000_000};
  await api.syncHistory({...opts, fetchImpl: initial.fetchImpl});
  const refreshed = createFetch([
    okPage(historyPage(["UrlShort111"], "refresh-1")),
    okPage(historyPage(["BadgeShort1", "ReelShort11"], "older")),
  ]);
  const result = await api.syncHistory({...opts, now: opts.now + 601_000, fetchImpl: refreshed.fetchImpl});
  assert.equal(refreshed.requests.length, 2);
  assert.equal(result.percents.BadgeShort1, 100);
  assert.equal(result.refreshToken, null);
  assert.equal(result.historyExhausted, true);
  const next = createFetch([okPage(historyPage(["UrlShort111"], "refresh-1"))]);
  await api.syncHistory({...opts, now: opts.now + 1_202_000, fetchImpl: next.fetchImpl});
  assert.equal(next.requests.length, 1);
});

test("widening resumes from the continuation before the cutoff boundary", async () => {
  const api = loadWatchedShortsWithChrome(createChrome());
  const head = historyPage(["ReelShort11"], "boundary");
  const boundary = {contents: [
    ...historyPage(["BadgeShort1"], null, "Today").contents,
    ...historyPage(["UrlShort111"], null, "May 1, 2023").contents,
  ]};
  const {fetchImpl, requests} = createFetch([okPage(head), okPage(boundary), okPage(boundary)]);
  const opts = {...auth, apiKey: "fixture", clientVersion: "fixture", fetchImpl, now: Date.UTC(2023, 10, 14, 12)};
  const first = await api.syncHistory(opts);
  assert.equal(first.continuationToken, "boundary");
  assert.equal(first.backfillComplete, true);
  const wider = await api.syncHistory({...opts, now: opts.now + 1_000, historyMonths: 12, reason: "settings"});
  assert.equal(requests[2].continuation, "boundary");
  assert.equal(wider.percents.UrlShort111, 100);
});

test("temporary continuation errors preserve the checkpoint and throttle retries", async () => {
  const now = 1_700_000_000_000;
  const api = loadWatchedShortsWithChrome(createChrome({watchedShorts: {
    historyVersion: 2, percents: {}, continuationToken: "saved", backfillComplete: false,
    lastRecentFetchAt: now, syncLockUntil: 0,
  }}));
  const failing = createFetch([{ok: false, status: 503}]);
  const opts = {...auth, apiKey: "fixture", clientVersion: "fixture", now: now + 1, fetchImpl: failing.fetchImpl};
  const result = await withSilentWarn(() => api.syncHistory(opts));
  assert.equal(result.continuationToken, "saved");
  await api.syncHistory({...opts, now: now + 1000});
  assert.equal(failing.requests.length, 1);
});

test("unknown dates are recorded as incomplete coverage", async () => {
  const api = loadWatchedShortsWithChrome(createChrome());
  const payload = {contents: [{videoRenderer: {videoId: "ReelShort11", navigationEndpoint: {reelWatchEndpoint: {videoId: "ReelShort11"}}}}]};
  const {fetchImpl} = createFetch([okPage(payload)]);
  const result = await api.syncHistory({...auth, apiKey: "fixture", clientVersion: "fixture", fetchImpl, now: 1_700_000_000_000});
  assert.equal(result.historyIncomplete, true);
  assert.equal(result.percents.ReelShort11, undefined);
});

test("a held Web Lock skips an overlapping history run", async () => {
  const calls = [];
  const navigator = {locks: {async request(name, options, callback) {
    calls.push({name, options});
    return callback(null);
  }}};
  const api = loadWatchedShortsWithChrome(createChrome(), navigator);
  const {fetchImpl, requests} = createFetch([]);
  await api.syncHistory({...auth, apiKey: "fixture", clientVersion: "fixture", fetchImpl, now: 1_700_000_000_000});
  assert.equal(calls[0].name, "yawt-watch-history-sync");
  assert.equal(calls[0].options.ifAvailable, true);
  assert.equal(requests.length, 0);
});

test("failed heads are cooled down and unrecognized continuations are reseeded", async () => {
  const now = 1_700_000_000_000;
  const api = loadWatchedShortsWithChrome(createChrome({watchedShorts: {
    historyVersion: 2, percents: {ReelShort11: 100}, continuationToken: "bad",
    backfillComplete: false, lastRecentFetchAt: now, syncLockUntil: 0,
  }}));
  const opts = {...auth, apiKey: "fixture", clientVersion: "fixture", now: now + 1};
  const invalid = createFetch([okPage({responseContext: {}})]);
  const result = await api.syncHistory({...opts, fetchImpl: invalid.fetchImpl});
  assert.equal(result.continuationToken, null);
  const failedHead = createFetch([{ok: false, status: 503}]);
  await withSilentWarn(() => api.syncHistory({...opts, now: now + 31_000, fetchImpl: failedHead.fetchImpl}));
  await api.syncHistory({...opts, now: now + 32_000, fetchImpl: failedHead.fetchImpl});
  assert.equal(failedHead.requests.length, 1);
  const reseed = createFetch([okPage(historyPage(["UrlShort111"], null))]);
  const recovered = await api.syncHistory({...opts, now: now + 62_000, fetchImpl: reseed.fetchImpl});
  assert.equal(reseed.requests[0].browseId, "FEhistory");
  assert.equal(recovered.percents.ReelShort11, 100);
  assert.equal(recovered.percents.UrlShort111, 100);
});

test("permanent continuation errors clear the cursor and preserve saved IDs", async () => {
  const now = 1_700_000_000_000;
  const api = loadWatchedShortsWithChrome(createChrome({watchedShorts: {
    historyVersion: 2, percents: {ReelShort11: 100}, continuationToken: "bad",
    backfillComplete: false, lastRecentFetchAt: now, syncLockUntil: 0,
  }}));
  const failed = createFetch([{ok: false, status: 400}]);
  const result = await withSilentWarn(() => api.syncHistory({...auth, apiKey: "fixture", clientVersion: "fixture", now: now + 1, fetchImpl: failed.fetchImpl}));
  assert.equal(result.continuationToken, null);
  assert.equal(result.percents.ReelShort11, 100);
});

test("leaving a Short observes the 30 second recent refresh interval", async () => {
  const now = 1_700_000_000_000;
  const api = loadWatchedShortsWithChrome(createChrome());
  const fetches = createFetch([okPage(historyPage(["ReelShort11"], null)), okPage(historyPage(["ReelShort11"], null))]);
  const opts = {...auth, apiKey: "fixture", clientVersion: "fixture", now, fetchImpl: fetches.fetchImpl};
  await api.syncHistory(opts);
  await api.syncHistory({...opts, now: now + 29_999, reason: "leave"});
  assert.equal(fetches.requests.length, 1);
  await api.syncHistory({...opts, now: now + 30_000, reason: "leave"});
  assert.equal(fetches.requests.length, 2);
});

test("a repeated video on a new day does not hide a refresh gap", async () => {
  const now = Date.UTC(2023, 10, 14, 12);
  const api = loadWatchedShortsWithChrome(createChrome());
  const opts = {...auth, apiKey: "fixture", clientVersion: "fixture", now};
  await api.syncHistory({...opts, fetchImpl: createFetch([okPage(historyPage(["ReelShort11", "BadgeShort1"], null))]).fetchImpl});
  const pages = createFetch([
    okPage(historyPage(["ReelShort11", "UrlShort111"], "gap")),
    okPage(historyPage(["P0000000001"], "past", "Yesterday")),
    okPage(historyPage(["ReelShort11", "BadgeShort1"], null, "Yesterday")),
  ]);
  const result = await api.syncHistory({...opts, now: now + 86_400_000, fetchImpl: pages.fetchImpl});
  assert.equal(pages.requests.length, 3);
  assert.equal(result.percents.P0000000001, 100);
  assert.equal(result.refreshToken, null);
});

test("a missing anchor stops once the previous successful fetch day is passed", async () => {
  const now = Date.UTC(2023, 10, 14, 12);
  const api = loadWatchedShortsWithChrome(createChrome());
  const opts = {...auth, apiKey: "fixture", clientVersion: "fixture", now};
  await api.syncHistory({...opts, fetchImpl: createFetch([okPage(historyPage(["ReelShort11"], null))]).fetchImpl});
  const pages = createFetch([
    okPage(historyPage(["UrlShort111"], "gap")),
    okPage(historyPage(["BadgeShort1"], "too-old", "November 13, 2023")),
  ]);
  const result = await api.syncHistory({...opts, now: now + 86_400_000, fetchImpl: pages.fetchImpl});
  assert.equal(pages.requests.length, 2);
  assert.equal(result.refreshToken, null);
});

test("fresh completed sync does not write storage", async () => {
  const chrome = createChrome();
  const set = chrome.storage.local.set;
  let writes = 0;
  chrome.storage.local.set = async (values) => { writes++; await set(values); };
  const api = loadWatchedShortsWithChrome(chrome);
  const now = 1_700_000_000_000;
  const opts = {...auth, apiKey: "fixture", clientVersion: "fixture", now,
    fetchImpl: createFetch([okPage(historyPage(["ReelShort11"], null))]).fetchImpl};
  await api.syncHistory(opts);
  writes = 0;
  await api.syncHistory({...opts, now: now + 1_000});
  assert.equal(writes, 0);
});

test("an expired refresh cursor retains the old signature until the gap is read", async () => {
  const now = Date.UTC(2023, 10, 14, 12);
  const api = loadWatchedShortsWithChrome(createChrome());
  const opts = {...auth, apiKey: "fixture", clientVersion: "fixture", now};
  await api.syncHistory({...opts, fetchImpl: createFetch([okPage(historyPage(["ReelShort11", "BadgeShort1"], null))]).fetchImpl});
  const failed = createFetch([okPage(historyPage(["UrlShort111"], "expired")), {ok: false, status: 400}]);
  const after = await withSilentWarn(() => api.syncHistory({...opts, now: now + 601_000, fetchImpl: failed.fetchImpl}));
  assert.equal(after.headSignature[0].videoId, "ReelShort11");
  assert.equal(after.refreshSignature[0].videoId, "ReelShort11");
  const retry = createFetch([okPage(historyPage(["UrlShort111"], "gap")), okPage(historyPage(["P0000000001", "ReelShort11", "BadgeShort1"], null))]);
  const result = await api.syncHistory({...opts, now: now + 632_000, fetchImpl: retry.fetchImpl});
  assert.equal(retry.requests.length, 2);
  assert.equal(result.percents.P0000000001, 100);
  assert.equal(result.headSignature[0].videoId, "UrlShort111");
});

test("narrowing the range retains prior IDs and does not rescan completed coverage", async () => {
  const now = Date.UTC(2023, 10, 14, 12);
  const api = loadWatchedShortsWithChrome(createChrome());
  const payload = {contents: [
    ...historyPage(["ReelShort11"], null, "Today").contents,
    ...historyPage(["UrlShort111"], null, "May 1, 2023").contents,
  ]};
  const requests = createFetch([okPage(payload)]);
  const opts = {...auth, apiKey: "fixture", clientVersion: "fixture", now,
    historyMonths: 12, fetchImpl: requests.fetchImpl};
  const original = await api.syncHistory(opts);
  assert.equal(original.percents.UrlShort111, 100);
  const narrowed = await api.syncHistory({...opts, now: now + 1_000, historyMonths: 1, reason: "settings"});
  assert.equal(narrowed.percents.UrlShort111, 100);
  assert.equal(requests.requests.length, 1);
});

test("history added after an empty scan catches up across pages and then stays fresh", async () => {
  const now = Date.UTC(2023, 10, 14, 12);
  const api = loadWatchedShortsWithChrome(createChrome());
  const opts = {...auth, apiKey: "fixture", clientVersion: "fixture", now};
  await api.syncHistory({...opts, fetchImpl: createFetch([okPage({contents: []})]).fetchImpl});
  const pages = createFetch([
    okPage(historyPage(["ReelShort11"], "gap")),
    okPage(historyPage(["UrlShort111"], null, "Yesterday")),
  ]);
  const result = await api.syncHistory({...opts, now: now + 86_400_000, fetchImpl: pages.fetchImpl});
  assert.equal(pages.requests.length, 2);
  assert.equal(result.percents.UrlShort111, 100);
  await api.syncHistory({...opts, now: now + 86_401_000, fetchImpl: pages.fetchImpl});
  assert.equal(pages.requests.length, 2);
  const due = createFetch([okPage(historyPage(["ReelShort11"], "older"))]);
  await api.syncHistory({...opts, now: now + 87_001_000, fetchImpl: due.fetchImpl});
  assert.equal(due.requests.length, 1);
});

test("widening an incomplete terminal scan restarts at the head and All recovers undated Shorts", async () => {
  const now = 1_700_000_000_000;
  const api = loadWatchedShortsWithChrome(createChrome());
  const payload = {contents: [{videoRenderer: {videoId: "ReelShort11", navigationEndpoint: {reelWatchEndpoint: {videoId: "ReelShort11"}}}}]};
  const requests = createFetch([okPage(payload), okPage(payload), okPage(payload)]);
  const opts = {...auth, apiKey: "fixture", clientVersion: "fixture", now, fetchImpl: requests.fetchImpl};
  const first = await api.syncHistory(opts);
  assert.equal(first.historyIncomplete, true);
  assert.equal(first.percents.ReelShort11, undefined);
  const all = await api.syncHistory({...opts, now: now + 1_000, historyMonths: "all", reason: "settings"});
  assert.equal(requests.requests.length, 2);
  assert.equal(requests.requests[1].browseId, "FEhistory");
  assert.equal(all.percents.ReelShort11, 100);
  const narrow = await api.syncHistory({...opts, now: now + 2_000, historyMonths: 1, reason: "settings"});
  assert.equal(narrow.percents.ReelShort11, 100);
});

test("expired empty-history catch-up preserves the original lower day", async () => {
  const now = Date.UTC(2023, 10, 14, 12);
  const api = loadWatchedShortsWithChrome(createChrome());
  const opts = {...auth, apiKey: "fixture", clientVersion: "fixture", now};
  await api.syncHistory({...opts, fetchImpl: createFetch([okPage({contents: []})]).fetchImpl});
  const failed = createFetch([okPage(historyPage(["ReelShort11"], "expired")), {ok: false, status: 400}]);
  const first = await withSilentWarn(() => api.syncHistory({...opts, now: now + 86_400_000, fetchImpl: failed.fetchImpl}));
  assert.equal(first.refreshSinceDay, "2023-11-14");
  const retry = createFetch([
    okPage(historyPage(["ReelShort11"], "gap")),
    okPage(historyPage(["UrlShort111"], null, "Yesterday")),
  ]);
  const result = await api.syncHistory({...opts, now: now + 86_431_000, fetchImpl: retry.fetchImpl});
  assert.equal(retry.requests.length, 2);
  assert.equal(result.percents.UrlShort111, 100);
});

test("an uncertain backfill page stays checkpointed until delayed retry repairs it", async () => {
  const now = Date.UTC(2023, 10, 14, 12);
  const api = loadWatchedShortsWithChrome(createChrome());
  const uncertain = historyPage(["UrlShort111"], "older", "Unrecognized heading");
  const pages = createFetch([
    okPage(historyPage(["ReelShort11"], "checkpoint")), okPage(uncertain),
    okPage(historyPage(["ReelShort11"], "ignored")),
    okPage(historyPage(["UrlShort111"], null)),
  ]);
  const opts = {...auth, apiKey: "fixture", clientVersion: "fixture", now, fetchImpl: pages.fetchImpl};
  const partial = await api.syncHistory(opts);
  assert.equal(pages.requests.length, 2);
  assert.equal(partial.continuationToken, "checkpoint");
  assert.equal(partial.historyIncomplete, true);
  await api.syncHistory({...opts, now: now + 1_000});
  assert.equal(pages.requests.length, 2);
  const repaired = await api.syncHistory({...opts, now: now + 601_000});
  assert.equal(pages.requests[3].continuation, "checkpoint");
  assert.equal(repaired.percents.UrlShort111, 100);
  assert.equal(repaired.historyIncomplete, false);
  assert.equal(repaired.historyExhausted, true);
});

test("an uncertain head waits and All can retry it immediately", async () => {
  const now = Date.UTC(2023, 10, 14, 12);
  const api = loadWatchedShortsWithChrome(createChrome());
  const bad = historyPage(["ReelShort11"], "older", "Unrecognized heading");
  const pages = createFetch([okPage(bad), okPage(bad), okPage(historyPage(["UrlShort111"], null))]);
  const opts = {...auth, apiKey: "fixture", clientVersion: "fixture", now, fetchImpl: pages.fetchImpl};
  const partial = await api.syncHistory(opts);
  assert.equal(partial.uncertainHeadAt, now);
  assert.equal(pages.requests.length, 1);
  await api.syncHistory({...opts, now: now + 1_000});
  assert.equal(pages.requests.length, 1);
  const all = await api.syncHistory({...opts, historyMonths: "all", reason: "settings", now: now + 2_000});
  assert.equal(all.percents.ReelShort11, 100);
  assert.equal(all.percents.UrlShort111, 100);
  assert.equal(all.uncertainHeadAt, 0);
});

test("an uncertain refresh page is retried before matching its anchor", async () => {
  const now = Date.UTC(2023, 10, 14, 12);
  const api = loadWatchedShortsWithChrome(createChrome());
  const opts = {...auth, apiKey: "fixture", clientVersion: "fixture", now};
  await api.syncHistory({...opts, fetchImpl: createFetch([okPage(historyPage(["ReelShort11"], null))]).fetchImpl});
  const pages = createFetch([
    okPage(historyPage(["UrlShort111"], "gap")),
    okPage(historyPage(["ReelShort11"], null, "Unrecognized heading")),
    okPage(historyPage(["P0000000001", "ReelShort11"], null)),
  ]);
  const next = {...opts, now: now + 601_000, fetchImpl: pages.fetchImpl};
  const partial = await api.syncHistory(next);
  assert.equal(partial.refreshToken, "gap");
  await api.syncHistory({...next, now: next.now + 1_000});
  assert.equal(pages.requests.length, 2);
  const repaired = await api.syncHistory({...next, now: next.now + 601_000});
  assert.equal(pages.requests[2].continuation, "gap");
  assert.equal(repaired.percents.P0000000001, 100);
  assert.equal(repaired.refreshToken, null);
  assert.equal(repaired.historyIncomplete, false);
});

test("a stale head response is discarded after a range change", async () => {
  const now = Date.UTC(2023, 10, 14, 12);
  const api = loadWatchedShortsWithChrome(createChrome());
  let current = true;
  const stale = createFetch([okPage(historyPage(["ReelShort11"], null, "May 1, 2023"))]);
  const opts = {...auth, apiKey: "fixture", clientVersion: "fixture", now, historyMonths: 12,
    isRangeCurrent: () => current, fetchImpl: async (...args) => { const result = await stale.fetchImpl(...args); current = false; return result; }};
  const discarded = await api.syncHistory(opts);
  assert.equal(discarded.percents.ReelShort11, undefined);
  assert.equal(discarded.lastRecentFetchAt, 0);
  const fresh = createFetch([okPage(historyPage(["UrlShort111"], null))]);
  const next = await api.syncHistory({...opts, now: now + 1_000, historyMonths: 1, reason: "settings", isRangeCurrent: () => true, fetchImpl: fresh.fetchImpl});
  assert.equal(next.percents.UrlShort111, 100);
  assert.equal(fresh.requests.length, 1);
  await api.syncHistory({...opts, now: now + 2_000, historyMonths: 1, isRangeCurrent: () => true, fetchImpl: fresh.fetchImpl});
  assert.equal(fresh.requests.length, 1);
});

test("a stale continuation response keeps its input cursor and discards IDs", async () => {
  const now = Date.UTC(2023, 10, 14, 12);
  const api = loadWatchedShortsWithChrome(createChrome());
  let current = true;
  const pages = createFetch([okPage(historyPage(["ReelShort11"], "checkpoint")), okPage(historyPage(["UrlShort111"], null, "May 1, 2023"))]);
  const opts = {...auth, apiKey: "fixture", clientVersion: "fixture", now, historyMonths: 12,
    isRangeCurrent: () => current, fetchImpl: async (...args) => { const result = await pages.fetchImpl(...args); if (pages.requests.length === 2) current = false; return result; }};
  const discarded = await api.syncHistory(opts);
  assert.equal(discarded.percents.ReelShort11, 100);
  assert.equal(discarded.percents.UrlShort111, undefined);
  assert.equal(discarded.continuationToken, "checkpoint");
  const fresh = createFetch([okPage(historyPage(["BadgeShort1"], null))]);
  const next = await api.syncHistory({...opts, now: now + 1_000, historyMonths: 1, reason: "settings", isRangeCurrent: () => true, fetchImpl: fresh.fetchImpl});
  assert.equal(fresh.requests[0].continuation, "checkpoint");
  assert.equal(next.percents.BadgeShort1, 100);
});
