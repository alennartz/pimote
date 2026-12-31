function frame() {
  return new Promise((resolve) => {
    requestAnimationFrame(resolve);
  });
}

(() => {
  const viewport = document.querySelector('#viewport');
  const messages = document.querySelector('#messages');
  const draft = document.querySelector('textarea');
  const results = document.querySelector('#results');
  const sample = 'One line in the conversation.';
  async function settle() {
    await frame();
    await frame();
  }

  function message(label, text) {
    const row = document.createElement('article');
    const title = document.createElement('strong');
    title.textContent = label;
    const body = document.createElement('p');
    body.textContent = text;
    row.append(title, body);
    return row;
  }

  function resizeComposer() {
    draft.style.height = 'auto';
    draft.style.height = `${Math.min(draft.scrollHeight, 200)}px`;
  }

  function reset(count = 60) {
    draft.value = '';
    resizeComposer();
    messages.replaceChildren(...Array.from({ length: count }, (_, i) => message(`Message ${i + 1}`, sample)));
    viewport.scrollTop = 0;
  }

  function prepend() {
    messages.prepend(...Array.from({ length: 8 }, (_, i) => message(`Earlier message ${i + 1}`, sample)));
  }

  function slide() {
    messages.firstElementChild.remove();
    messages.append(message('New message', sample));
  }

  async function stream() {
    const reply = message('Reply', '');
    messages.append(reply);
    for (const line of ['The reply begins.', 'More output arrives.', 'The reply ends.']) {
      reply.lastElementChild.append(`${line}\n`);
      await frame();
    }
  }

  function send() {
    if (!draft.value.trim()) {
      return;
    }
    messages.append(message('You', draft.value));
    draft.value = '';
    resizeComposer();
  }

  function typeLine() {
    draft.value += 'x';
    draft.dispatchEvent(new Event('input'));
  }

  const viewportTop = () => viewport.getBoundingClientRect().top;
  const tailGap = () => messages.lastElementChild.getBoundingClientRect().bottom - viewport.getBoundingClientRect().bottom;
  const describePosition = () => {
    document.querySelector('#position').textContent = `Scroll offset: ${Math.round(viewport.scrollTop)} px · Last row: ${Math.round(tailGap())} px from the bottom edge`;
  };

  async function check(label, action, reading = false, short = false) {
    reset(short ? 2 : 60);
    if (short) {
      messages.firstElementChild.lastElementChild.textContent = 'A line of earlier output.\n'.repeat(30);
    }
    draft.value = 'Multiline draft\n'.repeat(5) + 'Last line';
    resizeComposer();
    await settle();
    if (reading) {
      viewport.scrollTop = -viewport.clientHeight;
    }
    await settle();
    const visibleLine = Array.from(messages.querySelectorAll('p')).find((p) => p.getBoundingClientRect().top >= viewportTop());
    const offset = () => visibleLine.getBoundingClientRect().top - viewportTop();
    const before = reading ? offset() : 0;
    await action();
    await settle();
    const error = reading ? offset() - before : tailGap();
    const item = document.createElement('li');
    item.textContent = `${Math.abs(error) <= 1 ? 'Pass' : 'Fail'} · ${label}: ${Math.round(error)} px ${reading ? 'line movement' : 'tail gap'}`;
    results.append(item);
  }

  async function runChecks() {
    const controls = document.querySelectorAll('button, textarea, input');
    controls.forEach((el) => (el.disabled = true));
    results.replaceChildren();
    try {
      await check('Following: type in a two-message conversation', typeLine, false, true);
      await check(
        'Following: send and receive a reply',
        async () => {
          send();
          await stream();
        },
        false,
        true,
      );
      await check('Following: replace equal-height rows', slide);
      await check('Reading: type', typeLine, true);
      await check(
        'Reading: resize composer',
        () => {
          draft.value = '';
          resizeComposer();
        },
        true,
      );
      await check('Reading: stream a reply', stream, true);
      await check('Reading: prepend history', prepend, true);
      await check('Reading: slide the window', slide, true);
    } finally {
      reset();
      controls.forEach((el) => (el.disabled = false));
      describePosition();
    }
  }

  draft.addEventListener('input', resizeComposer);
  viewport.addEventListener('scroll', describePosition);
  new ResizeObserver(describePosition).observe(messages);
  new ResizeObserver(describePosition).observe(viewport);
  document.querySelector('#send').onclick = send;
  document.querySelector('#stream').onclick = stream;
  document.querySelector('#older').onclick = prepend;
  document.querySelector('#slide').onclick = slide;
  document.querySelector('#latest').onclick = () => (viewport.scrollTop = 0);
  document.querySelector('#no-anchor').onchange = (event) => (viewport.style.overflowAnchor = event.target.checked ? 'none' : 'auto');
  document.querySelector('#checks').onclick = runChecks;
  reset();
})();
