const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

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
