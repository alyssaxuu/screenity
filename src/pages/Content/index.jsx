// Must be the first import; sets __webpack_public_path__ so dynamic
// chunks resolve against the extension origin. See publicPath.js.
import "./publicPath";

import React from "react";
import { createRoot } from "react-dom/client";
import Content from "./Content";

// Idempotency: the service worker injects this (ensureContentUi in
// executeScripts.js) and setup pages load it by script tag; a second mount
// would double-fire.
if (window.__screenityContentBootstrapped) {
} else {
  window.__screenityContentBootstrapped = true;

  const existingRoot = document.getElementById("screenity-ui");
  if (existingRoot) {
    document.body.removeChild(existingRoot);
  }

  const root = document.createElement("div");
  root.id = "screenity-ui";
  document.body.appendChild(root);

  const appRoot = createRoot(root);
  appRoot.render(<Content />);
}
