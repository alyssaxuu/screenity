// State that shows the popup's InactiveSubscription screen after a blocked start.
export const proGateBlockState = (verdict = {}) => ({
  showExtension: true,
  showPopup: true,
  isLoggedIn: true,
  isSubscribed: false,
  proSubscription: verdict.proSubscription ?? null,
  hasSubscribedBefore: Boolean(verdict.hasSubscribedBefore),
  pendingRecording: false,
  preparingRecording: false,
});
