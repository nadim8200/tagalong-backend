// Phone & Messages: one shared company inbox. Every dispatcher sees the same conversations — texts on the
// company line (RingCentral) and TagAlong driver-app messages — with who sent each one; unread and pinned
// contacts are kept per dispatcher. It doesn't send anything itself: texts go through ringcentral.sendSms
// (STOP list + training mode) and app messages through the load's driver-app chat (driverlink.messageDriver).
//
//   GET  /truckmate/messages                 → conversations (newest first), my unread + pins, what can be sent
//   GET  /truckmate/messages/contacts?q=     → drivers, our team, customers & brokers (name, phone, truck, trip)
//   GET  /truckmate/messages/thread/:id      → one conversation (marks it read for me only)
//   POST /truckmate/messages/send            → { thread | phone, text, via: 'app' | 'sms', clientId }
//   POST /truckmate/messages/groups          → { members: [{ phone, name }], name?, trip? } a team-driver group
//   PUT  /truckmate/messages/pins            → { pins: [threadId | phone] } my favorites
//   POST /truckmate/messages/mass/preview    → { audience: 'all' | 'active' | 'area', units } who'd get it (masstext.js)
//   POST /truckmate/messages/mass            → { …, text, clientId } each driver texted on their own; GET …/mass/:id progress
//
// Conversations: 'p:<10 digits>' one person, 'g:<id>' a group (members fixed when it's made; a truck or driver
// change never edits them). Data: taMsgThreads / taMsgLog:<id> / taMsgRead / taMsgPins / taMsgSeen.
import { randomBytes } from 'node:crypto';
import { sentByHand } from './training.js';
import { massRecipients } from './masstext.js';
import { profanity } from './profanity.js';
import { makeToken, readToken } from './breakdownreport.js';

const SITE = 'florida-beauty';
const THREADS = `taMsgThreads:${SITE}`;
const logKey = (id) => `taMsgLog:${SITE}:${id}`;
const READ = `taMsgRead:${SITE}`;
const PINS = `taMsgPins:${SITE}`;
const SEEN = `taMsgSeen:${SITE}`;
const CONSENT = `taSmsConsent:${SITE}`;

export const last10 = (p) => String(p || '').replace(/\D/g, '').slice(-10);
export const personId = (phone) => `p:${last10(phone)}`;
const tripOf = (it) => (it && it.trip) || it || {};
const isStaff = (u) => !!(u && (u.admin || u.role === 'admin' || u.companyAdmin || u.role === 'dispatcher'));
const userKey = (u) => String((u && (u.id || u.email)) || 'unknown');
const nameOf = (u) => (u && (u.name || u.email)) || 'Dispatch';

// The drivers on each load (board), with their phones. Pure. → [{ trip, truck, trailer, drivers: [{ name, phone }] }]
// A text is up to 1,000 characters (RingCentral): a longer one goes in parts, cut at a line break, numbered "(1/2)". Pure.
export function smsParts(text, max = 1000) {
  const t = String(text || ''); if (t.length <= max) return [t];
  const room = max - 8; const parts = []; let cur = '';
  for (const ln of t.split('\n')) {
    const add = cur ? `${cur}\n${ln}` : ln;
    if (add.length <= room) { cur = add; continue; }
    if (cur) parts.push(cur);
    let rest = ln; while (rest.length > room) { parts.push(rest.slice(0, room)); rest = rest.slice(room); }
    cur = rest;
  }
  if (cur) parts.push(cur);
  return parts.map((x, i) => `${x}\n(${i + 1}/${parts.length})`);
}
export function loadsOf(board) {
  return (board || []).map((it) => {
    const t = tripOf(it); const s = it._samsara || {};
    const drivers = (it._oc ? [[it._oc.driverName, it._oc.driverPhone], [it._oc.driver2Name, it._oc.driver2Phone]] : [[s.driver1, s.driver1Info && s.driver1Info.phone], [s.driver2, s.driver2Info && s.driver2Info.phone]])
      .filter(([n, p]) => n || p).map(([name, phone]) => ({ name: name || null, phone: last10(phone) || null }));
    return { trip: String(t.tripNumber || ''), truck: t.powerUnit ? String(t.powerUnit) : null, trailer: t.trailer ? String(t.trailer) : null, drivers };
  }).filter((l) => l.trip);
}

// Drivers first (they're who dispatch texts most), then our team, brokers, customers; by name inside each, and names
// that are notes rather than names ("**ALEX…", "#disconnected…") last. Pure.
const ROLE_ORDER = { driver: 0, team: 1, broker: 2, customer: 3 };
export const rankContacts = (list) => [...list].sort((a, b) => {
  const r = (ROLE_ORDER[a.role] ?? 4) - (ROLE_ORDER[b.role] ?? 4); if (r) return r;
  const junk = (c) => (/^[A-Za-zÀ-ÿ]/.test(String(c.name || '').trim()) ? 0 : 1); const j = junk(a) - junk(b); if (j) return j;
  return String(a.name || '~').localeCompare(String(b.name || '~'));
});
// Search words in any order ("jose rene" finds "Rene Jose"); 3+ digits also match the phone. Pure.
export const contactMatches = (c, q) => {
  const words = String(q || '').toLowerCase().split(/\s+/).filter(Boolean); if (!words.length) return true;
  const hay = JSON.stringify([c.name, c.detail, c.truck, c.trailer, c.trips]).toLowerCase(); const digits = String(q).replace(/\D/g, '');
  return words.every((w) => hay.includes(w)) || (digits.length >= 3 && String(c.phone || '').includes(digits));
};

// Unread for one dispatcher: inbound messages after they last opened it. Pure.
export const unreadOf = (thread, readAt) => (thread.inbound || []).filter((at) => !readAt || at > readAt).length;

// Same people? (a group is matched to a load's app chat only when its members are exactly that load's drivers) Pure.
export const samePeople = (a, b) => { const k = (l) => l.map((m) => last10(m.phone) || String(m.name || '').toLowerCase()).filter(Boolean).sort().join('|'); return k(a) === k(b); };

export function initMessages(app, { requireAuth, db, getBoard = null, activity = null, ringcentral = null, driverLinks = null, comms = null, staff = null, drivers = null, docs = null, now = () => Date.now() }) {
  const fileSecret = globalThis.process.env.JWT_SECRET || 'dev-secret';
  const fileBase = String(globalThis.process.env.PUBLIC_API_URL || 'https://tagalong-backend-fdzx.onrender.com').replace(/\/$/, '');
  const fileLink = (docId) => `${fileBase}/m/f/${makeToken({ d: String(docId) }, fileSecret, now(), 'message-file', 30)}`;
  // a picture / PDF sent by text opens from its link (Nov 26)
  if (app) app.get('/m/f/:token', async (req, res) => {
    const p = readToken(req.params.token, fileSecret, now(), 'message-file');
    if (!p || !p.d || !docs || !docs.readDocs) return res.status(404).send('This link has expired or is not valid.');
    try { const [f] = await docs.readDocs({ site: SITE, ids: [p.d] }); if (!f) return res.status(404).send('Not found.'); res.setHeader('Content-Type', f.mediaType); res.setHeader('Cache-Control', 'private, max-age=3600'); return res.end(f.data); } catch { return res.status(500).send('Could not open it.'); }
  });
  const enabled = !!(db && db.enabled);
  const iso = () => new Date(now()).toISOString();
  const board = async () => { try { return getBoard ? ((await getBoard(SITE)) || {}).trips || [] : []; } catch { return []; } };
  const guard = (req, res) => { if (!enabled) { res.status(503).json({ error: 'Needs the database.' }); return false; } if (!isStaff(req.user)) { res.status(403).json({ error: 'Dispatch logins only.' }); return false; } return true; };
  // live once the company number can text; until one is set, ask RingCentral (at most every 5 min) whether it can now, and set it
  const textingLive = async () => { try { const c = ringcentral && ringcentral.configFor ? await ringcentral.configFor('__shared') : null; if (c && c.fromNumber) return true; return !!(c && ringcentral.autoFrom && await ringcentral.autoFrom()); } catch { return false; } };
  const keep = (ms, fn) => { let c = null; return () => { if (c && c.v !== undefined && now() - c.at < ms) return Promise.resolve(c.v); if (c && c.wait) return c.v !== undefined ? Promise.resolve(c.v) : c.wait; const wait = fn().then((v) => { c = { at: now(), v }; return v; }, (e) => { c = c && c.v !== undefined ? { at: c.at, v: c.v } : null; throw e; }); c = { ...(c || {}), wait }; return c.v !== undefined ? Promise.resolve(c.v) : wait; }; };
  const loadsNow = keep(30000, async () => loadsOf(await board()));   // who drives what: kept 30 s so opening a conversation is quick
  const textingLiveNow = keep(60000, textingLive);
  const appSending = new Map();   // trip|text → at: our own app sends, so the load-log echo isn't stored twice

  // one message into a conversation (made if new); a repeated provider event or a retried send is stored once
  // ---- live: consoles keep a stream open (GET /truckmate/messages/stream) and get each incoming message the moment it's stored ----
  const streams = new Set();
  function emit(ev) {
    const line = `event: text\ndata: ${JSON.stringify(ev)}\n\n`;
    for (const res of streams) { try { res.write(line); if (res.flush) res.flush(); } catch { streams.delete(res); } }
  }

  async function add(thread, msg, dedupe = null) {
    if (dedupe) {
      let dup = false;
      await db.update(SEEN, (cur) => { const all = { ...(cur || {}) }; if (all[dedupe]) { dup = true; return all; } all[dedupe] = msg.at || iso(); const keys = Object.keys(all); return keys.length > 3000 ? Object.fromEntries(keys.slice(-2500).map((k) => [k, all[k]])) : all; }, {});
      if (dup) return null;
    }
    // always a real time: a message logged without one (or with a bad one) is "now", so the newest conversation is on top
    const when = msg.at && !Number.isNaN(Date.parse(msg.at)) ? new Date(msg.at).toISOString() : iso();
    const m = { ...msg, id: msg.id || randomBytes(6).toString('hex'), at: when, text: String(msg.text || '').slice(0, 1600) };
    await db.update(logKey(thread.id), (cur) => [...(Array.isArray(cur) ? cur : []).filter((x) => x.id !== m.id), m].sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0)).slice(-500), []);
    let saved = null;
    await db.update(THREADS, (cur) => {
      const all = { ...(cur || {}) }; const t = { ...(all[thread.id] || thread) };
      for (const k of ['name', 'role', 'trip', 'truck']) if (thread[k] && !t[k]) t[k] = thread[k];
      if (!t.last || Date.parse(m.at) >= (Date.parse(t.last.at) || 0)) t.last = { at: m.at, text: (m.text || ((m.files || []).length ? `📎 ${(m.files || []).length === 1 ? 'Attachment' : `${m.files.length} attachments`}` : '')).slice(0, 140), dir: m.dir, by: m.by || null, via: m.via };
      if (m.dir === 'in') t.inbound = [...(t.inbound || []), m.at].sort().slice(-100);
      if (t.deleted) delete t.deleted;   // someone wrote again: the conversation is back on the list
      all[thread.id] = t; saved = t; return all;
    }, {});
    // an incoming message → every open console hears it at once (their desktop pop-up doesn't wait for a timer)
    if (m.dir === 'in') emit({ thread: thread.id, kind: (saved && saved.kind) || thread.kind || 'person', name: (saved && saved.name) || thread.name || null, phone: (saved && saved.phone) || thread.phone || null,
      by: m.by || null, text: m.text || '', files: (m.files || []).length, at: m.at, trip: (saved && saved.trip) || thread.trip || null, truck: (saved && saved.truck) || thread.truck || null });
    return m;
  }
  // where a person's text reply goes: the group dispatch last texted them from, else their own conversation
  const REPLY_TO = 'taMsgReplyTo';   // last10 → { thread, at }
  const noteLastText = (phones, threadId) => db.update(REPLY_TO, (cur) => { const all = { ...(cur || {}) }; for (const ph of phones) { const k = last10(ph); if (threadId) all[k] = { thread: threadId, at: iso() }; else delete all[k]; } return all; }, {});
  async function replyThread(phone) {
    const k = last10(phone);
    const all = (await db.get(THREADS, {})) || {};
    const r = ((await db.get(REPLY_TO, {})) || {})[k];
    if (r && r.thread) { const t = all[r.thread]; return t && !t.deleted ? t : null; }
    // nothing recorded (a group text sent before routing was kept): the conversation dispatch last texted them in wins
    const groups = Object.values(all).filter((t) => t.kind === 'group' && !t.deleted && (t.members || []).some((m) => last10(m.phone) === k));
    if (!groups.length) return null;
    const lastText = async (id) => ((await db.get(logKey(id), [])) || []).filter((m) => m.dir === 'out' && m.via === 'sms').reduce((a, m) => Math.max(a, Date.parse(m.at) || 0), 0);
    let best = null; let at = await lastText(personId(k));
    for (const g of groups) { const t = await lastText(g.id); if (t > at) { at = t; best = g; } } // eslint-disable-line no-await-in-loop
    return best;
  }
  // the sender's full name from the Employees list (else their login name), as the texts are signed
  async function fullName(u) {
    const em = String((u && u.email) || '').toLowerCase();
    const p = em && staff ? ((await staff().catch(() => [])) || []).find((x) => String(x.email || '').toLowerCase() === em) : null;
    const n = (p && p.name) || nameOf(u);
    return String(n).replace(/\b\w/g, (c) => c.toUpperCase());
  }
  const personThread = (phone, w = {}) => ({ id: personId(phone), kind: 'person', phone: last10(phone), name: w.name || null, role: w.role || null, createdAt: iso() });

  // ---- what already happens elsewhere lands here (hooks from comms.js) ----
  // a text on the company line, either way (comms keeps its own per-phone thread too)
  async function fromSms(phone, e) {
    if (!enabled || last10(phone).length !== 10 || (e.type !== 'text' && e.type !== 'reply')) return;
    // what Jarvis tried on its own while training holds it never went out: not a conversation message, and replies don't follow it
    if (e.type === 'text' && (e.held || (ringcentral && ringcentral.wasHeld && ringcentral.wasHeld(phone, e.text)))) return;
    if (e.type === 'text' && !e.group) await noteLastText([phone], null);   // texted one-on-one: their next reply comes back to their own conversation
    if (e.inboxId || e.group) return;   // a group text shows only in its group
    const w = activity && activity.lookup ? await activity.lookup(phone).catch(() => null) : null;
    const dir = e.type === 'reply' ? 'in' : 'out';
    const where = dir === 'in' ? await replyThread(phone) : null;
    await add(where || personThread(phone, w || {}), { at: e.at, dir, via: 'sms', text: e.text, by: dir === 'in' ? ((w && w.name) || null) : (e.by || 'Dispatch'), from: dir === 'in' ? last10(phone) : null, trip: e.trip || null, status: dir === 'out' ? (ringcentral && ringcentral.wasHeld && ringcentral.wasHeld(phone, e.text) ? 'held' : 'sent') : null,
      ...(e.image && /^https:\/\//.test(String(e.image.url || '')) ? { files: [{ id: `url:${String(e.image.url).slice(-40)}`, url: String(e.image.url), name: String(e.image.name || 'Picture').slice(0, 120), type: 'image/png' }] } : {}) },
      e.extId ? `sms:${e.extId}` : `sms:${dir}:${last10(phone)}:${e.at || ''}:${String(e.text || '').slice(0, 60)}`);
  }
  // a driver-app message on a load: one driver → their conversation; team drivers → the load's group
  async function threadForLoad(trip) {
    const l = (await loadsNow()).find((x) => x.trip === String(trip));
    if (!l || !l.drivers.length) return null;
    if (l.drivers.length === 1) return l.drivers[0].phone ? personThread(l.drivers[0].phone, { name: l.drivers[0].name, role: 'driver' }) : null;
    const all = (await db.get(THREADS, {})) || {};
    const g = Object.values(all).find((t) => t.kind === 'group' && t.trip === l.trip && samePeople(t.members || [], l.drivers));
    if (g) return g;
    // made once from the load's app chat (both drivers already share it); members never change after this
    return { id: `g:${randomBytes(5).toString('hex')}`, kind: 'group', members: l.drivers.map((d) => ({ ...d, role: 'driver' })), name: l.drivers.map((d) => d.name).filter(Boolean).join(' + ') || `Team on trip ${l.trip}`, trip: l.trip, truck: l.truck, createdBy: 'the load\'s app chat', createdAt: iso() };
  }
  async function fromApp(trip, e) {
    if (!enabled || !trip) return;
    const app2 = e.kind === 'app-message' || e.to === 'driver app' || e.from === 'driver app';
    if (!app2) return;
    const dir = e.type === 'reply' ? 'in' : 'out';
    if (dir === 'out' && e.held) return;   // held by training: never reached the driver
    const k = `${trip}|${String(e.text || '').trim()}`;
    if (dir === 'out' && appSending.has(k) && now() - appSending.get(k) < 120000) { appSending.delete(k); return; }
    const t = await threadForLoad(trip);
    if (!t) return;
    const files = (e.docIds || []).map(String).filter((x) => /^\d+$/.test(x)).map((id) => ({ id }));
    await add(t, { at: e.at, dir, via: 'app', text: String(e.text || '').replace(/ \[\d+ photos?\]$/, ''), by: dir === 'in' ? (e.by || 'Driver (app)') : (e.by || 'Dispatch'), trip: String(trip), status: dir === 'out' ? 'sent' : null, ...(files.length ? { files } : {}) },
      e.extId ? `app:${e.extId}` : `app:${dir}:${trip}:${e.at || ''}:${String(e.text || '').slice(0, 60)}`);
  }

  // ---- company drivers agreed to texts when they were hired ----
  // Every company driver (Samsara's drivers and the ones added in Driver profiles) signs a text agreement at hire (confirmed by Nadim
  // Tellez, Nov 5 2026), so each of their cells is recorded as agreed — new drivers too, checked every hour. A driver who replied STOP
  // stays off, and one already on record keeps their own entry. Outside carriers' drivers still need theirs recorded. → how many were added
  const HIRE = { by: 'Nadim Tellez', how: 'signed text agreement at hire (company driver)' };
  async function companyConsent() {
    if (!drivers) return 0;
    const list = await drivers().catch(() => []);
    const cells = [...new Set((list || []).flatMap((d) => [...(d.phones || []).map((x) => x.number), d.phone]).map(last10).filter((x) => x && x.length === 10))];
    if (!cells.length) return 0;
    const optOut = (await db.get('taSmsOptOut', {})) || {};
    const at = new Date(now()).toISOString(); let added = 0;
    await db.update(CONSENT, (cur) => {
      const a = { ...(cur || {}) };
      // confirmSentAt: no "you're subscribed" text to every driver at once — they signed at hire
      for (const k of cells) if (!a[k] && !optOut[k]) { a[k] = { ...HIRE, at, confirmSentAt: 'not sent: signed at hire', name: ((list || []).find((d) => [...(d.phones || []).map((x) => x.number), d.phone].map(last10).includes(k)) || {}).name || null }; added += 1; }
      return a;
    }, {});
    if (added) console.log(`[messages] text agreement on file for ${added} company driver cell${added === 1 ? '' : 's'}`);
    return added;
  }
  if (enabled && drivers && !process.env.NODE_TEST_CONTEXT) {
    setTimeout(() => companyConsent().catch((e) => console.warn('[messages] driver consent:', e.message)), 30000).unref?.();
    setInterval(() => companyConsent().catch((e) => console.warn('[messages] driver consent:', e.message)), 3600000).unref?.();
  }

  // ---- what a conversation can send right now (never pretends) ----
  async function channels(t, loads, live, consent) {
    const out = { app: null, sms: null };
    if (t.kind === 'group') {
      const l = loads.find((x) => x.trip === t.trip);
      out.app = l && samePeople(t.members || [], l.drivers) ? { ok: true, trip: l.trip } : { ok: false, why: t.trip ? `The drivers on trip ${t.trip} changed (or it was delivered): this group can't use that load's app chat.` : 'Group app messages go through a load both drivers are on.' };
      // a group text goes to each person from the company number (replies come back to each one's own conversation)
      const missing = (t.members || []).filter((m) => !consent[m.phone]).map((m) => m.name || `…${String(m.phone).slice(-4)}`);
      out.sms = !live ? { ok: false, why: 'Texting starts when RingCentral approves the company number.' }
        : missing.length ? { ok: false, why: `Record that ${missing.join(' and ')} agreed to texts first (trip card → Text).` }
          : { ok: true, each: true };
      return out;
    }
    const l = loads.find((x) => x.drivers.some((d) => d.phone === t.phone));
    out.app = l ? { ok: true, trip: l.trip } : { ok: false, why: 'App messages reach drivers on a load (not on the board now).' };
    if (!live) out.sms = { ok: false, why: 'Texting starts when RingCentral approves the company number.' };
    else if ((t.role === 'driver' || l) && !consent[t.phone]) out.sms = { ok: false, why: 'Record that the driver agreed to texts first (trip card → Text).' };
    else out.sms = { ok: true };
    return out;
  }

  // everyone to call or text: drivers on loads (with truck / trip), every driver profile, our team, customers & brokers.
  // Built in parallel and kept for a minute (one build at a time), so a search answers right away.
  let dirCache = null;
  async function directoryNow() {
    const [loads, roster, people, profiles] = await Promise.all([
      loadsNow(),
      (drivers ? drivers() : Promise.resolve([])).catch(() => []),
      (staff ? staff() : Promise.resolve([])).catch(() => []),
      db.get(`taProfiles:${SITE}`, {}).catch(() => ({})),
    ]);
    const out = new Map();
    const put = (c) => { if (!c.phone || c.phone.length !== 10) return; const had = out.get(c.phone); out.set(c.phone, had ? { ...c, ...had, trips: [...new Set([...(had.trips || []), ...(c.trips || [])])] } : c); };
    for (const l of loads) for (const d of l.drivers) put({ phone: d.phone, name: d.name, role: 'driver', truck: l.truck, trailer: l.trailer, trips: [l.trip] });
    for (const d of roster || []) for (const ph of [d.phone, ...(d.phones || []).map((x) => (x && x.number) || x)]) put({ phone: last10(ph), name: d.name || null, role: 'driver', truck: d.truck || null, trailer: d.trailer || null, trips: [] });
    for (const p of people || []) put({ phone: last10(p.phone), name: p.name || null, role: 'team', detail: p.department || null });
    for (const p of Object.values(profiles || {})) for (const c of p.contacts || []) put({ phone: last10(c.phone), name: c.name || p.name || null, role: p.type === 'broker' ? 'broker' : 'customer', detail: p.name || null });
    return rankContacts([...out.values()]);
  }
  function directory() {
    if (dirCache && dirCache.list && now() - dirCache.at < 60000) return Promise.resolve(dirCache.list);
    if (dirCache && dirCache.wait) return dirCache.list ? Promise.resolve(dirCache.list) : dirCache.wait;   // a stale list answers while the new one builds
    const wait = directoryNow().then((list) => { dirCache = { at: now(), list }; return list; }, (e) => { dirCache = dirCache && dirCache.list ? { at: dirCache.at, list: dirCache.list } : null; throw e; });
    dirCache = { ...(dirCache || {}), wait };
    return dirCache.list ? Promise.resolve(dirCache.list) : wait;
  }

  // who a number is: the contact list first (already built), else the slower who-is lookup
  async function whoFast(phone) {
    const k = last10(phone);
    const c = dirCache && dirCache.list ? dirCache.list.find((x) => x.phone === k) : null;
    if (c) return { name: c.name, role: c.role };
    return activity && activity.lookup ? activity.lookup(k).catch(() => null) : null;
  }
  // team drivers by truck, for "group text both drivers" from a search. Pure. → [{ truck, trailer, trip, drivers }]
  const teamsFor = (loads, q) => { const w = String(q || '').toLowerCase().trim(); if (w.length < 2) return []; const seen = new Set(); return loads.filter((l) => l.drivers.length >= 2 && l.drivers.every((d) => d.phone) && JSON.stringify([l.truck, l.trailer, l.trip, l.drivers.map((d) => d.name)]).toLowerCase().includes(w)).filter((l) => { const k = l.drivers.map((d) => d.phone).sort().join('|'); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 5); };

  const view = (t, me, reads, pins) => ({ ...t, inbound: undefined, unread: unreadOf(t, (reads[me] || {})[t.id]), pinned: (pins[me] || []).includes(t.id) });

  if (app) {
    app.get('/truckmate/messages/stream', requireAuth, (req, res) => {
      if (!guard(req, res)) return;
      if (streams.size >= 200) { res.status(503).json({ error: 'Too many open consoles.' }); return; }
      res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      if (res.flushHeaders) res.flushHeaders();
      res.write(': live\n\n'); if (res.flush) res.flush();   // compression holds output until flushed
      streams.add(res);
      const ping = setInterval(() => { try { res.write(': ping\n\n'); if (res.flush) res.flush(); } catch { /* closed */ } }, 25000);
      if (ping.unref) ping.unref();
      req.on('close', () => { clearInterval(ping); streams.delete(res); });
    });

    app.get('/truckmate/messages', requireAuth, async (req, res) => {
      if (!guard(req, res)) return;
      const me = userKey(req.user);
      directory().catch(() => {});   // warm the contact list, so the first search is quick
      let [all, reads, pins, live] = await Promise.all([db.get(THREADS, {}), db.get(READ, {}), db.get(PINS, {}), textingLiveNow()]); // eslint-disable-line prefer-const
      // conversations saved with a bad last time (texts logged without one, before Nov 5): the newest real time in their own history
      const bad = Object.values(all || {}).filter((t) => t.last && Number.isNaN(Date.parse(t.last.at))).slice(0, 60);
      if (bad.length) {
        const fix = {};
        for (const t of bad) {
          const log = (await db.get(logKey(t.id), [])) || []; // eslint-disable-line no-await-in-loop
          const at = log.map((m) => Date.parse(m.at)).filter((x) => !Number.isNaN(x)).sort((x, y) => y - x)[0];
          fix[t.id] = at ? new Date(at).toISOString() : (t.createdAt || new Date(0).toISOString());
        }
        all = await db.update(THREADS, (cur) => { const a2 = { ...(cur || {}) }; for (const [id, at] of Object.entries(fix)) if (a2[id] && a2[id].last && Number.isNaN(Date.parse(a2[id].last.at))) a2[id] = { ...a2[id], last: { ...a2[id].last, at } }; return a2; }, {});
      }
      const ts = (t) => Date.parse((t.last || {}).at) || Date.parse(t.createdAt) || 0;   // newest message in or out first; a bad time never jumps the list
      const threads = Object.values(all || {}).filter((t) => !t.deleted).sort((a, b) => ts(b) - ts(a)).slice(0, 400).map((t) => view(t, me, reads || {}, pins || {}));
      res.json({ me: await fullName(req.user), threads, pins: (pins || {})[me] || [], texting: { live, groupSms: live } });
    });

    app.get('/truckmate/messages/thread/:id', requireAuth, async (req, res) => {
      if (!guard(req, res)) return;
      const id = String(req.params.id);
      const all = (await db.get(THREADS, {})) || {};
      const t = all[id] || (/^p:\d{10}$/.test(id) ? personThread(id.slice(2), (await whoFast(id.slice(2))) || {}) : null);
      if (!t) return res.status(404).json({ error: 'No such conversation.' });
      const me = userKey(req.user);
      const [messages, loads, live, consent, pins] = await Promise.all([db.get(logKey(id), []), loadsNow(), textingLiveNow(), db.get(CONSENT, {}), db.get(PINS, {})]);
      // ?peek=1: the inbox loading it in the background — not read until someone opens it
      const reads = req.query && req.query.peek ? await db.get(READ, {}) : await db.update(READ, (cur) => ({ ...(cur || {}), [me]: { ...((cur || {})[me] || {}), [id]: iso() } }), {});
      const ctx = t.kind === 'person' ? loads.find((l) => l.drivers.some((d) => d.phone === t.phone)) : loads.find((l) => l.trip === t.trip);
      res.json({ thread: { ...view(t, me, reads || {}, pins || {}), now: ctx ? { trip: ctx.trip, truck: ctx.truck, trailer: ctx.trailer } : null }, messages: messages || [], can: await channels(t, loads, live, consent || {}) });
    });

    // the ⋮ menu: rename a group, delete a conversation (off everyone's list — the messages stay on record, and a new
    // message brings it back). Who did it is kept on the conversation.
    app.post('/truckmate/messages/thread/:id/rename', requireAuth, async (req, res) => {
      if (!guard(req, res)) return;
      const id = String(req.params.id); const name = String((req.body || {}).name || '').replace(/\s+/g, ' ').trim().slice(0, 60);
      if (!/^g:/.test(id)) return res.status(400).json({ error: 'Only group conversations can be renamed.' });
      if (name.length < 2) return res.status(400).json({ error: 'Write a name for the group.' });
      let found = false;
      await db.update(THREADS, (cur) => { const all = { ...(cur || {}) }; if (all[id]) { found = true; all[id] = { ...all[id], name, renamedBy: nameOf(req.user), renamedAt: iso() }; } return all; }, {});
      return found ? res.json({ ok: true, name }) : res.status(404).json({ error: 'No such conversation.' });
    });
    app.post('/truckmate/messages/thread/:id/delete', requireAuth, async (req, res) => {
      if (!guard(req, res)) return;
      const id = String(req.params.id); let found = false;
      await db.update(THREADS, (cur) => { const all = { ...(cur || {}) }; if (all[id]) { found = true; all[id] = { ...all[id], deleted: { by: nameOf(req.user), at: iso() } }; } return all; }, {});
      await db.update(PINS, (cur) => Object.fromEntries(Object.entries(cur || {}).map(([k, v]) => [k, (v || []).filter((x) => x !== id)])), {});
      return found ? res.json({ ok: true }) : res.status(404).json({ error: 'No such conversation.' });
    });

    // Admins: move messages to the right conversation (or take out duplicates when `to` is empty). Nothing is sent. Nov 20: group
    // texts sent before routing was kept had copies in each driver's own conversation, and replies to them landed there too.
    app.post('/admin/messages/move', requireAuth, async (req, res) => {
      if (!guard(req, res)) return;
      const u = req.user || {}; if (!(u.admin || u.role === 'admin')) return res.status(403).json({ error: 'Admins only.' });
      const b = req.body || {}; const from = String(b.from || ''); const to = b.to ? String(b.to) : null;
      const ids = new Set((Array.isArray(b.ids) ? b.ids : []).map(String));
      const all = (await db.get(THREADS, {})) || {};
      if (!all[from] || (to && !all[to]) || !ids.size || from === to) return res.status(400).json({ error: 'Pick the conversation, the messages and where they go.' });
      let moved = [];
      await db.update(logKey(from), (cur) => { const list = Array.isArray(cur) ? cur : []; moved = list.filter((m) => ids.has(m.id)); return list.filter((m) => !ids.has(m.id)); }, []);
      if (to && moved.length) await db.update(logKey(to), (cur) => [...(Array.isArray(cur) ? cur : []).filter((x) => !ids.has(x.id)), ...moved].sort((a, c) => (Date.parse(a.at) || 0) - (Date.parse(c.at) || 0)).slice(-500), []);
      // each conversation's preview and reply times follow what it now holds
      const fix = async (id) => { const log = (await db.get(logKey(id), [])) || []; const m = log[log.length - 1]; await db.update(THREADS, (cur) => { const a = { ...(cur || {}) }; if (!a[id]) return a; const t = { ...a[id] }; t.last = m ? { at: m.at, text: String(m.text || '').slice(0, 140), dir: m.dir, by: m.by || null, via: m.via } : null; t.inbound = log.filter((x) => x.dir === 'in').map((x) => x.at).slice(-100); a[id] = t; return a; }, {}); };
      await fix(from); if (to) await fix(to);
      res.json({ ok: true, moved: moved.length, from, to, by: nameOf(u) });
    });

    app.post('/truckmate/messages/thread/:id/unread', requireAuth, async (req, res) => {
      if (!guard(req, res)) return;
      const me = userKey(req.user);
      await db.update(READ, (cur) => { const mine = { ...((cur || {})[me] || {}) }; delete mine[String(req.params.id)]; return { ...(cur || {}), [me]: mine }; }, {});
      res.json({ ok: true });
    });

    app.post('/truckmate/messages/send', requireAuth, sentByHand, async (req, res) => {
      if (!guard(req, res)) return;
      const b = req.body || {};
      const text = String(b.text || '').trim().slice(0, 4000);   // a load message with many stops runs long; texts go in parts (smsParts)
      const upload = (Array.isArray(b.files) ? b.files : []).slice(0, 6);
      if (!text && !upload.length) return res.status(400).json({ error: 'Write a message or attach a file.' });
      const clientId = String(b.clientId || '').replace(/[^\w-]/g, '').slice(0, 40);
      if (!clientId) return res.status(400).json({ error: 'Missing clientId.' });
      const all = (await db.get(THREADS, {})) || {};
      const id = b.thread ? String(b.thread) : last10(b.phone).length === 10 ? personId(b.phone) : null;
      if (!id) return res.status(400).json({ error: 'Pick a contact or enter a 10-digit number.' });
      const t = all[id] || (id.startsWith('p:') ? personThread(id.slice(2), (await whoFast(id.slice(2))) || {}) : null);
      if (!t) return res.status(404).json({ error: 'No such conversation.' });
      // a retried send (same clientId) returns what the first one did
      const seen = ((await db.get(SEEN, {})) || {})[`send:${clientId}`];
      if (seen) return res.json({ ok: true, duplicate: true });
      const [loads, live, consent] = await Promise.all([loadsNow(), textingLiveNow(), db.get(CONSENT, {})]);
      const can = await channels(t, loads, live, consent || {});
      const via = b.via === 'sms' ? 'sms' : 'app';
      if (!can[via].ok) return res.status(409).json({ error: can[via].why });
      if (upload.length && !(docs && docs.storeDocs && docs.enabled !== false)) return res.status(503).json({ error: 'File storage isn\'t set up on the server.' });
      const by = await fullName(req.user);
      try {
        let status = 'sent'; let note = null;
        // the attachments are stored first (PDF or pictures, 14 MB each); the message carries their ids
        const stored = upload.length ? await docs.storeDocs({ site: SITE, kind: 'message', trip: null, files: upload.map((f) => ({ filename: String(f.filename || '').slice(0, 200), mediaType: String(f.mediaType || ''), dataBase64: String(f.dataBase64 || '') })), by }) : [];
        const files = stored.map((d, i) => ({ id: String(d.id), name: String((upload[d.fileIndex != null ? d.fileIndex : i] || {}).filename || '').slice(0, 120) || null, type: String((upload[d.fileIndex != null ? d.fileIndex : i] || {}).mediaType || '') || null }));
        // a picture by text goes as the picture itself (MMS, Dec 2 — the company line sends them): JPEG / PNG / GIF up to 1.4 MB in all.
        // A PDF, another kind of file or anything past that size still goes as a link that opens it — no login, 30 days.
        const bytesOf = (f) => { const u = upload[files.indexOf(f)] || {}; return Buffer.from(String(u.dataBase64 || ''), 'base64'); };
        let room = 1.4 * 1024 * 1024;
        const pics = via === 'sms' ? files.filter((f) => { if (!/^image\/(jpe?g|png|gif)$/i.test(f.type || '')) return false; const n = bytesOf(f).length; if (!n || n > room) return false; room -= n; return true; }) : [];
        const attachments = pics.map((f) => ({ name: f.name || 'picture.jpg', contentType: f.type, bytes: bytesOf(f) }));
        const linkText = (list) => (via === 'sms' && list.length ? [text, ...list.map((f) => `${/^image\//.test(f.type || '') ? '📷 Picture' : '📄 File'}: ${fileLink(f.id)}`)].filter(Boolean).join('\n') : text);
        const smsText = linkText(files.filter((f) => !pics.includes(f)));
        // one person's text: the pictures ride on the first part; if the picture message fails, the same text goes with links instead
        const textTo = async (to) => {
          const parts = smsParts(smsText || '📷'); let r = null;
          if (attachments.length) {
            try { r = await ringcentral.sendSms('__shared', { to, text: parts[0], by, attachments }); for (const part of parts.slice(1)) r = await ringcentral.sendSms('__shared', { to, text: part, by }); return r; } // eslint-disable-line no-await-in-loop
            catch (e) { if (e && e.optedOut) throw e; console.warn('[messages] picture text:', e.message); for (const part of smsParts(linkText(files))) r = await ringcentral.sendSms('__shared', { to, text: part, by }); return r; } // eslint-disable-line no-await-in-loop
          }
          for (const part of parts) r = await ringcentral.sendSms('__shared', { to, text: part, by }); // eslint-disable-line no-await-in-loop
          return r;
        };
        if (via === 'app') {
          const k = `${can.app.trip}|${text || `📎 ${files.length === 1 ? 'A file' : `${files.length} files`} from dispatch`}`; appSending.set(k, now());
          // the load's drivers' cells, so training mode can let approved drivers' messages through
          const phones = ((loads.find((x) => x.trip === can.app.trip) || {}).drivers || []).map((d) => d.phone).filter(Boolean);
          let r = await driverLinks.messageDriver(SITE, can.app.trip, text, by, { docIds: files.map((f) => f.id), phones });
          // the load has no driver-app chat yet: open it (nothing is sent to set it up — it's what the driver app does too) and send again
          if (r && /no active driver link/.test(String(r.skipped || '')) && driverLinks.ensureDocsLink) {
            await driverLinks.ensureDocsLink(SITE, can.app.trip, by);
            r = await driverLinks.messageDriver(SITE, can.app.trip, text, by, { docIds: files.map((f) => f.id), phones });
          }
          if (r && r.skipped) { appSending.delete(k); return res.status(409).json({ error: `Not sent: ${r.skipped}.` }); }
          status = /held/.test(String((r && r.via) || '')) ? 'held' : 'sent';
          note = (r && r.via) || null;
        } else if (t.kind === 'group') {
          // the same text to each person, shown only here (not in each one's own conversation); their replies come back here
          const l = loads.find((x) => x.trip === t.trip);
          const res2 = [];
          for (const mbr of t.members || []) {
            try { const r = await textTo(mbr.phone); res2.push(r && r.id === 'training' ? 'held' : 'sent'); if (comms && comms.log) await comms.log(SITE, l ? l.trip : null, { type: 'text', kind: 'custom', to: mbr.phone, text, by, group: t.id }).catch(() => {}); } // eslint-disable-line no-await-in-loop
            catch (e) { res2.push(`failed for ${mbr.name || mbr.phone}: ${e.message}`); }
          }
          await noteLastText((t.members || []).filter((mbr, i) => !/^failed/.test(res2[i] || '')).map((mbr) => mbr.phone), t.id);
          const bad = res2.filter((x) => /^failed/.test(x));
          if (bad.length === res2.length) throw new Error(bad.join(' · '));
          status = res2.every((x) => x === 'held') ? 'held' : 'sent';
          note = `texted each person (${res2.length - bad.length} of ${res2.length})${bad.length ? ` · ${bad.join(' · ')}` : ''}`;
        } else {
          const r = await textTo(t.phone);
          status = r && r.id === 'training' ? 'held' : 'sent';
          note = r && r.status ? String(r.status) : null;
          if (comms && comms.log) { const l = loads.find((x) => x.drivers.some((d) => d.phone === t.phone)); await comms.log(SITE, l ? l.trip : null, { type: 'text', kind: 'custom', to: t.phone, text, by, inboxId: clientId }).catch(() => {}); }
        }
        const m = await add(t, { dir: 'out', via, text, by, status, note, trip: (can[via] && can[via].trip) || t.trip || null, ...(files.length ? { files } : {}) }, `send:${clientId}`);
        res.json({ ok: true, message: m });
      } catch (e) {
        // a failed send is shown as failed (not retried silently); sending again uses a new clientId
        await add(t, { dir: 'out', via, text, by, status: 'failed', note: String(e.message || 'failed').slice(0, 200) }, `send:${clientId}`);
        res.status(502).json({ error: e.message || 'Could not send.' });
      }
    });

    app.post('/truckmate/messages/groups', requireAuth, async (req, res) => {
      if (!guard(req, res)) return;
      const b = req.body || {};
      const members = (Array.isArray(b.members) ? b.members : []).map((m) => ({ name: String(m.name || '').slice(0, 80) || null, phone: last10(m.phone), role: m.role === 'driver' ? 'driver' : (m.role || null) })).filter((m) => m.phone.length === 10);
      const uniq = [...new Map(members.map((m) => [m.phone, m])).values()];
      if (uniq.length < 2) return res.status(400).json({ error: 'A group needs at least two people with phone numbers.' });
      if (uniq.length > 9) return res.status(400).json({ error: 'Groups are up to 9 people.' });
      // the truck / trip only when it's verified: those exact people are the drivers on that load now
      const loads = await loadsNow();
      const l = b.trip ? loads.find((x) => x.trip === String(b.trip)) : loads.find((x) => samePeople(x.drivers, uniq));
      const verified = l && samePeople(l.drivers, uniq) ? l : null;
      const all = (await db.get(THREADS, {})) || {};
      const same = Object.values(all).find((t) => t.kind === 'group' && samePeople(t.members || [], uniq) && (t.trip || null) === (verified ? verified.trip : null));
      if (same) return res.json({ ok: true, thread: same, existing: true });
      const t = { id: `g:${randomBytes(5).toString('hex')}`, kind: 'group', members: uniq, name: String(b.name || '').trim().slice(0, 60) || uniq.map((m) => m.name || `…${m.phone.slice(-4)}`).join(' + '), trip: verified ? verified.trip : null, truck: verified ? verified.truck : null, createdBy: nameOf(req.user), createdAt: iso() };
      await db.update(THREADS, (cur) => ({ ...(cur || {}), [t.id]: t }), {});
      res.json({ ok: true, thread: t });
    });

    // ---- mass text: the same text to many drivers, each on their own (masstext.js) ----
    const massJobs = new Map();   // id → progress (kept in memory; every text is also in each driver's conversation)
    async function massList(b) {
      const audience = ['all', 'active', 'area'].includes(b.audience) ? b.audience : null;
      if (!audience) throw Object.assign(new Error('Pick who gets it: all drivers, drivers on a load, or an area on the map.'), { status: 400 });
      const units = (Array.isArray(b.units) ? b.units : []).slice(0, 500).map((u) => ({ unit: String((u && u.unit) || '').slice(0, 20) || null, driver: String((u && u.driver) || '').slice(0, 80) || null }));
      if (audience === 'area' && !units.length) throw Object.assign(new Error('No trucks inside that area.'), { status: 400 });
      const [loads, roster, consent, optOut, live] = await Promise.all([loadsNow(), (drivers ? drivers() : Promise.resolve([])).catch(() => []), db.get(CONSENT, {}), db.get('taSmsOptOut', {}), textingLiveNow()]);
      return { audience, live, ...massRecipients({ audience, units, loads, roster: roster || [], consent: consent || {}, optOut: optOut || {} }) };
    }
    app.post('/truckmate/messages/mass/preview', requireAuth, async (req, res) => {
      if (!guard(req, res)) return;
      try { res.json(await massList(req.body || {})); } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
    });
    app.post('/truckmate/messages/mass', requireAuth, sentByHand, async (req, res) => {
      if (!guard(req, res)) return;
      const b = req.body || {};
      const text = String(b.text || '').trim().slice(0, 1000);
      if (!text) return res.status(400).json({ error: 'Write the message first.' });
      const bad = profanity(text);
      if (bad.length) return res.status(400).json({ error: `Please reword it — no profanity in texts to drivers (${bad.join(', ')}).` });
      const clientId = String(b.clientId || '').replace(/[^\w-]/g, '').slice(0, 40);
      if (!clientId) return res.status(400).json({ error: 'Missing clientId.' });
      if (massJobs.has(clientId)) return res.json({ ok: true, job: massJobs.get(clientId), duplicate: true });
      let list;
      try { list = await massList(b); } catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
      if (!list.live) return res.status(409).json({ error: 'Texting starts when RingCentral approves the company number.' });
      if (!list.recipients.length) return res.status(409).json({ error: 'Nobody to text — no driver there has a cell with a text agreement on file.' });
      const by = await fullName(req.user);
      const job = { id: clientId, at: iso(), by, audience: list.audience, text, total: list.recipients.length, sent: 0, held: 0, failed: [], done: false, skipped: list.skipped.length };
      massJobs.set(clientId, job);
      if (massJobs.size > 50) massJobs.delete(massJobs.keys().next().value);
      res.json({ ok: true, job });
      // one at a time (the company line's send rate); each text lands in that driver's own conversation
      (async () => {
        for (const r of list.recipients) {
          const t = personThread(r.phone, { name: r.name, role: 'driver' });
          try {
            const sent = await ringcentral.sendSms('__shared', { to: r.phone, text, by }); // eslint-disable-line no-await-in-loop
            const status = sent && sent.id === 'training' ? 'held' : 'sent';
            job[status] += 1;
            await add(t, { dir: 'out', via: 'sms', text, by, status, note: `mass text (${job.total})`, trip: r.trip }, `send:${clientId}:${r.phone}`); // eslint-disable-line no-await-in-loop
            if (comms && comms.log) await comms.log(SITE, r.trip, { type: 'text', kind: 'mass', to: r.phone, text, by, inboxId: `${clientId}:${r.phone}` }).catch(() => {}); // eslint-disable-line no-await-in-loop
          } catch (e) {
            job.failed.push({ name: r.name, truck: r.truck, why: String(e.message || 'failed').slice(0, 120) });
            await add(t, { dir: 'out', via: 'sms', text, by, status: 'failed', note: String(e.message || 'failed').slice(0, 200) }, `send:${clientId}:${r.phone}`).catch(() => {}); // eslint-disable-line no-await-in-loop
          }
        }
        job.done = true; job.doneAt = iso();
        await db.update(`taMassTexts:${SITE}`, (cur) => [{ ...job, failed: job.failed.length }, ...(Array.isArray(cur) ? cur : [])].slice(0, 200), []).catch(() => {});
      })().catch((e) => { job.done = true; job.error = e.message; });
    });
    app.get('/truckmate/messages/mass/:id', requireAuth, (req, res) => {
      if (!guard(req, res)) return;
      const job = massJobs.get(String(req.params.id));
      if (!job) return res.status(404).json({ error: 'That mass text is not running here (the server restarted?). Each text is in the driver\'s own conversation.' });
      res.json({ job });
    });

    app.put('/truckmate/messages/pins', requireAuth, async (req, res) => {
      if (!guard(req, res)) return;
      const pins = [...new Set((Array.isArray((req.body || {}).pins) ? req.body.pins : []).map(String).filter((p) => /^(p:\d{10}|g:[a-f0-9]{10})$/.test(p)))].slice(0, 12);
      await db.update(PINS, (cur) => ({ ...(cur || {}), [userKey(req.user)]: pins }), {});
      res.json({ ok: true, pins });
    });

    app.get('/truckmate/messages/contacts', requireAuth, async (req, res) => {
      if (!guard(req, res)) return;
      const q = String(req.query.q || '').toLowerCase().trim(); const qd = q.replace(/\D/g, '');
      const all = await directory();
      const list = all.filter((c) => contactMatches(c, q));
      res.json({ contacts: list.slice(0, 600), teams: teamsFor(await loadsNow(), q), newNumber: qd.length === 10 && !all.some((c) => c.phone === qd) ? qd : null });
    });
  }

  console.log(`[messages] shared inbox ${enabled ? 'ready' : 'OFF — needs DATABASE_URL'}`);
  return { fromSms, fromApp, add, companyConsent };
}
