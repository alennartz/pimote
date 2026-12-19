const sets = {
  '#01': ['cradle', 'flexure', 'gantry', 'strain', 'rotor', 'compaction', 'laminate', 'deflection', 'socket'],
  '#10': ['keystone', 'eclipse', 'scarf', 'torsion', 'pinch', 'fault', 'fulcrum', 'bond', 'mortise'],
  '#19': ['inset', 'stair', 'joint', 'cantilever', 'gate', 'die', 'switch', 'weave', 'cast'],
  '#28': ['meniscus', 'sway', 'merge', 'cove', 'tendon', 'bloom', 'wave', 'twist', 'lobe'],
  '#37': ['shear', 'lens', 'phase', 'axial', 'depth', 'raster', 'coil', 'drift', 'field'],
  '#46': ['platen', 'axle', 'saddle', 'forge', 'prism', 'channel', 'yoke', 'stow', 'vector'],
  '#55': ['tare', 'notch', 'shift', 'clamp', 'pivot', 'weight', 'beam', 'offset', 'rest'],
};
const piStudies = {
  '#pi': ['rotor', 'rotor-span', 'rotor-loop', 'forge', 'forge-truss', 'forge-transom', 'prism', 'prism-lintel', 'prism-apex'],
  '#pi2': ['rotor-jet', 'jet-glide', 'jet-draft', 'prism-rift', 'rift-ridge', 'rift-load', 'prism-fold', 'fold-crease', 'fold-peak'],
};
const families = {
  ...piStudies,
  '#rotor': ['rotor', 'rotor-bearing', 'rotor-facet', 'rotor-jet', 'rotor-orbit', 'rotor-shutter', 'rotor-iris', 'rotor-relay', 'rotor-sweep'],
  '#forge': ['forge', 'forge-billet', 'forge-socket', 'forge-press', 'forge-bridge', 'forge-split', 'forge-pier', 'forge-crown', 'forge-keel'],
  '#prism': ['prism', 'prism-summit', 'prism-sail', 'prism-spur', 'prism-fold', 'prism-rift', 'prism-arrow', 'prism-shard', 'prism-vector'],
};
const pages = Object.keys(sets);
const navigation = document.querySelector('.sets');
for (const key of pages) {
  const link = document.createElement('a');
  link.className = 'study-page';
  link.href = key;
  const first = key.slice(1);
  const last = Number(first) + sets[key].length - 1;
  link.textContent = first + '–' + String(last).padStart(2, '0');
  navigation.append(link);
}

const studies = Object.values(sets).flat();
const shortlist = [5, 28, 23, 31, 36, 48, 49, 50, 51, 52].map((number) => studies[number - 1]);
const faviconNames = new Set([...shortlist, ...Object.values(families).flat()]);
let names;
let family;
let piPage;
const sheet = document.querySelector('main');
const dialog = document.querySelector('dialog');
const mode = document.querySelector('#mode');
const invert = document.querySelector('#invert');
const desktop = document.querySelector('#desktop');
const mobile = document.querySelector('#mobile');
let current = 0;

function caption(index) {
  const source = piPage ? names[index - (index % 3)] : names[index];
  const [base, variant] = source.split('-');
  const number = String(studies.indexOf(base) + 1).padStart(2, '0');
  const suffix = variant ? 'ABCDEFGH'[families['#' + base].indexOf(source) - 1] : '';
  const version = piPage && index % 3 ? '.' + (index % 3) : '';
  const name = names[index].split('-')[1] ?? (family && !piPage ? 'original' : base);
  return `<span class="number">${number}${suffix}${version}</span> ${name[0].toUpperCase()}${name.slice(1)}`;
}

function show(index) {
  current = (index + names.length) % names.length;
  const file = names[current] + '.svg';
  dialog.querySelector('h2').innerHTML = caption(current);
  for (const mark of dialog.querySelectorAll('.large, .lockup img:first-child, .sizes img')) mark.src = file;
  const svg = dialog.querySelector('#svg');
  svg.href = file;
  svg.download = 'loadcell-' + file;
  const png = dialog.querySelector('#png');
  png.hidden = !faviconNames.has(names[current]);
  if (!png.hidden) {
    png.href = 'favicon/' + names[current] + '.png';
    png.download = 'loadcell-' + names[current] + '-16.png';
    dialog.querySelector('.sizes img').src = png.href;
  }
  if (!dialog.open) dialog.showModal();
}

function tileFor(name, index) {
  const tile = document.createElement('button');
  tile.innerHTML = `
    <img class="mark" src="${name}.svg" alt="">
    <span class="lockup"><img src="${name}.svg" alt=""><img src="wordmark.svg" alt=""></span>
    <span class="caption">${caption(index)}</span>`;
  if (names === shortlist || family) {
    tile.insertAdjacentHTML('beforeend', `
      <span class="favicons" aria-label="16 pixel favicons on white and black">
        <img width="16" height="16" src="favicon/${name}.png" alt="">
        <img width="16" height="16" src="favicon/${name}.png" alt="">
      </span>`);
  }
  tile.onclick = () => show(index);
  return tile;
}

function selectSet() {
  const key = sets[location.hash] || families[location.hash] || location.hash === '#shortlist' ? location.hash : '#pi';
  piPage = piStudies[key];
  family = families[key];
  names = sets[key] ?? family ?? shortlist;
  document.body.classList.toggle('family', Boolean(family));
  document.body.classList.toggle('shortlist', names === shortlist);
  dialog.close();
  sheet.replaceChildren(...names.map(tileFor));
  for (const link of document.querySelectorAll('.sets a')) {
    if (link.hash === key) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

window.addEventListener('keydown', (event) => {
  if (names === shortlist || dialog.open || event.altKey || event.metaKey || event.ctrlKey) return;
  const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
  if (!step) return;
  const group = family ? Object.keys(families) : pages;
  const page = group.indexOf(navigation.querySelector('[aria-current]').hash);
  location.hash = group[(page + step + group.length) % group.length];
});
window.addEventListener('hashchange', selectSet);
selectSet();

function layout(narrow) {
  document.body.classList.toggle('mobile', narrow);
  document.body.classList.toggle('desktop', !narrow);
  desktop.ariaPressed = String(!narrow);
  mobile.ariaPressed = String(narrow);
}

layout(matchMedia('(max-width: 640px)').matches);
mobile.onclick = () => layout(true);
desktop.onclick = () => layout(false);
mode.onclick = () => {
  mode.ariaPressed = String(sheet.classList.toggle('paired'));
};
invert.onclick = () => {
  invert.ariaPressed = String(document.body.classList.toggle('reverse'));
};
dialog.querySelector('#close').onclick = () => dialog.close();
dialog.querySelector('#prev').onclick = () => show(current - 1);
dialog.querySelector('#next').onclick = () => show(current + 1);
dialog.onkeydown = (event) => {
  if (event.key === 'ArrowLeft') show(current - 1);
  if (event.key === 'ArrowRight') show(current + 1);
};
