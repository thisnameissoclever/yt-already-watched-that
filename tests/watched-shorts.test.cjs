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
  // Node 24 strict deepEqual rejects objects created by vm.createContext.
  new Function(
    "globalThis",
    "console",
    fs.readFileSync(path.join(__dirname, "..", "watched-shorts.js"), "utf8"),
  )(context, console);
  return context.YAWTWatchedShorts;
}

const historyPayload = {
  header: {
    continuationItemRenderer: {
      continuationEndpoint: { continuationCommand: { token: "too-early" } },
    },
  },
  contents: [
    { chipCloudChipRenderer: { text: { simpleText: "Shorts" } } },
    {
      videoRenderer: {
        videoId: "ReelShort11",
        navigationEndpoint: { reelWatchEndpoint: { videoId: "ReelShort11" } },
      },
    },
    {
      videoRenderer: {
        videoId: "UrlShort111",
        navigationEndpoint: {
          commandMetadata: { webCommandMetadata: { url: "/shorts/UrlShort111" } },
        },
      },
    },
    {
      videoRenderer: {
        videoId: "BadgeShort1",
        badges: [{ metadataBadgeRenderer: { label: "Shorts" } }],
        navigationEndpoint: {
          commandMetadata: { webCommandMetadata: { url: "/watch?v=BadgeShort1" } },
        },
      },
    },
    {
      videoRenderer: {
        videoId: "RegularVid1",
        navigationEndpoint: {
          commandMetadata: { webCommandMetadata: { url: "/watch?v=RegularVid1" } },
        },
      },
    },
    {
      continuationItemRenderer: {
        continuationEndpoint: { continuationCommand: { token: "page-2" } },
      },
    },
  ],
};

test("parseHistoryBrowse keeps Shorts ids and the last continuation token", () => {
  const parsed = loadWatchedShorts().parseHistoryBrowse(historyPayload);
  assert.equal(parsed.recognized, true);
  assert.deepEqual(parsed.videoIds, ["ReelShort11", "UrlShort111", "BadgeShort1"]);
  assert.equal(parsed.continuationToken, "page-2");
});

test("parseHistoryBrowse reads a continuationItemViewModel token", () => {
  const parsed = loadWatchedShorts().parseHistoryBrowse({
    contents: [],
    continuationItemViewModel: {
      continuationEndpoint: { continuationCommand: { token: "view-model-token" } },
    },
  });
  assert.equal(parsed.recognized, true);
  assert.deepEqual(parsed.videoIds, []);
  assert.equal(parsed.continuationToken, "view-model-token");
});

test("a watch row titled Shorts is not stored without a Shorts badge", () => {
  const parsed = loadWatchedShorts().parseHistoryBrowse({
    contents: [
      {
        videoRenderer: {
          videoId: "TitleShort1",
          title: { simpleText: "Shorts" },
          navigationEndpoint: {
            commandMetadata: { webCommandMetadata: { url: "/watch?v=TitleShort1" } },
          },
        },
      },
      {
        videoRenderer: {
          videoId: "BadgeShort1",
          badges: [{ metadataBadgeRenderer: { label: "Shorts" } }],
        },
      },
    ],
  });
  assert.deepEqual(parsed.videoIds, ["BadgeShort1"]);
});

test("parseHistoryBrowse rejects a payload with no item list and no token", () => {
  const parsed = loadWatchedShorts().parseHistoryBrowse({ responseContext: {} });
  assert.deepEqual(parsed, { recognized: false, videoIds: [], continuationToken: null });
});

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

function loadWatchedShortsWithChrome(chrome) {
  const context = { console, chrome, globalThis: null };
  context.globalThis = context;
  // Node 24 strict deepEqual rejects objects created by vm.createContext.
  // Run in this realm and close over chrome so storage.local stays reachable.
  new Function(
    "globalThis",
    "console",
    "chrome",
    fs.readFileSync(path.join(__dirname, "..", "watched-shorts.js"), "utf8"),
  )(context, console, chrome);
  return context.YAWTWatchedShorts;
}

function historyPage(ids, token) {
  return {
    contents: ids.map((id) => ({
      videoRenderer: {
        videoId: id,
        navigationEndpoint: { reelWatchEndpoint: { videoId: id } },
      },
    })),
    ...(token ? {
      continuationItemRenderer: {
        continuationEndpoint: { continuationCommand: { token } },
      },
    } : {}),
  };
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

test("syncHistory merges history at 100, keeps the backfill token, and stops after 20 pages", async () => {
  const chrome = createChrome();
  const api = loadWatchedShortsWithChrome(chrome);
  const pages = [okPage(historyPage(["ReelShort11"], "backfill-1"))];
  for (let index = 1; index <= 20; index += 1) {
    const token = index === 20 ? null : "backfill-" + (index + 1);
    pages.push(okPage(historyPage(["P" + String(index).padStart(10, "0")], token)));
  }
  pages.push(okPage(historyPage(["PastBudget1"], "should-not-run")));
  const { fetchImpl, requests } = createFetch(pages);

  const first = await api.syncHistory({
    ...auth,
    apiKey: "fixture",
    clientVersion: "fixture",
    reason: "startup",
    fetchImpl,
    now: 1_000,
  });

  assert.equal(first.percents.ReelShort11, 100);
  assert.equal(first.percents.P0000000001, 100);
  assert.equal(first.percents.PastBudget1, undefined);
  assert.equal(first.continuationToken, null);
  assert.equal(first.backfillComplete, true);
  assert.equal(first.lastRecentFetchAt, 1_000);
  assert.equal(first.syncLockUntil, 0);
  assert.equal(requests.length, 21);
  assert.equal(requests[0].browseId, "FEhistory");
  assert.equal(requests[0].continuation, undefined);
  assert.equal(requests[1].continuation, "backfill-1");
  assert.equal(requests[0].context.client.clientName, "WEB");
  assert.equal(requests[0].context.client.clientVersion, "fixture");
});

test("a recent refresh does not move an existing backfill cursor", async () => {
  const chrome = createChrome({
    watchedShorts: {
      percents: { ReelShort11: 100 },
      continuationToken: "saved-token",
      backfillComplete: false,
      lastRecentFetchAt: 0,
      syncLockUntil: 0,
    },
  });
  const api = loadWatchedShortsWithChrome(chrome);
  const { fetchImpl, requests } = createFetch([
    okPage(historyPage(["UrlShort111"], "newest-token")),
    { ok: false, status: 500, async json() { return { error: true }; } },
  ]);

  const next = await withSilentWarn(() => api.syncHistory({
    ...auth,
    apiKey: "fixture",
    clientVersion: "fixture",
    reason: "interval",
    fetchImpl,
    now: 2_000,
  }));

  assert.equal(next.percents.ReelShort11, 100);
  assert.equal(next.percents.UrlShort111, 100);
  assert.equal(next.continuationToken, "saved-token");
  assert.equal(next.backfillComplete, false);
  assert.equal(requests[1].continuation, "saved-token");
  assert.deepEqual(requests[1].browseId, undefined);
});

test("an unrecognized history page leaves the saved record alone", async () => {
  const saved = {
    percents: { ReelShort11: 100 },
    continuationToken: "saved-token",
    backfillComplete: false,
    lastRecentFetchAt: 0,
    syncLockUntil: 0,
  };
  const chrome = createChrome({ watchedShorts: saved });
  const api = loadWatchedShortsWithChrome(chrome);
  const { fetchImpl, requests } = createFetch([
    okPage({ responseContext: {} }),
  ]);

  const next = await withSilentWarn(() => api.syncHistory({
    ...auth,
    apiKey: "fixture",
    clientVersion: "fixture",
    reason: "startup",
    fetchImpl,
    now: 1_000,
  }));

  assert.equal(requests.length >= 1, true);
  assert.equal(next.percents.ReelShort11, 100);
  assert.equal(next.continuationToken, "saved-token");
  assert.equal(next.backfillComplete, false);
  assert.equal(next.lastRecentFetchAt, 0);
});

test("notePlayback never lowers a stored percent and a held lock skips sync", async () => {
  const chrome = createChrome({
    watchedShorts: {
      percents: { ReelShort11: 100 },
      continuationToken: null,
      backfillComplete: true,
      lastRecentFetchAt: 10_000,
      syncLockUntil: 20_000,
    },
  });
  const api = loadWatchedShortsWithChrome(chrome);
  await api.notePlayback("ReelShort11", 40);
  await api.notePlayback("UrlShort111", 40);
  const { fetchImpl, requests } = createFetch([]);
  const skipped = await api.syncHistory({
    ...auth,
    apiKey: "fixture",
    clientVersion: "fixture",
    reason: "startup",
    fetchImpl,
    now: 15_000,
  });

  assert.equal(skipped.percents.ReelShort11, 100);
  assert.equal(skipped.percents.UrlShort111, 40);
  assert.equal(requests.length, 0);
});

test("leaving the player refreshes recent history after 30 seconds without resetting a fresh 10 minute cursor", async () => {
  const chrome = createChrome({
    watchedShorts: {
      percents: {},
      continuationToken: "saved-token",
      backfillComplete: true,
      lastRecentFetchAt: 1_000,
      syncLockUntil: 0,
    },
  });
  const api = loadWatchedShortsWithChrome(chrome);
  const early = createFetch([okPage(historyPage(["ReelShort11"], "ignored"))]);
  await api.syncHistory({
    ...auth,
    apiKey: "fixture",
    clientVersion: "fixture",
    reason: "leave",
    fetchImpl: early.fetchImpl,
    now: 20_000,
  });
  assert.equal(early.requests.length, 0);

  const due = createFetch([okPage(historyPage(["ReelShort11"], "ignored"))]);
  const next = await api.syncHistory({
    ...auth,
    apiKey: "fixture",
    clientVersion: "fixture",
    reason: "leave",
    fetchImpl: due.fetchImpl,
    now: 31_000,
  });
  assert.equal(due.requests.length, 1);
  assert.equal(due.requests[0].browseId, "FEhistory");
  assert.equal(next.continuationToken, "saved-token");
  assert.equal(next.backfillComplete, true);
  assert.equal(next.percents.ReelShort11, 100);
});

test("an unrecognized backfill page is requested once and clears the saved token", async () => {
  const chrome = createChrome({
    watchedShorts: {
      percents: { ReelShort11: 100 },
      continuationToken: "saved-token",
      backfillComplete: false,
      lastRecentFetchAt: 50_000,
      syncLockUntil: 0,
    },
  });
  const api = loadWatchedShortsWithChrome(chrome);
  const pages = [];
  for (let index = 0; index < 20; index += 1) {
    pages.push(okPage({ responseContext: {} }));
  }
  const { fetchImpl, requests } = createFetch(pages);

  const next = await api.syncHistory({
    ...auth,
    apiKey: "fixture",
    clientVersion: "fixture",
    reason: "interval",
    fetchImpl,
    now: 50_000,
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].continuation, "saved-token");
  assert.equal(next.continuationToken, null);
  assert.equal(next.backfillComplete, false);
  assert.equal(next.percents.ReelShort11, 100);
  assert.equal(next.lastRecentFetchAt, 50_000);
  assert.equal(next.syncLockUntil, 0);
});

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

function staleTokenChrome() {
  return createChrome({
    watchedShorts: {
      percents: { ReelShort11: 100 },
      continuationToken: "stale-token",
      backfillComplete: false,
      lastRecentFetchAt: 50_000,
      syncLockUntil: 0,
    },
  });
}

async function syncOnce(api, fetchImpl, now = 50_000) {
  return withSilentWarn(() => api.syncHistory({
    ...auth,
    apiKey: "fixture",
    clientVersion: "fixture",
    reason: "interval",
    fetchImpl,
    now,
  }));
}

test("a 4xx on a continuation clears the token and keeps percents and backfillComplete", async () => {
  for (const status of [400, 403, 404, 499]) {
    const api = loadWatchedShortsWithChrome(staleTokenChrome());
    const { fetchImpl, requests } = createFetch([{ ok: false, status, async json() { return {}; } }]);
    const next = await syncOnce(api, fetchImpl);
    assert.equal(requests.length, 1);
    assert.equal(next.continuationToken, null);
    assert.equal(next.backfillComplete, false);
    assert.equal(next.percents.ReelShort11, 100);
    assert.equal(next.syncLockUntil, 0);
  }
});

test("a 5xx, 408, 429 or a thrown fetch on a continuation keeps the token", async () => {
  const failures = [
    async () => ({ ok: false, status: 503, async json() { return {}; } }),
    async () => ({ ok: false, status: 408, async json() { return {}; } }),
    async () => ({ ok: false, status: 429, async json() { return {}; } }),
    async () => { throw new TypeError("network down"); },
  ];
  for (const fetchImpl of failures) {
    const api = loadWatchedShortsWithChrome(staleTokenChrome());
    const next = await syncOnce(api, fetchImpl);
    assert.equal(next.continuationToken, "stale-token");
    assert.equal(next.backfillComplete, false);
    assert.equal(next.percents.ReelShort11, 100);
  }
});

test("after a stale token is cleared the next due sync reseeds it and continues", async () => {
  const api = loadWatchedShortsWithChrome(staleTokenChrome());
  const cleared = await syncOnce(api, createFetch([
    { ok: false, status: 400, async json() { return {}; } },
  ]).fetchImpl);
  assert.equal(cleared.continuationToken, null);

  const { fetchImpl, requests } = createFetch([
    okPage(historyPage(["UrlShort111"], "fresh-token")),
    okPage(historyPage(["BadgeShort1"], null)),
  ]);
  const next = await syncOnce(api, fetchImpl, 50_000 + 11 * 60_000);
  assert.equal(requests[0].browseId, "FEhistory");
  assert.equal(requests[1].continuation, "fresh-token");
  assert.equal(next.percents.UrlShort111, 100);
  assert.equal(next.percents.BadgeShort1, 100);
  assert.equal(next.continuationToken, null);
  assert.equal(next.backfillComplete, true);
});
