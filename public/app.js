/** Browser app. All user content is inserted as text, never as HTML. */

const POLL_MS = 30_000;
const MAX_PHOTO_SIDE = 1024;
const $ = (id) => document.getElementById(id);

const STATUS = {
  open: 'Open',
  claimed: 'Claimed',
  pending: 'Awaiting verification',
  verified: 'Ready for handover',
  returned: 'Returned',
  rejected: 'Verification failed',
  closed: 'Closed',
};

let photo = '';
let lastSnapshot = '';
let poller;

/** Creates an element. Strings become text nodes. */
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter(Boolean));
  return node;
}

async function api(path, { method = 'GET', body } = {}) {
  const response = await fetch(`/api${path}`, {
    method,
    headers: body && { 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const data = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401 && path !== '/session') showSignedOut();
    throw new Error(data?.error ?? 'Something went wrong. Please try again.');
  }
  return data;
}

let toastTimer;
function toast(message) {
  $('toast').textContent = message;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($('toast').textContent = ''), 6000);
}

/** Runs an action with the button disabled, reporting any error. */
async function busy(button, action) {
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  try {
    await action();
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
    button.removeAttribute('aria-busy');
  }
}

function onSubmit(form, action) {
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    busy(event.submitter ?? form.querySelector('[type=submit]'), action);
  });
}

const when = (value) => new Date(value).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const badge = (status) => el('span', { className: `badge ${status}` }, STATUS[status]);

/* ---------- Match cards ---------- */

function signals({ item, location, time }) {
  const list = el('dl', { className: 'signals' });
  for (const [label, value] of [['Item', item], ['Place', location], ['Time', time]]) {
    list.append(
      el('div', {},
        el('dt', {}, label),
        el('dd', {}, el('meter', { min: 0, max: 100, value, ariaLabel: `${label} similarity` }), `${value}%`)),
    );
  }
  return list;
}

function questionForm(match, questions) {
  const inputs = questions.map(() => el('input', { required: true, maxLength: 300 }));
  const form = el('form', { className: 'questions' },
    ...questions.map((question, i) => el('label', {}, question, inputs[i])),
    el('button', { className: 'button primary', type: 'submit' }, 'Submit answers'),
  );
  onSubmit(form, async () => {
    const answers = inputs.map((input) => input.value);
    const result = await api(`/matches/${match.id}/answers`, { method: 'POST', body: { answers } });
    toast(result.verified
      ? 'Verified! Your handover code is on the case board.'
      : `Those answers did not match. Attempts left: ${result.attemptsLeft}.`);
    form.remove();
    await refresh(true);
  });
  return form;
}

function verifyButton(match) {
  const button = el('button', { className: 'button primary', type: 'button' }, 'This is mine: verify');
  button.addEventListener('click', () =>
    busy(button, async () => {
      const { questions } = await api(`/matches/${match.id}/questions`, { method: 'POST' });
      const form = questionForm(match, questions);
      button.replaceWith(form);
      form.querySelector('input').focus();
    }),
  );
  return button;
}

function handoverForm(match) {
  const input = el('input', { required: true, inputMode: 'numeric', pattern: '\\d{6}', maxLength: 6 });
  const form = el('form', { className: 'inline' },
    el('label', {}, `${match.claimant}’s 6-digit code`, input),
    el('button', { className: 'button primary', type: 'submit' }, 'Confirm return'),
  );
  onSubmit(form, async () => {
    await api(`/matches/${match.id}/handover`, { method: 'POST', body: { code: input.value } });
    toast('Return confirmed. Case closed. Thank you!');
    form.remove();
    await refresh(true);
  });
  return form;
}

function released({ found, reason, handoverCode, status }) {
  return el('div', { className: 'released' },
    found.hasImage && el('img', {
      src: `/api/reports/${found.id}/image`, alt: `Photo of the found item: ${found.title}`, loading: 'lazy',
    }),
    el('p', {}, el('strong', {}, found.title), ` — ${found.description}`),
    el('p', {}, el('strong', {}, 'Why it matched: '), reason),
    el('p', {}, el('strong', {}, 'Collect from: '), `${found.pickup} (found by ${found.finder})`),
    status === 'verified' && el('p', { className: 'code' }, 'Handover code ', el('output', {}, handoverCode)),
  );
}

function matchCard(match) {
  const seeker = match.role === 'seeker';
  const canVerify = seeker && match.status === 'pending' && match.attemptsLeft > 0;
  return el('article', { className: 'card match' },
    el('header', {},
      el('p', { className: 'score' }, `${match.score}%`, el('span', { className: 'visually-hidden' }, ' match')),
      el('div', {},
        el('h3', {}, match.title),
        el('p', { className: 'hint' },
          `${seeker ? 'A matching' : 'Your found'} ${match.category} · ${match.location} · ${when(match.foundAt)}`)),
      badge(match.status)),
    signals(match.breakdown),
    canVerify && verifyButton(match),
    seeker && match.found && released(match),
    !seeker && match.status === 'verified' && handoverForm(match),
    !seeker && match.status === 'pending' && el('p', { className: 'hint' }, 'The possible owner has been alerted.'),
  );
}

function reportRow(report) {
  return el('li', { className: 'card report-row' },
    report.hasImage
      ? el('img', { src: `/api/reports/${report.id}/image`, alt: '', loading: 'lazy' })
      : el('span', { className: 'thumb', ariaHidden: 'true' }, report.type === 'lost' ? '?' : '!'),
    el('div', {},
      el('h3', {}, report.title),
      el('p', { className: 'hint' },
        `${report.type === 'lost' ? 'Lost' : 'Found'} · ${report.location} · ${when(report.eventAt)}`)),
    badge(report.status),
  );
}

/* ---------- Dashboard ---------- */

function render({ matches, reports, notifications }, announce) {
  $('matches').replaceChildren(
    ...(matches.length
      ? matches.map(matchCard)
      : [el('p', { className: 'empty' }, 'No matches yet. We will alert you as soon as one appears.')]),
  );
  $('reports').replaceChildren(
    ...(reports.length ? reports.map(reportRow) : [el('li', { className: 'empty' }, 'You have not reported anything.')]),
  );
  $('alerts').replaceChildren(
    ...(notifications.length
      ? notifications.map((n) =>
          el('li', { className: n.read ? '' : 'unread' }, n.message, el('time', {}, when(n.createdAt))))
      : [el('li', {}, 'No alerts yet.')]),
  );
  const unread = notifications.filter((n) => !n.read).length;
  if (announce && unread > Number($('unread').textContent)) toast('You have a new alert.');
  $('unread').textContent = unread;
}

/** Re-renders only when data changed, and never while the user is mid-answer. */
async function refresh(force = false) {
  const data = await api('/dashboard');
  const snapshot = JSON.stringify(data);
  const answering = $('matches').querySelector('.questions') ||
    [...$('matches').querySelectorAll('input')].some((input) => input.value || input === document.activeElement);
  if (!force && (snapshot === lastSnapshot || answering)) return;
  lastSnapshot = snapshot;
  render(data, !force); // only background polls announce; actions show their own message
}

/* ---------- Session ---------- */

function showSignedOut() {
  clearInterval(poller);
  lastSnapshot = '';
  $('workspace').hidden = $('account').hidden = true;
  $('welcome').hidden = false;
}

async function showSignedIn(user) {
  $('welcome').hidden = true;
  $('workspace').hidden = $('account').hidden = false;
  $('who').textContent = user.name;
  await refresh(true);
  clearInterval(poller);
  poller = setInterval(() => {
    if (!document.hidden) refresh().catch(() => {});
  }, POLL_MS);
}

async function signIn(body) {
  const { user } = await api('/session', { method: 'POST', body });
  await showSignedIn(user);
  $('main').focus();
}

function loadGoogleButton(clientId) {
  const script = el('script', { src: 'https://accounts.google.com/gsi/client', async: true });
  script.onload = () => {
    google.accounts.id.initialize({
      client_id: clientId,
      callback: ({ credential }) => signIn({ credential }).catch((error) => toast(error.message)),
    });
    google.accounts.id.renderButton($('google-button'), { theme: 'outline', size: 'large', width: 280 });
  };
  document.head.append(script);
}

/* ---------- Report form ---------- */

/** Downscales in the browser so uploads stay small and fast. */
async function shrink(file) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, MAX_PHOTO_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = el('canvas', { width: bitmap.width * scale, height: bitmap.height * scale });
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas.toDataURL('image/jpeg', 0.8);
}

function showTrace(steps) {
  $('trace').replaceChildren(
    ...steps.map(({ agent, summary, working }) =>
      el('li', { className: working ? 'working' : '' }, el('strong', {}, `${agent} agent`), ` ${summary}`)),
  );
}

function setPhoto(dataUrl) {
  photo = dataUrl;
  $('preview').src = dataUrl;
  $('preview').hidden = !dataUrl;
}

const localNow = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

function resetReport() {
  $('report').reset();
  setPhoto('');
  updateType();
  $('eventAt').value = $('eventAt').max = localNow();
}

function updateType() {
  const found = $('report').elements.type.value === 'found';
  $('pickup-field').hidden = !found;
  $('pickup').required = found;
}

/* ---------- Wiring ---------- */

$('report').addEventListener('change', async (event) => {
  if (event.target.name === 'type') updateType();
  if (event.target.id !== 'photo') return;
  const [file] = event.target.files;
  try {
    setPhoto(file ? await shrink(file) : '');
  } catch {
    event.target.value = '';
    setPhoto('');
    toast('That file could not be read as an image.');
  }
});

onSubmit($('report'), async () => {
  const body = Object.fromEntries(new FormData($('report')));
  body.eventAt = new Date(body.eventAt).toISOString();
  body.image = photo;
  showTrace([{ agent: 'Intake', summary: 'and Matching agent are investigating…', working: true }]);
  try {
    const { trace } = await api('/reports', { method: 'POST', body });
    showTrace(trace);
    resetReport();
    await refresh(true);
  } catch (error) {
    showTrace([]);
    throw error;
  }
});

onSubmit($('sign-in'), () => signIn({ name: $('name').value }));

$('sign-out').addEventListener('click', (event) =>
  busy(event.currentTarget, async () => {
    await api('/session', { method: 'DELETE' });
    location.reload();
  }),
);

function toggleInbox(open) {
  $('inbox').hidden = !open;
  $('bell').setAttribute('aria-expanded', String(open));
}

$('bell').addEventListener('click', () => {
  const open = $('inbox').hidden;
  toggleInbox(open);
  if (open) api('/notifications/read', { method: 'POST' }).then(() => ($('unread').textContent = 0)).catch(() => {});
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || $('inbox').hidden) return;
  toggleInbox(false);
  $('bell').focus();
});

async function start() {
  resetReport();
  const { user, googleClientId, allowGuest } = await api('/session');
  if (googleClientId) loadGoogleButton(googleClientId);
  $('guest-fields').hidden = !allowGuest;
  $('name').disabled = !allowGuest;
  if (user) await showSignedIn(user);
  else showSignedOut();
}

start().catch((error) => toast(error.message));
