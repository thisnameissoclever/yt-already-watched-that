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
