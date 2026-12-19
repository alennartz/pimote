const root = document.documentElement;
const main = document.querySelector('main');
const links = [...document.querySelectorAll('nav a')];
const tile = document.querySelector('#tile');
const review = document.querySelector('#review');
const copy = document.querySelector('#copy');
const copyLabel = copy.querySelector('span');
const invert = document.querySelector('#invert');
const size = document.querySelector('#size');
const storageKey = 'apiary.logo-studies.shortlist.v1';
const pages = new Map(links.map((link) => [link.hash, Array.from({ length: 9 }, (_, i) => `${link.hash.slice(1)}0${i + 1}`)]));
const ids = [...pages.values()].flat();
const selected = new Set();
let comparing = false;
let feedbackTimer;

try {
  const saved = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
  if (Array.isArray(saved)) for (const id of saved) if (ids.includes(id)) selected.add(id);
} catch {
  // Selection still works in browsers that block storage.
}

function shortlist() {
  return ids.filter((id) => selected.has(id));
}

function updateControls() {
  const picks = shortlist();
  for (const link of links) {
    link.toggleAttribute(
      'data-picked',
      pages.get(link.hash).some((id) => selected.has(id)),
    );
  }
  document.querySelector('#count').textContent = picks.length;
  review.disabled = copy.disabled = !picks.length;
  review.setAttribute('aria-pressed', comparing);
  review.querySelector('span').textContent = comparing ? 'Exit shortlist' : 'Shortlist';
  document.querySelector('#hint').textContent = comparing ? 'Select a mark to remove it.' : picks.length ? 'Review your picks together.' : 'Select marks to compare them.';
  clearTimeout(feedbackTimer);
  copyLabel.textContent = 'Copy IDs';
}

function render() {
  const page = pages.has(location.hash) ? location.hash : '#A';
  for (const link of links) {
    if (!comparing && link.hash === page) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  const visible = comparing ? shortlist() : pages.get(page);
  main.setAttribute('aria-label', comparing ? 'Shortlist' : document.querySelector('[aria-current]').textContent.slice(1).trim());
  main.replaceChildren(
    ...visible.map((id) => {
      const button = tile.content.firstElementChild.cloneNode(true);
      button.querySelector('span').textContent = id;
      button.querySelector('img').src = `${id}.svg`;
      button.setAttribute('aria-pressed', selected.has(id));
      button.addEventListener('click', () => toggle(id, button));
      return button;
    }),
  );
  updateControls();
}

function toggle(id, button) {
  if (selected.has(id)) selected.delete(id);
  else selected.add(id);
  try {
    localStorage.setItem(storageKey, JSON.stringify(shortlist()));
  } catch {
    // Keep the in-memory shortlist.
  }
  if (comparing) {
    const next = button.nextElementSibling ?? button.previousElementSibling;
    button.remove();
    if (!next) return showStudy();
    next.focus({ preventScroll: true });
  } else {
    button.setAttribute('aria-pressed', selected.has(id));
  }
  updateControls();
}

function showStudy() {
  comparing = false;
  render();
  window.scrollTo(0, 0);
}

window.addEventListener('hashchange', showStudy);
for (const link of links) {
  link.addEventListener('click', () => {
    if (link.hash === location.hash) showStudy();
  });
}

review.addEventListener('click', () => {
  comparing = !comparing;
  render();
  window.scrollTo(0, 0);
});

size.addEventListener('input', () => root.style.setProperty('--size', size.value));
invert.addEventListener('click', () => invert.setAttribute('aria-pressed', root.classList.toggle('reverse')));

copy.addEventListener('click', async () => {
  const text = shortlist().join(', ');
  try {
    await navigator.clipboard.writeText(text);
    clearTimeout(feedbackTimer);
    copyLabel.textContent = 'Copied!';
    feedbackTimer = setTimeout(() => {
      copyLabel.textContent = 'Copy IDs';
    }, 1800);
  } catch {
    const dialog = document.querySelector('dialog');
    const field = dialog.querySelector('textarea');
    field.value = text;
    dialog.showModal();
    field.select();
  }
});

render();
