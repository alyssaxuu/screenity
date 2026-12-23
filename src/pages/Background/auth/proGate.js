// A signed-in account without Pro may not record: the popup sends it to Unlock Pro
// or to "use free version", which signs out. Signed out records locally as always.
// Only a live server answer blocks. A cached or offline answer never stops a
// paying user; it lets the start through and openRecorderTab picks the recorder.
export const proGateVerdict = ({ cloud, auth }) => {
  if (!cloud) return { blocked: false, reason: "no-cloud" };
  if (!auth?.authenticated) return { blocked: false, reason: "signed-out" };
  if (auth.subscribed) return { blocked: false, reason: "pro" };
  if (auth.cached) return { blocked: false, reason: "unverified" };
  return {
    blocked: true,
    reason: "no-pro",
    proSubscription: auth.proSubscription || null,
    hasSubscribedBefore: Boolean(auth.hasSubscribedBefore),
  };
};

let lastCheck = null;

// maxAgeMs lets the SW backstop reuse the verdict content just asked for, so an
// unreachable server is not waited on twice for one click.
export const checkProGate = async ({ login, storage, cloud, maxAgeMs = 0, now = Date.now }) => {
  if (!cloud) return proGateVerdict({ cloud, auth: null });
  if (maxAgeMs > 0 && lastCheck && now() - lastCheck.at <= maxAgeMs) {
    return lastCheck.verdict;
  }
  // Unforced: with no token it only refreshes for accounts with prior sign-in
  // signals, so a signed-out start gains no extra round-trip.
  let auth = await login({ force: false });
  if (auth?.authenticated && !auth.subscribed && auth.cached) {
    // The auth cache stays fresh for hours, so it can still say "not Pro" right
    // after an upgrade. Ask the server before blocking.
    await storage.set({ lastAuthCheck: 0 });
    auth = await login({ force: false });
  }
  const verdict = proGateVerdict({ cloud, auth });
  lastCheck = { at: now(), verdict };
  return verdict;
};

export const resetProGateForTest = () => {
  lastCheck = null;
};
