// A take reuses the project left in storage: the open Multi session's
// project, or the one an editor tab named ("Adding to"). That project can have
// been moved to Trash or deleted since, from the dashboard or another tab, and
// nothing told the extension. The take then lands in Trash and the dashboard
// shows nothing, so to the user the recording did not save. Ask app-web before
// reusing it. Tests: tests/unit/storedProject.test.mjs

const API_BASE = process.env.SCREENITY_API_BASE_URL;
const CHECK_TIMEOUT_MS = 3000;

// The states that drop the stored project. Anything else reuses it, as before:
// a slow or failed check must not split a live Multi session in two.
export const GONE_STATES = new Set(["trashed", "missing", "not-owner"]);

// GET /api/videos/[id]/access answers 200 {canAccess} or {trashed}, 404 when
// the project is gone, 403 when it belongs to another account (a sign-in
// switch left the old id behind).
export const storedProjectState = (status, body) => {
  if (status === 200) {
    if (body?.trashed) return "trashed";
    return body?.canAccess ? "usable" : "unknown";
  }
  if (status === 404) return "missing";
  if (status === 403) return "not-owner";
  return "unknown";
};

export const checkStoredProject = async (
  projectId,
  {
    apiBase = API_BASE,
    token = null,
    fetchImpl = globalThis.fetch,
    timeoutMs = CHECK_TIMEOUT_MS,
  } = {}
) => {
  if (!projectId || !apiBase || typeof fetchImpl !== "function") {
    return "unknown";
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${apiBase}/videos/${projectId}/access/`, {
      method: "GET",
      cache: "no-store",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: controller.signal,
    });
    const body = await res.json().catch(() => null);
    return storedProjectState(res.status, body);
  } catch {
    return "unknown";
  } finally {
    clearTimeout(timer);
  }
};

// The storage writes that stop the next take joining `goneId`. Keys that name
// another project by now are left alone. multiMode stays, so a Multi take starts a
// new project. Same keys the popup's "Adding to" close button clears.
export const releaseStoredProject = (live, goneId) => {
  const clear = {};
  if (!goneId || !live) return clear;
  if (live.projectId === goneId) {
    clear.projectId = null;
    clear.recordingToScene = false;
    clear.activeSceneId = null;
    clear.recordingProjectTitle = "";
  }
  if (live.multiProjectId === goneId) {
    clear.multiProjectId = null;
    clear.multiSceneCount = 0;
    clear.multiLastSceneId = null;
  }
  return clear;
};

export const goneProjectToast = (state) =>
  state === "trashed"
    ? {
        key: "trashedProjectNewVideoToast",
        fallback:
          "The video you were adding to is in Trash, so this recording will be saved as a new video.",
      }
    : {
        key: "missingProjectNewVideoToast",
        fallback:
          "The video you were adding to isn't available anymore, so this recording will be saved as a new video.",
      };
