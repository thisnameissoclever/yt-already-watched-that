(function initOptions(global) {
  const { readSettings, writeSettings } = global.YAWTSettings;

  const enabledGloballyInput = document.getElementById("enabledGlobally");
  const thresholdInput = document.getElementById("thresholdPercent");
  const historyRangeInput = document.getElementById("shortsHistoryRange");
  const thresholdValue = document.getElementById("thresholdValue");

  const toggleIds = [
    "enabledOnVideoPage",
    "enabledOnWatchPagePlaylist",
    "enabledOnSearchResults",
    "enabledOnChannelVideos",
    "showShortsPublishDates",
    "enabledOnSubscriptions",
    "enabledOnHome",
    "enabledOnPlaylistPage",
  ];

  function render(settings) {
    enabledGloballyInput.checked = Boolean(settings.enabledGlobally);
    thresholdInput.value = String(settings.thresholdPercent);
    thresholdValue.textContent = `${settings.thresholdPercent}%`;
    historyRangeInput.value = String(settings.historyMonths);

    for (const toggleId of toggleIds) {
      const element = document.getElementById(toggleId);
      element.checked = Boolean(settings[toggleId]);
    }
  }

  async function init() {
    render(await readSettings());

    enabledGloballyInput.addEventListener("change", async (event) => {
      await writeSettings({ enabledGlobally: event.target.checked });
    });

    thresholdInput.addEventListener("input", async (event) => {
      const thresholdPercent = Number(event.target.value);
      thresholdValue.textContent = `${thresholdPercent}%`;
      await writeSettings({ thresholdPercent });
    });

    historyRangeInput.addEventListener("change", async (event) => {
      const value = event.target.value;
      await writeSettings({ historyMonths: value === "all" ? value : Number(value) });
    });

    for (const toggleId of toggleIds) {
      const element = document.getElementById(toggleId);
      element.addEventListener("change", async (event) => {
        await writeSettings({ [toggleId]: event.target.checked });
      });
    }
  }

  init().catch((error) => {
    console.error("Failed to initialize options page.", error);
  });
})(globalThis);

(() => {
  const group = document.querySelector(".history-setting-copy");
  const button = group.querySelector(".history-info-button");
  const detail = group.querySelector(".history-detail");
  let hovered = false;
  let keyboardFocused = false;
  let pinned = false;
  let dismissed = false;

  function positionDetail() {
    if (detail.hidden) return;
    detail.dataset.placement = "above";
    if (detail.getBoundingClientRect().top < 0) detail.dataset.placement = "below";
  }

  function render() {
    const open = !dismissed && (hovered || keyboardFocused || pinned);
    detail.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
    positionDetail();
  }

  function dismiss() {
    pinned = false;
    dismissed = true;
    render();
  }

  button.addEventListener("pointerenter", (event) => {
    if (event.pointerType !== "mouse") return;
    hovered = true;
    dismissed = false;
    render();
  });
  group.addEventListener("pointerleave", (event) => {
    if (event.pointerType !== "mouse") return;
    hovered = false;
    render();
  });
  button.addEventListener("focus", () => {
    keyboardFocused = button.matches(":focus-visible");
    if (keyboardFocused) dismissed = false;
    render();
  });
  button.addEventListener("blur", () => {
    keyboardFocused = false;
    pinned = false;
    render();
  });
  button.addEventListener("click", (event) => {
    if (pinned || (event.detail === 0 && !detail.hidden)) {
      dismiss();
      return;
    }
    pinned = true;
    dismissed = false;
    render();
  });
  document.addEventListener("pointerdown", (event) => {
    if (!detail.hidden && !button.contains(event.target) && !detail.contains(event.target)) dismiss();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !detail.hidden) {
      event.preventDefault();
      dismiss();
    }
  });
  window.addEventListener("resize", positionDetail);
  window.addEventListener("scroll", positionDetail, { passive: true });
})();
