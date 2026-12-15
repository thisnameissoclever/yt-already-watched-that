# Stop YouTube Reruns

A Chrome extension that hides videos and Shorts you've already watched from YouTube suggestions, feeds, channel pages, search results, and playlists.

## What it does

- Detects YouTube's watched-progress thumbnail bar and hides matching videos.
- Supports Home, Subscriptions, video-page suggestions, playlist pages, the playlist widget on video pages, channel Home, Videos, and Shorts tabs, and optional search results.
- Shows publish ages and thumbnail duration badges on visible Shorts cards when YouTube provides that information.
- Links creator names to their Shorts tabs in search, Home, and Subscriptions. On a channel's Home tab, the Shorts shelf heading links to the channel's Shorts tab.
- Adds a popup status readout showing how many watched videos are hidden on the current page.
- Lets you temporarily reveal hidden videos on the current page until that tab refreshes or navigates.
- Lets you choose a watched threshold from `0%` to `100%` in `10%` steps.

## Current settings

- `Filtering enabled`: global on or off toggle
  - Default: `on`
- `Show Shorts metadata`: adds regular-video-style metadata to visible Shorts cards
  - Default: `on`
- `Hide watched videos after`: slider from `0%` to `100%`
  - Default: `70%`
  - `0%` hides any video that shows a watched-progress bar
  - `100%` hides only fully watched videos
- In More settings, `Search Watch History for more watched Shorts` sets how far back to look. Choose 1, 3, 6, or 12 calendar months, or all available history. The default is 3 months.
- Page toggles:
  - Video page suggestions
  - Playlist on video page
  - Search results
    - Default: `off`
  - Channel Home, Videos, and Shorts
    - Default: `on`
  - Subscriptions feed
  - Home feed
  - Playlist page

On a video page with a playlist open, `Video page suggestions` controls the suggestions rail and `Playlist on video page` controls only the playlist widget above it.
The currently playing video is always left visible inside the playlist widget.

The channel setting covers video shelves such as Popular videos on a channel's Home tab and uploads on its Videos and Shorts tabs.

## Project files

- `manifest.json`: Chrome extension manifest
- `settings.js`: shared storage and page-scope helpers
- `content-script.js`: YouTube DOM detection and hiding logic
- `popup.html`, `popup.css`, `popup.js`: quick settings shown from the toolbar icon
- `options.html`, `options.css`, `options.js`: full settings page

## Load in Chrome

1. Open `chrome://extensions`
2. Enable `Developer mode`
3. Click `Load unpacked`
4. Select the folder containing `manifest.json`.

## How it works

The extension looks for YouTube's watched-progress marker inside each supported video card:

- `yt-thumbnail-overlay-progress-bar-view-model`
- `.ytThumbnailOverlayProgressBarHostWatchedProgressBarSegment`
- `ytw-thumbnail-overlay-resume-playback-renderer`
- `ytd-thumbnail-overlay-resume-playback-renderer #progress`

If the watched segment width meets or exceeds your configured threshold, the extension hides the video card from the page layout. It checks again when YouTube updates the progress bar or reuses the card.

When YouTube loads more videos as you scroll, the extension checks the new and changed cards in short batches. In the foreground tab, it gives Chrome a chance to draw the page before each batch. A watched card can appear briefly before the extension hides it. Changing a filtering setting also updates cards already loaded on the page.

The extension reads Shorts metadata from YouTube's player response and Short pages. It caches the results in memory while the browser tab is open. A Short can show a publish age like `2 days ago` and a duration badge like `0:42`. If YouTube supplies a creator name without a channel address, the name appears as plain text. The dedicated Shorts tab identifies the creator in the page heading.

Shorts are not selected from those bars. The Watched Shorts section describes the history and playback records used for them.

## Watched Shorts

Shorts cards do not get a watched-progress bar. A Short hides when its stored percent is at least the threshold.

Watch History stores that percent as 100. A history hit hides at every threshold, including 100%. This requires a signed-in account with Watch History turned on. The request is signed with your YouTube login cookie, the same way YouTube signs its own page requests. When that cookie is missing, the extension skips the history read. The extension reads that history in the browser and stores Shorts ids locally. It does not send them anywhere else. Removing a Short from YouTube history does not remove the stored id.

Playback in this browser stores the furthest point reached. A completed lap counts as 100% after the player loops back to the start. The threshold slider applies to that percent.

The history range uses the day you watched a Short. For example, a three-month search on June 15 includes watches from March 15 onward, even if the creator published the Short years ago. Increasing the range searches further back. Shortening it keeps the Shorts the extension already identified.

The extension saves its place between batches of up to four history pages. After it covers the selected range, reopening YouTube during the refresh interval makes no history request. A refresh normally reads the newest page and stops when it finds familiar entries. If new watches span several pages, it catches up in batches. An expired page link can require a new search from the newest page. Updating from 1.0.6 starts one dated search and keeps your saved Shorts.

If YouTube returns a history page with a watch date the extension cannot read, a month-limited search saves its place and can retry that page after ten minutes. Choosing **All available history** lets the extension import identifiable Shorts even when their watch dates are missing.

These records hide Shorts on Home, Subscriptions including `/feed/subscriptions/shorts`, channel Home, Videos, and the channel Shorts tab, video suggestions, playlists, and search when search filtering is on. The History page and the Shorts player stay visible. The player page is where playback is recorded.

## Browser tests

With Playwright and its Chromium browser available locally, run `node --test --test-concurrency=1 tests/extension.test.cjs`. Set `YAWT_EXTENSION_DIR` to test an extracted release package. Set `YAWT_CHROMIUM_PATH` if using a Chromium executable outside Playwright's default installation.
