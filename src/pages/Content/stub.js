// The manifest content script. It stays tiny and asks the service worker to
// inject the full UI (contentScript.bundle.js) only once the tab is shown.
// Parsing and mounting the full bundle cost every tab about 7 MB and a quarter
// second of CPU at load, and most tabs opened in the background are never
// looked at.
//
// No runtime.onMessage listener here, on purpose: the service worker's
// screenity-ping treats any listener as "UI present", so the stub must not
// answer.
(() => {
  if (window.__screenityStubLoaded) return;
  window.__screenityStubLoaded = true;
  // The UI may already be here when the backfill re-injects the stub.
  if (window.__screenityContentBootstrapped) return;

  const appOrigin = (() => {
    try {
      const appBase = process.env.SCREENITY_APP_BASE;
      return appBase ? new URL(appBase).origin : null;
    } catch {
      return null;
    }
  })();

  let requested = false;

  const onVisibilityChange = () => {
    if (document.visibilityState === "visible") requestUi();
  };

  const requestUi = () => {
    if (requested) return;
    requested = true;
    document.removeEventListener("visibilitychange", onVisibilityChange);
    try {
      chrome.runtime.sendMessage({ type: "load-content-ui" }).then((res) => {
        if (!res?.ok) retryOnNextShow();
      }, retryOnNextShow);
    } catch {
      // Extension context invalidated (reloaded or updated): the new version
      // injects its own stub.
    }
  };

  // A failed load (service worker restarting, tab mid-navigation) gets another
  // try the next time the tab is shown.
  const retryOnNextShow = () => {
    requested = false;
    document.addEventListener("visibilitychange", onVisibilityChange);
  };

  // The app's pages talk to the extension through the content script.
  if (appOrigin && window.location.origin === appOrigin) {
    requestUi();
    return;
  }
  if (document.visibilityState === "visible") {
    requestUi();
    return;
  }
  document.addEventListener("visibilitychange", onVisibilityChange);

  // A page that loads during a take gets the toolbar ready before it is shown.
  chrome.storage.local
    .get(["recording", "pendingRecording", "restarting", "recorderSession"])
    .then((s) => {
      if (
        s.recording ||
        s.pendingRecording ||
        s.restarting ||
        s.recorderSession?.status === "recording"
      ) {
        requestUi();
      }
    })
    .catch(() => {});
})();
