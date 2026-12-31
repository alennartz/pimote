const proxy = globalThis.chrome.webAuthenticationProxy;
const error = { name: 'NotAllowedError', message: 'Security key forwarding unavailable' };
let active;

proxy.onIsUvpaaRequest.addListener(({ requestId }) => {
  void proxy.completeIsUvpaaRequest({ requestId, isUvpaa: false });
});
proxy.onCreateRequest.addListener(({ requestId }) => {
  void proxy.completeCreateRequest({ requestId, error });
});
proxy.onGetRequest.addListener(({ requestId, requestDetailsJson }) => {
  if (!active || active.closing || active.requestId !== undefined) {
    void proxy.completeGetRequest({ requestId, error });
    return;
  }
  active.requestId = requestId;
  active.notify(requestDetailsJson);
});
proxy.onRequestCanceled.addListener((requestId) => {
  if (active?.requestId === requestId) {
    active.requestId = undefined;
    active.notify('cancel');
    void finish(active.id);
  }
});

// Only the browser bridge attaches a DevTools binding in this worker.
async function begin(id) {
  if (active) {
    return false;
  }
  const conversation = { id, notify: globalThis.pimoteSecurityKey, attaching: proxy.attach() };
  active = conversation;
  conversation.timer = setTimeout(() => void finish(id), 125_000);
  const failure = await conversation.attaching;
  return !failure && active === conversation;
}

async function finish(id, responseJson) {
  const conversation = active;
  if (!conversation || conversation.id !== id || conversation.closing) {
    return false;
  }
  conversation.closing = true;
  clearTimeout(conversation.timer);
  try {
    await conversation.attaching;
    const { requestId } = conversation;
    if (requestId === undefined) {
      return false;
    }
    await proxy.completeGetRequest(responseJson ? { requestId, responseJson } : { requestId, error });
    return true;
  } finally {
    try {
      await proxy.detach();
    } finally {
      active = undefined;
    }
  }
}

Object.assign(globalThis, { begin, finish });
