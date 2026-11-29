import { live, settings, reading, dropStale, beats } from './state';
import { workouts, totalDuration, zoneOf, TAGS, type Tag, type Workout } from './workouts';
import { createRide } from './engine';
import { route } from './world/route';
import { ROUTE, routeById, skinById, skinsFor, type RouteData } from './world/packs';
import { createWorld } from './world/scene';
import { connectTrainer, trainer, setErg, setGrade, OBSERVE, useSimulator } from './trainer/trainer';
import { connectHr, hrStrap } from './ble/hr';
import { connectPowerMeter, powerMeter, measuresPower } from './ble/power';
import { reconnectRemembered, cancelReconnect, forgetDevices, type Sensor } from './ble/ble';
import { click, connectClick, lastPress } from './ble/click';
import * as units from './units';
import * as hud from './hud';
import * as mini from './mini';
import * as rec from './recorder';
import * as audio from './audio';
import { summaryCharts } from './summary';
import { bindActions, all as allActions } from './actions';
import { services } from './post';
import { parseZwo, loadImported, saveImported } from './zwo';
import * as icu from './intervals';

const params = new URLSearchParams(location.search);
// demo: a visitor with no sensors picked a workout and chose to ride the simulator; leaving the ride leaves the demo
const DEMO = params.has('demo');
if (DEMO && !params.has('w')) location.replace(location.pathname); // a demo is only ever a ride: a reload, Back or a bare link lands on the normal page
const SIM = DEMO || params.has('sim');
const DEMO_TAG = ' (demo)';
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

let wakeLock: WakeLockSentinel | null = null;
let refillFrom = 0; // power3s refills for a few seconds after a resume or trainer reconnect: no effort cues meanwhile
let downloaded = false;
let pairedEvent: number | undefined; // the Intervals.icu event this ride was started from (not set for a redo)

const world = createWorld($<HTMLCanvasElement>('world'));
// the ride itself (clock, targets, ERG, spiral protection, pause) lives in engine.ts; this file is the screen around it
const ride = createRide({
  trainerLost: () => trainer.status === 'lost',
  erg: setErg,
  grade: setGrade,
  route: { gradeAt: (d) => route.gradeAt(d), elevAt: (d) => route.elevAt(d) }, // `route` changes with the world
  rec,
  beep: audio.beep,
  announce: (st) => audio.say(audio.describe(st, ride.offset)),
  banner: hud.banner,
});
const skinKey = (r: RouteData) => (r === ROUTE ? 'world-skin' : `world-skin-${r.id}`); // last skin picked, per route
const skinFor = (r: RouteData) => { // the route's last pick if it still fits, else its own default
  let id: string | null = null;
  try { id = localStorage.getItem(skinKey(r)); } catch {}
  return skinsFor(r).find((s) => s.id === id) ?? skinById(r.skin);
};
const backdrop = world.show(ROUTE, skinFor(ROUTE)); // start-screen backdrop (async: loads terrain)

// --- start screen -----------------------------------------------------------
function sensorButton(id: string, sensor: Sensor, connect: (d?: BluetoothDevice) => Promise<BluetoothDevice>) {
  const btn = $(id);
  const label = btn.querySelector('span')!;
  sensor.onStatus = (s) => {
    btn.classList.toggle('on', s === 'connected');
    label.textContent = s === 'connected' ? sensor.name : s === 'connecting' ? 'connecting…' : s === 'lost' ? 'reconnecting…' : 'Tap to pair';
    renderDots();
  };
  btn.onclick = () => { cancelReconnect(sensor); return connect().catch((e) => { if (e?.name !== 'NotFoundError') alert(e?.message ?? String(e)); }); }; // Bluefy rejects with plain strings
}
if (!SIM && !navigator.bluetooth) {
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  $('no-bt').hidden = false;
  $('no-bt').textContent = ios
    ? 'iPhone and iPad browsers can’t connect to Bluetooth sensors. Use the Bluefy browser app, or ride from a Mac, PC or Android phone in Chrome.'
    : 'This browser can’t connect to Bluetooth sensors. Open this page in Chrome or Edge to pair your trainer.';
  $('no-bt').textContent += ' You can still pick a workout to try it in demo mode.';
}
$('impressum').hidden = !import.meta.env.VITE_IMPRESSUM_URL;
$('privacy').hidden = !import.meta.env.VITE_PRIVACY_URL;
// optional tips (.env.example): a Support link in the foot and a line on the ride summary; unset = nothing shown
const tipUrl: string = import.meta.env.VITE_TIP_URL;
const wallets = (import.meta.env.VITE_TIP_WALLETS as string).split(',').map((w) => w.trim().split(':')).filter(([n, a]) => n && a);
$('tip').hidden = !tipUrl;
$('sum-tip').hidden = !tipUrl && !wallets.length;
$('tip-link').hidden = !tipUrl;
$('tip-wallet').hidden = !wallets.length;
($('tip-wallet').firstElementChild as HTMLElement).hidden = !tipUrl;
$('wallets').append(...wallets.flatMap(([net, addr], i) => {
  const b = document.createElement('button');
  b.className = 'link'; b.textContent = `copy ${net} address`;
  const show = () => { b.textContent = addr; getSelection()?.selectAllChildren(b); }; // no clipboard: show it, selected
  b.onclick = () => navigator.clipboard ? navigator.clipboard.writeText(addr).then(() => { b.textContent = `${net} address copied ✓`; }, show) : show();
  return i ? [' · ', b] : [b];
}));
sensorButton('c-trainer', trainer, connectTrainer);
sensorButton('c-hr', hrStrap, connectHr);
sensorButton('c-pm', powerMeter, connectPowerMeter);
sensorButton('c-click', click, connectClick);

$('s-forget').onclick = () => { if (confirm('Forget the remembered trainer and sensors? You will pair them again.')) forgetDevices(); };
$('s-forget').hidden = SIM;

// reconnect the devices chosen on a previous visit (no picker needed); the chips show the same states as a click
if (!SIM) reconnectRemembered([
  { sensor: trainer, connect: connectTrainer }, { sensor: hrStrap, connect: connectHr },
  { sensor: powerMeter, connect: connectPowerMeter }, { sensor: click, connect: connectClick },
]);

// HUD chip: paired sensors, plus a "＋" for each unpaired one so a sensor can be added mid-ride
function renderDots() {
  const dot = (cls: string, n: string) => `<span><i class="dot ${cls}"></i>${n}</span>`;
  const sensor = (s: Sensor, n: string, chip: string) => (s.status === 'idle' ? `<button data-pair="${chip}" title="Pair ${n}">＋ ${n}</button>` : dot(s.status === 'connected' ? '' : 'wait', n));
  $('sensor-dots').innerHTML = SIM ? dot('ring', DEMO ? 'demo' : 'simulated') : [OBSERVE ? dot('ring', 'read-only') : '', sensor(trainer, 'trainer', 'c-trainer'), sensor(hrStrap, 'HR', 'c-hr'), sensor(powerMeter, 'cadence', 'c-pm'), click.status === 'idle' ? '' : sensor(click, 'remote', 'c-click')].join('');
}
$('sensor-dots').onclick = (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-pair]');
  if (!b) return;
  b.blur(); // Space must keep pausing, not reopen the picker
  $(b.dataset.pair!).click(); // same pairing as the start screen (still inside the click, so the picker may open)
};

// live reading on each paired chip, to check a pairing before riding
setInterval(() => {
  if (ride.mode !== 'start') return;
  const show = (id: string, s: Sensor, v: string) => { $(id).querySelector('em')!.textContent = s.status === 'connected' ? v : ''; };
  show('c-trainer', trainer, `${Math.round(live.trainerPower)} W`);
  show('c-hr', hrStrap, `${live.hr} bpm`);
  show('c-pm', powerMeter, `${Math.round(live.cadence)} rpm`);
  show('c-click', click, lastPress && `${lastPress} pressed`);
}, 1000);

const ftpIn = $<HTMLInputElement>('s-ftp'), wIn = $<HTMLInputElement>('s-weight');
ftpIn.value = String(settings.ftp);
// weight shows in kg or lb (the switch next to it flips every unit); settings keep kg
const showWeight = () => { wIn.value = String(units.weight(settings.weight)); wIn.min = String(units.weight(40)); wIn.max = String(units.weight(150)); units.label(); };
showWeight();
$('s-units').onclick = () => { units.setImperial(!units.imperial); showWeight(); };
$('s-units').title = 'Switch units (kg, km/h, km, m ⇄ lb, mph, mi, ft)';
const wkg = () => { $('s-wkg').textContent = `${(settings.ftp / settings.weight).toFixed(2)} W/kg`; };
ftpIn.onchange = wIn.onchange = () => {
  settings.ftp = Number(ftpIn.value) || settings.ftp;
  settings.weight = units.toKg(Number(wIn.value)) || settings.weight;
  settings.save();
  wkg();
};
wkg();

// --- Intervals.icu: API key, FTP, planned workouts -------------------------------------------
const icuBox = $('icu');
// one button for the key: "Connect Intervals.icu", or "Intervals.icu" with a small green dot once connected; it sits in #icu, left of the view selector
const icuBtn = Object.assign(document.createElement('button'), { id: 's-icu', type: 'button' });
const icuLabel = () => {
  if (icu.getKey()) icuBtn.replaceChildren(Object.assign(document.createElement('i'), { className: 'dot' }), 'Intervals.icu');
  else icuBtn.textContent = 'Connect Intervals.icu';
  icuBtn.title = icu.getKey() ? 'Change or remove the Intervals.icu key' : '';
};
const icuMsg = (text = '') => icuBox.replaceChildren(icuBtn, ...(text ? [Object.assign(document.createElement('p'), { textContent: text })] : []));
// the key is typed in a masked field (a prompt() would show it); empty + Save keeps the current key
icuBtn.onclick = () => {
  const dlg = el('dialog', 'key-dlg'), form = el('form'), connected = !!icu.getKey();
  const input = Object.assign(el('input'), { type: 'password', autocomplete: 'off', placeholder: connected ? 'New key (leave empty to keep the current one)' : 'Paste your API key' });
  const row = el('div', 'key-row'), save = Object.assign(el('button', 'primary', 'Save'), { type: 'submit' });
  const cancel = Object.assign(el('button', '', 'Cancel'), { type: 'button' });
  cancel.onclick = () => dlg.close();
  row.append(save, cancel);
  if (connected) {
    const off = Object.assign(el('button', 'danger', 'Disconnect'), { type: 'button' });
    off.onclick = () => { icu.setKey(''); dlg.close(); icuLabel(); syncIcu(); };
    row.append(off);
  }
  form.append(el('p', '', 'Intervals.icu API key (intervals.icu → Settings → Developer Settings). It stays in this browser and is only sent to intervals.icu.'), input, row);
  form.onsubmit = (e) => {
    e.preventDefault();
    const k = input.value.trim();
    dlg.close();
    if (!k) return;
    icu.setKey(k);
    icuLabel();
    syncIcu();
  };
  dlg.append(form);
  dlg.onclose = () => dlg.remove();
  document.body.append(dlg);
  dlg.showModal();
  input.focus();
};
// The Intervals.icu block: a Plan view (frieze + past / selected / upcoming) and the List view (four groups of cards).
type PlanState = 'done' | 'missed' | 'today' | 'todo';
type PlanItem = icu.PlannedWorkout & { state: PlanState };
let icuCal: icu.Calendar | null = null;
let icuSel: number | undefined; // the session shown in the middle of the Plan view
let icuView: 'plan' | 'list' = (() => { try { return localStorage.getItem('icu-view') === 'list' ? 'list' : 'plan'; } catch { return 'plan'; } })();
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') => Object.assign(document.createElement(tag), { className, textContent: text });
const dayNum = (date: string) => { const [y, m, d] = date.split('-').map(Number); return Date.UTC(y, m - 1, d) / 864e5; };
const dayName = (date: string, long = false) => new Date(dayNum(date) * 864e5).toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', ...(long ? { month: 'short' } : {}) });
const ZONE_NAMES = ['Recovery', 'Endurance', 'Tempo', 'Threshold', 'VO₂max', 'Anaerobic'];
const STATE_WORD: Record<PlanState, string> = { done: 'Done', missed: 'Missed', today: 'Today', todo: 'Planned' };

async function syncIcu() {
  if (!icu.getKey()) return icuMsg();
  icuMsg('Loading your Intervals.icu calendar…');
  try {
    const [p, cal] = await Promise.all([icu.profile(), icu.calendar()]);
    if (p.ftp) { settings.ftp = Math.round(p.ftp); ftpIn.value = String(settings.ftp); }
    if (p.weight) { settings.weight = p.weight; showWeight(); }
    if (p.ftp || p.weight) { settings.save(); wkg(); }
    icuCal = cal;
    renderIcu();
  } catch (e) { icuMsg((e as Error).message); }
}
function renderIcu() {
  const cal = icuCal!;
  const items: PlanItem[] = [
    ...cal.done.map((x): PlanItem => ({ ...x, state: 'done' })), ...cal.late.map((x): PlanItem => ({ ...x, state: 'missed' })),
    ...cal.today.map((x): PlanItem => ({ ...x, state: 'today' })), ...cal.upcoming.map((x): PlanItem => ({ ...x, state: 'todo' })),
  ].sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  if (!items.length) { icuMsg('No planned workouts in the next or last 14 days.'); return; }
  // default: today's session still to do, else the next one, else the latest one behind us
  if (!items.some((x) => x.id === icuSel)) icuSel = (items.find((x) => x.state === 'today') ?? items.find((x) => x.state === 'todo') ?? items[items.length - 1]).id;
  const head = el('div', 'icu-head'), tabs = el('div', 'tabs');
  tabs.setAttribute('role', 'tablist');
  for (const [v, label] of [['plan', 'Plan'], ['list', 'List']] as const) {
    const b = Object.assign(el('button', '', label), { type: 'button' });
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(v === icuView));
    b.onclick = () => { icuView = v; try { localStorage.setItem('icu-view', v); } catch {} renderIcu(); };
    tabs.append(b);
  }
  head.append(icuBtn, tabs);
  if (icuView === 'plan') head.append(document.querySelector('.legend')!.cloneNode(true));
  icuBox.replaceChildren(head, ...(icuView === 'plan' ? [planView(items)] : listView(cal)));
}
function listView(cal: icu.Calendar): Node[] {
  const groups: [string, icu.PlannedWorkout[], boolean?][] = [['Today', cal.today, true], ['To catch up', cal.late], ['Upcoming', cal.upcoming], ['Done', cal.done]];
  const out: Node[] = [];
  for (const [title, ws, hot] of groups) {
    if (!ws.length) continue;
    const row = Object.assign(document.createElement('div'), { className: 'list' });
    row.append(...ws.map((x) => {
      const b = card(x.name, x.done ? `${x.date} · ride it again` : x.date, () => startPlanned(x), x.secs ? hud.fmt(x.secs) : '');
      b.classList.add('free');
      if (hot) b.classList.add('hot');
      // the same zone-coloured step profile as the built-in sessions, once the .zwo is in
      plannedWorkout(x).then((w) => {
        const cv = document.createElement('canvas');
        cv.width = 500; cv.height = 120;
        hud.drawProfile(cv, w);
        b.classList.remove('free');
        b.append(cv);
      }, () => {});
      return b;
    }));
    out.push(Object.assign(document.createElement('small'), { className: 'label', textContent: title }), row);
  }
  return out;
}
function planView(items: PlanItem[]): HTMLElement {
  const sel = items.find((x) => x.id === icuSel)!;
  const pick = (x: PlanItem) => { icuSel = x.id; renderIcu(); };
  const nowN = dayNum(new Date().toLocaleDateString('en-CA')); // today, local, as a day number
  const plan = el('div', 'plan');

  // frieze: one dot per session on a day scale (14 days either side), Today in the middle
  const frise = el('div', 'frise');
  frise.append(el('div', 'axis-past'), el('div', 'axis-fut'));
  const at = (days: number) => `${8 + ((days + 14) / 28) * 84}%`;
  for (let d = -14; d <= 14; d++) { const t = el('i'); t.style.left = at(d); frise.append(t); }
  const now = el('div', 'now'); now.style.left = at(0);
  now.append(el('span', 'tpill', 'Today'));
  frise.append(now);
  for (const x of items) {
    const b = Object.assign(el('button', `pt ${x.state}${x === sel ? ' sel' : ''}`), { type: 'button', title: x.name });
    b.style.left = at(dayNum(x.date) - nowN);
    b.setAttribute('aria-label', `${x.name}, ${dayName(x.date, true)}, ${STATE_WORD[x.state]}`);
    b.append(el('span', 'dot'), el('span', 'pd', dayName(x.date)));
    if (x === sel) b.append(el('span', 'pn', x.name));
    b.onclick = () => pick(x);
    frise.append(b);
  }

  // side lists: past newest first, upcoming nearest first, everything but the selected one
  const side = (title: string, xs: PlanItem[]) => {
    const col = el('div', `col ${title === 'Past' ? 'past' : 'next'}`);
    col.append(el('span', 'label', title));
    for (const x of xs.filter((o) => o !== sel)) {
      const b = Object.assign(el('button', `wo mini ${x.state}`), { type: 'button' });
      const top = el('span', 'mt'), mm = el('span', 'mm');
      top.append(el('strong', '', x.name));
      mm.append(el('time', '', dayName(x.date, true)), el('em', '', x.secs ? hud.fmt(x.secs) : ''), el('b', 'st', STATE_WORD[x.state]));
      b.append(top, mm);
      const cv = el('canvas');
      cv.width = 300; cv.height = 52;
      b.append(cv);
      plannedWorkout(x).then((w) => hud.drawProfile(cv, w), () => {});
      b.onclick = () => pick(x);
      col.append(b);
    }
    return col;
  };
  const past = items.filter((x) => x.state === 'done' || x.state === 'missed').reverse();
  const next = items.filter((x) => x.state === 'today' || x.state === 'todo');

  // the selected session
  const focus = el('section', 'plan-focus');
  focus.setAttribute('aria-label', 'Selected session');
  const eyebrow = el('div', 'f-eyebrow');
  eyebrow.append(el('span', 'label', `${sel.state === 'todo' ? 'Upcoming' : STATE_WORD[sel.state]} · ${dayName(sel.date, true)}`), el('span', 'label', 'Planned on Intervals.icu'));
  const ftop = el('div', 'f-top');
  ftop.append(el('h2', '', sel.name), el('time', '', sel.secs ? hud.fmt(sel.secs) : ''));
  const cv = el('canvas', 'f-graph');
  cv.width = 1200; cv.height = 240;
  const zones = el('div', 'zones6', 'Loading the session…');
  plannedWorkout(sel).then((w) => {
    hud.drawProfile(cv, w);
    const secs = [0, 0, 0, 0, 0, 0];
    for (const st of w.steps) secs[zoneOf((st.from + (st.to ?? st.from)) / 2) - 1] += st.dur;
    const max = Math.max(...secs, 1);
    zones.replaceChildren(...secs.map((s, i) => {
      const r = el('div', `zr${s ? '' : ' off'}`), bar = el('span', 'zbar'), fill = el('i');
      r.style.setProperty('--c', `var(--zone-${i + 1})`);
      fill.style.width = `${(s / max) * 100}%`;
      bar.append(fill);
      r.append(el('span', '', `Z${i + 1}`), el('em', '', ZONE_NAMES[i]), bar, el('b', '', `${Math.round(s / 60)} min`));
      return r;
    }));
  }, (e) => { planned.delete(sel.id); zones.textContent = (e as Error).message; });
  const cta = Object.assign(el('button', `plan-cta ${{ today: 'primary big', done: 'quiet', todo: 'quiet', missed: 'catch' }[sel.state]}`, { today: 'Start session', done: 'Ride again', todo: 'Do ahead', missed: 'Catch up' }[sel.state]), { type: 'button' });
  cta.onclick = () => startPlanned(sel);
  focus.append(eyebrow, ftop, cv, zones);
  if (sel.description?.trim()) {
    const d = el('div', 'coach');
    d.append(el('span', 'label', 'Description'), el('p', '', sel.description.trim()));
    focus.append(d);
  }
  focus.append(cta);
  plan.append(frise, side('Past', past), focus, side('Upcoming', next));
  // grid order: frieze across the top, then past | selected | upcoming (the selected one comes first on narrow screens, see style.css)
  return plan;
}
// a click loads the planned workout as a .zwo and rides it like an imported session; "Done" ones are redone, unpaired.
// A planned workout named like the built-in ramp test rides that test, so it ends on failure and proposes the FTP.
const planned = new Map<number, Promise<Workout>>(); // event id → its workout, fetched once for the card and the ride
function plannedWorkout(x: icu.PlannedWorkout): Promise<Workout> {
  const ramp = workouts.find((r) => r.test === 'ramp');
  if (ramp && x.name.toLowerCase().startsWith(ramp.name.toLowerCase())) return Promise.resolve(ramp);
  if (!planned.has(x.id)) planned.set(x.id, icu.zwo(x.id).then((z) => ({ ...parseZwo(z, x.name), name: x.name })));
  return planned.get(x.id)!;
}
async function startPlanned(x: icu.PlannedWorkout) {
  let w: Workout;
  try { w = await plannedWorkout(x); } catch (e) { planned.delete(x.id); alert((e as Error).message); return; }
  startRide(w, x.done ? undefined : x.id);
}
icuLabel();
syncIcu();

// Imported sessions first (usually today's), then the built-ins, then free rides and the Import card.
const list = $('list'), zwoIn = $<HTMLInputElement>('zwo-file');
function card(name: string, sub: string, onclick: () => void, time = '', tag?: Tag) {
  const b = document.createElement('button');
  b.className = 'wo';
  const top = document.createElement('span'), t = document.createElement('strong'), e = document.createElement('em');
  top.className = 'wo-top';
  t.textContent = name; e.textContent = sub;
  top.append(t);
  if (time) top.append(Object.assign(document.createElement('time'), { textContent: time }));
  b.append(top);
  if (tag) {
    const g = Object.assign(document.createElement('small'), { className: 'wo-tag' });
    g.append(Object.assign(document.createElement('b'), { textContent: tag }), TAGS[tag].why);
    g.style.setProperty('--tag', `var(--zone-${TAGS[tag].zone})`);
    b.append(g);
  }
  b.append(e);
  b.onclick = onclick;
  return b;
}
// Built-ins sit in three tabs by length (about 1 h = up to 75 min), easiest tag first; imported sessions stay above them.
const importedList = $('imported'), tabs = $('wo-tabs');
const TABS = { '1h': 'About 1 h', '2h': '1 h 30 – 2 h', free: 'Free ride' } as const;
type Tab = keyof typeof TABS;
let tab: Tab = (() => { try { const t = localStorage.getItem('wo-tab'); return t && t in TABS ? t as Tab : '1h'; } catch { return '1h'; } })();
const tabOf = (w: Workout): Tab => { const T = totalDuration(w); return !T ? 'free' : T <= 75 * 60 ? '1h' : '2h'; };
const tagRank = (w: Workout) => (w.tag ? Object.keys(TAGS).indexOf(w.tag) : 99);
function woCard(w: Workout, imported: Workout[]) {
  const T = totalDuration(w);
  const b = card(w.name, w.who, () => startRide(w), T ? hud.fmt(T) : '∞', w.tag);
  if (T) {
    const cv = document.createElement('canvas');
    cv.width = 500; cv.height = 120;
    hud.drawProfile(cv, w);
    b.append(cv);
  } else b.classList.add('free');
  if (imported.includes(w)) {
    const x = document.createElement('span');
    x.className = 'wo-remove'; x.textContent = '✕'; x.title = 'Remove';
    x.onclick = (ev) => {
      ev.stopPropagation();
      if (confirm(`Remove "${w.name}"?`)) { saveImported(imported.filter((o) => o !== w)); renderList(); }
    };
    b.append(x);
  }
  return b;
}
function renderList() {
  const imported = loadImported();
  importedList.hidden = !imported.length;
  importedList.replaceChildren(...imported.map((w) => woCard(w, imported)));
  tabs.replaceChildren(...(Object.keys(TABS) as Tab[]).map((t) => {
    const b = Object.assign(document.createElement('button'), { type: 'button', textContent: TABS[t] });
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(t === tab));
    b.onclick = () => { tab = t; try { localStorage.setItem('wo-tab', t); } catch {} renderList(); };
    return b;
  }));
  const shown = workouts.filter((w) => tabOf(w) === tab).sort((a, b) => tagRank(a) - tagRank(b) || totalDuration(a) - totalDuration(b));
  list.replaceChildren(...shown.map((w) => woCard(w, imported)),
    ...(tab === 'free' ? [Object.assign(card('Import session', 'Zwift .zwo file, e.g. from TrainingPeaks: Export → ZWO', () => zwoIn.click()), { className: 'wo wo-import' })] : []));
}
zwoIn.onchange = async () => {
  let imported = loadImported();
  for (const f of zwoIn.files ?? []) {
    try {
      const w = parseZwo(await f.text(), f.name.replace(/\.zwo$/i, ''));
      imported = [w, ...imported.filter((o) => o.name !== w.name)]; // re-importing a session replaces it
    } catch (e) { alert(`Couldn't import ${f.name}: ${(e as Error).message}`); }
  }
  saveImported(imported);
  zwoIn.value = '';
  renderList();
};
renderList();

const saved = DEMO ? null : rec.recover();
if (saved?.name.endsWith(DEMO_TAG)) rec.clearSaved(); // a demo tab closed mid-ride
else if (saved) {
  const box = $('recover');
  box.hidden = false;
  box.innerHTML = `<span>Unfinished ride found: <b>${saved.name}</b> (${hud.fmt(saved.samples.length)})</span>`;
  const up = document.createElement('button'); up.textContent = 'Finish it'; up.className = 'primary';
  up.onclick = () => { rec.load(saved); finish(); };
  const no = document.createElement('button'); no.textContent = 'Discard';
  no.onclick = () => { rec.clearSaved(); box.hidden = true; };
  box.append(up, no);
}

// --- ride --------------------------------------------------------------------
async function startRide(w: Workout, eventId?: number) {
  if (!SIM && [trainer, hrStrap, powerMeter].every((s) => s.status === 'idle')) {
    if (confirm('No sensors connected. Continue in demo mode? The trainer, heart rate and rider will be simulated.')) location.search = `?demo=1&w=${encodeURIComponent(w.id)}`;
    return;
  }
  if (!SIM && trainer.status !== 'connected' && !(powerMeter.status === 'connected' && measuresPower)) {
    if (!confirm('No trainer or power meter connected. Ride anyway?')) return;
  }
  if (floatOn && !mini.isOpen()) openMini(); // first, while the start click still lets Chrome open a window
  audio.unlock();
  const r = routeById(w.route), s = skinFor(r);
  if (route?.data !== r || world.skin !== s) await world.show(r, s);
  pairedEvent = eventId;
  rec.start(`Chocolatine Ride — ${w.name}${DEMO ? DEMO_TAG : ''}`);
  ride.start(w);
  $('start').hidden = true;
  $('hud').hidden = false;
  hud.refreshSteps();
  renderDots();
  await keepAwake();
}
// Chrome drops the screen wake lock whenever the tab is hidden: take it again on coming back mid-ride
async function keepAwake() { try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {} }
document.addEventListener('visibilitychange', () => { if (!document.hidden && (ride.mode === 'ride' || ride.mode === 'paused')) keepAwake(); });

// Floating mini window ⇄ in-app panels (mini.ts). The choice is remembered: in Floating mode the window opens on the
// ride-start click; its ✕ switches back to In-app, and it closes when the ride ends.
let floatOn = (() => { try { return localStorage.getItem('hud-float') === '1'; } catch { return false; } })();
function setFloat(on: boolean) {
  floatOn = on;
  try { localStorage.setItem('hud-float', on ? '1' : '0'); } catch {}
}
async function openMini() {
  try {
    await mini.open((byUser) => { $('hud').classList.remove('floating'); if (byUser) setFloat(false); });
    $('hud').classList.add('floating');
    showMini();
  } catch { /* no click to open it on (e.g. the demo's own start): stay in-app */ }
}
function toggleFloat() {
  setFloat(!mini.isOpen());
  if (floatOn) openMini(); else mini.close();
}
function showMini() {
  const { cur, target } = ride.target();
  mini.update({ cur, target, next: cur ? ride.workout.steps[cur.i + 1] : undefined, offset: ride.offset, paused: ride.mode === 'paused', lost: trainer.status === 'lost' });
}
$('btn-float').hidden = !mini.supported;

function togglePause() {
  ride.togglePause();
  if (ride.mode === 'ride') refillFrom = performance.now();
  $('btn-pause').textContent = ride.mode === 'paused' ? 'Resume' : 'Pause';
}
function changeTarget(d: number) {
  ride.changeTarget(d);
  hud.refreshSteps();
}
// Plain background: the last stop of the world cycle, on every route. The 3D world is hidden and no longer drawn
// (easier on slow phones and the battery); remembered across visits.
let plain = false;
function setPlain(on: boolean) {
  plain = on;
  document.body.classList.toggle('plain', on);
  try { localStorage.setItem('world-plain', on ? '1' : ''); } catch {}
}
try { setPlain(!!localStorage.getItem('world-plain')); } catch {}
function nextSkin() {
  const fit = skinsFor(route.data), i = fit.indexOf(world.skin);
  if (!plain && i === fit.length - 1) { setPlain(true); hud.banner('Plain background', 2000); return; }
  const s = fit[plain ? 0 : i + 1];
  setPlain(false);
  try { localStorage.setItem(skinKey(route.data), s.id); } catch {}
  hud.banner(s.name, 2000);
  world.switchSkin(s);
}
const muteIcon = () => { $('btn-mute').classList.toggle('muted', audio.isMuted()); $('btn-mute').ariaPressed = String(audio.isMuted()); };
function toggleMute() {
  hud.banner(audio.toggleMute() ? 'Cues muted' : 'Cues on', 1500);
  muteIcon();
}
muteIcon();

function askEnd() {
  if (ride.mode === 'ride') togglePause();
  $('confirm').hidden = false;
}

// shortcuts popover (⌨ or ?): built from the action list, so a new key shows up by itself
const keyName = (k: string) => ({ ' ': 'Space', pageup: 'Page Up', pagedown: 'Page Down', arrowup: '↑', arrowdown: '↓' })[k.toLowerCase()] ?? k.toUpperCase();
function toggleKeys(show = $('keys').hidden) {
  if (show) {
    $('keys-list').innerHTML = Object.values(allActions()).filter((a) => a.keys.length)
      .map((a) => `<tr><td>${a.keys.map((k) => `<kbd>${keyName(k)}</kbd>`).join(' ')}</td><td>${a.label}</td></tr>`).join('');
  }
  $('keys').hidden = !show;
}
addEventListener('keydown', (e) => { if (e.key === 'Escape') toggleKeys(false); });
addEventListener('pointerdown', (e) => { if (!(e.target as Element).closest('#keys, #btn-keys')) toggleKeys(false); });

// Page Up/Down and B/. are what presentation clickers send, so a €15 clicker works as a handlebar remote
bindActions({
  pause: { label: 'Pause / resume', keys: [' '], button: '#btn-pause', run: togglePause },
  harder: { label: 'Target +10 W', keys: ['+', 'ArrowUp'], more: ['=', 'PageUp'], button: '[data-bias="1"]', run: () => changeTarget(10) },
  easier: { label: 'Target −10 W', keys: ['-', 'ArrowDown'], more: ['PageDown'], button: '[data-bias="-1"]', run: () => changeTarget(-10) },
  erg: { label: 'ERG ⇄ ride by feel for this step', keys: ['e'], more: ['b', '.'], button: '#btn-erg', run: ride.toggleErg },
  skip: { label: 'Skip step', keys: [], button: '#btn-skip', run: ride.skip },
  world: { label: 'Next world', keys: ['w'], button: '#btn-world', run: nextSkin },
  mute: { label: 'Mute audio cues', keys: ['m'], button: '#btn-mute', run: toggleMute },
  end: { label: 'End ride', keys: [], button: '#btn-end', run: askEnd },
  keys: { label: 'Show these shortcuts', keys: ['?'], button: '#btn-keys', run: () => toggleKeys() },
  float: { label: 'Floating mini window ⇄ in-app panels', keys: ['f'], button: '#btn-float', run: () => { if (mini.supported) toggleFloat(); } },
}, () => ride.mode === 'ride' || ride.mode === 'paused');
$('btn-resume').onclick = () => { $('confirm').hidden = true; togglePause(); };
// back to the start screen; a demo ends there, back in normal mode
const home = () => (DEMO ? location.assign(location.pathname) : location.reload());
$('btn-discard').onclick = () => { if (DEMO || confirm('Delete this ride?')) { rec.clearSaved(); ride.mode = 'start'; home(); } };
$('btn-finish').onclick = () => { $('confirm').hidden = true; finish(); };
$('btn-new').onclick = () => {
  if (!DEMO && !downloaded && !confirm('This ride hasn’t been downloaded or posted. Leave and delete it?')) return;
  rec.clearSaved();
  home();
};
// a reload or closed tab drops the BLE sensors: save, then ask first
addEventListener('beforeunload', (e) => {
  if (ride.mode !== 'ride' && ride.mode !== 'paused') return;
  rec.persist();
  e.preventDefault();
  e.returnValue = '';
});

// simulated sensors for testing without hardware. Console: `sim.mute.add('hr')` silences a metric,
// `sim.trainer.status = 'lost'` fakes a disconnect, `sim.powerMeter.status = 'connected'` adds a (miscalibrated) PM,
// `sim.world.renderer.info.memory` / `sim.rec.recording()` for checking skin switches, `sim.ride` = the ride engine,
// `sim.clock.maxGap` = longest gap between ride ticks in ms (set it to 0, hide the tab, read it back).
const clock = { maxGap: 0 };
const sim = { mute: new Set<string>(), trainer, hrStrap, powerMeter, world, rec, ride, clock };
const simTrainer = SIM ? useSimulator(sim.mute) : null;
if (SIM) {
  Object.assign(window, { live, sim });
  hrStrap.name = 'Simulated'; hrStrap.status = 'connected'; hrStrap.onStatus?.('connected');
}
let simHr = 95, simBeat = 0;
// the simulated rider: pedals while riding; the trainer itself is simulated behind the trainer plug (trainer/sim.ts)
function simulate(dt: number) {
  const feed = (s: Sensor, k: Parameters<typeof reading>[1], v: number) => { if (!sim.mute.has(k)) reading(s, k, v); };
  simTrainer!.pedalling = ride.mode === 'ride';
  const p = simTrainer!.step();
  feed(powerMeter, 'pmPower', p * 0.3);
  if (powerMeter.status !== 'idle') feed(powerMeter, 'cadence', simTrainer!.pedalling ? 88 : 0); // a paired PM owns cadence
  simHr += ((95 + p * 0.3) - simHr) * dt / 25;
  feed(hrStrap, 'hr', Math.round(simHr));
  for (simBeat += dt * 1000; !sim.mute.has('hr') && simBeat >= 60000 / simHr; simBeat -= 60000 / simHr) {
    beats([Math.round(60000 / simHr + (Math.random() - 0.5) * 40)]);
  }
}

// Ride logic runs on a timer, not the render loop: Chrome pauses rAF for hidden windows. The timer lives in a worker,
// since a hidden tab's own timers slow to once a minute after 5 min; any gap left is integrated in small sub-steps.
let lastTick = performance.now();
const toWall = (perf: number) => perf - performance.now() + Date.now();
const recent: [number, number][] = []; // [power, dt] of the last 3 s, for the HUD
function tick() {
  const now = performance.now();
  clock.maxGap = Math.max(clock.maxGap, now - lastTick);
  let left = Math.min(120, (now - lastTick) / 1000);
  lastTick = now;
  while (left > 0) {
    const dt = Math.min(0.25, left);
    left -= dt;
    simStep(dt, toWall(now - left * 1000)); // wall-clock time of this sub-step
  }
  if (mini.isOpen()) showMini(); // from the tick, not the render loop, so it keeps updating while this tab is hidden
}
// sensors → live power, then one engine step
function simStep(dt: number, wall: number) {
  if (SIM) simulate(dt);
  dropStale();
  // trainer power whenever a trainer was paired (it is what ERG regulates on), 0 while it is lost, never the
  // power meter's; power meter only without a trainer
  live.power = trainer.status !== 'idle' || powerMeter.status === 'idle' ? live.trainerPower : live.pmPower;
  recent.push([live.power, dt]);
  let span = recent.reduce((a, [, d]) => a + d, 0);
  while (span - recent[0][1] >= 3) span -= recent.shift()![1];
  live.power3s = recent.reduce((a, [p, d]) => a + p * d, 0) / span;
  ride.step(dt, wall);
}
try { new Worker(new URL('./clock.worker.ts', import.meta.url), { type: 'module' }).onmessage = tick; }
catch { setInterval(tick, 250); }

let last = performance.now();
let menuDistance = 0;
let hudAcc = 0, legCad = 0, effort = 0;
function frame(now: number) {
  const real = (now - last) / 1000;
  const dt = Math.min(0.1, real); // 3D only — HUD smoothing needs real time, or slow frames make power lag
  last = now;
  hudAcc += real;
  const { mode, workout } = ride;
  if ((mode === 'ride' || mode === 'paused') && hudAcc >= 0.2) { // DOM + canvas redraws at 5 Hz, 3D at full rate
    const avg = live.elapsed ? (live.kj * 1000) / live.elapsed : 0;
    const { cur, target: t } = ride.target();
    const next = cur && workout.steps[cur.i + 1]; // 3-2-1 cue before each step change, beside the audio beep
    hud.update(workout, ride.wT, ride.offset, t, avg);
    if (mode === 'paused') $('cue').textContent = '⏸ Paused · Space to resume';
    else if (trainer.status === 'lost') { $('cue').textContent = '⚠ Trainer lost · reconnecting…'; refillFrom = now; }
    else if (cur && next && cur.left > 0 && cur.left <= 3) $('cue').textContent = `${Math.ceil(cur.left)} · Next ${hud.stepLabel(next, ride.offset)}`;
    else if (ride.spiral) $('cue').textContent = '⟳ Spin up to resume ERG';
    else if (ride.feel) $('cue').textContent = '〰 Riding by feel · E for ERG';
    else if (performance.now() - refillFrom < 5000 && /^[▲▼]/.test($('cue').textContent!)) $('cue').textContent = '';
    $<HTMLButtonElement>('btn-erg').disabled = t === null;
    $('btn-erg').textContent = ride.feel ? 'Back to ERG' : 'Ride by feel';
    hud.drawMinimap($<HTMLCanvasElement>('minimap'));
    hudAcc = 0;
  }
  const menu = mode === 'start';
  if (menu) menuDistance += 4 * dt; // gentle fly-by behind the menu
  // ride state advances at 4 Hz: extrapolate position since the last tick so the rider glides, and low-pass the 1 Hz sensors
  const ahead = mode === 'ride' && ride.rolling ? live.speed * Math.min(0.25, Math.max(0, now - lastTick) / 1000) : 0;
  const k = 1 - Math.exp(-dt / 0.6);
  // no cadence source (e.g. a trainer that reports none): legs still turn while there's power
  legCad += ((menu ? 70 : live.cadence || (live.power > 0 ? 85 : 0)) - legCad) * k;
  effort += (live.power / settings.ftp - effort) * k;
  if (!plain) world.render(dt, menu ? menuDistance : live.distance + ahead, legCad, menu ? 4 : live.speed, effort);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// --- finish: summary + hand the .FIT to the rider (no uploads from the app) -------------------
function finish() {
  ride.finish();
  mini.close();
  wakeLock?.release().catch(() => {});
  rec.persist();
  const r = rec.recording();
  if (!r.samples.length) { home(); return; }
  const st = rec.stats();
  $('hud').hidden = true;
  $('start').hidden = true; // still up when finishing a recovered ride
  $('summary').hidden = false;
  $('sum-title').textContent = r.name.replace(/^(Chocolatine|Croissant) Ride — /, '');
  const cells: [string, string, string][] = [
    [`${Math.floor(st.secs / 3600)}:${String(Math.floor((st.secs % 3600) / 60)).padStart(2, '0')}`, 'h', 'time'], [units.dist(st.distance), units.unit('dist'), 'distance'], [units.height(st.ascent), units.unit('height'), 'climbed'],
    [String(Math.round(st.avgPower)), 'W', 'avg power'], [String(Math.round(st.np)), 'W', 'normalized'], [st.tss.toFixed(0), '', 'TSS'],
    [st.avgHr ? String(Math.round(st.avgHr)) : '—', 'bpm', 'avg HR'], [st.maxHr ? String(st.maxHr) : '—', 'bpm', 'max HR'], [String(Math.round(st.kj)), 'kJ', 'work'],
  ];
  $('sum-grid').innerHTML = cells.map(([v, u, l]) => `<div><small>${l}</small><b>${v}<small>${u}</small></b></div>`).join('');
  summaryCharts(r.samples, settings.ftp);
  const fit = rec.toFit(r);
  // FTP test ridden past its warm-up: FTP = 75 % of the best minute (72–77 % for most riders), saved on one click
  const best = ride.workout.test && r.laps.length > 1 ? rec.bestMinute(r.samples) : 0;
  if (best) {
    const ftp = Math.round(best * 0.75), was = settings.ftp;
    const box = $('sum-ftp'), save = document.createElement('button');
    box.hidden = false;
    box.innerHTML = `<span>Best minute <b>${Math.round(best)} W</b> → FTP <b>${ftp} W</b> (was ${was} W)</span>`
      + `<small>75 % of your best minute. For most riders FTP sits between ${Math.round(best * 0.72)} and ${Math.round(best * 0.77)} W.`
      + `${Math.abs(ftp / was - 1) > 0.25 ? ' The old setting was far off, so the steps were the wrong size: test again another day for a closer number.' : ''}</small>`;
    save.className = 'primary'; save.textContent = `Set FTP to ${ftp} W`;
    save.onclick = () => {
      settings.ftp = ftp; settings.save(); save.disabled = true; save.textContent = 'FTP saved ✓';
      if (icu.getKey()) icu.setFtp(ftp).then(() => { save.textContent = 'FTP saved ✓ · sent to Intervals.icu'; }, (e) => { save.textContent = `FTP saved ✓ · not sent: ${e.message}`; });
    };
    box.querySelector('span')!.after(save);
  }
  const download = () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([fit as BlobPart], { type: 'application/octet-stream' }));
    a.download = `${new Date(r.samples[0].t).toISOString().slice(0, 16).replace(/[:T]/g, '-')}-chocolatine-ride.fit`;
    a.click();
    rec.clearSaved();
    downloaded = true;
  };
  $('btn-download').onclick = download;
  // with an Intervals.icu key, the ride goes up by itself (the "Post to" buttons stay as they are)
  const icuNote = $('sum-icu');
  icuNote.hidden = DEMO || !icu.getKey();
  if (!icuNote.hidden) {
    icuNote.textContent = 'Sending to Intervals.icu…';
    icu.upload(fit, $('sum-title').textContent!, pairedEvent).then(
      () => { icuNote.textContent = 'Sent to Intervals.icu ✓'; downloaded = true; }, // safe to leave: the ride is posted
      (e) => { icuNote.textContent = `Not sent to Intervals.icu: ${e.message}`; });
  }
  const caption = [
    [$('sum-title').textContent, hud.fmt(st.secs), `${Math.round(st.avgPower)} W avg`, `${Math.round(st.np)} W NP`, `TSS ${st.tss.toFixed(0)}`, st.avgHr ? `${Math.round(st.avgHr)} bpm avg` : ''].filter(Boolean).join(' · '),
    `Ridden on Chocolatine Ride (based on Croissant Ride), a free trainer app in the browser → ${location.host}`,
  ].join('\n');
  // no APIs: download the file and open the service's own upload page
  $('post').append(...services.map((s) => {
    const b = document.createElement('button');
    b.textContent = s.name; b.title = s.hint;
    b.onclick = () => {
      if (s.caption) navigator.clipboard?.writeText(caption).catch(() => {}); // before the new tab takes focus
      open(s.url, '_blank', 'noopener');
      download();
      $('sum-note').textContent = s.hint;
    };
    return b;
  }));
}

// demo started from a workout pick: ride it right away, back on the plain address so a reload leaves the demo
if (DEMO && params.has('w')) {
  const w = [...loadImported(), ...workouts].find((x) => x.id === params.get('w'));
  history.replaceState(null, '', location.pathname);
  if (w) backdrop.then(() => startRide(w));
}
