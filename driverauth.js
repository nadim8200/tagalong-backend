// ---------------------------------------------------------------
// Driver profiles. A company driver signs in with what dispatch already has on file: their driver ID and their cell. The roster is
// Samsara's drivers (their username is the TruckMate driver ID, like 0986). They stay signed in until they sign out; a driver who leaves
// the roster, or whose cell changes, is out on the next request. Signed in, a driver sees their current and next loads, sends paperwork and
// messages dispatch on each load (through the load's own driver link), and sees what they sent. Outside carriers keep the load link they get by text.
// A 4-digit PIN goes with the ID and cell: the driver makes it at the first sign-in. Only admins (not regular dispatch) can see it, give a new
// one, or clear it so the driver makes a new one. A new PIN signs the driver out everywhere. It's kept encrypted, so an admin can read it out.
// ---------------------------------------------------------------
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt } from 'node:crypto';
import { CHECKINS, validStep } from './checkins.js';
import { leftCooler, withDetected } from './autodepart.js';
import { driverStops, cityStep, stepsWithReports, stepsWithTruckMate } from './driverstops.js';
import { roadFacts, truckStopFinder, aheadOf, milesBetween } from './driverroad.js';
import { initTripLog } from './triplog.js';
import { KNOWN_YARDS } from './loadsheet.js';
import { tapStamp } from './taptime.js';
import { initWeather } from './weather.js';
import { initCallPush } from './callpush.js';
import { initDeskNotes } from './desknotes.js';
import { SELF_KEY, PHOTO_KEY, cleanSelf, selfCell } from './driverself.js';
import { initDriverReports } from './driverreports.js';
import { liveRoadCalls, onRoadCallNote, deskOf } from './roadcall.js';

// The driver release a dispatcher submitted on this load (release.js keeps them per trip, newest last) → what the driver
// app shows (Nov 19): released at which hub, its yard address + directions, who authorized it and when, and the stops it
// covers. null when there's no release. Pure.
export function releasedFor(list = []) {
  const r = Array.isArray(list) && list.length ? list[list.length - 1] : null;
  if (!r || !r.fields) return null;
  const hub = String(r.fields.hub || '').trim().toUpperCase();
  const y = KNOWN_YARDS[hub] || null;
  const stops = (r.fields.stops || []).filter((x) => x && (x.consignee || x.city || x.zip))
    .map((x) => ({ consignee: x.consignee || null, city: x.city || null, state: x.state || null, zip: x.zip || null }));
  return { hub: hub || null, yard: y ? y.name : null, address: y ? y.address : null, map: y ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(y.address)}` : null, at: r.at || null, by: r.by || null, stops };
}

const SITE = 'florida-beauty';
const PINS = `taDriverPins:${SITE}`;        // driver ID → { enc, setAt, by }
const PROFILES = `taDriverProfiles:${SITE}`; // driver ID → { name, phones: [{ number, label }], addedBy, addedAt, updatedBy, updatedAt } (what dispatch adds)
const SAVED = `taDriverSamsara:${SITE}`;   // driver ID → { code, name, phone, firstSeenAt, updatedAt } (every Samsara driver, kept for good)
const APP = `taDriverApp:${SITE}`;         // { seen: { driver ID → at }, opened: { trip → { at, by, sentAt } }, pushed: { trip → { at, what, result } } }
const MIN = 60000;
const MAX_TRIES = 10;               // wrong sign-ins per phone, or per connection, in 15 minutes
const SESSION = '3650d';            // until they sign out
const ROLLING = /^(DEPSHIP|ARRCONS|DEPCONS|INTRAN|ENROUTE|ARRSHIP|LOADED|SPOT)/i;
const BOOKED = /^(DISP|ASSGN|AVAIL|PLAN|PEND|BOOK)/i;
const DONE = /^(delvd|deliv|del$|cmplt|complete|canc|void)/i;
const last10 = (p) => { const d = String(p || '').replace(/\D+/g, ''); return d.length >= 10 ? d.slice(-10) : null; };
const norm = (x) => String(x || '').trim().toUpperCase().replace(/^0+(?=\d)/, '');
const tripOf = (it) => (it && it.trip) || it || {};
const tripNo = (it) => String(tripOf(it).tripNumber || '');
// A PIN a driver can't guess easily: 4 digits, not all the same, not counting up or down. Pure. → error text or null
export function pinProblem(pin) {
  const p = String(pin || '');
  if (!/^\d{4}$/.test(p)) return 'The PIN is 4 numbers.';
  if (/^(\d)\1{3}$/.test(p) || '0123456789'.includes(p) || '9876543210'.includes(p)) return 'Pick a PIN that is harder to guess.';
  return null;
}
const keyOf = (secret) => createHash('sha256').update(`${secret}:driver-pins`).digest();
export const sealPin = (pin, secret) => { const iv = randomBytes(12); const c = createCipheriv('aes-256-gcm', keyOf(secret), iv); const data = Buffer.concat([c.update(String(pin), 'utf8'), c.final()]); return `${iv.toString('base64')}.${c.getAuthTag().toString('base64')}.${data.toString('base64')}`; };
export const openPin = (enc, secret) => { const [iv, tag, data] = String(enc || '').split('.').map((x) => Buffer.from(x, 'base64')); const d = createDecipheriv('aes-256-gcm', keyOf(secret), iv); d.setAuthTag(tag); return Buffer.concat([d.update(data), d.final()]).toString('utf8'); };
// The driver list: Samsara's drivers, plus what dispatch added in the console (a driver Samsara doesn't have, a better name, more cells).
// Every Samsara driver is saved the first time we see them; one Samsara no longer has keeps their profile and still signs in, until dispatch
// removes them. Any of a driver's cells signs them in (with their PIN). Pure.
// → [{ code, name, phone, phones: [{ number, label, from }], samsara, saved, console }]
export function mergeRoster(samsara = [], profiles = {}, saved = {}, self = {}) {
  const out = new Map();
  const live = new Set(samsara.map((d) => norm(d.code)));
  for (const d of Object.values(saved || {})) {
    if (live.has(norm(d.code))) continue;
    const n = last10(d.phone);
    out.set(norm(d.code), { code: String(d.code).trim(), name: d.name || null, samsaraName: d.name || null, phones: n ? [{ number: n, label: 'Samsara (saved)', from: 'saved' }] : [], samsara: false, saved: true, console: false, firstSeenAt: d.firstSeenAt || null });
  }
  for (const d of samsara) {
    const n = last10(d.phone);
    out.set(norm(d.code), { code: String(d.code).trim(), name: d.name || null, samsaraName: d.name || null, phones: n ? [{ number: n, label: 'Samsara', from: 'samsara' }] : [], samsara: true, saved: false, console: false, firstSeenAt: ((saved || {})[norm(d.code)] || {}).firstSeenAt || null });
  }
  for (const [code, p] of Object.entries(profiles || {})) {
    const k = norm(code); const cur = out.get(k) || { code: p.code || k, name: null, samsaraName: null, phones: [], samsara: false, saved: false, console: false };
    const extra = (p.phones || []).map((x) => ({ number: last10(x.number), label: x.label || 'Cell', from: 'console' })).filter((x) => x.number && !cur.phones.some((y) => y.number === x.number));
    out.set(k, { ...cur, name: p.name || cur.name, phones: [...cur.phones, ...extra], console: true, updatedBy: p.updatedBy || p.addedBy || null, updatedAt: p.updatedAt || p.addedAt || null });
  }
  // what the driver set in the app wins (Nov 26): their numbers first (the cell is the one we text), their name, email, emergency contact
  for (const [code, p] of Object.entries(self || {})) {
    const k = norm(code); const cur = out.get(k);
    if (!cur) continue;   // only drivers on the roster
    const mine = (p.phones || []).map((x) => ({ number: last10(x.number), label: x.label || 'Cell', from: 'driver' })).filter((x) => x.number);
    const sam = cur.phones.find((x) => x.from === 'samsara' || x.from === 'saved');
    const cell = selfCell(p);
    out.set(k, { ...cur, name: p.name || cur.name, phones: [...mine, ...cur.phones.filter((x) => !mine.some((y) => y.number === x.number))], email: p.email || null, emergency: p.emergency || null,
      photoAt: p.photoAt || null, selfUpdatedAt: p.updatedAt || null, samsaraDiffers: !!(sam && cell && sam.number !== cell.number) });
  }
  // the cell dispatch set for texting (Dec 2: edited on the release text): first, unless the driver changed their own number later
  for (const [code, p] of Object.entries(profiles || {})) {
    const n = last10(p && p.textCell); const k = norm(code); const cur = out.get(k);
    if (!n || !cur) continue;
    const mine = (self || {})[code] || (self || {})[k];
    if (mine && mine.updatedAt && p.textCellAt && Date.parse(mine.updatedAt) > Date.parse(p.textCellAt)) continue;
    const had = cur.phones.find((x) => x.number === n) || { number: n, label: 'Cell', from: 'console' };
    out.set(k, { ...cur, phones: [had, ...cur.phones.filter((x) => x.number !== n)] });
  }
  return [...out.values()].map((d) => ({ ...d, phone: d.phones.length ? d.phones[0].number : null }));
}
const hasPhone = (d, p) => !!(d && p && (d.phones || [{ number: last10(d.phone) }]).some((x) => x.number === p));

// What the console's Driver app section shows for one load: each driver on it (on the driver list with a cell, signed in, notifications on,
// last time in the app) and the load's steps (sent, notified, opened, confirmed). Pure.
export function driverAppView(it, { roster = [], pins = {}, push = {}, app = {}, sheet = null } = {}) {
  const t = tripOf(it); const trip = tripNo(it);
  const drivers = [[t.driver, t.driverName || t.driver1Name], [t.driver2, t.driver2Name]].filter(([c]) => c).map(([code, nm]) => {
    const r = roster.find((d) => norm(d.code) === norm(code)) || null;
    const pin = pins[norm(code)] || null;
    return { code: norm(code), name: (r && r.name) || nm || null, onList: !!r, hasCell: !!(r && ((r.phones || []).length || last10(r.phone))), signedIn: !!pin, signedInAt: pin ? new Date(pin.setAt).toISOString() : null, notifications: ((push[norm(code)] || []).length) > 0, lastSeenAt: ((app.seen || {})[norm(code)]) || null };
  });
  const sentAt = (sheet && sheet.sentAt) || null;
  const opened = ((app.opened || {})[trip]) || null;
  return { trip, drivers, sent: sheet && sentAt ? { at: sentAt, by: sheet.by || null } : null, pushed: ((app.pushed || {})[trip]) || null,
    opened: opened && (!sentAt || !opened.sentAt || opened.sentAt === sentAt) ? opened : null, confirmed: sheet && sheet.confirmedAt ? { at: sheet.confirmedAt, by: sheet.confirmedBy || null } : null };
}

const billsOf = (it) => (it && (it.freightBills || it.orders)) || tripOf(it).freightBills || [];

// The driver's loads on the board by their TruckMate driver ID: rolling now, then booked next. Pure.
// Who the driver is running with on a load and the hours each has left (Samsara ELD clocks, read-only). TruckMate's driver /
// driver2 codes say who is on the trip; Samsara's driver1 / driver2 names and clocks line up with them. → { team, coDriver, hours } | null. Pure.
export function crewFor(it, code) {
  const t = tripOf(it); const s = (it && it._samsara) || {};
  const slots = [{ code: t.driver, name: s.driver1, hos: s.hos }, { code: t.driver2, name: s.driver2, hos: s.hos2 }];
  const i = slots.findIndex((x) => x.code && norm(x.code) === norm(code));
  if (i < 0) return null;
  const clock = (h) => (h ? { status: h.status || null, driveLeftMin: h.driveLeftMin ?? null, shiftLeftMin: h.shiftLeftMin ?? null, cycleLeftMin: h.cycleLeftMin ?? null, breakInMin: h.breakInMin ?? null, at: h.at || null } : null);
  const other = slots[1 - i]; const oc = String(other.code || '').trim();
  return { team: !!oc, coDriver: oc ? { code: oc, name: other.name || null, hours: clock(other.hos) } : null, hours: clock(slots[i].hos) };
}
// who may open the console's Driver app view: top admins (not company admins or dispatchers). Pure.
export const canViewAs = (u) => !!(u && u.role !== 'driver' && (u.admin === true || u.role === 'admin'));
// The driver ID as TruckMate writes it (Dec 5, Nadim Tellez: "ferney is 0986 not 986" — Samsara's list drops the leading zero):
// the code on any of their trips on the board, else the one on file. Pure.
export function tmCode(code, items = []) {
  for (const it of items) for (const c of [tripOf(it).driver, tripOf(it).driver2]) if (c && norm(c) === norm(code)) return String(c).trim();
  return code == null ? code : String(code).trim();
}
export function loadsFor(code, items = []) {
  const mine = items.filter((it) => [tripOf(it).driver, tripOf(it).driver2].some((c) => c && norm(c) === norm(code)) && !DONE.test(String(tripOf(it).status || '')));
  const brief = (it) => { const t = tripOf(it); return { trip: tripNo(it), status: t.status || null, truck: t.powerUnit || null, trailer: t.trailer || null, from: t.origZoneDesc || null, to: t.destZoneDesc || null, stops: billsOf(it).slice(0, 20).map((b) => ({ bill: b.billNumber || null, to: b.endZoneDescription || null, customer: b.billToName || null, deliverBy: b.deliverBy || null, pieces: b.pieces != null ? Number(b.pieces) : null, delivered: !!b.actualDelivery })), crew: crewFor(it, code) }; };
  return { current: mine.filter((it) => ROLLING.test(String(tripOf(it).status || ''))).map(brief), next: mine.filter((it) => BOOKED.test(String(tripOf(it).status || ''))).map(brief) };
}

export function initDriverAuth(app, { requireAuth, requireAdmin = null, db, sign, secret, roster, getBoard, docsLink = null, sheets = null, stopFlow = null, push = null, training = null, unreadFor = null, rosterCacheMs = 60000, appCacheMs = 30000, now = () => Date.now() }) {
  const enabled = !!(db && db.enabled);
  const PUSH = `taDriverPush:${SITE}`;            // driver ID → [{ token, platform, env, at }] (the phones signed in to the profile)
  const tripsKey = (code) => `taDriverTrips:${SITE}:${norm(code)}`;
  const profiles = async () => (enabled ? (await db.get(PROFILES, {})) || {} : {});
  const selves = async () => (enabled ? (await db.get(SELF_KEY(SITE), {})) || {} : {});
  // Samsara's drivers, saved as we see them (new ones, a new name or cell): the console keeps every driver's profile for good
  // the driver list, shared for a minute (every driver-app request and console card asks for it)
  let crowd = null;
  const everyone = async () => {
    if (crowd && crowd.list && now() - crowd.at < rosterCacheMs) return crowd.list;
    if (crowd && crowd.wait) return crowd.wait;
    const wait = everyoneNow().then((list) => { crowd = { at: now(), list }; return list; }, (e) => { crowd = null; throw e; });
    crowd = { ...(crowd || {}), at: (crowd && crowd.at) || 0, wait };
    return wait;
  };
  const forget = () => { crowd = null; };
  const everyoneNow = async () => {
    const live = await roster().catch(() => []);
    const saved = enabled ? (await db.get(SAVED, {})) || {} : {};
    const at = new Date(now()).toISOString();
    const changed = live.filter((d) => { const had = saved[norm(d.code)]; return !had || had.name !== (d.name || null) || last10(had.phone) !== last10(d.phone); });
    if (enabled && changed.length) {
      const next = await db.update(SAVED, (cur) => { const all = { ...(cur || {}) }; for (const d of changed) { const had = all[norm(d.code)]; all[norm(d.code)] = { code: String(d.code).trim(), name: d.name || null, phone: last10(d.phone) || (had && had.phone) || null, firstSeenAt: (had && had.firstSeenAt) || at, updatedAt: at }; } return all; }, {});
      return mergeRoster(live, await profiles(), next || saved, await selves());
    }
    return mergeRoster(live, await profiles(), saved, await selves());
  };
  const byCode = async (code) => (await everyone()).find((d) => norm(d.code) === norm(code)) || null;
  const misses = new Map();   // phone or connection → wrong tries in the last 15 minutes
  const tooMany = (k) => (misses.get(k) || []).filter((t) => now() - t < 15 * MIN).length >= MAX_TRIES;
  const miss = (k) => misses.set(k, [...(misses.get(k) || []).filter((t) => now() - t < 15 * MIN), now()]);

  const pins = async () => (await db.get(PINS, {})) || {};
  const setPin = (code, pin, by) => db.update(PINS, (cur) => ({ ...(cur || {}), [norm(code)]: { enc: sealPin(pin, secret), setAt: now(), by } }), {});

  app.post('/driver/auth/login', async (req, res) => {
    if (!enabled) return res.status(503).json({ error: 'Not available right now.' });
    const b = req.body || {};
    const id = String(b.driverId || '').trim(); const p = last10(b.phone);
    if (!id || !p) return res.status(400).json({ error: 'Enter your driver ID and your 10-digit cell number.' });
    const ip = String(req.ip || 'unknown');
    if (tooMany(p) || tooMany(ip)) return res.status(429).json({ error: 'Too many tries. Wait 15 minutes or call dispatch.' });
    try {
      const d = await byCode(id);
      if (!d || !hasPhone(d, p)) { miss(p); miss(ip); return res.status(401).json({ error: 'That driver ID and cell don\'t match what dispatch has. Call dispatch.' }); }
      const have = (await pins())[norm(d.code)];
      if (!have) {
        // first sign-in, or an admin cleared the PIN: the driver makes one now
        if (b.newPin == null) return res.status(428).json({ createPin: true, error: 'Make a 4-digit PIN. You will use it every time you sign in.' });
        const bad = pinProblem(b.newPin); if (bad) return res.status(400).json({ error: bad });
        await setPin(d.code, String(b.newPin), d.name);
      } else if (openPin(have.enc, secret) !== String(b.pin || '')) { miss(p); miss(ip); return res.status(401).json({ error: b.pin ? 'That PIN is not right. If you forgot it, call dispatch: an admin can tell you or give you a new one.' : 'Enter your PIN.' }); }
      const fresh = (await pins())[norm(d.code)];
      const user = { role: 'driver', driverCode: norm(d.code), name: d.name, phone: p, pinAt: fresh.setAt };
      return res.json({ token: sign(user, SESSION), name: d.name });
    } catch { return res.status(503).json({ error: 'Could not check. Try again.' }); }
  });

  // a signed-in driver who is still on the roster
  const requireDriver = (req, res, next) => requireAuth(req, res, async () => {
    // Driver app view (Nov 22, Nadim): an admin in the console sees exactly what one driver's app shows — reading only (GET),
    // never as the driver: nothing can be tapped or sent, and the driver's "last in the app" isn't touched
    const viewAs = norm(req.headers && req.headers['x-view-as-driver']);
    if (viewAs && req.user && req.user.role !== 'driver') {
      if (!canViewAs(req.user)) return res.status(403).json({ error: 'Driver app view is for admins only.' });
      if (req.method !== 'GET') return res.status(403).json({ error: 'View only — this is the driver\'s screen.' });
      try { const d = await byCode(viewAs); if (!d) return res.status(404).json({ error: 'No driver with that ID.' }); req.driver = { ...d, viewOnly: true }; return next(); } catch { return res.status(503).json({ error: 'Could not load that driver.' }); }
    }
    if (!req.user || req.user.role !== 'driver') return res.status(403).json({ error: 'Driver sign-in only.' });
    try {
      const d = await byCode(req.user.driverCode);
      const pin = (await pins())[norm(req.user.driverCode)];
      if (!d || !hasPhone(d, req.user.phone) || !pin || pin.setAt !== req.user.pinAt) return res.status(401).json({ error: 'Sign in again.' });
      req.driver = d; return next();
    } catch { return res.status(503).json({ error: 'Could not check your profile. Try again.' }); }
  });
  const board = async () => (((await getBoard(SITE)) || {}).trips || []);

  // a driver's DVIRs, pre-trip problems and breakdowns, open / closed (driverreports.js): console Driver profiles + the driver's own profile
  initDriverReports(app, { db, requireAuth, requireDriver, site: SITE, now });
  // My profile (Nov 26): the driver's own picture, name, numbers, email and emergency contact (driverself.js)
  app.get('/driver/me/profile', requireDriver, async (req, res) => {
    try {
      const code = norm(req.driver.code);
      const mine = (await selves())[code] || null;
      const d = await byCode(code);
      const photo = enabled ? await db.get(PHOTO_KEY(SITE, code), null) : null;
      return res.json({ profile: { name: (mine && mine.name) || (d && d.name) || req.driver.name || '', phones: mine ? mine.phones : ((d && d.phones) || []).slice(0, 4).map((x) => ({ number: x.number, label: 'Cell' })).slice(0, 1),
        email: (mine && mine.email) || '', emergency: (mine && mine.emergency) || { name: '', phone: '' }, photo: (photo && photo.data) || null, updatedAt: (mine && mine.updatedAt) || null } });
    } catch { return res.status(503).json({ error: 'Could not load your profile.' }); }
  });
  app.put('/driver/me/profile', requireDriver, async (req, res) => {
    if (req.driver.viewOnly) return res.status(403).json({ error: "View only — this is the driver's screen." });
    if (!enabled) return res.status(503).json({ error: 'Not available right now.' });
    const c = cleanSelf(req.body || {});
    if (c.error) return res.status(400).json({ error: c.error });
    const code = norm(req.driver.code); const at = new Date(now()).toISOString();
    if (c.photo === null) await db.set(PHOTO_KEY(SITE, code), null);
    else if (c.photo) await db.set(PHOTO_KEY(SITE, code), { data: c.photo, at });
    await db.update(SELF_KEY(SITE), (cur) => { const had = (cur || {})[code] || {}; return { ...(cur || {}), [code]: { ...c.profile, photoAt: c.photo === null ? null : c.photo ? at : had.photoAt || null, updatedAt: at } }; }, {});
    forget();
    req.body = { driver: code, profile: 'updated by the driver' };   // the activity log: who changed their profile (not the numbers)
    return res.json({ ok: true, updatedAt: at });
  });
  app.get('/driver/me', requireDriver, async (req, res) => {
    try {
      const loads = loadsFor(req.driver.code, await board());
      // "I'm done with this load" (doneask.js): it leaves this driver's app right away, even before TruckMate is updated
      const handed = (await db.get(`taDriverHandoff:${SITE}`, {}).catch(() => ({}))) || {};
      loads.current = loads.current.filter((l) => !(handed[l.trip] && (handed[l.trip].codes || []).map(norm).includes(norm(req.driver.code))));
      const trips = [...loads.current, ...loads.next].map((l) => l.trip);
      // what dispatch sent the driver for each load: a message, or a rate con they checked and sent. A draft Jarvis made from a
      // rate con stays in the console until a dispatcher sends it
      if (sheets) for (const l of [...loads.current, ...loads.next]) { const sh = await sheets.get(l.trip); l.sheet = sheets.visible(sh) ? await sheets.forDriver(sh) : null; } // eslint-disable-line no-await-in-loop
      // the next loads: every load TruckMate has them on (Dec 5, Nadim Tellez: "whatever is assigned, he can't see it" — Jarvis was
      // pushing about a load the app hid until dispatch sent its sheet). What dispatch sent shows on it when there is one.
      // dispatch messages the driver hasn't opened yet, per load (the Chats tab shows them)
      if (unreadFor) for (const l of [...loads.current, ...loads.next]) l.unread = await unreadFor(SITE, l.trip).catch(() => 0); // eslint-disable-line no-await-in-loop
      // an LTL load: the trip sheet's stops, each marked done with boxes and signed paperwork (stopflow.js)
      if (stopFlow) { const items = await board(); for (const l of [...loads.current, ...loads.next]) l.ltl = await stopFlow.forDriver(items.find((it) => tripNo(it) === l.trip)); } // eslint-disable-line no-await-in-loop
      // check-ins: one stop list for every load (trip sheet when there is one, else TruckMate's bills in route order) and what was tapped
      const book = (await db.get(CHECKINS(SITE), {})) || {};
      const items2 = await board();
      const geo = (await db.get('taGeoZip', {}).catch(() => ({}))) || {};
      // loading steps the driver skipped: once Jarvis sees the truck leave the cooler with its trailer (first time kept)
      const DEP = `taAutoDepart:${SITE}`;
      let departed = null; let reportsAll = null;
      for (const l of [...loads.current, ...loads.next]) {
        const it = items2.find((x) => tripNo(x) === l.trip);
        const steps = (book[l.trip] || {}).steps || {};
        let seen = null;
        if (!(steps['at-shipper'] && steps.loaded) && loads.current.includes(l)) {
          if (!departed) departed = (await db.get(DEP, {})) || {}; // eslint-disable-line no-await-in-loop
          seen = departed[l.trip] || null;
          if (!seen) { const d = leftCooler(it, now()); if (d) { seen = d; departed = await db.update(DEP, (cur) => ({ ...Object.fromEntries(Object.entries(cur || {}).slice(-300)), [l.trip]: (cur || {})[l.trip] || d }), {}); } } // eslint-disable-line no-await-in-loop
        }
        // a team sees the same stops done: a box count either driver sent counts as delivered (stopreports)
        const stopsHere = driverStops(it, { geo });
        const reports = ((reportsAll || (reportsAll = (await db.get(`taStopReports:${SITE}`, {}).catch(() => ({}))) || {}))[l.trip]) || []; // eslint-disable-line no-await-in-loop
        // how far the truck is from each stop (straight line), so a far-away "I'm at the receiver" asks first (Nov 22)
        const sam = (it && it._samsara) || {};
        const truckAt = sam.lat != null && sam.lng != null && !(Number(sam.lat) === 0 && Number(sam.lng) === 0) ? { lat: Number(sam.lat), lng: Number(sam.lng) } : null;
        const away = (x) => { const g = truckAt && x.zip ? geo[x.zip] : null; return g && g.lat != null ? Math.round(milesBetween(truckAt, g)) : null; };
        l.checkin = { stops: stopsHere.map(({ zip, tmPlace, cityLabel, ...x }) => ({ ...x, milesAway: away({ zip }) })), steps: withDetected(stepsWithTruckMate(stepsWithReports(steps, stopsHere, reports), stopsHere), seen) };
        // on the road: each stop's delivery notes, the trailer temp, the truck's position (driverroad.js)
        l.road = loads.current.includes(l) ? roadFacts(it, { stops: l.checkin.stops, now: now() }) : null;
      }
      // a release the dispatcher submitted: the driver sees which stops are released, and at which hub
      const rels = (await db.get(`taReleases:${SITE}`, {})) || {};
      for (const l of [...loads.current, ...loads.next]) l.released = releasedFor(rels[l.trip]);
      for (const l of [...loads.current, ...loads.next]) if (l.crew && l.crew.coDriver && !l.crew.coDriver.name) { const c = await byCode(l.crew.coDriver.code).catch(() => null); if (c) l.crew.coDriver.name = c.name || null; } // eslint-disable-line no-await-in-loop
      const shownId = tmCode(req.driver.code, await board());
      if (req.driver.viewOnly) return res.json({ name: req.driver.name, driverId: shownId, ...loads, jarvisPhone: process.env.RETELL_FROM_NUMBER || null, viewOnly: true });
      if (trips.length) await db.update(tripsKey(req.driver.code), (cur) => [...new Set([...trips, ...(Array.isArray(cur) ? cur : [])])].slice(0, 300), []);
      // the last time the driver was in the app (dispatch sees it on the load), written at most every 5 minutes
      const seen = (((await db.get(APP, {})) || {}).seen || {})[norm(req.driver.code)];
      if (!seen || now() - Date.parse(seen) > 5 * MIN) await db.update(APP, (cur) => ({ ...(cur || {}), seen: { ...((cur || {}).seen || {}), [norm(req.driver.code)]: new Date(now()).toISOString() } }), {});
      // Jarvis's phone line (Retell): one tap to talk, hands-free over the truck's Bluetooth
      res.json({ name: req.driver.name, driverId: shownId, ...loads, jarvisPhone: process.env.RETELL_FROM_NUMBER || null });
    } catch (e) { res.status(502).json({ error: 'Could not load your loads. Try again.' }); }
  });
  // the driver's homework: the weekly "On the Road Trip Log" for payroll (triplog.js)
  initTripLog(app, { db, requireDriver, requireAuth, notify: (code, msg) => notify(code, msg), nameOf: async (c) => ((await byCode(c)) || {}).name || '', board, sheets, loadsFor, tripsOf: (code) => db.get(tripsKey(code), []), now });
  // rain, storms, snow, ice and official weather warnings where each rolling truck is and where it's going next (weather.js)
  initWeather(app, { db, board, requireAuth, requireDriver, loadsFor, notify: (code, msg) => notify(code, msg), now });
  // a customer asked to be called before the truck gets there: a push to the driver(s) in time to make that call (callpush.js)
  initCallPush({ db, board, notify: (code, msg) => notify(code, msg), now });
  // internal notes on a load from the Dispatch desk (team only) (desknotes.js)
  initDeskNotes(app, { db, requireAuth, now });
  // truck parking near the driver's truck (ahead of it when it's moving)
  const truckStops = truckStopFinder({ db });
  app.get('/driver/me/loads/:trip/truckstops', requireDriver, async (req, res) => {
    const trip = String(req.params.trip);
    const loads = loadsFor(req.driver.code, await board());
    if (!loads.current.some((l) => l.trip === trip)) return res.status(404).json({ error: 'That load is not yours.' });
    const it = (await board()).find((x) => tripNo(x) === trip);
    const pos = (roadFacts(it, { now: now() }) || {}).pos;
    if (!pos) return res.json({ places: [], note: 'No GPS from the truck right now.' });
    try { const r = await truckStops(pos); return res.json({ places: aheadOf(pos, r.places), at: pos.at, note: r.why === 'not set up' ? 'Truck parking search is not set up yet.' : null }); } catch (e) { console.warn('[truckstops]', e.message); if (/Places 403/.test(e.message)) return res.json({ places: [], note: 'Truck parking search is not set up yet.' }); return res.status(502).json({ error: 'Could not look up truck stops. Try again.' }); }
  });
  // a load's own driver page (paperwork, messages): only for a load that's theirs
  app.post('/driver/me/loads/:trip/link', requireDriver, async (req, res) => {
    const trip = String(req.params.trip);
    const loads = loadsFor(req.driver.code, await board());
    if (![...loads.current, ...loads.next].some((l) => l.trip === trip)) return res.status(404).json({ error: 'That load is not yours.' });
    if (!docsLink) return res.status(503).json({ error: 'Not available right now.' });
    const url = await docsLink(SITE, trip, `${req.driver.name} (driver profile)`);
    return url ? res.json({ token: url.split('/t/')[1] }) : res.status(503).json({ error: 'Not available right now.' });
  });
  // the driver got the load info: "OK" (instead of texting it back)
  app.post('/driver/me/loads/:trip/ok', requireDriver, async (req, res) => {
    const trip = String(req.params.trip);
    const loads = loadsFor(req.driver.code, await board());
    if (![...loads.current, ...loads.next].some((l) => l.trip === trip)) return res.status(404).json({ error: 'That load is not yours.' });
    const s = sheets ? await sheets.confirm(trip, req.driver.name) : null;
    return s ? res.json({ ok: true, confirmedAt: s.confirmedAt }) : res.status(404).json({ error: 'Dispatch hasn\'t sent the load info yet.' });
  });
  // the driver dropped the trailer at the yard dispatch released them to: the team gets an email (and the trailer they picked up, if any)
  app.post('/driver/me/loads/:trip/dropped', requireDriver, async (req, res) => {
    const trip = String(req.params.trip);
    const loads = loadsFor(req.driver.code, await board());
    const l = [...loads.current, ...loads.next].find((x) => x.trip === trip);
    if (!l) return res.status(404).json({ error: 'That load is not yours.' });
    try {
      const d = sheets ? await sheets.dropped(trip, req.driver.name, { pickedUp: (req.body || {}).pickedUp, truck: l.truck, trailer: l.trailer }) : null;
      return d ? res.json({ ok: true, dropped: d }) : res.status(404).json({ error: 'Dispatch hasn\'t set a yard for this load.' });
    } catch (e) { return res.status(502).json({ error: 'Could not send. Call dispatch.' }); }
  });
  // LTL stop by stop: done (boxes + signed paperwork), an issue (with photos), and the load completed at the last stop
  const mine = async (req, res) => { const trip = String(req.params.trip); const loads = loadsFor(req.driver.code, await board()); if (![...loads.current, ...loads.next].some((l) => l.trip === trip)) { res.status(404).json({ error: 'That load is not yours.' }); return null; } if (!stopFlow) { res.status(503).json({ error: 'Not available right now.' }); return null; } return trip; };
  const answer = (res, r) => (r.error ? res.status(r.code || 400).json({ error: r.error }) : res.json(r));
  const files = (b) => (Array.isArray(b.files) ? b.files : []).filter((f) => f && f.dataBase64).slice(0, 30);
  app.post('/driver/me/loads/:trip/stops/:n/done', requireDriver, async (req, res) => {
    const trip = await mine(req, res); if (!trip) return null;
    const b = req.body || {};
    try { return answer(res, await stopFlow.stopDone(trip, req.params.n, { boxes: b.boxes, files: files(b), scan: b.scan !== false, by: req.driver.name })); } catch (e) { return res.status(400).json({ error: e.message || 'Could not save.' }); }
  });
  app.post('/driver/me/loads/:trip/stops/:n/issue', requireDriver, async (req, res) => {
    const trip = await mine(req, res); if (!trip) return null;
    const b = req.body || {};
    try { return answer(res, await stopFlow.stopIssue(trip, req.params.n, { text: b.text, files: files(b), by: req.driver.name })); } catch (e) { return res.status(400).json({ error: e.message || 'Could not send.' }); }
  });
  app.post('/driver/me/loads/:trip/stops/:n/comment', requireDriver, async (req, res) => {
    const trip = await mine(req, res); if (!trip) return null;
    const b = req.body || {};
    try { return answer(res, await stopFlow.stopComment(trip, req.params.n, { text: b.text, files: files(b), by: req.driver.name })); } catch (e) { return res.status(400).json({ error: e.message || 'Could not send.' }); }
  });
  app.post('/driver/me/loads/:trip/complete', requireDriver, async (req, res) => {
    const trip = await mine(req, res); if (!trip) return null;
    try { return answer(res, await stopFlow.complete(trip, { by: req.driver.name })); } catch (e) { return res.status(400).json({ error: e.message || 'Could not complete.' }); }
  });
  // "I'm at the shipper" / "Loaded & leaving" / "I'm at the receiver" / "Delivered": the progress emails wait for these (checkins.js)
  app.post('/driver/me/loads/:trip/checkin', requireDriver, async (req, res) => {
    const trip = String(req.params.trip);
    const loads = loadsFor(req.driver.code, await board());
    if (![...loads.current, ...loads.next].some((l) => l.trip === trip)) return res.status(404).json({ error: 'That load is not yours.' });
    const step = String((req.body || {}).step || '').slice(0, 160);
    const it = (await board()).find((x) => tripNo(x) === trip);
    const stops = driverStops(it, { geo: (await db.get('taGeoZip', {}).catch(() => ({}))) || {} });
    if (!validStep(step, stops.map((x) => x.key))) return res.status(400).json({ error: 'That step is not on this load.' });
    const stamp = tapStamp(req.body, now()); const { at } = stamp;   // a tap queued without signal keeps the time it was pressed
    // two customers in one city: the city step goes in too (arrived at the first, delivered once all of them are), for the progress emails
    const city = cityStep(step, stops);
    const next = await db.update(CHECKINS(SITE), (cur) => {
      const c = { ...(cur || {}) }; const r = c[trip] || { steps: {} };
      const steps = { ...r.steps, [step]: (r.steps || {})[step] || { ...stamp, by: req.driver.name } };
      if (city && !steps[city]) {
        const label = city.replace(/^(arrived|delivered):/, '');
        const all = stops.filter((x) => x.cityLabel === label);
        if (/^arrived:/.test(city) || all.every((x) => steps[`delivered:${x.key}`])) steps[city] = { at, by: req.driver.name };
      }
      c[trip] = { ...r, steps }; return c;
    }, {});
    return res.json({ ok: true, steps: ((next || {})[trip] || {}).steps || {} });
  });
  // the driver opened a load on their phone (the Current load or Next load tab): dispatch sees "Opened"
  app.post('/driver/me/loads/:trip/opened', requireDriver, async (req, res) => {
    const trip = String(req.params.trip);
    const loads = loadsFor(req.driver.code, await board());
    if (![...loads.current, ...loads.next].some((l) => l.trip === trip)) return res.status(404).json({ error: 'That load is not yours.' });
    const sentAt = typeof (req.body || {}).sentAt === 'string' ? req.body.sentAt.slice(0, 40) : null;
    const had = (((await db.get(APP, {})) || {}).opened || {})[trip];
    if (!had || (sentAt && had.sentAt !== sentAt)) await db.update(APP, (cur) => ({ ...(cur || {}), opened: { ...((cur || {}).opened || {}), [trip]: { at: new Date(now()).toISOString(), by: req.driver.name, sentAt } } }), {});
    return res.json({ ok: true });
  });
  // this phone gets notifications: a new load, a message from dispatch
  app.post('/driver/me/push', requireDriver, async (req, res) => {
    const b = req.body || {}; const t = String(b.token || '').trim();
    if (t.length < 32 || t.length > 400) return res.status(400).json({ error: 'Bad push token.' });
    const rec = { token: t, platform: ['ios', 'android'].includes(b.platform) ? b.platform : 'ios', env: b.env === 'development' ? 'development' : 'production', at: new Date(now()).toISOString() };
    await db.update(PUSH, (cur) => ({ ...(cur || {}), [norm(req.driver.code)]: [...((cur || {})[norm(req.driver.code)] || []).filter((x) => x.token !== t), rec].slice(-3) }), {});
    return res.json({ ok: true });
  });
  app.get('/driver/me/paperwork', requireDriver, async (req, res) => {
    const mine = new Set((await db.get(tripsKey(req.driver.code), [])) || []);
    const list = ((await db.get(`taDriverPaperwork:${SITE}`, [])) || []).filter((p) => mine.has(String(p.trip))).slice(0, 100).map(({ docIds, ...p }) => p);
    res.json({ paperwork: list });
  });
  // the driver changes their own PIN (signed in, with the current one): other phones are signed out
  app.post('/driver/me/pin', requireDriver, async (req, res) => {
    const b = req.body || {};
    const have = (await pins())[norm(req.driver.code)];
    if (!have || openPin(have.enc, secret) !== String(b.current || '')) return res.status(401).json({ error: 'Your current PIN is not right.' });
    const bad = pinProblem(b.next); if (bad) return res.status(400).json({ error: bad });
    await setPin(req.driver.code, String(b.next), req.driver.name);
    const fresh = (await pins())[norm(req.driver.code)];
    const { iat, exp, ...user } = req.user;   // eslint-disable-line no-unused-vars
    return res.json({ ok: true, token: sign({ ...user, pinAt: fresh.setAt }, SESSION) });
  });

  // admins only (platform and company admins, never regular dispatch): see a forgotten PIN, give a new one, or clear it
  if (requireAdmin) {
    const who = (req) => (req.user && (req.user.name || req.user.email)) || 'admin';
    app.get('/admin/driver-pins', requireAdmin, async (req, res) => {
      const all = await pins();
      res.json({ drivers: (await everyone()).map((d) => ({ driverId: d.code, name: d.name, cell: last10(d.phone) ? `•••${last10(d.phone).slice(-4)}` : null, hasPin: !!all[norm(d.code)], pinSetAt: all[norm(d.code)] ? new Date(all[norm(d.code)].setAt).toISOString() : null, pinSetBy: all[norm(d.code)] ? all[norm(d.code)].by : null })).sort((a, b) => String(a.name).localeCompare(String(b.name))) });
    });
    app.post('/admin/driver-pins/:id/show', requireAdmin, async (req, res) => {
      const have = (await pins())[norm(req.params.id)];
      if (!have) return res.status(404).json({ error: 'This driver has no PIN yet. They make one when they sign in.' });
      req.body = { driver: norm(req.params.id) };   // the activity log records who looked
      return res.json({ pin: openPin(have.enc, secret) });
    });
    app.post('/admin/driver-pins/:id/new', requireAdmin, async (req, res) => {
      const d = await byCode(req.params.id);
      if (!d) return res.status(404).json({ error: 'Not on the driver list.' });
      let pin; do { pin = String(randomInt(0, 10000)).padStart(4, '0'); } while (pinProblem(pin));
      await setPin(d.code, pin, who(req));
      req.body = { driver: norm(d.code) };
      return res.json({ pin });
    });
    app.post('/admin/driver-pins/:id/clear', requireAdmin, async (req, res) => {
      await db.update(PINS, (cur) => { const all = { ...(cur || {}) }; delete all[norm(req.params.id)]; return all; }, {});
      req.body = { driver: norm(req.params.id) };
      return res.json({ ok: true });
    });
  }
  // a notification to a driver's phones (training mode holds it, like every app message)
  async function notify(code, { title, body, data = {} }) {
    if (!push || !enabled) return { skipped: 'push not set up' };
    const tokens = ((await db.get(PUSH, {})) || {})[norm(code)] || [];
    if (!tokens.length) return { skipped: 'no phone signed in' };
    if (training) {
      const d = await byCode(code).catch(() => null);
      const phones = d ? (d.phones || [{ number: d.phone }]).map((x) => x && x.number).filter(Boolean) : [];
      const held = await training.hold('app', { to: `driver ${code}`, phones, text: `${title}: ${body}` }); if (held) return { held: true };
    }
    const dead = await push.sendToTokens(tokens, { title, body, data: { ...data, path: `/driver${data.tab ? `?tab=${data.tab}` : ''}` } });
    if (dead.length) await db.update(PUSH, (cur) => ({ ...(cur || {}), [norm(code)]: ((cur || {})[norm(code)] || []).filter((x) => !dead.includes(x.token)) }), {});
    return { sent: tokens.length - dead.length };
  }
  // dispatch (or Jarvis) wrote to the driver on a load: both drivers of the load hear it
  async function notifyTrip(trip, text, by = 'Dispatch') {
    const it = (await board()).find((x) => tripNo(x) === String(trip));
    const t = tripOf(it);
    const codes = [t.driver, t.driver2].filter(Boolean);
    const results = [];
    for (const c of codes) results.push(await notify(c, { title: `${by.replace(/ \(.*\)$/, '')} · trip ${trip}`, body: String(text || '').slice(0, 180), data: { tab: 'chat', trip: String(trip) } })); // eslint-disable-line no-await-in-loop
    // the console shows whether the phone got it
    const result = results.some((r) => r && r.sent) ? 'sent' : results.some((r) => r && r.held) ? 'held (training mode)' : codes.length ? ((results.find((r) => r && r.skipped) || {}).skipped || 'not sent') : 'no driver on the load';
    if (enabled) await db.update(APP, (cur) => ({ ...(cur || {}), pushed: { ...((cur || {}).pushed || {}), [String(trip)]: { at: new Date(now()).toISOString(), what: String(text || '').slice(0, 120), result } } }), {}).catch(() => {});
    return result;
  }
  // Driver profiles (console, dispatch logins only, never outside companies): every driver with their ID, cells, truck, trailer and load.
  // Dispatch adds a driver Samsara doesn't have, fixes a name, or adds cells; Samsara's own cell stays as Samsara has it.
  const isStaff = (u) => !!(u && (u.admin || u.role === 'admin' || u.companyAdmin || u.role === 'dispatcher'));
  const who = (req) => (req.user && (req.user.name || req.user.email)) || 'dispatch';
  app.get('/truckmate/driver-profiles', requireAuth, async (req, res) => {
    if (!isStaff(req.user)) return res.status(403).json({ error: 'Dispatch logins only.' });
    if (!enabled) return res.json({ drivers: [] });
    try {
      const [items, list, allPins, allPush, appRec] = await Promise.all([board(), everyone(), pins(), db.get(PUSH, {}), db.get(APP, {})]);
      // drivers TruckMate has on a load but nobody has on the list yet show too, so dispatch can add them
      const codes = new Map(list.map((d) => [norm(d.code), d]));
      for (const it of items) for (const c of [tripOf(it).driver, tripOf(it).driver2]) if (c && !codes.has(norm(c))) codes.set(norm(c), { code: String(c).trim(), name: null, phones: [], samsara: false, saved: false, console: false });
      const drivers = [...codes.values()].map((d) => {
        const loads = loadsFor(d.code, items); const now = loads.current[0] || null; const next = loads.next[0] || null; const on = now || next;
        return { ...d, onList: d.samsara || d.saved || d.console, signedIn: !!allPins[norm(d.code)], notifications: (((allPush || {})[norm(d.code)]) || []).length > 0, lastSeenAt: ((appRec || {}).seen || {})[norm(d.code)] || null,
          truck: on ? on.truck : null, trailer: on ? on.trailer : null, current: now ? { trip: now.trip, status: now.status, from: now.from, to: now.to } : null, next: next ? { trip: next.trip, status: next.status, from: next.from, to: next.to } : null };
      }).sort((a, b) => (!!b.current - !!a.current) || String(a.name || '~').localeCompare(String(b.name || '~')) || a.code.localeCompare(b.code));
      return res.json({ drivers });
    } catch (e) { return res.status(502).json({ error: 'Could not read the driver profiles.' }); }
  });
  app.get('/truckmate/driver-profiles/:code/photo', requireAuth, async (req, res) => {
    if (!isStaff(req.user)) return res.status(403).json({ error: 'Dispatch logins only.' });
    const p = enabled ? await db.get(PHOTO_KEY(SITE, norm(req.params.code)), null) : null;
    const m = p && /^data:(image\/[a-z]+);base64,(.+)$/.exec(p.data || '');
    if (!m) return res.status(404).json({ error: 'No picture.' });
    res.setHeader('Content-Type', m[1]); res.setHeader('Cache-Control', 'private, max-age=300');
    return res.end(Buffer.from(m[2], 'base64'));
  });
  app.put('/truckmate/driver-profiles/:code', requireAuth, async (req, res) => {
    if (!isStaff(req.user)) return res.status(403).json({ error: 'Dispatch logins only.' });
    if (!enabled) return res.status(503).json({ error: 'Not available right now.' });
    const code = norm(req.params.code);
    if (!/^[A-Z0-9-]{1,12}$/.test(code)) return res.status(400).json({ error: 'The driver ID is their TruckMate driver ID (letters and numbers).' });
    const b = req.body || {};
    const name = String(b.name || '').replace(/\s+/g, ' ').trim().slice(0, 80) || null;
    const list = Array.isArray(b.phones) ? b.phones.slice(0, 6) : [];
    const phones = [];
    for (const x of list) {
      const n = last10(x && x.number);
      if (!n) return res.status(400).json({ error: `"${String((x && x.number) || '').slice(0, 20)}" isn't a 10-digit phone number.` });
      if (!phones.some((y) => y.number === n)) phones.push({ number: n, label: String((x && x.label) || 'Cell').trim().slice(0, 30) || 'Cell' });
    }
    const samsara = (await everyone()).find((d) => norm(d.code) === code && (d.samsara || d.saved)) || null;
    if (!samsara && !name) return res.status(400).json({ error: 'Add the driver\'s name.' });
    if (!samsara && !phones.length) return res.status(400).json({ error: 'Add at least one cell number: the driver signs in with it.' });
    const at = new Date(now()).toISOString();
    await db.update(PROFILES, (cur) => { const had = (cur || {})[code] || {}; return { ...(cur || {}), [code]: { code: String(req.params.code).trim().toUpperCase().slice(0, 12), name, phones, addedBy: had.addedBy || who(req), addedAt: had.addedAt || at, updatedBy: who(req), updatedAt: at } }; }, {});
    req.body = { driver: code, name, phones: phones.length };   // the activity log: who changed which driver (not the numbers)
    forget();
    return res.json({ ok: true, driver: (await everyone()).find((d) => norm(d.code) === code) || null });
  });
  // the cell to text, changed from the console (Dec 2: the release text form): kept on the driver's profile (it signs them in too)
  // and texted first from now on. { number, name? } — name only when the driver has no profile yet.
  app.put('/truckmate/driver-profiles/:code/cell', requireAuth, async (req, res) => {
    if (!isStaff(req.user)) return res.status(403).json({ error: 'Dispatch logins only.' });
    if (!enabled) return res.status(503).json({ error: 'Not available right now.' });
    const code = norm(req.params.code); const b = req.body || {};
    if (!/^[A-Z0-9-]{1,12}$/.test(code)) return res.status(400).json({ error: 'That driver ID doesn\'t look right.' });
    const n = last10(b.number);
    if (!n) return res.status(400).json({ error: `"${String(b.number || '').slice(0, 20)}" isn't a 10-digit phone number.` });
    const known = (await everyone()).find((d) => norm(d.code) === code) || null;
    const name = (known && known.name) || String(b.name || '').replace(/\s+/g, ' ').trim().slice(0, 80) || null;
    if (!known && !name) return res.status(400).json({ error: 'Add the driver\'s name.' });
    const at = new Date(now()).toISOString();
    await db.update(PROFILES, (cur) => { const had = (cur || {})[code] || {}; const phones = [{ number: n, label: 'Cell' }, ...(had.phones || []).filter((x) => last10(x.number) !== n)].slice(0, 6);
      return { ...(cur || {}), [code]: { ...had, code: had.code || String(req.params.code).trim().toUpperCase().slice(0, 12), name: had.name || (known && known.console ? known.name : null) || (known ? null : name), phones, textCell: n, textCellAt: at, addedBy: had.addedBy || who(req), addedAt: had.addedAt || at, updatedBy: who(req), updatedAt: at } }; }, {});
    req.body = { driver: code, cell: 'changed' };   // the activity log: who changed which driver's cell (not the number)
    forget();
    return res.json({ ok: true, driver: (await everyone()).find((d) => norm(d.code) === code) || null });
  });
  // dispatch removes a driver who left: their profile and the saved Samsara copy go, and every phone of theirs is signed out.
  // A driver Samsara still has stays on the list (remove them in Samsara first).
  app.delete('/truckmate/driver-profiles/:code', requireAuth, async (req, res) => {
    if (!isStaff(req.user)) return res.status(403).json({ error: 'Dispatch logins only.' });
    if (!enabled) return res.status(503).json({ error: 'Not available right now.' });
    const code = norm(req.params.code);
    if ((await roster().catch(() => [])).some((d) => norm(d.code) === code)) return res.status(409).json({ error: 'Samsara still has this driver. Remove them in Samsara first, then here.' });
    await db.update(PROFILES, (cur) => { const all = { ...(cur || {}) }; delete all[code]; return all; }, {});
    await db.update(SAVED, (cur) => { const all = { ...(cur || {}) }; delete all[code]; return all; }, {});
    req.body = { driver: code };
    forget();
    return res.json({ ok: true });
  });
  // the console: each load's Driver app section, for every load on the board in one read
  let appView = null;   // the whole board's Driver app view, shared for 30 seconds (every open console asks every minute)
  app.get('/truckmate/driver-app', requireAuth, async (req, res) => {
    if (!enabled) return res.json({ trips: {} });
    if (appView && appView.trips && now() - appView.at < appCacheMs) return res.json({ trips: appView.trips });
    if (appView && appView.wait) { try { return res.json({ trips: await appView.wait }); } catch { return res.status(502).json({ error: 'Could not read the driver app status.' }); } }
    let done; const wait = new Promise((ok, no) => { done = { ok, no }; }); wait.catch(() => {});
    appView = { ...(appView || {}), wait };
    try {
      const [items, list, allPins, allPush, appRec, allSheets] = await Promise.all([board(), everyone(), pins(), db.get(PUSH, {}), db.get(APP, {}), sheets && sheets.all ? sheets.all().catch(() => ({})) : {}]);
      const trips = {};
      // a draft Jarvis made from a rate con isn't "sent" until a dispatcher sends it
      for (const it of items) { const sh = (allSheets || {})[tripNo(it)] || null; trips[tripNo(it)] = driverAppView(it, { roster: list, pins: allPins, push: allPush || {}, app: appRec || {}, sheet: sh && sheets.visible(sh) ? sh : null }); }
      appView = { at: now(), trips }; done.ok(trips);
      return res.json({ trips });
    } catch (e) { appView = null; done.no(e); return res.status(502).json({ error: 'Could not read the driver app status.' }); }
  });
  // Breakdowns on the driver's loads (Nov 26): the same card as the console's Breakdowns tab — where it stands and every written
  // update — and the driver can write one too. Open ones, plus ones closed in the last 3 days.
  const STAGE = { gathering: 'Reported', ready: 'Info ready', approved: 'Approved', sent: 'Sent to road service', accepted: 'Road service accepted', 'tech en route': 'Tech on the way', 'on site': 'Tech on site', completed: 'Fixed', cancelled: 'Cancelled' };
  async function myRoadCalls(code) {
    const rcs = liveRoadCalls(); if (!rcs || !rcs.list) return [];
    const l = loadsFor(code, await board());
    const trips = new Set([...l.current, ...l.next].map((x) => String(x.trip)));
    const trucks = new Set([...l.current, ...l.next].map((x) => norm(x.truck)).filter(Boolean));
    return ((await rcs.list()) || []).filter((rc) => (rc.trip && trips.has(String(rc.trip))) || (rc.truck && trucks.has(norm(rc.truck))))
      .filter((rc) => !['completed', 'cancelled'].includes(rc.status) || now() - Date.parse(rc.completedAt || (rc.log && rc.log.length ? rc.log[rc.log.length - 1].at : rc.at)) < 3 * 86400000);
  }
  const driverView = (rc) => ({ id: rc.id, at: rc.at, status: rc.status, stage: deskOf(rc).label || STAGE[rc.status] || rc.status,   // the same status as the console's Breakdown desk done: ['completed', 'cancelled'].includes(rc.status), truck: rc.truck || null, trailer: rc.trailer || null, trip: rc.trip || null,
    details: rc.details || null, owner: rc.owner ? rc.owner.name : null, eta: (rc.provider && rc.provider.eta) || null, driverStep: rc.driverStep ? rc.driverStep.step : null,
    notes: ((liveRoadCalls() && liveRoadCalls().urlsFor ? liveRoadCalls().urlsFor(rc) : rc).notes || []).filter((n) => n.kind !== 'vendor').map((n) => ({ id: n.id, at: n.at, by: n.by, who: n.who, text: n.text, photos: (n.photos || []).filter((ph) => ph.url).map((ph) => ({ url: ph.url, name: ph.name || null })) })) });   // vendor calls / texts / emails stay in the console
  app.get('/driver/me/roadcalls', requireDriver, async (req, res) => {
    try { res.json({ breakdowns: (await myRoadCalls(req.driver.code)).map(driverView) }); } catch { res.status(503).json({ error: 'Could not load the breakdowns.' }); }
  });
  app.post('/driver/me/roadcalls/:id/note', requireDriver, async (req, res) => {
    if (req.driver.viewOnly) return res.status(403).json({ error: "View only — this is the driver's screen." });
    try {
      const rc = (await myRoadCalls(req.driver.code)).find((x) => x.id === req.params.id);
      if (!rc) return res.status(404).json({ error: 'That breakdown is not on your loads.' });
      const b = req.body || {};
      const r = await liveRoadCalls().addNote(rc.id, b.text, { by: req.driver.name || `Driver ${req.driver.code}`, who: 'driver', step: b.step || null, photos: b.photos || [], clientId: b.clientId || null });
      return r.error ? res.status(400).json({ error: r.error }) : res.json({ ok: true, breakdown: driverView(r.rc) });
    } catch { return res.status(503).json({ error: 'Could not send the update. Try again.' }); }
  });
  // dispatch wrote an update → the driver's phone gets it (opens the Breakdown tab)
  onRoadCallNote(async (rc, n) => {
    if (!['dispatch', 'status'].includes(n.who) || !rc || !rc.trip) return;   // a written update or a status change
    const t = tripOf((await board()).find((x) => tripNo(x) === String(rc.trip)));
    for (const c of [t.driver, t.driver2].filter(Boolean)) await notify(c, { title: n.who === 'status' ? `Breakdown ${rc.truck ? `truck ${rc.truck}` : rc.id}: ${deskOf(rc).label}` : `Breakdown update · ${n.by}`, body: String(n.text).slice(0, 180), data: { tab: 'bd', trip: String(rc.trip) } }); // eslint-disable-line no-await-in-loop
  });
  return { requireDriver, notify, notifyTrip, roster: everyone };
}
