const names = ['cradle', 'flexure', 'gantry', 'strain', 'rotor', 'compaction', 'laminate', 'deflection', 'socket'];
const sheet = document.querySelector('main');
const dialog = document.querySelector('dialog');
const mode = document.querySelector('#mode');
const invert = document.querySelector('#invert');
const desktop = document.querySelector('#desktop');
const mobile = document.querySelector('#mobile');
let current = 0;

function caption(index) {
  const name = names[index];
  return '<span class="number">0' + (index + 1) + '</span> ' + name[0].toUpperCase() + name.slice(1);
}

function show(index) {
  current = (index + names.length) % names.length;
  const file = names[current] + '.svg';
  dialog.querySelector('h2').innerHTML = caption(current);
  for (const mark of dialog.querySelectorAll('.large, .lockup img:first-child, .sizes img')) mark.src = file;
  dialog.querySelector('a').href = file;
  dialog.querySelector('a').download = 'loadcell-' + file;
  if (!dialog.open) dialog.showModal();
}

names.forEach((name, index) => {
  const tile = document.createElement('button');
  tile.innerHTML = `
    <img class="mark" src="${name}.svg" alt="">
    <span class="lockup"><img src="${name}.svg" alt=""><img src="wordmark.svg" alt=""></span>
    <span class="caption">${caption(index)}</span>`;
  tile.onclick = () => show(index);
  sheet.append(tile);
});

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
