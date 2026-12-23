const handlers = {};

export const registerMessage = (type, handler) => {
  if (handlers[type]) {
    console.warn(
      `⚠️ Handler for ${type} already exists in this context. Skipping.`
    );
    return;
  }
  handlers[type] = handler;
};

export const messageDispatcher = (message, sender, sendResponse) => {
  const handler = handlers[message.type];

  if (handler) {
    try {
      const result = handler(message, sender, sendResponse);

      if (result instanceof Promise) {
        result
          .then((response) => {
            sendResponse(response);
          })
          .catch((err) => {
            sendResponse({ error: err.message });
          });

        return true;
      } else {
        sendResponse(result);
      }
    } catch (err) {
      sendResponse({ error: err.message });
    }
  }
};

// A service worker never receives its own runtime.sendMessage. This runs the
// handler registered in this context and resolves with its response.
export const dispatchLocal = (message) =>
  new Promise((resolve) => {
    if (!handlers[message?.type]) {
      resolve(undefined);
      return;
    }
    messageDispatcher(message, {}, resolve);
  });

export const messageRouter = () => {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const result = messageDispatcher(message, sender, sendResponse);

    if (result === true || result instanceof Promise) {
      return true;
    }
  });
};
