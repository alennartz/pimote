const byId = (id) => document.getElementById(id);
const send = window.__electrobunSendToHost;
const address = byId('address');
const urlInput = byId('url');
const stopForm = byId('stop');
const connectButton = byId('connect');

function showConnect() {
  if (!stopForm.hidden) {
    return;
  }
  address.hidden = false;
  connectButton.setAttribute('aria-expanded', 'true');
  urlInput.select();
  urlInput.focus();
}

function hideConnect() {
  address.hidden = true;
  connectButton.setAttribute('aria-expanded', 'false');
  connectButton.focus();
}

function showStop() {
  hideConnect();
  stopForm.reset();
  stopForm.hidden = false;
  stopForm.querySelector('button').focus();
}

function cancel() {
  if (!stopForm.hidden) {
    stopForm.hidden = true;
    send('cancel');
  } else if (!address.hidden) {
    hideConnect();
  }
}

function setMaximized(maximized) {
  const button = byId('maximize');
  button.title = maximized ? 'Restore' : 'Maximize';
  button.querySelector('path').setAttribute('d', maximized ? 'M3 5h8v8H3z M5 5V3h8v8h-2' : 'M3 3h10v10H3z');
}

for (const id of ['local', 'minimize', 'maximize', 'close']) {
  byId(id).onclick = () => send(id);
}
byId('drag').ondblclick = () => send('maximize');
connectButton.onclick = () => (address.hidden ? showConnect() : hideConnect());
for (const button of document.querySelectorAll('form button[type=button]')) {
  button.onclick = cancel;
}
document.onkeydown = (event) => {
  if (event.key === 'Escape') {
    cancel();
  }
};
urlInput.oninput = () => urlInput.setCustomValidity('');
address.onsubmit = (event) => {
  event.preventDefault();
  const url = new URL(urlInput.value);
  if (!['http:', 'https:'].includes(url.protocol) || url.href !== `${url.origin}/` || url.hostname.includes('*')) {
    urlInput.setCustomValidity('Enter an HTTP or HTTPS address without credentials or a path.');
    urlInput.reportValidity();
    return;
  }
  hideConnect();
  send({ connect: url.origin });
};
stopForm.onsubmit = (event) => {
  event.preventDefault();
  stopForm.hidden = true;
  send(byId('skip').checked ? 'always' : 'stop');
};

// Runs in the sandboxed server document, before the client initializes.
function serverPreload(platform) {
  if (window !== window.top) {
    return;
  }
  function attach() {
    const root = document.documentElement;
    if (!root) {
      return;
    }
    observer.disconnect();
    root.dataset.pimoteDesktop = platform;
    function theme() {
      window.__electrobunSendToHost(root.classList.contains('dark') ? 'dark' : 'light');
    }
    document.addEventListener(
      'DOMContentLoaded',
      () => {
        if (!document.querySelector('meta[name="application-name"][content="Pimote"]')) {
          return;
        }
        theme();
        new MutationObserver(theme).observe(root, { attributes: true, attributeFilter: ['class'] });
      },
      { once: true },
    );
  }
  const observer = new MutationObserver(attach);
  observer.observe(document, { childList: true });
  attach();
}

const failure = document.querySelector('aside');
let timeout;
function serverReady(theme) {
  clearTimeout(timeout);
  failure.hidden = true;
  document.documentElement.style.colorScheme = theme;
}

function start({ url, embedded, platform }) {
  const { host, origin } = new URL(url);
  byId('server').textContent = embedded ? 'Local' : host;
  byId('local').hidden = embedded;
  const view = document.createElement('electrobun-webview');
  view.setAttribute('sandbox', '');
  view.setAttribute('navigation-rules', JSON.stringify(['^*', `${origin}/*`]));
  // Keep loopback cookies separate even when connecting to the same host on a different port.
  if (embedded) {
    view.setAttribute('partition', 'pimote-embedded');
  }
  view.setAttribute('preload', `(${serverPreload})(${JSON.stringify(platform)})`);
  function load() {
    failure.hidden = true;
    timeout = setTimeout(() => {
      failure.hidden = false;
    }, 12_000);
    view.setAttribute('src', url);
  }
  byId('retry').onclick = load;
  load();
  document.body.append(view);
}

window.pimoteShell = { start, showConnect, showStop, setMaximized, serverReady };
send('ready');
