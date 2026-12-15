const assert = require("node:assert/strict");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { chromium } = require("playwright");

const source = path.resolve(process.env.YAWT_EXTENSION_DIR || path.join(__dirname, ".."));
const origin = "https://www.youtube.com";
const progress = {
  legacy: ["ytd-thumbnail-overlay-resume-playback-renderer", 'id="progress"'],
  lockup: [
    "yt-thumbnail-overlay-progress-bar-view-model",
    'class="ytThumbnailOverlayProgressBarHostWatchedProgressBarSegment"',
  ],
  resume: [
    "ytw-thumbnail-overlay-resume-playback-renderer",
    'class="ytwThumbnailOverlayResumePlaybackRendererThumbnailOverlayResumePlaybackProgress"',
  ],
};
let browser;
let youtube;
let options;
let extensionUrl;
let fixture;
let metadataRequests = [];
let browseRequests = [];
let browseHeaders = [];
let browseQueue = [];
let browseGate = null;
const pageErrors = [];

function card(tag, id, format = "lockup", percent = 90, attributes = "") {
  const [overlay, segment] = progress[format];
  const bar = percent === null ? "" : (
    '<' + overlay + '><div ' + segment + ' style="width: ' + percent + '%"></div></' + overlay + '>'
  );
  return '<' + tag + ' id="' + id + '" ' + attributes + '>' +
    '<a href="/watch?v=' + id + '">' + id + '</a>' + bar + '</' + tag + '>';
}

function short(id) {
  return '<yt-shorts-lockup-view-model id="' + id + '">' +
    '<a class="reel-item-endpoint" aria-hidden="true" href="/shorts/' + id + '">' +
    '<yt-thumbnail-view-model style="position:relative;width:160px;height:240px"></yt-thumbnail-view-model></a>' +
    '<h3><a href="/shorts/' + id + '">Short</a></h3>' +
    '<div class="shortsLockupViewModelHostMetadataSubhead" title="Original title">' +
    '<span>123 views</span></div></yt-shorts-lockup-view-model>';
}

async function openYouTube(url, html) {
  fixture = html;
  await youtube.goto(origin + url, { waitUntil: "domcontentloaded" });
  await youtube.locator("#yawt-extension-style").waitFor({ state: "attached" });
}

async function expectHidden(id, hidden) {
  const selector = "#" + id + (hidden ? '[data-yawt-hidden="true"]' : ":not([data-yawt-hidden])");
  await youtube.locator(selector).waitFor({ state: "attached" });
  assert.equal(await youtube.locator("#" + id).isVisible(), !hidden, id);
}

async function setSettings(values) {
  await options.evaluate((values) => chrome.storage.sync.set(values), values);
}

async function storeShorts(percents) {
  await options.evaluate(async (percents) => {
    await chrome.storage.local.set({
      watchedShorts: {
        percents,
        continuationToken: null,
        backfillComplete: true,
        lastRecentFetchAt: Date.now(),
        syncLockUntil: 0,
      },
    });
  }, percents);
}

before(async () => {
  browser = await chromium.launchPersistentContext("", {
    channel: "chromium",
    executablePath: process.env.YAWT_CHROMIUM_PATH,
    headless: true,
    timeout: 10000,
    args: [
      "--disable-extensions-except=" + source,
      "--load-extension=" + source,
      "--renderer-process-limit=2",
      "--disable-gpu",
      "--js-flags=--max-old-space-size=128",
    ],
  });
  browser.setDefaultTimeout(2500);
  browser.on("page", (page) => page.on("pageerror", (error) => pageErrors.push(error.message)));
  const extensions = browser.pages()[0];
  await extensions.goto("chrome://extensions/");
  const item = extensions.locator("extensions-item").filter({ hasText: "Stop YouTube Reruns" });
  extensionUrl = "chrome-extension://" + await item.getAttribute("id");
  options = await browser.newPage();
  await options.goto(extensionUrl + "/options.html");
  youtube = await browser.newPage();
  await browser.route(origin + "/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.isNavigationRequest()) {
      await route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><style>body{margin:0} body *{display:block}</style>' + fixture,
      });
    } else if (url.pathname === "/youtubei/v1/player") {
      metadataRequests.push("player");
      const { videoId } = request.postDataJSON();
      const videoDetails = { videoId, author: "Fixture Channel" };
      if (videoId === "player_short") {
        videoDetails.channelId = "UC1234567890123456789012";
        videoDetails.lengthSeconds = "65";
      }
      await route.fulfill({ json: { videoDetails, microformat: {
        playerMicroformatRenderer: videoId === "player_short" ? { publishDate: "2020-01-02" } : {},
      } } });
    } else if (url.pathname.startsWith("/shorts/")) {
      metadataRequests.push(url.pathname);
      if (url.pathname === "/shorts/short_page_unavailable") {
        await route.abort("failed");
      } else if (url.pathname === "/shorts/legacy_short") {
        await route.fulfill({
          contentType: "text/html",
          body: '<script>var ytInitialPlayerResponse = {"publishDate":"2020-01-02","ownerChannelName":"Legacy Channel"};</script>',
        });
      } else if (url.pathname === "/shorts/partial_page_short") {
        const response = {
          videoDetails: { videoId: "partial_page_short", lengthSeconds: "43", author: "" },
          microformat: { playerMicroformatRenderer: {
            publishDate: "", ownerChannelName: " ", ownerProfileUrl: "http://www.youtube.com/@PartialChannel",
          } },
          title: 'A brace and a quote in the title: };"',
        };
        await route.fulfill({
          contentType: "text/html",
          body: "<script>var ytInitialPlayerResponse = " + JSON.stringify(response) + "; window.playerReady = true;</script>" +
            '<script>var pageMetadata = {"uploadDate":"2020-01-02","ownerChannelName":"Partial Channel"};</script>',
        });
      } else if (url.pathname === "/shorts/mismatched_short") {
        await route.fulfill({
          contentType: "text/html",
          body: '<script>var ytInitialPlayerResponse = {"videoDetails":{"videoId":"different_short","lengthSeconds":"98"},' +
            '"publishDate":"2020-01-02","ownerChannelName":"Wrong Channel"}; window.playerReady = true;</script>',
        });
      } else {
        const videoId = url.pathname.slice("/shorts/".length);
        const videoDetails = { videoId, lengthSeconds: videoId === "replacement_short" ? "121" : "42" };
        const playerMicroformatRenderer = {
          publishDate: "2020-01-02",
          ownerChannelName: "Page Channel",
          ownerProfileUrl: "http://www.youtube.com/@PageChannel",
        };
        if (videoId === "invalid_short") {
          videoDetails.lengthSeconds = "0";
          playerMicroformatRenderer.ownerProfileUrl = "https://example.com/@PageChannel";
        }
        const response = { videoDetails, microformat: { playerMicroformatRenderer } };
        await route.fulfill({
          contentType: "text/html",
          body: '<script>var ytInitialPlayerResponse = null;</script>' +
            '<script>var ytInitialPlayerResponse = ' + JSON.stringify(response) + ";</script>",
        });
      }
    } else if (url.pathname === "/youtubei/v1/browse") {
      browseRequests.push(request.postDataJSON());
      browseHeaders.push(request.headers());
      const next = browseQueue.shift();
      if (browseGate) {
        const gate = browseGate;
        browseGate = null;
        gate.started();
        await gate.wait;
      }
      if (!next) {
        await route.abort("failed");
        return;
      }
      await route.fulfill({
        status: next.status ?? 200,
        contentType: "application/json",
        body: JSON.stringify(next.body),
      });
    } else {
      await route.abort();
    }
  });
});

after(async () => {
  await browser?.close();
  assert.deepEqual(pageErrors, []);
});

test("Home honors the threshold, filters nested lockups once, and excludes unwatched videos", async () => {
  await setSettings({ showShortsPublishDates: false, thresholdPercent: 70 });
  await openYouTube("/", '<ytd-rich-item-renderer id="outer">' +
    card("yt-lockup-view-model", "exact", "lockup", 70) + '</ytd-rich-item-renderer>' +
    card("ytd-rich-item-renderer", "partial", "lockup", 60) +
    card("ytd-rich-item-renderer", "unwatched", "lockup", null) +
    card("ytd-rich-item-renderer", "finished", "lockup", 100));
  await expectHidden("outer", true);
  await expectHidden("finished", true);
  await expectHidden("partial", false);
  await expectHidden("unwatched", false);
  assert.equal(await youtube.locator('[data-yawt-hidden]').count(), 2);
  await setSettings({ enabledOnHome: false });
  await expectHidden("outer", false);
  await setSettings({ enabledOnHome: true });
  await expectHidden("outer", true);
  await setSettings({ thresholdPercent: 100 });
  await expectHidden("outer", false);
  await expectHidden("finished", true);
  await setSettings({ thresholdPercent: 0 });
  await expectHidden("partial", true);
  await expectHidden("unwatched", false);
  await setSettings({ enabledGlobally: false });
  await expectHidden("partial", false);
  await setSettings({ enabledGlobally: true, thresholdPercent: 70 });
});

test("Search handles the newer resume overlay when filtering is enabled", async () => {
  await setSettings({ enabledOnSearchResults: false });
  await openYouTube("/results?search_query=fixture", card("ytd-video-renderer", "result", "resume"));
  await expectHidden("result", false);
  await setSettings({ enabledOnSearchResults: true });
  await expectHidden("result", true);
  await setSettings({ enabledOnSearchResults: false });
  await expectHidden("result", false);
});

test("playlist pages filter legacy playlist video rows", async () => {
  await openYouTube("/playlist?list=fixture", card("ytd-playlist-video-renderer", "row", "legacy"));
  await expectHidden("row", true);
  await setSettings({ enabledOnPlaylistPage: false });
  await expectHidden("row", false);
  await setSettings({ enabledOnPlaylistPage: true });
});

test("Subscriptions updates existing bars and clears hidden state from recycled cards", async () => {
  await openYouTube("/feed/subscriptions", card("ytd-grid-video-renderer", "subscription", "legacy", 10));
  await youtube.locator('#subscription[data-yawt-managed="true"]').waitFor();
  await expectHidden("subscription", false);
  await youtube.locator("#progress").evaluate((bar) => { bar.style.width = "90%"; });
  await expectHidden("subscription", true);
  await youtube.locator("#subscription a").evaluate((link) => { link.href = "/shorts/recycled"; });
  await expectHidden("subscription", false);
  await youtube.locator("#subscription a").evaluate((link) => { link.href = "/watch?v=recycled"; });
  await expectHidden("subscription", true);
  await setSettings({ enabledOnSubscriptions: false });
  await expectHidden("subscription", false);
  await setSettings({ enabledOnSubscriptions: true });
});

test("channel Videos supports handle and legacy URL forms", async () => {
  for (const url of ["/@fixture/videos", "/channel/fixture/videos", "/user/fixture/videos", "/c/fixture/videos"]) {
    await openYouTube(url, card("ytd-grid-video-renderer", "upload"));
    await expectHidden("upload", true);
  }
  await setSettings({ enabledOnChannelVideos: false });
  await expectHidden("upload", false);
  await setSettings({ enabledOnChannelVideos: true });
});

test("channel Videos scrolling classifies new cards without rewriting unchanged cards", async () => {
  await setSettings({ thresholdPercent: 70, enabledOnChannelVideos: true });
  const oldCards = Array.from({ length: 12 }, (_, index) =>
    card("ytd-grid-video-renderer", "old_" + index, "legacy", 90)).join("");
  await openYouTube("/@fixture/videos", '<div id="uploads">' + oldCards + '</div>');
  await youtube.locator('#old_11[data-yawt-hidden="true"]').waitFor({ state: "attached" });

  await youtube.evaluate(() => {
    window.oldCardMutations = [];
    const oldCards = new Set(document.querySelectorAll('[id^="old_"]'));
    window.oldCardObserver = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (oldCards.has(mutation.target) && mutation.attributeName.startsWith("data-yawt-")) {
          window.oldCardMutations.push(mutation.target.id + ":" + mutation.attributeName);
        }
      }
    });
    window.oldCardObserver.observe(document.querySelector("#uploads"), {
      attributes: true, subtree: true,
    });
    window.dispatchEvent(new Event("scroll"));
    const container = document.querySelector("#uploads");
    for (let index = 0; index < 8; index++) {
      const placeholder = document.createElement("ytd-grid-video-renderer");
      placeholder.id = "new_" + index;
      container.append(placeholder);
    }
    const sentinel = document.createElement("ytd-grid-video-renderer");
    sentinel.id = "scroll_sentinel";
    sentinel.innerHTML = '<a href="/watch?v=scroll_sentinel">Sentinel</a>';
    container.append(sentinel);
  });
  // The sentinel establishes that the extension processed the scroll and append.
  await youtube.locator('#scroll_sentinel[data-yawt-managed="true"]').waitFor();
  assert.deepEqual(await youtube.evaluate(() => window.oldCardMutations), []);

  await youtube.evaluate(() => {
    for (let index = 0; index < 8; index++) {
      const root = document.querySelector("#new_" + index);
      root.innerHTML = '<a href="/watch?v=new_' + index + '">New title ' + index + '</a>' +
        '<ytd-thumbnail-overlay-resume-playback-renderer><div id="progress" style="width: 10%"></div>' +
        '</ytd-thumbnail-overlay-resume-playback-renderer>';
    }
  });
  await youtube.locator('#new_7[data-yawt-managed="true"]').waitFor();
  await youtube.evaluate(() => {
    for (let index = 0; index < 7; index++) {
      document.querySelector("#new_" + index + " #progress").style.width = "90%";
    }
  });
  await expectHidden("new_6", true);
  await expectHidden("new_7", false);
  assert.equal(await youtube.locator("#new_7 a").textContent(), "New title 7");
  for (let index = 0; index < 7; index++) await expectHidden("new_" + index, true);
  assert.deepEqual(await youtube.evaluate(() => {
    window.oldCardObserver.disconnect();
    return window.oldCardMutations;
  }), []);
});

test("appended Home and channel Shorts cards filter after the initial rendering callback", async () => {
  const homeCards = [
    { id: "regular11111", markup: card("ytd-rich-item-renderer", "regular11111", "lockup", 90),
      title: "regular11111", href: "/watch?v=regular11111", watched: true },
    { id: "regular22222", markup: card("ytd-rich-item-renderer", "regular22222", "lockup", null),
      title: "regular22222", href: "/watch?v=regular22222", watched: false },
    { id: "short111111", markup: short("short111111"),
      title: "Short", href: "/shorts/short111111", watched: true },
    { id: "short222222", markup: short("short222222"),
      title: "Short", href: "/shorts/short222222", watched: false },
  ];
  const channelCards = [
    { id: "short333333", markup: short("short333333"),
      title: "Short", href: "/shorts/short333333", watched: true },
    { id: "short444444", markup: short("short444444"),
      title: "Short", href: "/shorts/short444444", watched: false },
  ];
  const allCards = [...homeCards, ...channelCards];
  const assertAppendedCards = async (containerSelector, cards) => {
    const snapshot = await assertFirstFrame(containerSelector, cards.map((item) => item.markup).join(""),
      cards.map((item) => item.id));
    for (const item of cards) {
      assert.equal(snapshot[item.id].managed, null);
      assert.equal(snapshot[item.id].hidden, null);
      assert.equal(snapshot[item.id].title, item.title);
      assert.equal(snapshot[item.id].href, item.href);
    }
    for (const item of cards) {
      await youtube.locator("#" + item.id + '[data-yawt-managed="true"]').waitFor({ state: "attached" });
      await expectHidden(item.id, item.watched);
    }
  };
  const assertFirstFrame = async (containerSelector, markup, ids) => {
    await youtube.bringToFront();
    const observation = await youtube.evaluate(({ containerSelector, markup, ids }) => {
      const container = document.querySelector(containerSelector);
      container.insertAdjacentHTML("beforeend", markup);
      return new Promise((resolve) => requestAnimationFrame(() => {
        resolve(Object.fromEntries(ids.map((id) => {
          const item = document.getElementById(id);
          const link = item.querySelector("h3 a[href]") ?? item.querySelector("a[href]");
          return [id, {
            managed: item.getAttribute("data-yawt-managed"),
            hidden: item.getAttribute("data-yawt-hidden"),
            title: link.textContent.trim(),
            href: link.getAttribute("href"),
          }];
        })));
      }));
    }, { containerSelector, markup, ids });
    return observation;
  };

  const settingKeys = ["thresholdPercent", "showShortsPublishDates", "enabledOnHome", "enabledOnChannelVideos"];
  const originalSettings = await options.evaluate((keys) => chrome.storage.sync.get(keys), settingKeys);
  const originalShorts = await options.evaluate(async () => {
    const stored = await chrome.storage.local.get("watchedShorts");
    return stored.watchedShorts;
  });
  await storeShorts(Object.fromEntries(allCards.filter((item) => item.watched && item.href.startsWith("/shorts/"))
    .map((item) => [item.id, 100])));
  await setSettings({ thresholdPercent: 70, showShortsPublishDates: false,
    enabledOnHome: true, enabledOnChannelVideos: true });
  try {
    await openYouTube("/", '<div id="home-feed"></div>');
    await assertAppendedCards("#home-feed", homeCards);

    await openYouTube("/@fixture/shorts", '<div id="channel-shorts"></div>');
    await assertAppendedCards("#channel-shorts", channelCards);
  } finally {
    await options.evaluate(async ({ originalSettings, originalShorts, settingKeys }) => {
      await chrome.storage.sync.remove(settingKeys);
      await chrome.storage.sync.set(originalSettings);
      if (originalShorts === undefined) await chrome.storage.local.remove("watchedShorts");
      else await chrome.storage.local.set({ watchedShorts: originalShorts });
    }, { originalSettings, originalShorts, settingKeys });
  }
});

test("channel Videos keeps the popup count correct when a hidden card moves and is recycled", async () => {
  await setSettings({ thresholdPercent: 70, enabledOnChannelVideos: true });
  await openYouTube("/@fixture/videos", '<div id="first">' +
    card("ytd-grid-video-renderer", "moving", "legacy", 90) +
    card("ytd-grid-video-renderer", "staying", "legacy", 90) +
    '</div><div id="second"></div>');
  await expectHidden("moving", true);
  await expectHidden("staying", true);
  const expectPopupCount = async (count) => {
    const status = await options.evaluate(async (url) => {
      const [tab] = await chrome.tabs.query({ url });
      return chrome.tabs.sendMessage(tab.id, { type: "yawt:getPageStatus" });
    }, youtube.url());
    assert.equal(status.hiddenCount, count);
  };
  await expectPopupCount(2);

  await youtube.evaluate(() => {
    document.querySelector("#second").append(document.querySelector("#moving"));
    const sentinel = document.createElement("ytd-grid-video-renderer");
    sentinel.id = "move_sentinel";
    sentinel.innerHTML = '<a href="/watch?v=move_sentinel">Sentinel</a>';
    document.querySelector("#second").append(sentinel);
  });
  await youtube.locator('#move_sentinel[data-yawt-managed="true"]').waitFor();
  await expectPopupCount(2);
  await expectHidden("moving", true);

  await youtube.evaluate(() => {
    window.recycledCard = document.querySelector("#moving");
    window.recycledCard.remove();
  });
  await expectPopupCount(1);
  await youtube.evaluate(() => {
    window.recycledCard.querySelector("a").href = "/watch?v=recycled_upload";
    window.recycledCard.querySelector("a").textContent = "Recycled unwatched upload";
    window.recycledCard.querySelector("#progress").style.width = "10%";
    document.querySelector("#second").append(window.recycledCard);
  });
  await expectHidden("moving", false);
  assert.equal(await youtube.locator("#moving a").textContent(), "Recycled unwatched upload");
  await expectPopupCount(1);

  await youtube.locator("#moving #progress").evaluate((bar) => { bar.style.width = "90%"; });
  await expectHidden("moving", true);
  await expectPopupCount(2);
});

test("channel Home filters the Popular videos shelf and reports it in the popup", async () => {
  await setSettings({ thresholdPercent: 20, enabledOnHome: false });
  const shelf = '<ytd-shelf-renderer><h2>Popular videos</h2>' +
    '<yt-horizontal-list-renderer><div id="items">' +
    card("yt-lockup-view-model", "watched", "lockup", 100) +
    card("yt-lockup-view-model", "at_threshold", "lockup", 20) +
    card("yt-lockup-view-model", "below_threshold", "lockup", 19) +
    card("yt-lockup-view-model", "unwatched", "lockup", null) +
    '</div></yt-horizontal-list-renderer></ytd-shelf-renderer>';
  await openYouTube("/channel/UCkdgAA0rfK7lG5dv4o__Paw", shelf);
  const popup = await browser.newPage();
  try {
    await popup.goto(extensionUrl + "/popup.html");
    await youtube.bringToFront();
    await popup.reload();
    const status = popup.locator("#pageStatus");
    await status.filter({
      hasText: /2 watched videos hidden|This page is not currently filterable/,
    }).waitFor();
    assert.equal(await status.textContent(), "2 watched videos hidden on this page.");
    await expectHidden("watched", true);
    await expectHidden("at_threshold", true);
    await expectHidden("below_threshold", false);
    await expectHidden("unwatched", false);

    await popup.locator("#revealHidden").click();
    await expectHidden("watched", false);
    await expectHidden("at_threshold", false);
    await youtube.evaluate(() => {
      history.pushState(null, "", "/@fixture/videos");
      dispatchEvent(new Event("yt-navigate-finish"));
    });
    await expectHidden("watched", true);

    for (const url of ["/@fixture", "/@fixture/featured", "/channel/fixture/featured/",
      "/user/fixture", "/c/fixture/"]) {
      await openYouTube(url, shelf);
      await expectHidden("watched", true);
    }

    await setSettings({ enabledOnChannelVideos: false });
    await expectHidden("watched", false);
    await setSettings({ enabledOnChannelVideos: true });
    await expectHidden("watched", true);
    await youtube.evaluate(() => {
      history.pushState(null, "", "/@fixture/posts");
      dispatchEvent(new Event("yt-navigate-finish"));
    });
    await expectHidden("watched", false);
    await popup.reload();
    await popup.getByText("This page is not currently filterable.", { exact: true }).waitFor();
  } finally {
    await popup.close();
    await setSettings({ thresholdPercent: 70, enabledOnHome: true, enabledOnChannelVideos: true });
  }
});

test("watch-page recommendations and playlist toggles are independent", async () => {
  const watch = '<ytd-watch-next-secondary-results-renderer>' +
    card("yt-lockup-view-model", "recommendation") + '</ytd-watch-next-secondary-results-renderer>';
  await openYouTube("/watch?v=selected", watch);
  await expectHidden("recommendation", true);
  await openYouTube("/watch?v=selected&list=fixture", watch +
    '<ytd-playlist-panel-renderer id="playlist">' +
    card("ytd-playlist-panel-video-renderer", "selected", "legacy", 100, "selected") +
    card("ytd-playlist-panel-video-renderer", "upnext", "legacy") + '</ytd-playlist-panel-renderer>');
  await expectHidden("recommendation", true);
  await expectHidden("upnext", true);
  await expectHidden("selected", false);
  await youtube.evaluate(() => {
    document.querySelector("#selected").removeAttribute("selected");
    document.querySelector("#upnext").setAttribute("aria-current", "true");
  });
  await expectHidden("selected", true);
  await expectHidden("upnext", false);
  await youtube.evaluate(() => {
    document.querySelector("#selected").setAttribute("selected", "");
    document.querySelector("#upnext").removeAttribute("aria-current");
  });
  await setSettings({ enabledOnVideoPage: false });
  await expectHidden("recommendation", false);
  await expectHidden("upnext", true);
  await setSettings({ enabledOnWatchPagePlaylist: false, enabledOnVideoPage: true });
  await expectHidden("recommendation", true);
  await expectHidden("upnext", false);
  await setSettings({ enabledOnWatchPagePlaylist: true });
});

test("the extension popup counts and reveals hidden videos until YouTube navigates", async () => {
  await openYouTube("/", card("ytd-rich-item-renderer", "watched"));
  await expectHidden("watched", true);
  const popup = await browser.newPage();
  // A real toolbar popup leaves the YouTube tab active. Opening its HTML in a tab does not.
  await popup.goto(extensionUrl + "/popup.html");
  await youtube.bringToFront();
  await popup.reload();
  try {
    await popup.getByText("1 watched video hidden on this page.", { exact: true }).waitFor();
    await popup.locator("#thresholdPercent").fill("100");
    await expectHidden("watched", false);
    await popup.getByText("No watched videos hidden on this page.", { exact: true }).waitFor();
    await popup.locator("#thresholdPercent").fill("70");
    await expectHidden("watched", true);
    await popup.locator("#enabledGlobally").uncheck();
    await expectHidden("watched", false);
    await popup.locator("#enabledGlobally").check();
    await expectHidden("watched", true);
    await popup.locator("#revealHidden").click();
    await expectHidden("watched", false);
    await youtube.evaluate(() => {
      history.pushState(null, "", "/feed/subscriptions");
      dispatchEvent(new Event("yt-navigate-finish"));
    });
    await expectHidden("watched", true);
    await options.close();
    const optionsOpened = browser.waitForEvent("page");
    await popup.locator("#openOptions").click();
    options = await optionsOpened;
    await options.waitForURL(extensionUrl + "/options.html");
  } finally {
    await popup.close();
  }
});

test("Shorts combines player and page metadata and restores YouTube's text and tooltip", async () => {
  metadataRequests = [];
  await setSettings({ showShortsPublishDates: true });
  await openYouTube("/", '<script>window.fixture={"INNERTUBE_API_KEY":"fixture",' +
    '"INNERTUBE_CLIENT_VERSION":"fixture"};</script>' + short("short_fixture"));
  const subhead = youtube.locator("#short_fixture .shortsLockupViewModelHostMetadataSubhead");
  await youtube.getByText(/123 views.*years ago/).waitFor();
  const creator = youtube.getByRole("link", { name: /Fixture Channel.*Shorts/ });
  await creator.waitFor();
  assert.match(await creator.getAttribute("href"), /\/@PageChannel\/shorts$/);
  await youtube.getByText("0:42", { exact: true }).waitFor();
  assert.deepEqual(metadataRequests, ["player", "/shorts/short_fixture"]);
  await options.reload();
  await options.locator("#showShortsPublishDates").uncheck();
  await youtube.getByText("123 views", { exact: true }).waitFor();
  assert.equal(await subhead.getAttribute("title"), "Original title");
  assert.equal(await creator.count(), 0);
  assert.equal(await youtube.getByText("0:42", { exact: true }).count(), 0);
});

test("Shorts keeps available player metadata when the page request fails", async () => {
  metadataRequests = [];
  await setSettings({ showShortsPublishDates: true });
  await openYouTube("/", '<script>window.fixture={"INNERTUBE_API_KEY":"fixture",' +
    '"INNERTUBE_CLIENT_VERSION":"fixture"};</script>' + short("short_page_unavailable"));
  await youtube.getByText("Fixture Channel", { exact: true }).waitFor();
  assert.deepEqual(metadataRequests, ["player", "/shorts/short_page_unavailable"]);
});

test("Shorts keeps native metadata when YouTube reuses a card", async () => {
  await openYouTube("/", short("reused_short"));
  const subhead = youtube.locator("#reused_short .shortsLockupViewModelHostMetadataSubhead");
  await youtube.getByText(/123 views.*years ago/).waitFor();
  await youtube.locator("#reused_short").evaluate((root) => {
    root.querySelectorAll("a").forEach((link) => { link.href = "/shorts/replacement_short"; });
    const subhead = root.querySelector(".shortsLockupViewModelHostMetadataSubhead");
    subhead.title = "Replacement title";
    subhead.querySelector("span").innerHTML = "<em>456 views</em>";
  });
  await youtube.getByText(/456 views.*years ago/).waitFor();
  await youtube.getByText("2:01", { exact: true }).waitFor();
  assert.equal(await youtube.getByText("0:42", { exact: true }).count(), 0);
  await setSettings({ showShortsPublishDates: false });
  await subhead.and(youtube.locator('[title="Replacement title"]')).waitFor();
  assert.equal(await subhead.textContent(), "456 views");
  assert.equal(await subhead.getAttribute("title"), "Replacement title");
  assert.equal(await subhead.locator("em").count(), 1);
  assert.equal(await youtube.getByText("2:01", { exact: true }).count(), 0);
});

test("Search Shorts link directly to the creator’s Shorts and keep their playback links", async () => {
  metadataRequests = [];
  await setSettings({ showShortsPublishDates: true, enabledOnSearchResults: false });
  await openYouTube("/results?search_query=woodworking", '<script>window.fixture={"INNERTUBE_API_KEY":"fixture",' +
    '"INNERTUBE_CLIENT_VERSION":"fixture"};</script>' + '<grid-shelf-view-model>' +
    short("player_short").replaceAll("yt-shorts-lockup-view-model", "ytm-shorts-lockup-view-model") +
    "</grid-shelf-view-model>");
  const creator = youtube.getByRole("link", { name: /Fixture Channel.*Shorts/ });
  await creator.waitFor();
  assert.match(await creator.getAttribute("href"), /\/channel\/UC1234567890123456789012\/shorts$/);
  await youtube.locator("yt-thumbnail-view-model").getByText("1:05", { exact: true }).waitFor();
  assert.equal(await youtube.getByRole("link", { name: /^Short/ }).getAttribute("href"), "/shorts/player_short");
  assert.deepEqual(metadataRequests, ["player"]);
});

test("Channel Home links the shelf once and restores its heading on the Shorts tab and when disabled", async () => {
  await setSettings({ showShortsPublishDates: true });
  await openYouTube("/@PageChannel/featured", '<ytd-browse page-subtype="channels">' +
    '<h1 class="dynamicTextViewModelH1">Page Channel</h1>' +
    '<ytd-reel-shelf-renderer><h2><div id="title-text"><yt-formatted-string id="title">' +
    "Shorts</yt-formatted-string></div></h2>" + short("channel_short") +
    "</ytd-reel-shelf-renderer></ytd-browse>");
  const heading = youtube.getByRole("heading", { level: 2 });
  const creator = heading.getByRole("link", { name: /Page Channel.*Shorts/ });
  await creator.waitFor();
  assert.match(await creator.getAttribute("href"), /\/@PageChannel\/shorts$/);
  await youtube.getByText("0:42", { exact: true }).waitFor();
  assert.equal(await youtube.getByRole("link", { name: /Page Channel.*Shorts/ }).count(), 1);
  await youtube.evaluate(() => {
    history.pushState(null, "", "/@PageChannel/shorts");
    dispatchEvent(new Event("yt-navigate-finish"));
  });
  await creator.waitFor({ state: "detached" });
  await heading.getByText("Shorts", { exact: true }).waitFor();
  await youtube.getByText("0:42", { exact: true }).waitFor();
  await youtube.evaluate(() => {
    history.pushState(null, "", "/@PageChannel");
    dispatchEvent(new Event("yt-navigate-finish"));
  });
  await creator.waitFor();
  await setSettings({ showShortsPublishDates: false });
  await creator.waitFor({ state: "detached" });
  await heading.getByText("Shorts", { exact: true }).waitFor();
  assert.equal(await youtube.getByText("0:42", { exact: true }).count(), 0);
});

test("Search Shorts keep native metadata when duration or a safe creator destination is missing", async () => {
  await setSettings({ showShortsPublishDates: true });
  await openYouTube("/results", short("invalid_short"));
  await youtube.getByText("Page Channel", { exact: true }).waitFor();
  await youtube.getByText(/123 views.*years ago/).waitFor();
  assert.equal(await youtube.getByRole("link", { name: /Page Channel/ }).count(), 0);
  assert.equal(await youtube.locator("yt-thumbnail-view-model").textContent(), "");
});

test("Short pages preserve legacy metadata and fill gaps in partial player responses", async () => {
  await setSettings({ showShortsPublishDates: true });
  await openYouTube("/results", short("legacy_short") + short("partial_page_short") + short("mismatched_short"));
  const legacy = youtube.locator("#legacy_short");
  const partial = youtube.locator("#partial_page_short");
  await legacy.getByText("Legacy Channel", { exact: true }).waitFor();
  await legacy.getByText(/123 views.*years ago/).waitFor();
  const creator = partial.getByRole("link", { name: /Partial Channel.*Shorts/ });
  await creator.waitFor();
  assert.match(await creator.getAttribute("href"), /\/@PartialChannel\/shorts$/);
  await partial.getByText("0:43", { exact: true }).waitFor();
  await partial.getByText(/123 views.*years ago/).waitFor();
  const mismatch = youtube.locator("#mismatched_short");
  await mismatch.and(youtube.locator("[data-yawt-shorts-metadata]")).waitFor({ state: "attached" });
  assert.equal(await mismatch.textContent(), "Short123 views");
});

test("older saved playlist settings survive an upgrade", async () => {
  await options.evaluate(async () => {
    await chrome.storage.sync.remove("enabledOnWatchPagePlaylist");
    await chrome.storage.sync.set({ enabledOnWatchPlaylist: false, thresholdPercent: 50 });
  });
  await options.reload();
  await options.getByText("50%", { exact: true }).waitFor();
  assert.equal(await options.locator("#enabledOnWatchPagePlaylist").isChecked(), false);
});

test("stored Shorts hide at the threshold, count once, and skip metadata", async () => {
  metadataRequests = [];
  await storeShorts({ aaaaaaaaaaa: 100, bbbbbbbbbbb: 50 });
  await setSettings({ thresholdPercent: 100, showShortsPublishDates: true });
  const popup = await browser.newPage();
  try {
    await openYouTube("/", '<script>window.fixture={"INNERTUBE_API_KEY":"fixture",' +
      '"INNERTUBE_CLIENT_VERSION":"fixture"};</script>' +
      '<yt-shorts-lockup-view-model id="aaaaaaaaaaa" style="width:160px;height:240px"><a href="/shorts/aaaaaaaaaaa">' +
      '<yt-shorts-lockup-view-model id="nested_short"><a href="/shorts/aaaaaaaaaaa"></a>' +
      "</yt-shorts-lockup-view-model></a></yt-shorts-lockup-view-model>" +
      short("bbbbbbbbbbb"));
    await expectHidden("aaaaaaaaaaa", true);
    await expectHidden("bbbbbbbbbbb", false);
    assert.equal(await youtube.locator("#nested_short").getAttribute("data-yawt-hidden"), null);
    await popup.goto(extensionUrl + "/popup.html");
    await youtube.bringToFront();
    await popup.reload();
    await popup.getByText("1 watched video hidden on this page.", { exact: true }).waitFor();
    assert.deepEqual(metadataRequests, ["player", "/shorts/bbbbbbbbbbb"]);

    await popup.locator("#thresholdPercent").fill("50");
    await expectHidden("bbbbbbbbbbb", true);
    await popup.locator("#thresholdPercent").fill("0");
    await expectHidden("aaaaaaaaaaa", true);
    await popup.locator("#revealHidden").click();
    await expectHidden("aaaaaaaaaaa", false);
    await expectHidden("bbbbbbbbbbb", false);
  } finally {
    await popup.close();
    await setSettings({ thresholdPercent: 70, showShortsPublishDates: true });
    await options.evaluate(() => chrome.storage.local.remove("watchedShorts"));
  }
});

test("a card hides when either the progress bar or the stored Short matches", async () => {
  await storeShorts({ ccccccccccc: 100 });
  await setSettings({ thresholdPercent: 70 });
  try {
    await openYouTube("/", card("yt-lockup-view-model", "watchedbar1", "lockup", 90) +
      '<yt-lockup-view-model id="ccccccccccc"><a href="/watch?v=ccccccccccc">watch</a>' +
      '<a href="/shorts/ccccccccccc">short</a>' +
      '<yt-thumbnail-overlay-progress-bar-view-model><div class="ytThumbnailOverlayProgressBarHostWatchedProgressBarSegment" style="width: 10%"></div>' +
      "</yt-thumbnail-overlay-progress-bar-view-model></yt-lockup-view-model>");
    await expectHidden("watchedbar1", true);
    await expectHidden("ccccccccccc", true);
  } finally {
    await setSettings({ thresholdPercent: 70 });
    await options.evaluate(() => chrome.storage.local.remove("watchedShorts"));
  }
});

test("a stored Short reappears when the threshold rises above its percent", async () => {
  await storeShorts({ fffffffffff: 50 });
  await setSettings({ thresholdPercent: 50, showShortsPublishDates: false });
  try {
    await openYouTube("/", '<yt-shorts-lockup-view-model id="fffffffffff" style="width:160px;height:240px">' +
      '<a href="/shorts/fffffffffff">Short</a></yt-shorts-lockup-view-model>');
    await expectHidden("fffffffffff", true);
    await setSettings({ thresholdPercent: 100 });
    await expectHidden("fffffffffff", false);
  } finally {
    await setSettings({ thresholdPercent: 70, showShortsPublishDates: true });
    await options.evaluate(() => chrome.storage.local.remove("watchedShorts"));
  }
});

test("Shorts tabs follow their page toggles, and History and the player stay visible", async () => {
  await storeShorts({ aaaaaaaaaaa: 100 });
  await setSettings({
    thresholdPercent: 70,
    enabledOnSearchResults: false,
    enabledOnChannelVideos: true,
    enabledOnSubscriptions: true,
  });
  try {
    await openYouTube("/results?search_query=woodworking", short("aaaaaaaaaaa"));
    await expectHidden("aaaaaaaaaaa", false);
    await setSettings({ enabledOnSearchResults: true });
    await expectHidden("aaaaaaaaaaa", true);
    await setSettings({ enabledOnSearchResults: false });

    await openYouTube("/@name/shorts", short("aaaaaaaaaaa"));
    await expectHidden("aaaaaaaaaaa", true);
    await setSettings({ enabledOnChannelVideos: false });
    await expectHidden("aaaaaaaaaaa", false);
    await setSettings({ enabledOnChannelVideos: true });

    await openYouTube("/feed/subscriptions/shorts", short("aaaaaaaaaaa"));
    await expectHidden("aaaaaaaaaaa", true);
    await setSettings({ enabledOnSubscriptions: false });
    await expectHidden("aaaaaaaaaaa", false);

    await openYouTube("/feed/history", short("aaaaaaaaaaa"));
    await expectHidden("aaaaaaaaaaa", false);
    await openYouTube("/shorts/aaaaaaaaaaa", '<ytd-shorts id="aaaaaaaaaaa"><a href="/shorts/aaaaaaaaaaa">current</a></ytd-shorts>');
    await expectHidden("aaaaaaaaaaa", false);
  } finally {
    await setSettings({
      enabledOnSearchResults: false,
      enabledOnChannelVideos: true,
      enabledOnSubscriptions: true,
      thresholdPercent: 70,
    });
    await options.evaluate(() => chrome.storage.local.remove("watchedShorts"));
  }
});

test("history sync stores browse Shorts and a failed page keeps them", async () => {
  browseRequests = [];
  browseHeaders = [];
  browseQueue = [
    {
      body: {
        contents: [{ itemSectionRenderer: {
          header: { itemSectionHeaderRenderer: { title: { simpleText: "Today" } } },
          contents: [
          {
            videoRenderer: {
              videoId: "ReelShort11",
              navigationEndpoint: { reelWatchEndpoint: { videoId: "ReelShort11" } },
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
        ] } }, { continuationItemRenderer: {
          continuationEndpoint: { continuationCommand: { token: "page-2" } },
        } }],
      },
    },
    { status: 500, body: { error: true } },
  ];
  await options.evaluate(() => chrome.storage.local.remove("watchedShorts"));
  await setSettings({ enabledGlobally: true, showShortsPublishDates: false });
  await browser.addCookies([{ name: "SAPISID", value: "fixture-sapisid", url: origin }]);
  try {
    await openYouTube("/", '<script>window.fixture={"INNERTUBE_API_KEY":"fixture",' +
      '"INNERTUBE_CLIENT_VERSION":"fixture","SESSION_INDEX":0};</script>' + short("ReelShort11"));
    await expectHidden("ReelShort11", true);
    await options.waitForFunction(async () => {
      const { watchedShorts } = await chrome.storage.local.get("watchedShorts");
      return watchedShorts?.percents?.ReelShort11 === 100 && watchedShorts.syncLockUntil === 0;
    }, undefined, { polling: 25 });
    assert.equal(browseRequests[0].browseId, "FEhistory");
    assert.equal(browseRequests[1].continuation, "page-2");
    assert.equal(browseHeaders.length >= 2, true);
    for (const headers of browseHeaders) {
      assert.match(headers.authorization, /^SAPISIDHASH /);
      assert.equal(headers["x-goog-authuser"], "0");
    }
    const saved = await options.evaluate(async () => {
      const stored = await chrome.storage.local.get("watchedShorts");
      return stored.watchedShorts;
    });
    assert.equal(saved.percents.ReelShort11, 100);
    assert.equal(saved.percents.RegularVid1, undefined);
    assert.equal(saved.continuationToken, "page-2");

    browseRequests = [];
    await setSettings({ enabledGlobally: false });
    await openYouTube("/", '<script>window.fixture={"INNERTUBE_API_KEY":"fixture",' +
      '"INNERTUBE_CLIENT_VERSION":"fixture"};</script>' + short("ReelShort11"));
    await expectHidden("ReelShort11", false);
    assert.equal(browseRequests.length, 0);
  } finally {
    browseQueue = [];
    await browser.clearCookies({ name: "SAPISID" });
    await setSettings({ enabledGlobally: true, showShortsPublishDates: true });
    await options.evaluate(() => chrome.storage.local.remove("watchedShorts"));
  }
});


test("history range settings persist and the info control supports keyboard dismissal", async () => {
  await options.reload();
  const selector = options.locator("#shortsHistoryRange");
  const info = options.getByRole("button", { name: "About shortening the history range" });
  const detail = options.locator("#shortsRangeDetail");
  try {
    await selector.selectOption("6");
    await options.waitForFunction(async () => (await chrome.storage.sync.get("historyMonths")).historyMonths === 6);
    await options.reload();
    assert.equal(await selector.inputValue(), "6");
    await options.locator("#enabledGlobally").uncheck();
    await options.waitForFunction(async () => (await chrome.storage.sync.get("enabledGlobally")).enabledGlobally === false);
    assert.equal((await options.evaluate(() => chrome.storage.sync.get("historyMonths"))).historyMonths, 6);
    await options.locator("#enabledGlobally").check();
    await options.waitForFunction(async () => (await chrome.storage.sync.get("enabledGlobally")).enabledGlobally === true);
    await selector.focus();
    await options.keyboard.press("Shift+Tab");
    assert.equal(await info.evaluate((element) => document.activeElement === element), true);
    assert.equal(await detail.isVisible(), true);
    await options.keyboard.press("Escape");
    assert.equal(await detail.isVisible(), false);
    await selector.selectOption("all");
    await options.waitForFunction(async () => (await chrome.storage.sync.get("historyMonths")).historyMonths === "all");
    await options.reload();
    assert.equal(await selector.inputValue(), "all");
  } finally {
    await selector.selectOption("3");
    await options.waitForFunction(async () => (await chrome.storage.sync.get("historyMonths")).historyMonths === 3);
  }
});

test("channel Shorts respect dated history across continuation pages", async () => {
  const entry = (id) => ({ videoRenderer: { videoId: id,
    navigationEndpoint: { reelWatchEndpoint: { videoId: id } } } });
  const section = (title, entries) => ({ itemSectionRenderer: {
    header: { itemSectionHeaderRenderer: { title: { simpleText: title } } }, contents: entries,
  } });
  const older = new Date();
  older.setMonth(older.getMonth() - 5);
  const oldTitle = older.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
  const token = (value) => ({ continuationItemRenderer: {
    continuationEndpoint: { continuationCommand: { token: value } },
  } });
  browseRequests = [];
  browseQueue = [
    { body: { contents: [section("Today", [entry("RecentShort")]), token("dated-page-2")] } },
    { body: { onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: [
      section(oldTitle, [entry("OlderShort1")]), token("dated-page-3"),
    ] } }] } },
  ];
  await options.evaluate(() => chrome.storage.local.remove("watchedShorts"));
  await setSettings({ enabledGlobally: true, enabledOnChannelVideos: true, showShortsPublishDates: false, historyMonths: 3 });
  await browser.addCookies([{ name: "SAPISID", value: "fixture-sapisid", url: origin }]);
  try {
    const wrapper = (id) => '<ytd-rich-item-renderer id="card_' + id + '">' +
      '<ytm-shorts-lockup-view-model-v2><ytm-shorts-lockup-view-model><a href="/shorts/' + id + '">Short</a>' +
      '</ytm-shorts-lockup-view-model></ytm-shorts-lockup-view-model-v2></ytd-rich-item-renderer>';
    await openYouTube("/@albertatech/shorts", '<script>window.fixture={"INNERTUBE_API_KEY":"fixture",' +
      '"INNERTUBE_CLIENT_VERSION":"fixture"};</script>' + wrapper("RecentShort") + wrapper("OlderShort1"));
    await expectHidden("card_RecentShort", true);
    await options.waitForFunction(async () => {
      const { watchedShorts } = await chrome.storage.local.get("watchedShorts");
      return watchedShorts?.backfillComplete && watchedShorts.coveredThroughDay && watchedShorts.syncLockUntil === 0;
    }, undefined, { polling: 25 });
    await expectHidden("card_OlderShort1", false);
    assert.equal(browseRequests.length, 2);
    assert.equal(browseRequests[0].browseId, "FEhistory");
    assert.equal(browseRequests[1].continuation, "dated-page-2");
  } finally {
    browseQueue = [];
    await browser.clearCookies({ name: "SAPISID" });
    await setSettings({ showShortsPublishDates: true, historyMonths: 3 });
    await options.evaluate(() => chrome.storage.local.remove("watchedShorts"));
  }
});

test("changing the range during a history request applies the latest range and reopening stays quiet", async () => {
  const older = new Date();
  older.setMonth(older.getMonth() - 5);
  const date = older.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
  const historyPage = { contents: [{ itemSectionRenderer: {
    header: { itemSectionHeaderRenderer: { title: { simpleText: date } } },
    contents: [{ videoRenderer: { videoId: "OlderShort1",
      navigationEndpoint: { reelWatchEndpoint: { videoId: "OlderShort1" } } } }],
  } }] };
  let release;
  let requestStarted;
  const started = new Promise((resolve) => { requestStarted = resolve; });
  const wait = new Promise((resolve) => { release = resolve; });
  browseGate = { started: requestStarted, wait };
  browseRequests = [];
  browseQueue = [{ body: historyPage }, { body: historyPage }];
  await options.evaluate(() => chrome.storage.local.remove("watchedShorts"));
  await setSettings({ enabledGlobally: true, enabledOnChannelVideos: true, showShortsPublishDates: false, historyMonths: 3 });
  await browser.addCookies([{ name: "SAPISID", value: "fixture-sapisid", url: origin }]);
  try {
    await openYouTube("/@albertatech/shorts", '<script>window.fixture={"INNERTUBE_API_KEY":"fixture",' +
      '"INNERTUBE_CLIENT_VERSION":"fixture"};</script>' + short("OlderShort1"));
    await started;
    await setSettings({ historyMonths: 6 });
    await youtube.waitForTimeout(200);
    release();
    await expectHidden("OlderShort1", true);
    await options.waitForFunction(async () => {
      const { watchedShorts } = await chrome.storage.local.get("watchedShorts");
      return watchedShorts?.syncLockUntil === 0 && watchedShorts?.historyExhausted === true;
    });
    assert.equal(browseRequests.length, 2);
    await openYouTube("/@albertatech/shorts", '<script>window.fixture={"INNERTUBE_API_KEY":"fixture",' +
      '"INNERTUBE_CLIENT_VERSION":"fixture"};</script>' + short("OlderShort1"));
    await expectHidden("OlderShort1", true);
    await youtube.waitForTimeout(300);
    assert.equal(browseRequests.length, 2);
  } finally {
    release();
    browseGate = null;
    browseQueue = [];
    await browser.clearCookies({ name: "SAPISID" });
    await setSettings({ showShortsPublishDates: true, historyMonths: 3 });
    await options.evaluate(() => chrome.storage.local.remove("watchedShorts"));
  }
});

async function sampleShort(currentTime, duration) {
  await youtube.evaluate(async ({ currentTime, duration }) => {
    const video = document.querySelector("video");
    // The content script reads the media element's native duration and currentTime.
    // A page-world defineProperty does not cross into that isolated world.
    if (video.duration !== duration) {
      const mediaSource = new MediaSource();
      const sourceOpen = new Promise((resolve) => {
        mediaSource.addEventListener("sourceopen", resolve, { once: true });
      });
      video.src = URL.createObjectURL(mediaSource);
      await sourceOpen;
      mediaSource.duration = duration;
    }
    video.currentTime = currentTime;
    video.dispatchEvent(new Event("timeupdate"));
  }, { currentTime, duration });
}

async function waitForStoredPercent(id, percent) {
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    const stored = await options.evaluate(async () => {
      const result = await chrome.storage.local.get("watchedShorts");
      return result.watchedShorts?.percents ?? {};
    });
    if (stored[id] === percent) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(id + " was not stored at " + percent);
}

test("playing a Short stores the furthest point and a completed lap", async () => {
  await options.evaluate(() => chrome.storage.local.remove("watchedShorts"));
  await setSettings({ thresholdPercent: 70, enabledOnHome: false, showShortsPublishDates: false });
  try {
    await openYouTube("/shorts/ccccccccccc",
      '<ytd-shorts><video id="player"></video><a id="ccccccccccc" href="/shorts/ccccccccccc">current</a></ytd-shorts>');
    await sampleShort(8, 10);
    await waitForStoredPercent("ccccccccccc", 80);
    await setSettings({ enabledOnHome: true });
    await openYouTube("/", short("ccccccccccc"));
    await expectHidden("ccccccccccc", true);

    await setSettings({ thresholdPercent: 100 });
    await openYouTube("/shorts/ccccccccccc",
      '<ytd-shorts><video id="player"></video></ytd-shorts>');
    await sampleShort(9.2, 10);
    await sampleShort(0.2, 10);
    await waitForStoredPercent("ccccccccccc", 100);

    browseRequests = [];
    await openYouTube("/shorts/ddddddddddd", '<ytd-shorts><video id="player"></video></ytd-shorts>');
    const requestsAfterOpen = browseRequests.length;
    await youtube.evaluate(() => {
      history.pushState(null, "", "/shorts/eeeeeeeeeee");
      dispatchEvent(new Event("yt-navigate-finish"));
    });
    await youtube.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
    assert.equal(browseRequests.length, requestsAfterOpen);

    await setSettings({ enabledGlobally: false });
    await openYouTube("/shorts/fffffffffff", '<ytd-shorts><video id="player"></video></ytd-shorts>');
    await sampleShort(8, 10);
    await youtube.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
    const paused = await options.evaluate(async () => {
      const stored = await chrome.storage.local.get("watchedShorts");
      return stored.watchedShorts?.percents?.fffffffffff;
    });
    assert.equal(paused, undefined);
  } finally {
    await setSettings({ enabledGlobally: true, thresholdPercent: 70, enabledOnHome: true, showShortsPublishDates: true });
    await options.evaluate(() => chrome.storage.local.remove("watchedShorts"));
  }
});

test("swiping away stores the latest unflushed Short percent on the previous id", async () => {
  await options.evaluate(() => chrome.storage.local.remove("watchedShorts"));
  await setSettings({ thresholdPercent: 100, showShortsPublishDates: false });
  try {
    await openYouTube("/shorts/ggggggggggg",
      '<ytd-shorts><video id="player"></video></ytd-shorts>');
    await sampleShort(5, 10);
    await waitForStoredPercent("ggggggggggg", 50);
    await sampleShort(6, 10);
    await youtube.evaluate(() => {
      history.pushState(null, "", "/shorts/hhhhhhhhhhh");
      document.querySelector("video").currentTime = 0.2;
      document.querySelector("video").dispatchEvent(new Event("timeupdate"));
    });
    await waitForStoredPercent("ggggggggggg", 60);
    const nextPercent = await options.evaluate(async () => {
      const stored = await chrome.storage.local.get("watchedShorts");
      return stored.watchedShorts?.percents?.hhhhhhhhhhh;
    });
    assert.equal(nextPercent, undefined);
  } finally {
    await setSettings({ thresholdPercent: 70, showShortsPublishDates: true });
    await options.evaluate(() => chrome.storage.local.remove("watchedShorts"));
  }
});
