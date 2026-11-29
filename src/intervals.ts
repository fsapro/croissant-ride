// Intervals.icu sync: planned workouts in, FTP both ways, weight in, the finished .FIT out. The API key stays in localStorage
// (like the other settings) and is sent only to intervals.icu. https://intervals.icu/api/v1/docs
const BASE = 'https://intervals.icu/api/v1/athlete/0'; // athlete 0 = the owner of the key
const KEY = 'intervals-key';

export interface PlannedWorkout { id: number; name: string; date: string; secs: number; done: boolean; description?: string }
export interface Calendar { today: PlannedWorkout[]; late: PlannedWorkout[]; upcoming: PlannedWorkout[]; done: PlannedWorkout[] }

export const getKey = () => { try { return localStorage.getItem(KEY) ?? ''; } catch { return ''; } };
export const setKey = (k: string) => { try { k ? localStorage.setItem(KEY, k) : localStorage.removeItem(KEY); } catch {} };

async function call(path: string, init: RequestInit = {}) {
  let r: Response;
  try {
    r = await fetch(BASE + path, { ...init, headers: { ...init.headers, Authorization: `Basic ${btoa(`API_KEY:${getKey()}`)}` } });
  } catch { throw new Error('Can’t reach Intervals.icu'); }
  if (r.status === 401 || r.status === 403) throw new Error('Intervals.icu didn’t accept the API key');
  if (!r.ok) throw new Error(`Intervals.icu error ${r.status}`);
  return r;
}

const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const shift = (d: Date, days: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + days);

// planned workouts of the 14 days either side of today, sorted into the start screen's four groups
export async function calendar(): Promise<Calendar> {
  const now = new Date(), from = ymd(shift(now, -14)), to = ymd(shift(now, 14)), today = ymd(now);
  const [events, acts] = await Promise.all([
    call(`/events?oldest=${from}&newest=${to}`).then((r) => r.json()),
    call(`/activities?oldest=${from}&newest=${to}`).then((r) => r.json()),
  ]);
  const paired = new Set<number>(acts.map((a: { paired_event_id?: number }) => a.paired_event_id).filter(Boolean));
  const cal: Calendar = { today: [], late: [], upcoming: [], done: [] };
  for (const e of events.filter((x: { category: string }) => x.category === 'WORKOUT')) {
    const w: PlannedWorkout = { id: e.id, name: e.name, date: String(e.start_date_local).slice(0, 10), secs: e.moving_time ?? 0, done: paired.has(e.id), description: e.description };
    (w.done ? cal.done : w.date === today ? cal.today : w.date < today ? cal.late : cal.upcoming).push(w);
  }
  cal.done.reverse(); // newest first
  return cal;
}

export const zwo = (id: number) => call(`/events/${id}/download.zwo`).then((r) => r.text());

// the rider's cycling FTP and weight (kg) as set in Intervals.icu; null when not set there
export async function profile(): Promise<{ ftp: number | null; weight: number | null }> {
  const a = await call('').then((r) => r.json());
  return { ftp: a.sportSettings?.find((s: { types: string[] }) => s.types.includes('Ride'))?.ftp ?? null, weight: a.icu_weight ?? a.weight ?? null };
}
export const setFtp = (watts: number) =>
  call('/sport-settings/Ride', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ftp: watts }) }).then(() => {});

// the finished ride; `pairedEventId` ties it to the planned workout it was started from
export function upload(fit: Uint8Array, name: string, pairedEventId?: number) {
  const body = new FormData();
  body.append('file', new Blob([fit as BlobPart], { type: 'application/octet-stream' }), 'ride.fit');
  const q = new URLSearchParams({ name, ...(pairedEventId ? { paired_event_id: String(pairedEventId) } : {}) });
  return call(`/activities?${q}`, { method: 'POST', body }).then(() => {});
}
