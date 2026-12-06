# Watched Shorts

This document describes the original watched Shorts design. For the current history range, refresh behavior, and upgrade recovery, see [Watched Shorts in the README](../../../README.md#watched-shorts).

Stop YouTube Reruns hides a regular video when YouTube draws a watched-progress bar on its thumbnail. A Shorts card links to `/shorts/` and has no such bar, so the extension leaves it visible. YouTube still records those views in Watch History, and this browser can observe a Short while it plays.

This design adds both sources. History covers Shorts already watched on this account, including other devices. Live playback hides a Short in this browser as soon as it passes the existing threshold, without waiting for the next history refresh.

## Watched rule

Each stored Short has an integer percent from 1 to 100.

- A Short taken from Watch History is stored at 100. It is hidden at every threshold, including 100%. History reports that YouTube counted the view. It does not report a percentage.
- Playback in this browser stores the furthest point reached. The stored value is `Math.floor(currentTime / duration * 100)`, and at least 1 once `currentTime` is greater than 0. A later sighting never replaces a stored percent with a smaller one.
- A completed lap is 100%. Treat the lap as complete when `currentTime` is within 0.25 seconds of `duration`, or when `currentTime` drops by more than 1 second after the previous sample was at least 90% of `duration`.
- A card hides when its stored percent is greater than or equal to `thresholdPercent`. Threshold 0 hides every stored Short. The existing slider is unchanged and still applies to regular videos through the progress bar.

The Shorts player page records progress. It does not hide the Short that is playing. Time spent on the page is not a substitute when the video position cannot be read.

## Where cards hide

No new setting. Hiding follows the global switch, the existing page toggles, and temporary reveal.

| Page | Scope | Toggle |
| --- | --- | --- |
| Home, including Shorts shelves | `home` | Home |
| Subscriptions, including `/feed/subscriptions/shorts` | `subscriptions` | Subscriptions |
| Channel Home, Videos, and Shorts tab (`/@name/shorts`, plus `channel`, `user`, and `c`) | `channelVideos` | Channel |
| Search results | `searchResults` | Search, still off by default |
| Video suggestions, playlist page, and the playlist widget | existing scopes | existing toggles |

`getPageScope` keeps its current results for Home, search, watch, and playlist URLs. `/feed/subscriptions/shorts` returns `subscriptions`. A channel path ending in `/shorts` returns `channelVideos`, for `@name`, `channel`, `user`, and `c`.

A card is a Shorts card when it contains an `a[href*="/shorts/"]` link. Playlist rows and suggestions that only link to `/watch?v=` stay on the progress-bar path. If one card matches both rules, hide it when either rule says hide.

These pages do not hide Shorts cards:

- `/feed/history`
- `/shorts/VIDEO_ID`, the player

The popup's hidden count includes hidden Shorts. Reveal on the current page shows them again until navigation or refresh. Recording continues during reveal.

When the global switch is off, the extension does not hide, does not read history, and does not record playback. Saved ids stay in storage. When a single page toggle is off, that page does not hide Shorts, and playback and history recording still run.

A Short that will be hidden skips the metadata fetch.

## Modules

`content-script.js` is already the DOM scanner. The new behavior lives in `watched-shorts.js`, loaded after `settings.js` and before `content-script.js`. It attaches `YAWTWatchedShorts` to the page global, the same pattern as `YAWTSettings`.

`watched-shorts.js` owns three pieces:

- **History parse.** Pure function from a browse JSON value to `{ videoIds: string[], continuationToken: string | null }`.
- **Playback sample.** Pure function from the previous sample and the current `currentTime` and `duration` to the next stored percent, or null when the sample should be ignored.
- **Store.** Load and merge percents in `chrome.storage.local`, plus the history cursor and the single-tab sync lock.

`content-script.js` owns the DOM: find Shorts cards, hide them, skip their metadata, listen for navigation, and call the store. It does not parse history JSON inline.

## History sync

`watched-shorts.js` sends `POST /youtubei/v1/browse` with `credentials: "same-origin"`. The content script passes in the InnerTube API key and client version it already reads for the player request. The body uses `clientName: "WEB"`. The first page sends `browseId: "FEhistory"`. A later page sends `continuation` set to the saved token and omits `browseId`.

An item counts as a Short only from fields inside that item:

- `reelWatchEndpoint.videoId`
- a URL string containing `/shorts/` plus an 11-character id
- a badge, overlay, or icon inside that item whose text is `Shorts`, or whose object key names a shorts badge or shorts overlay, together with a `videoId` on that same item

The id must match `^[A-Za-z0-9_-]{11}$`. A normal history row that only has `/watch?v=` and no Shorts badge is not stored. A Shorts badge without an id on the same item is not stored. Page-level chips labeled Shorts are not items.

The continuation token is the last non-empty string found at either of these paths:

- `continuationItemRenderer.continuationEndpoint.continuationCommand.token`
- `continuationItemViewModel.continuationEndpoint.continuationCommand.token`

One sync runs at a time. At the start of each browse request the run sets `syncLockUntil` two minutes ahead. Another tab skips while that timestamp is in the future. The run clears the lock when it finishes. The lock expiry is the recovery if a tab closes mid-sync.

A sync starts when the extension loads, every 10 minutes while a YouTube tab is open, and when playback is flushed because the URL left `/shorts/VIDEO_ID` for a page that is not a Short. Swiping from one Short to the next flushes playback and does not start a sync.

Each run does two steps. First, if the last successful recent fetch is older than 10 minutes, or this run was started by leaving the Shorts player and that fetch is older than 30 seconds, it fetches the newest history page (`browseId: "FEhistory"`). That page merges ids. It does not replace an existing continuation token and it does not change `backfillComplete`. When no continuation token is stored yet, the token on that newest page becomes the stored token. When that page has no token and no token is stored yet, backfill is complete. Second, while backfill is incomplete, the run follows the stored token for at most 20 successful pages. Each of those pages replaces the stored token with its own token. A backfill page with no token marks backfill complete.

A non-OK response, a non-JSON body, or JSON with neither a recognized item list nor a recognized continuation token does not change stored percents, the continuation token, or `backfillComplete`. An empty recognized item list is a successful page. New ids merge by keeping the greater percent.

## Live playback

On a URL whose path is `/shorts/` plus an 11-character id, sample the playing `video` element. Look in `ytd-shorts`, `#shorts-player`, and `ytd-reel-video-renderer` first. If several match, use the one with a positive `videoWidth`. Ignore the sample when `duration` is missing, not finite, or not greater than 0.

Write to storage immediately when the stored percent crosses the current threshold or reaches 100. Otherwise write at most once every 2 seconds, and again when the page is hidden or the Shorts URL changes. Other YouTube tabs see the change through `chrome.storage.onChanged`.

## Storage

One `chrome.storage.local` key, `watchedShorts`:

```json
{
  "percents": { "VIDEO_ID": 100 },
  "continuationToken": null,
  "backfillComplete": false,
  "lastRecentFetchAt": 0,
  "syncLockUntil": 0
}
```

`percents` maps an id to an integer from 1 to 100. The extension does not send this record anywhere. It does not delete an id when that Short disappears from YouTube history. This version has no clear control.

No new manifest permission. `storage` and the existing YouTube host permission cover the browse call and the local record.

## Failure behavior

History requires a signed-in account with Watch History on. When that is unavailable, playback recording still works and previously stored ids still hide cards. Every history and playback failure is caught and reported with `console.warn`. It must not reject in a way that reaches the page-error collector used by the browser tests.

## Tests

The existing Playwright suite intercepts `https://www.youtube.com/**` and fails the run on an uncaught page error. New cases use that route and fixture HTML.

- A browse payload with a `reelWatchEndpoint` Short, a `/shorts/` URL Short, a badged Short with a `videoId`, and a `/watch?v=` video stores only the three Shorts, each at 100.
- The next browse request sends the continuation token from the first payload. A failed follow-up response leaves the stored percents and token in place.
- A Shorts card on Home whose stored percent is 100 is hidden. A Short with no record stays visible. A nested Shorts root is counted once.
- Threshold 100 hides a stored 100 and leaves a stored 50 visible. Threshold 0 hides both.
- A `video` on `/shorts/VIDEO_ID` dispatched at 80% of duration stores 80 and hides a matching Home card at threshold 70. A lap that reaches the end and jumps backward stores 100.
- `/@name/shorts` follows the channel toggle. `/feed/subscriptions/shorts` follows the Subscriptions toggle.
- `/feed/history` and `/shorts/VIDEO_ID` do not hide the Short.
- Reveal removes the hidden attribute. The global switch off issues no browse request and hides nothing.
- A Short that is hidden does not trigger a player or Short page metadata request.
- Search hides a watched Short only when the search toggle is on.

Existing fixtures keep passing. A browse request that the test route does not recognize must be caught by the extension.

## Documentation

The README describes the history and playback sources, the pages they cover, the threshold rule for a history hit, and the requirement that Watch History is on. It states that ids stay in the browser.

## Out of scope

- A button to clear stored Shorts.
- Hiding rows on the History page.
- Hiding the Short that is currently playing.
- Treating a `/watch?v=` history row as a Short when it has no Shorts badge.
- Guessing progress from how long the Shorts page was open.
