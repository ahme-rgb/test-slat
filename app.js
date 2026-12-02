const $ = id => document.getElementById(id);
const STATES = { STUDY: 'Study', REST: 'Rest', SLEEP: 'Sleep', EMERGENCY: 'Emergency' };
const DEFAULT = { id: 'general', name: 'Uncategorized', color: '#64748b' };
const DEFAULT_SETTINGS = { studyRatio: 100, restRatio: 41, sound: false, notifications: false };
const KEY = `slate.v1:${new URL('./', location.href).pathname}`;
const id = () => Array.from(crypto.getRandomValues(new Uint32Array(4)),
  n => n.toString(16).padStart(8, '0')).join('');
const isActiveMode = mode => mode === 'STUDY' || mode === 'REST';
const modeExists = mode => Object.hasOwn(STATES, mode);
const zero = () => ({ STUDY: 0, REST: 0, SLEEP: 0, EMERGENCY: 0 });
const elapsed = (now, start) => Math.max(0, now - start);
const boundary = (data, now) => Math.max(data.active.start, now);
const localDate = new Intl.DateTimeFormat('en-US', {
  month: 'short', day: 'numeric', year: 'numeric'
});
const localTime = new Intl.DateTimeFormat('en-US', {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  second: '2-digit', hourCycle: 'h23'
});
const percent = value => `${value.toFixed(1)}%`;

function clock(seconds, round = Math.floor) {
  const n = round(Math.max(0, seconds));
  return [Math.floor(n / 3600), Math.floor(n / 60) % 60, n % 60]
    .map(part => String(part).padStart(2, '0')).join(':');
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function badge(category) {
  const node = element('span', category.name, 'badge');
  node.style.setProperty('--tag', category.color);
  return node;
}

// A study segment snapshots a category so deletion never rewrites old data.
function session(mode, start, draft) {
  return {
    id: id(), mode, start, cueAt: start, alerted: false,
    task: mode === 'STUDY' ? draft.task : '',
    category: mode === 'STUDY' ? draft.category : null
  };
}

function closed(active, end) {
  const { id, mode, start, task, category } = active;
  return { id, mode, start, end, task, category };
}

function newDay(now, number, mode) {
  const draft = { task: '', category: DEFAULT };
  return {
    day: { id: id(), number, start: now },
    active: session(mode, now, draft),
    completedRounds: [],
    totals: zero(), // Completed seconds; live seconds are projected on read.
    draft, undo: null, lastSwitchAt: null
  };
}

function fresh(now) {
  return {
    version: 1, ...newDay(now, 1, 'REST'), categories: [],
    settings: { ...DEFAULT_SETTINGS }, history: []
  };
}

function summarize(rounds) {
  const ms = zero();
  const categories = new Map();
  let sleepBlocks = 0;
  let last = null;
  for (const row of rounds) {
    const duration = elapsed(row.end, row.start);
    if (!duration) continue;
    ms[row.mode] += duration;
    if (row.mode === 'SLEEP' && !(last?.mode === 'SLEEP' && last.end === row.start)) {
      sleepBlocks++;
    }
    if (row.mode === 'STUDY') {
      const old = categories.get(row.category.id);
      categories.set(row.category.id, {
        category: row.category, ms: (old?.ms ?? 0) + duration
      });
    }
    last = row;
  }
  return { ms, categories, sleepBlocks, last };
}

function seconds(ms) {
  return Object.fromEntries(Object.entries(ms).map(([key, value]) => [key, value / 1000]));
}

function projected(data, settled, now) {
  const ms = { ...settled.ms };
  ms[data.active.mode] += elapsed(now, data.active.start);
  return ms;
}

// Equivalent to studySeconds * (restRatio / studyRatio) - restSeconds.
// Subtracting before division avoids a floating-point residue at exact equilibrium.
// Durations are integer epoch milliseconds; no display rounding enters the ledger.
function net(ms, settings) {
  return (ms.STUDY * settings.restRatio - ms.REST * settings.studyRatio)
    / settings.studyRatio / 1000;
}

function load() {
  let raw;
  try { raw = localStorage.getItem(KEY); }
  catch { throw new Error('Local storage is not available in this browser.'); }
  if (raw === null) return null;

  let data;
  try { data = JSON.parse(raw); }
  catch { throw new Error('Saved data could not be read. Slate has not overwritten it.'); }
  if (data?.version !== 1 || !data.day?.id || !data.active?.id ||
      !Number.isFinite(data.active.start) || !modeExists(data.active.mode) ||
      !data.draft?.category || !Array.isArray(data.completedRounds) ||
      !Array.isArray(data.history) || !Array.isArray(data.categories) ||
      !validRatio(data.settings?.studyRatio) || !validRatio(data.settings?.restRatio)) {
    throw new Error('Saved data is invalid or uses an unsupported version. It has not been overwritten.');
  }
  return data;
}

function save(data) {
  try { localStorage.setItem(KEY, JSON.stringify(data)); }
  catch { throw new Error('Slate could not save. Storage may be full or unavailable. No change was applied.'); }
}

function validRatio(value) {
  return Number.isInteger(value) && value >= 1 && value <= 10000;
}

function locked(work) {
  // Supported by the target iOS versions in a secure context.
  // The fallback is for single-tab preview in browsers without Web Locks.
  return navigator.locks ? navigator.locks.request(KEY, work) : Promise.resolve().then(work);
}

let data, settled, interval, toastTimer, audio, exportURL;
let lastLocalSwitch = -Infinity;
let cuePending = false;
let breakdownRows = new Map();
let openDayId, openRoundId;

function report(error) {
  toast(error instanceof Error ? error.message : 'Slate could not complete that action.');
}

function toast(message) {
  clearTimeout(toastTimer);
  const dialog = document.querySelector('dialog[open]');
  const global = $('toast');
  const target = dialog?.querySelector('.dialog-status') ?? global;
  if (target !== global) {
    global.textContent = '';
    global.classList.remove('status-message');
  }
  target.textContent = message;
  target.classList.add('status-message');
  if (document.visibilityState === 'visible') {
    toastTimer = setTimeout(clearMessages, 4200);
  }
}

function clearMessages() {
  clearTimeout(toastTimer);
  $('toast').textContent = '';
  $('toast').classList.remove('status-message');
  for (const node of document.querySelectorAll('.dialog-status')) {
    node.textContent = '';
    node.classList.remove('status-message');
  }
}

function transaction(change, refresh = 'all') {
  return locked(() => {
    const next = load();
    if (!next) throw new Error('Saved data is missing. Reopen Slate before making more changes.');
    const result = change(next, Date.now());
    const updated = refresh === 'all' ? summarize(next.completedRounds) : null;
    if (updated) next.totals = seconds(updated.ms);
    save(next);
    // A different window may have changed the ledger before this write.
    const concurrent = data.completedRounds.length !== next.completedRounds.length ||
      data.day.id !== next.day.id ||
      JSON.stringify(data.totals) !== JSON.stringify(next.totals);
    accept(next, updated ?? (concurrent ? summarize(next.completedRounds) : null),
      concurrent ? 'all' : refresh);
    return result;
  });
}

function accept(next, summary, refresh) {
  data = next;
  if (summary) settled = summary;
  if (refresh === 'all') {
    syncFields();
    renderLog();
    renderCategories();
    if ($('adjust-dialog').open) populateAdjust();
    if ($('history-dialog').open) renderHistory();
  }
  if (document.visibilityState === 'visible' && refresh !== 'cue') render(Date.now());
}

function getCategory(model, catId) {
  return model.categories.find(c => c.id === catId) ?? DEFAULT;
}

function categoryOptions(select, selected, extra = null) {
  const list = [DEFAULT, ...data.categories];
  if (extra && !list.some(c => c.id === extra.id)) {
    list.push({ ...extra, name: `${extra.name} (deleted)` });
  }
  select.replaceChildren(...list.map(c => {
    const option = element('option', c.name);
    option.value = c.id;
    return option;
  }));
  select.value = list.some(c => c.id === selected) ? selected : DEFAULT.id;
}

function syncFields() {
  const live = data.active.mode === 'STUDY';
  const source = live ? data.active : data.draft;
  if ($('task').value !== source.task) $('task').value = source.task;
  categoryOptions($('category'), source.category.id, live ? source.category : null);
}

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function render(now) {
  const active = data.active;
  const activeMs = elapsed(now, active.start);
  const ms = projected(data, settled, now);
  const balance = net(ms, data.settings);
  const debt = balance < 0;
  const required = -balance * data.settings.studyRatio / data.settings.restRatio;
  const runningStudy = active.mode === 'STUDY';

  $('hero').dataset.mode = active.mode === 'REST' && debt ? 'DEBT' : active.mode;
  setText($('mode-label'), STATES[active.mode]);
  setText($('mode-time'), clock(activeMs / 1000));
  $('hero-task').hidden = $('hero-category').hidden = $('open-round').hidden = !runningStudy;
  if (runningStudy) {
    setText($('hero-task'), active.task.trim() || 'Untitled Study');
    setText($('hero-category'), active.category.name);
    $('hero-category').style.setProperty('--tag', active.category.color);
  }
  setText($('task-hint'), runningStudy
    ? 'Edits apply to this round. Use New Study Round to log a different task separately.'
    : 'These details will be used the next time you start Study.');
  setText($('day-label'), `Day ${data.day.number} · Started ${localDate.format(data.day.start)}`);
  setText($('open-settings'), `Ratio Settings (${data.settings.studyRatio}:${data.settings.restRatio})`);
  for (const button of dockButtons) {
    button.setAttribute('aria-pressed', String(button.dataset.state === active.mode));
  }

  setText($('balance-label'), debt ? 'Study Needed to Balance' : 'Available Rest Credit');
  setText($('balance-time'), debt ? clock(required, Math.ceil) : clock(balance));
  // The center is equilibrium. Each half fills over one hour of rest-equivalent balance.
  const width = Math.min(50, Math.abs(balance) / 3600 * 50);
  const fill = $('balance-fill');
  fill.style.width = `${width}%`;
  fill.style.left = `${debt ? 50 - width : 50}%`;
  fill.style.setProperty('--fill', debt ? 'var(--debt)' : 'var(--rest)');
  setText($('balance-description'), balance === 0 ? 'At equilibrium'
    : debt ? 'Study pays down debt before earning rest credit.'
    : 'Rest uses this credit before creating study debt.');

  for (const mode of Object.keys(STATES)) {
    setText($(`${mode.toLowerCase()}-total`), clock(ms[mode] / 1000));
  }
  const activeTotal = ms.STUDY + ms.REST;
  setText($('active-total'), `Active time ${clock(activeTotal / 1000)}`);
  setText($('rest-share'), `${percent(activeTotal ? ms.REST / activeTotal * 100 : 0)} of active time`);
  const continuesSleep = settled.last?.mode === 'SLEEP' && settled.last.end === active.start;
  const blocks = settled.sleepBlocks + Number(active.mode === 'SLEEP' && activeMs > 0 && !continuesSleep);
  const naps = Math.max(0, blocks - 1);
  setText($('nap-count'), `${naps} ${naps === 1 ? 'nap' : 'naps'} · ${blocks} sleep ${blocks === 1 ? 'block' : 'blocks'}`);
  renderBreakdown(ms.STUDY, activeMs);
}

function renderBreakdown(studyMs, liveMs) {
  const groups = new Map(settled.categories);
  if (data.active.mode === 'STUDY' && liveMs) {
    const category = data.active.category;
    groups.set(category.id, { category, ms: (groups.get(category.id)?.ms ?? 0) + liveMs });
  }
  $('no-categories').hidden = groups.size > 0;
  for (const [key, row] of breakdownRows) {
    if (!groups.has(key)) {
      row.item.remove();
      breakdownRows.delete(key);
    }
  }
  for (const [key, group] of groups) {
    let row = breakdownRows.get(key);
    if (!row) {
      const item = element('li');
      const top = element('div', undefined, 'between');
      const tag = badge(group.category);
      const label = element('span', '', 'duration');
      const track = element('div', undefined, 'track');
      track.setAttribute('aria-hidden', 'true');
      const fill = element('span');
      track.append(fill);
      top.append(tag, label);
      item.append(top, track);
      $('breakdown').append(item);
      row = { item, tag, label, fill };
      breakdownRows.set(key, row);
    }
    const share = studyMs ? 100 * group.ms / studyMs : 0;
    setText(row.tag, group.category.name);
    setText(row.label, `${clock(group.ms / 1000)} · ${percent(share)}`);
    row.fill.style.width = `${Math.min(100, share)}%`;
    row.fill.style.setProperty('--fill', group.category.color);
    row.tag.style.setProperty('--tag', group.category.color);
  }
}

function timelineItem(row) {
  const li = element('li');
  const line = element('div', undefined, 'between');
  line.append(element('strong', STATES[row.mode]),
    element('span', clock(elapsed(row.end, row.start) / 1000), 'duration'));
  li.append(line, element('p', `${localTime.format(row.start)} – ${localTime.format(row.end)}`, 'muted'));
  if (row.mode === 'STUDY') {
    li.append(badge(row.category), element('p', row.task.trim() || 'Untitled Study', 'task'));
  }
  return li;
}

function renderLog() {
  $('timeline').replaceChildren(...data.completedRounds.map(timelineItem));
  $('timeline').hidden = data.completedRounds.length === 0;
  $('no-sessions').hidden = !$('timeline').hidden;
}

function renderCategories() {
  if (!$('categories-dialog').open) return;
  $('category-list').replaceChildren(...[DEFAULT, ...data.categories].map(category => {
    const li = element('li', undefined, 'between');
    li.append(badge(category));
    if (category.id !== DEFAULT.id) {
      const button = element('button', 'Delete');
      button.type = 'button';
      button.setAttribute('aria-label', `Delete ${category.name}`);
      button.addEventListener('click', () => transaction(model => {
        model.categories = model.categories.filter(c => c.id !== category.id);
        if (model.draft.category.id === category.id) model.draft.category = DEFAULT;
      }).then(() => toast('Category deleted. Existing sessions were kept.')).catch(report));
      li.append(button);
    }
    return li;
  }));
}

function renderHistory() {
  $('no-history').hidden = data.history.length > 0;
  $('history-list').replaceChildren(...data.history.slice().reverse().map(day => {
    const li = element('li');
    li.append(element('strong', `Day ${day.number} · ${localDate.format(day.start)}`));
    const { STUDY, REST, SLEEP, EMERGENCY } = day.totals;
    li.append(element('p', `Study ${clock(STUDY)} · Rest ${clock(REST)}`),
      element('p', `Sleep ${clock(SLEEP)} · Emergency ${clock(EMERGENCY)}`),
      element('p', `Ratio ${day.settings.studyRatio}:${day.settings.restRatio} · ${day.completedRounds.length} sessions`, 'muted'));
    const details = element('details');
    details.append(element('summary', 'View sessions'));
    details.addEventListener('toggle', () => {
      if (!details.open || details.querySelector('ol')) return;
      const list = element('ol', undefined, 'plain timeline');
      list.tabIndex = 0;
      list.setAttribute('aria-label', `Day ${day.number} sessions`);
      list.replaceChildren(...day.completedRounds.map(timelineItem));
      details.append(list);
    });
    li.append(details);
    return li;
  }));
}

function show(name) {
  clearMessages();
  $(name).showModal();
}

function bindForm(name, handler) {
  $(name).addEventListener('submit', event => {
    event.preventDefault();
    const button = event.submitter ?? event.currentTarget.querySelector('button:not([type=button])');
    if (button?.disabled) return;
    if (button) button.disabled = true;
    Promise.resolve().then(handler).catch(report).finally(() => {
      if (button) button.disabled = false;
      if (name === 'adjust-form' && $('adjust-dialog').open) populateAdjust();
    });
  });
}

function resetCue(model, now) {
  model.active.cueAt = boundary(model, now);
  model.active.alerted = false;
}

function sameDay(model, dayId) {
  if (model.day.id !== dayId) throw new Error('The active day changed. Reopen this tool and try again.');
}

function changeMode(mode, nextRound, roundId) {
  return transaction((model, now) => {
    if (nextRound && (model.active.mode !== 'STUDY' || model.active.id !== roundId)) {
      throw new Error('The study round changed. Reopen New Study Round and try again.');
    }
    if (!nextRound && model.active.mode === mode) return false;
    const delta = now - (model.lastSwitchAt ?? -Infinity);
    if (performance.now() - lastLocalSwitch < 3000 || (delta >= 0 && delta < 3000)) {
      throw new Error('Switch ignored. Wait three seconds after the last switch.');
    }

    const at = boundary(model, now);
    model.undo = { previous: model.active, length: model.completedRounds.length };
    if (at > model.active.start) model.completedRounds.push(closed(model.active, at));
    if (nextRound) {
      model.draft = { task: nextRound.task, category: getCategory(model, nextRound.categoryId) };
    }
    model.active = session(mode, at, model.draft);
    model.lastSwitchAt = now;
    return true;
  }).then(changed => {
    if (changed) lastLocalSwitch = performance.now();
    return changed;
  });
}

function populateAdjust() {
  const select = $('adjust-session');
  const previous = select.value;
  const items = [data.active, ...data.completedRounds.slice().reverse()]
    .filter(row => isActiveMode(row.mode));
  select.replaceChildren(...items.map(row => {
    const active = row.id === data.active.id;
    const option = element('option', active
      ? `Current ${STATES[row.mode]} session`
      : `${STATES[row.mode]} · ${localTime.format(row.start)} · ${clock(elapsed(row.end, row.start) / 1000)}`);
    option.value = row.id;
    return option;
  }));
  if (items.some(item => item.id === previous)) select.value = previous;
  if (!items.length) select.append(element('option', 'No study or rest sessions yet'));
  select.disabled = $('apply-adjust').disabled = !items.length;
  $('undo').disabled = !data.undo;
}

function balanceCue(model, summary, now) {
  const active = model.active;
  if (active.alerted || !isActiveMode(active.mode) || now <= active.cueAt) return null;
  const before = net(projected(model, summary, active.cueAt), model.settings);
  const after = net(projected(model, summary, now), model.settings);
  if (active.mode === 'STUDY' && before < 0 && after >= 0) {
    return 'Study debt cleared — you are now earning rest credit!';
  }
  if (active.mode === 'REST' && before > 0 && after <= 0) {
    return 'Available rest credit depleted — further rest creates study debt.';
  }
  return null;
}

function unlockAudio() {
  try {
    const Context = window.AudioContext || window.webkitAudioContext;
    if (!Context) return;
    audio ??= new Context();
    if (audio.state !== 'running') audio.resume().catch(() => {});
  } catch { /* Sound is optional. */ }
}

function chime() {
  if (audio?.state !== 'running') return;
  const now = audio.currentTime;
  const tone = audio.createOscillator();
  const gain = audio.createGain();
  tone.type = 'sine';
  tone.frequency.value = 660;
  gain.gain.setValueAtTime(0.001, now);
  gain.gain.exponentialRampToValueAtTime(0.055, now + 0.025);
  gain.gain.exponentialRampToValueAtTime(0.001, now + 0.24);
  tone.connect(gain).connect(audio.destination);
  tone.onended = () => { tone.disconnect(); gain.disconnect(); };
  tone.start(now);
  tone.stop(now + 0.25);
}

async function notify(message) {
  if (window.Notification?.permission !== 'granted' || !navigator.serviceWorker) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    if (document.visibilityState === 'visible' && registration?.active) {
      await registration.showNotification('Slate', {
        body: message, icon: './icon-192.png', tag: 'slate-balance'
      });
    }
  } catch {
    // Some platforms decline local notifications. The in-app message still works.
  }
}

function tick() {
  if (!data || document.visibilityState !== 'visible') return;
  const now = Date.now();
  render(now);
  if (cuePending || !balanceCue(data, settled, now)) return;

  cuePending = true;
  locked(() => {
    const model = load();
    if (!model || document.visibilityState !== 'visible') return;
    const summary = summarize(model.completedRounds);
    const message = balanceCue(model, summary, Date.now());
    if (!message) return;
    model.active.alerted = true;
    save(model); // One durable cue per crossing opportunity, not one write per tick.
    accept(model, summary, 'all');
    toast(message);
    if (model.settings.sound) chime();
    if (model.settings.notifications) void notify(message);
  }).catch(report).finally(() => { cuePending = false; });
}

function stopTick() {
  clearInterval(interval);
  interval = undefined;
  clearMessages();
  if (audio?.state === 'running') audio.suspend().catch(() => {});
}

function startTick() {
  clearInterval(interval);
  if (!data || document.visibilityState !== 'visible') return;
  tick();
  interval = setInterval(tick, 1000);
}

const dockButtons = [...document.querySelectorAll('#dock button[data-state]')];
for (const button of dockButtons) {
  button.addEventListener('click', () => {
    tick();
    changeMode(button.dataset.state).then(changed => {
      if (changed) toast(`${STATES[button.dataset.state]} started.`);
    }).catch(report);
  });
}

for (const dialog of document.querySelectorAll('dialog')) {
  const status = element('div', '', 'dialog-status');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  status.setAttribute('aria-atomic', 'true');
  dialog.append(status);
  dialog.querySelector('[data-close]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', clearMessages);
}

$('task').addEventListener('input', () => {
  const task = $('task').value.slice(0, 120);
  const activeId = data.active.id;
  transaction(model => {
    if (model.active.id !== activeId) throw new Error('The session changed. Enter the task again.');
    model.draft.task = task;
    if (model.active.mode === 'STUDY') model.active.task = task;
  }, 'meta').catch(error => {
    if ($('task').value === task) syncFields();
    report(error);
  });
});

$('category').addEventListener('change', () => {
  const selected = $('category').value;
  const activeId = data.active.id;
  transaction(model => {
    if (model.active.id !== activeId) throw new Error('The session changed. Select the category again.');
    const live = model.active.mode === 'STUDY' ? model.active : null;
    if (live?.category.id === selected) return;
    model.draft.category = getCategory(model, selected);
    if (live) live.category = model.draft.category;
  }, 'meta').catch(error => { syncFields(); report(error); });
});

$('open-categories').addEventListener('click', () => {
  show('categories-dialog');
  renderCategories();
});

bindForm('category-form', async () => {
  const name = $('category-name').value.trim();
  const color = $('category-color').value;
  if (!name || name.length > 40) throw new Error('Enter a category name of 1 to 40 characters.');
  if (!/^#[0-9a-f]{6}$/i.test(color)) throw new Error('Choose a valid tag color.');
  await transaction(model => {
    if ([DEFAULT, ...model.categories].some(c => c.name.toLowerCase() === name.toLowerCase())) {
      throw new Error('That category name already exists.');
    }
    model.categories.push({ id: id(), name, color });
  });
  $('category-name').value = '';
  toast('Category added.');
});

$('open-history').addEventListener('click', () => {
  renderHistory();
  show('history-dialog');
});

$('export').addEventListener('click', () => {
  try {
    const saved = load();
    if (!saved) throw new Error('There is no saved data to export.');
    // Export the active start time as well as a convenient snapshot of live totals.
    const now = Date.now();
    const backup = {
      ...saved, exportedAt: now,
      liveTotalsAtExport: seconds(projected(saved, summarize(saved.completedRounds), now))
    };
    if (exportURL) URL.revokeObjectURL(exportURL);
    exportURL = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)],
      { type: 'application/json' }));
    const link = element('a');
    link.href = exportURL;
    link.download = `slate-${new Date(now).toISOString().slice(0, 10)}.json`;
    document.body.append(link);
    link.click();
    link.remove();
  } catch (error) { report(error); }
});

$('open-settings').addEventListener('click', () => {
  const settings = data.settings;
  $('study-ratio').value = settings.studyRatio;
  $('rest-ratio').value = settings.restRatio;
  $('sound').checked = settings.sound;
  $('notifications').checked = settings.notifications;
  show('settings-dialog');
});

$('request-notifications').addEventListener('click', async () => {
  if (!window.Notification?.requestPermission || !navigator.serviceWorker) {
    toast('Notifications are unavailable here. On iPhone, open Slate from the Home Screen.');
    return;
  }
  try {
    const result = await Notification.requestPermission();
    $('notifications').checked = result === 'granted';
    toast(result === 'granted' ? 'Notifications allowed. Save Settings to turn them on.'
      : 'Notifications were not allowed. Check your device settings if you want to enable them.');
  } catch {
    toast('This browser could not enable notifications.');
  }
});

bindForm('settings-form', async () => {
  const study = $('study-ratio').value.trim();
  const rest = $('rest-ratio').value.trim();
  const studyRatio = Number(study), restRatio = Number(rest);
  if (!/^\d+$/.test(study) || !/^\d+$/.test(rest) ||
      !validRatio(studyRatio) || !validRatio(restRatio)) {
    throw new Error('Enter whole numbers from 1 to 10,000 for both ratio units.');
  }
  const sound = $('sound').checked;
  const notifications = $('notifications').checked;
  if (notifications && window.Notification?.permission !== 'granted') {
    throw new Error('Use Allow Notifications first, or turn off the notification option.');
  }
  await transaction((model, now) => {
    if (studyRatio !== model.settings.studyRatio || restRatio !== model.settings.restRatio) {
      resetCue(model, now); // Repricing is not a timed balance crossing.
    }
    model.settings = { studyRatio, restRatio, sound, notifications };
  });
  $('settings-dialog').close();
  toast('Settings saved.');
});

$('open-round').addEventListener('click', () => {
  openRoundId = data.active.id;
  $('round-task').value = '';
  categoryOptions($('round-category'), data.active.category.id);
  show('round-dialog');
});

bindForm('round-form', async () => {
  tick();
  const changed = await changeMode('STUDY', {
    task: $('round-task').value.trim().slice(0, 120),
    categoryId: $('round-category').value
  }, openRoundId);
  if (changed) {
    $('round-dialog').close();
    toast('New study round started.');
  }
});

$('open-reset').addEventListener('click', () => {
  openDayId = data.day.id;
  $('reset-mode').value = 'REST';
  show('reset-dialog');
});

bindForm('reset-form', async () => {
  const mode = $('reset-mode').value;
  if (!modeExists(mode)) throw new Error('Choose a starting mode.');
  await transaction((model, now) => {
    sameDay(model, openDayId);
    const at = boundary(model, now);
    const rounds = model.completedRounds.slice();
    if (at > model.active.start) rounds.push(closed(model.active, at));
    model.history.push({
      ...model.day, end: at, completedRounds: rounds,
      totals: seconds(summarize(rounds).ms), settings: { ...model.settings }
    });
    Object.assign(model, newDay(at, model.day.number + 1, mode));
  });
  lastLocalSwitch = -Infinity;
  $('reset-dialog').close();
  toast('Day archived. A new day has started.');
});

$('open-adjust').addEventListener('click', () => {
  populateAdjust();
  $('adjust-minutes').value = '';
  show('adjust-dialog');
});

$('undo').addEventListener('click', () => {
  const expected = data.active.id;
  transaction((model, now) => {
    if (!model.undo || model.active.id !== expected) {
      throw new Error('There is no matching switch to undo.');
    }
    const at = boundary(model, now);
    model.completedRounds.length = model.undo.length;
    model.active = { ...model.undo.previous, cueAt: at, alerted: false };
    model.lastSwitchAt = null;
    model.undo = null;
  }).then(() => {
    lastLocalSwitch = -Infinity;
    $('adjust-dialog').close();
    toast('Last switch undone.');
  }).catch(report);
});

bindForm('adjust-form', async () => {
  const input = $('adjust-minutes').value.trim();
  if (!/^\d{1,7}$/.test(input) || Number(input) < 1) {
    throw new Error('Enter a positive whole number of minutes.');
  }
  const move = Number(input) * 60000;
  const selected = $('adjust-session').value;
  const mode = $('adjust-mode').value;
  if (mode !== 'SLEEP' && mode !== 'EMERGENCY') throw new Error('Choose Sleep or Emergency.');
  await transaction((model, now) => {
    const at = boundary(model, now);
    const live = model.active.id === selected;
    const index = model.completedRounds.findIndex(row => row.id === selected);
    const source = live ? closed(model.active, at) : model.completedRounds[index];
    if (!source || !isActiveMode(source.mode)) throw new Error('That session is no longer available.');
    if (move > elapsed(source.end, source.start)) {
      throw new Error('That session does not contain enough time for this adjustment.');
    }
    const split = source.end - move;
    const replacement = [];
    if (split > source.start) replacement.push({ ...source, end: split });
    replacement.push(closed(session(mode, split, model.draft), source.end));
    if (live) {
      model.completedRounds.push(...replacement);
      model.active = session(source.mode, at, { task: source.task, category: source.category });
    } else {
      model.completedRounds.splice(index, 1, ...replacement);
      resetCue(model, now);
    }
    model.undo = null; // An edit invalidates the pre-switch ledger boundary.
  });
  $('adjust-dialog').close();
  toast(`Time moved to ${STATES[mode]}. The balance has been recalculated.`);
});

document.addEventListener('click', event => {
  if (data?.settings.sound ||
      ($('settings-dialog').open && (event.target === $('sound') || $('sound').checked))) {
    unlockAudio();
  }
}, { capture: true });

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') startTick();
  else stopTick();
});
window.addEventListener('pagehide', stopTick);
window.addEventListener('pageshow', startTick);
window.addEventListener('storage', event => {
  if (!data || (event.key !== KEY && event.key !== null)) return;
  try {
    const next = load();
    if (!next) throw new Error('Slate’s saved data was removed. Reload to start again.');
    accept(next, summarize(next.completedRounds), 'all');
  } catch (error) { report(error); }
});

async function setupOffline() {
  if (!isSecureContext || !navigator.serviceWorker) {
    $('offline').textContent = 'Offline setup needs HTTPS or localhost';
    return;
  }
  try {
    await navigator.serviceWorker.register('./sw.js');
    await navigator.serviceWorker.ready;
    $('offline').textContent = 'Offline ready';
  } catch {
    $('offline').textContent = 'Offline setup failed — check the app files';
  }
}

try {
  await locked(() => {
    let initial = load();
    if (!initial) {
      initial = fresh(Date.now());
      save(initial);
    }
    accept(initial, summarize(initial.completedRounds), 'all');
  });
  for (const name of ['header', 'main', 'dock']) $(name).inert = false;
  startTick();
  void setupOffline();
} catch (error) {
  $('fatal').hidden = false;
  $('fatal').textContent = error instanceof Error ? error.message : 'Slate could not start.';
}