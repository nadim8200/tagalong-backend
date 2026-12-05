import { AsyncLocalStorage } from 'node:async_hooks';
// ---------------------------------------------------------------
// RingCentral — SMS from the company's own business number, plus call logging.
//
// WHY RINGCENTRAL RATHER THAN A GENERIC SMS PROVIDER
// A delivery text arriving from the number a receiver already has saved as
// "Florida Beauty" gets read. The same text from an unknown number looks like
// spam and gets ignored — which defeats the entire point of a call-ahead.
// If the company already pays for RingCentral, this also costs nothing extra.
//
// WHAT THIS DOES
//   1. Sends SMS through the company's existing RingCentral numbers.
//   2. Reads the call log, so "did anyone actually call this customer?" is
//      answered from records instead of someone's memory. That question is the
//      one that matters when a delivery goes wrong and nobody can say whether
//      the receiver was warned.
//
// WHAT IT DELIBERATELY DOESN'T DO
// Automated voice calls. RingCentral's RingOut connects two HUMANS — it rings
// your phone first, then bridges you to the customer. There's no way to play a
// message to an unattended call, so using it for automated call-ahead would
// mean a dispatcher's phone ringing every time. Unattended voice needs RingCX
// or Twilio; see notify.js.
//
// AUTH
// JWT flow (server-to-server): a JWT credential from the RingCentral console is
// exchanged for a short-lived access token. No user interaction, no refresh
// dance, and the credential stays server-side.
// ---------------------------------------------------------------

const RC_DEFAULT_SERVER = 'https://platform.ringcentral.com';

// training mode: texts are held (a copy is emailed instead)
let smsGuard = null;
export const setSmsGuard = (fn) => { smsGuard = fn; };

// Who is sending: every signed-in request runs inside sender.run({ user }) (index.js), so a text a
// dispatcher triggers is signed with their name; a text with no person behind it is signed by Jarvis.
export const sender = new AsyncLocalStorage();
export const JARVIS_SIGNATURE = 'Jarvis (AI)';
// "<text> — Ronen Koubi, Florida Beauty Dispatch", placed before a closing "Reply STOP to opt out." Pure.
export function signText(text, by) {
  const who = String(by || JARVIS_SIGNATURE).trim();
  // a text that already ends with Jarvis's own sign-off ("— Jarvis", "Jarvis · Florida Beauty Dispatch") gets the standard one
  // in its place, never both (Nov 20: "Jarvis · Florida Beauty Dispatch — Jarvis (AI), Florida Beauty Dispatch")
  const t = String(text || '').trim().replace(/\s*(?:[—-]\s*Jarvis|\n?Jarvis\s*·\s*Florida Beauty (?:Flora )?Dispatch)\s*$/i, '').trim();
  if (!t || t.includes(`— ${who}`)) return t;
  const sig = `— ${who}, Florida Beauty Dispatch`;
  const m = t.match(/^([\s\S]*?)\s*(Reply STOP to opt out\.?)\s*$/i);
  if (!m && t.includes('\n')) return `${t}\n${who}, Florida Beauty Dispatch`;   // a multi-line text (temp alerts): the sign-off on its own last line
  return m ? `${m[1]} ${sig}. ${m[2]}` : `${t} ${sig}`;
}

// the pictures in an inbound text (MMS). Pure.
export const mmsImages = (m) => ((m && m.attachments) || []).filter((a) => a && a.type === 'MmsAttachment' && a.uri && /^image\//i.test(a.contentType || '')).slice(0, 6).map((a) => ({ uri: a.uri, contentType: a.contentType, name: a.fileName || `text-photo-${a.id || 1}.jpg` }));

// Which of the RingCentral user's numbers is the texting number: the preferred one when it can send texts (SmsSender), else the only
// one that can. None, or several and none preferred → null (someone picks in the console). Pure.
export function pickTextNumber(records = [], prefer = null) {
  const d10 = (x) => String(x || '').replace(/\D/g, '').slice(-10);
  const can = records.filter((n) => n && n.phoneNumber && (n.features || []).includes('SmsSender'));
  const want = prefer && can.find((n) => d10(n.phoneNumber) === d10(prefer));
  if (want) return want.phoneNumber;
  return can.length === 1 ? can[0].phoneNumber : null;
}

// The company line for modules started without it (the DVIR reminders, yarddvr.js): set once initRingCentral runs. Training
// mode still applies inside sendSms (Jarvis's own texts go only to the allowed cell).
let sharedLine = null;
export const sharedSms = (opts) => (sharedLine ? sharedLine('__shared', opts) : Promise.reject(new Error('Texting is not set up yet.')));
// The outbound texts in a message-store page that went to one cell (10 digits), newest first. Pure.
export function sentTo(records = [], phone) {
  const ten = (x) => String(x || '').replace(/\D/g, '').slice(-10);
  return records.filter((m) => (m.to || []).some((t) => ten(t.phoneNumber) === phone))
    .map((m) => ({ id: String(m.id), at: m.creationTime, text: m.subject || '', status: m.messageStatus || null, picture: mmsImages(m).length > 0 }))
    .sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
}
// Midnight today in Miami, as a Date. Pure.
export function miamiMidnight(d = new Date()) {
  const ymd = d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const off = new Date(`${ymd}T12:00:00Z`).toLocaleString('en-US', { timeZone: 'America/New_York', timeZoneName: 'shortOffset' }).match(/GMT([+-]\d+)/);
  const h = off ? -Number(off[1]) : 5;
  return new Date(`${ymd}T${String(h).padStart(2, '0')}:00:00Z`);
}

export function initRingCentral(app, { requireAuth, db, pool, env = process.env }) {
  const cfgKey = 'taRingCentral';

  // Access tokens last ~1 hour. Cache per company and refresh a minute early
  // rather than re-authenticating on every message.
  const tokenCache = new Map(); // owner → { token, expires }

  async function configFor(owner) {
    if (!db || !db.enabled) return null;
    const all = await db.get(cfgKey, {});
    // a dispatcher's own setup, else the company-wide one (any dispatcher can text)
    return all[owner] || all.__shared || null;
  }

  async function accessToken(owner) {
    const cached = tokenCache.get(owner);
    if (cached && cached.expires > Date.now() + 60000) return cached.token;

    const cfg = await configFor(owner);
    if (!cfg || !cfg.clientId || !cfg.clientSecret || !cfg.jwt) {
      throw new Error('RingCentral not configured for this account.');
    }
    const server = cfg.server || RC_DEFAULT_SERVER;
    const basic = Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64');
    const r = await fetch(`${server}/restapi/oauth/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: cfg.jwt,
      }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      throw new Error(`RingCentral auth failed (${r.status}): ${j.error_description || j.error || 'unknown'}`);
    }
    const token = j.access_token;
    tokenCache.set(owner, { token, expires: Date.now() + (j.expires_in || 3600) * 1000 });
    return token;
  }

  async function rcFetch(owner, path, init = {}) {
    const cfg = await configFor(owner);
    const server = (cfg && cfg.server) || RC_DEFAULT_SERVER;
    const token = await accessToken(owner);
    const r = await fetch(`${server}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(typeof FormData !== 'undefined' && init.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),   // a picture message sets its own multipart type
        ...(init.headers || {}),
      },
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = (body.message || body.error_description || `HTTP ${r.status}`);
      throw new Error(`RingCentral ${r.status}: ${msg}`);
    }
    return body;
  }

  // ---- configuration ----
  app.put('/ringcentral/config', requireAuth, async (req, res) => {
    if (!db || !db.enabled) return res.status(503).json({ error: 'Needs DATABASE_URL.' });
    const { clientId, clientSecret, jwt, fromNumber, server } = req.body || {};
    if (!clientId || !clientSecret || !jwt) {
      return res.status(400).json({ error: 'clientId, clientSecret and jwt are all required.' });
    }
    const owner = String(req.user.company || req.user.id);
    try {
      // Save first so accessToken() can read it, then prove it works. If the
      // credentials are bad we roll back rather than leaving a broken config
      // that fails silently at 3am.
      const prev = (await db.get(cfgKey, {}))[owner] || null;
      await db.update(cfgKey, (cur) => ({
        ...cur,
        [owner]: {
          clientId, clientSecret, jwt,
          fromNumber: fromNumber || null,
          server: server || RC_DEFAULT_SERVER,
          savedAt: new Date().toISOString(),
        },
      }), {});
      tokenCache.delete(owner);

      try {
        const me = await rcFetch(owner, '/restapi/v1.0/account/~/extension/~');
        // it works — make it the company-wide setup so every dispatcher can text
        await db.update(cfgKey, (cur) => ({ ...cur, __shared: cur[owner] }), {});
        return res.json({
          ok: true,
          extension: me.extensionNumber || null,
          name: me.name || null,
          company: (me.contact && me.contact.company) || null,
        });
      } catch (e) {
        await db.update(cfgKey, (cur) => ({ ...cur, [owner]: prev }), {});
        tokenCache.delete(owner);
        return res.status(400).json({ error: e.message });
      }
    } catch (e) { res.status(502).json({ error: e.message }); }
  });

  // Pick the number texts come from (after connecting, from /ringcentral/numbers).
  app.put('/ringcentral/from-number', requireAuth, async (req, res) => {
    if (!db || !db.enabled) return res.status(503).json({ error: 'Needs DATABASE_URL.' });
    const fromNumber = String((req.body && req.body.fromNumber) || '').trim();
    if (!/^\+?\d{10,15}$/.test(fromNumber.replace(/[\s()-]/g, ''))) return res.status(400).json({ error: 'Pick a phone number.' });
    const owner = String(req.user.company || req.user.id);
    try {
      let ok = false;
      await db.update(cfgKey, (cur) => {
        const all = { ...(cur || {}) };
        for (const k of [owner, '__shared']) if (all[k]) { all[k] = { ...all[k], fromNumber }; ok = true; }
        return all;
      }, {});
      if (!ok) return res.status(404).json({ error: 'Connect RingCentral first.' });
      res.json({ ok: true, fromNumber });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.get('/ringcentral/config', requireAuth, async (req, res) => {
    if (!db || !db.enabled) return res.json({ connected: false });
    const cfg = await configFor(String(req.user.company || req.user.id));
    // Never return the secret or the JWT.
    res.json({
      connected: !!(cfg && cfg.clientId),
      fromNumber: cfg ? cfg.fromNumber : null,
      server: cfg ? cfg.server : null,
      savedAt: cfg ? cfg.savedAt : null,
    });
  });

  // Which numbers can this account send SMS from?
  app.get('/ringcentral/numbers', requireAuth, async (req, res) => {
    try {
      const owner = String(req.user.company || req.user.id);
      const j = await rcFetch(owner, '/restapi/v1.0/account/~/extension/~/phone-number?perPage=100');
      const numbers = (j.records || []).map((n) => ({
        phoneNumber: n.phoneNumber,
        type: n.type,
        // Only numbers with the SmsSender feature can originate texts — worth
        // surfacing so nobody picks a fax line and wonders why nothing sends.
        smsCapable: (n.features || []).includes('SmsSender'),
        callerIdCapable: (n.features || []).includes('CallerId'),
        label: n.label || null,
      }));
      res.json({ numbers, smsCapable: numbers.filter((n) => n.smsCapable) });
    } catch (e) { res.status(502).json({ error: e.message }); }
  });

  // The company texting number picks itself: once RingCentral lets a number send texts (business-texting registration done), it's
  // saved as the from-number, so nobody has to choose it in "Calls, texts & email". RC_TEXT_NUMBER (default (786) 723-3912, the
  // number on the approved campaign) wins when it can text; otherwise the only number that can. Checked at most every 5 minutes
  // while none is set. → the from-number or null
  let autoAt = 0;
  async function autoFrom() {
    if (!db || !db.enabled) return null;
    const all = await db.get(cfgKey, {});
    const cfg = all.__shared;
    if (!cfg) return null;
    if (cfg.fromNumber) return cfg.fromNumber;
    if (Date.now() - autoAt < 5 * 60000) return null;
    autoAt = Date.now();
    try {
      const j = await rcFetch('__shared', '/restapi/v1.0/account/~/extension/~/phone-number?perPage=100');
      const pick = pickTextNumber(j.records || [], process.env.RC_TEXT_NUMBER || '+17867233912');
      if (!pick) return null;
      await db.update(cfgKey, (cur) => { const a = { ...(cur || {}) }; if (a.__shared && !a.__shared.fromNumber) a.__shared = { ...a.__shared, fromNumber: pick, fromAuto: new Date().toISOString() }; return a; }, {});
      console.log(`[ringcentral] texting number set automatically: ${pick}`);
      return pick;
    } catch (e) { console.warn('[ringcentral] auto texting number:', e.message); return null; }
  }

  // The company's main RingCentral number (it rings the dispatchers) — asked once a day. → '+1…' or null
  let main = { at: 0, number: null };
  async function mainNumber() {
    if (main.number && Date.now() - main.at < 24 * 3600000) return main.number;
    try {
      const j = await rcFetch('__shared', '/restapi/v1.0/account/~');
      main = { at: Date.now(), number: (j && j.mainNumber) || null };
    } catch (e) { console.warn('[ringcentral] main number:', e.message); }
    return main.number;
  }

  // ---- send SMS ----
  // the signer's full name (Employees list) — set by index.js once the directory is up
  let nameFor = async (u) => (u && (u.name || u.email)) || null;
  async function signerName() {
    const st = sender.getStore();
    if (!st || !st.user) return JARVIS_SIGNATURE;
    try { return (await nameFor(st.user)) || JARVIS_SIGNATURE; } catch { return JARVIS_SIGNATURE; }
  }
  // sign: false only for the carrier-registered compliance texts (opt-in / HELP), which must stay word for word
  // texts training mode held (number + words, 10 minutes): the inbox shows them as held, not sent
  const held = new Map();
  const heldKey = (to, text) => `${String(to || '').replace(/\D+/g, '').slice(-10)}|${String(text || '').trim().slice(0, 80)}`;
  const wasHeld = (to, text) => { const at = held.get(heldKey(to, text)); return !!at && Date.now() - at < 10 * 60000; };
  // attachments (Dec 2): [{ name, contentType, bytes }] → sent as a picture message (MMS) with the text; up to 1.5 MB in all
  async function sendSms(owner, { to, text: raw, from, allowOptedOut = false, sign = true, by = null, attachments = null }) {
    const text = sign ? signText(raw, by || await signerName()) : raw;
    // Anyone who replied STOP gets nothing from any part of the app until START.
    if (!allowOptedOut && db && db.enabled) {
      const k = String(to || '').replace(/\D+/g, '').slice(-10);
      const out = await db.get('taSmsOptOut', {});
      if (out[k]) { const e = new Error(`This number replied STOP on ${String(out[k].at).slice(0, 10)} — no texts until they reply START.`); e.optedOut = true; throw e; }
    }
    if (smsGuard) {
      const h = await smsGuard({ to, text });
      if (h) {
        for (const [k] of held) if (Date.now() - held.get(k) > 10 * 60000) held.delete(k);
        held.set(heldKey(to, raw), Date.now()); held.set(heldKey(to, text), Date.now());
        return { id: 'training', messageStatus: 'Held (training mode)', ...h };
      }
    }
    // a company's own setup without a texting number sends as the company line (the shared setup and its number, (786) 723-3912)
    const own = await configFor(owner);
    const via = !from && !(own && own.fromNumber) && owner !== '__shared' ? '__shared' : owner;
    const cfg = via === owner ? own : await configFor('__shared');
    const fromNumber = from || (cfg && cfg.fromNumber) || (via === '__shared' ? await autoFrom().catch(() => null) : null);
    if (!fromNumber) throw new Error('No RingCentral from-number configured.');
    const pics = (Array.isArray(attachments) ? attachments : []).filter((a) => a && a.bytes && a.bytes.length).slice(0, 4);
    if (pics.length) {
      const fd = new FormData();
      fd.append('request', new Blob([JSON.stringify({ from: { phoneNumber: fromNumber }, to: [{ phoneNumber: to }], text })], { type: 'application/json' }));
      for (const a of pics) fd.append('attachment', new Blob([a.bytes], { type: a.contentType || 'image/png' }), a.name || 'picture.png');
      const mms = await rcFetch(via, '/restapi/v1.0/account/~/extension/~/mms', { method: 'POST', body: fd });
      return { ok: true, id: mms.id, status: mms.messageStatus, from: fromNumber, to, mms: true };
    }
    const out = await rcFetch(via, '/restapi/v1.0/account/~/extension/~/sms', {
      method: 'POST',
      body: JSON.stringify({
        from: { phoneNumber: fromNumber },
        to: [{ phoneNumber: to }],
        text,
      }),
    });
    return { ok: true, id: out.id, status: out.messageStatus, from: fromNumber, to };
  }

  app.post('/ringcentral/sms', requireAuth, async (req, res) => {
    const { to, text, from } = req.body || {};
    if (!to || !text) return res.status(400).json({ error: 'to and text are required.' });
    try {
      const owner = String(req.user.company || req.user.id);
      res.json(await sendSms(owner, { to, text, from }));
    } catch (e) { res.status(502).json({ error: e.message }); }
  });

  // ---- call log ----
  //
  // The point of pulling this: a dispatcher rings a receiver about a late
  // delivery, and three days later nobody can prove the call happened. The log
  // has it. Matching by phone number lets us answer "was this customer told?"
  // without anyone writing a note.
  app.get('/ringcentral/calls', requireAuth, async (req, res) => {
    try {
      const owner = String(req.user.company || req.user.id);
      const hours = Math.min(Number(req.query.hours) || 24, 24 * 30);
      const dateFrom = new Date(Date.now() - hours * 3600000).toISOString();
      // Account-level log = every extension, which is what a dispatch desk
      // needs; a per-user log would only show one person's calls.
      const j = await rcFetch(owner,
        `/restapi/v1.0/account/~/call-log?dateFrom=${encodeURIComponent(dateFrom)}&perPage=250&view=Simple`);

      const calls = (j.records || []).map((c) => ({
        id: c.id,
        at: c.startTime,
        direction: c.direction,               // Inbound | Outbound
        durationSec: c.duration || 0,
        result: c.result,                     // Call connected | Missed | Voicemail | …
        answered: /connected|accepted/i.test(c.result || ''),
        fromNumber: (c.from && c.from.phoneNumber) || null,
        fromName: (c.from && c.from.name) || null,
        toNumber: (c.to && c.to.phoneNumber) || null,
        toName: (c.to && c.to.name) || null,
        extension: (c.from && c.from.extensionNumber) || (c.to && c.to.extensionNumber) || null,
        recordingId: (c.recording && c.recording.id) || null,
      }));

      res.json({
        calls,
        counts: {
          total: calls.length,
          outbound: calls.filter((c) => c.direction === 'Outbound').length,
          inbound: calls.filter((c) => c.direction === 'Inbound').length,
          missed: calls.filter((c) => !c.answered && c.direction === 'Inbound').length,
          connected: calls.filter((c) => c.answered).length,
        },
      });
    } catch (e) { res.status(502).json({ error: e.message }); }
  });

  // "Did anyone call this number recently?" — the question the call-ahead check
  // needs answering before it nags a dispatcher about a stop.
  async function wasCalled(owner, phone, sinceMs) {
    if (!phone) return null;
    const digits = String(phone).replace(/\D/g, '').slice(-10);
    if (digits.length < 10) return null;
    try {
      const dateFrom = new Date(sinceMs).toISOString();
      const j = await rcFetch(owner,
        `/restapi/v1.0/account/~/call-log?dateFrom=${encodeURIComponent(dateFrom)}&perPage=250&view=Simple&direction=Outbound`);
      const hit = (j.records || []).find((c) => {
        const to = ((c.to && c.to.phoneNumber) || '').replace(/\D/g, '').slice(-10);
        return to === digits;
      });
      if (!hit) return { called: false };
      return {
        called: true,
        at: hit.startTime,
        durationSec: hit.duration || 0,
        answered: /connected|accepted/i.test(hit.result || ''),
        result: hit.result,
      };
    } catch { return null; }
  }

  // every desk call with one number (in or out), last `days` days — for an employee's Recents
  async function callLogWith(owner, phone, days = 30) {
    const digits = String(phone || '').replace(/\D/g, '').slice(-10);
    if (digits.length < 10) return [];
    const dateFrom = new Date(Date.now() - days * 86400000).toISOString();
    const j = await rcFetch(owner, `/restapi/v1.0/account/~/call-log?dateFrom=${encodeURIComponent(dateFrom)}&phoneNumber=${encodeURIComponent(`+1${digits}`)}&perPage=100&view=Simple`);
    return (j.records || []).map((c) => ({
      id: c.id, at: c.startTime, direction: c.direction, durationSec: c.duration || 0, result: c.result || null,
      answered: /connected|accepted/i.test(c.result || ''),
      fromNumber: (c.from && c.from.phoneNumber) || null, toNumber: (c.to && c.to.phoneNumber) || null,
      ourName: c.direction === 'Inbound' ? ((c.to && c.to.name) || null) : ((c.from && c.from.name) || null),
      extension: (c.from && c.from.extensionNumber) || (c.to && c.to.extensionNumber) || null,
    }));
  }

  app.get('/ringcentral/was-called', requireAuth, async (req, res) => {
    const { phone, hours } = req.query;
    if (!phone) return res.status(400).json({ error: 'phone required.' });
    try {
      const owner = String(req.user.company || req.user.id);
      const since = Date.now() - (Number(hours) || 12) * 3600000;
      const out = await wasCalled(owner, phone, since);
      res.json(out || { called: null, note: 'Call log unavailable.' });
    } catch (e) { res.status(502).json({ error: e.message }); }
  });

  console.log('[ringcentral] ready — /ringcentral/config, /sms, /calls, /was-called, /numbers');
  // ---- click-to-call (RingOut) ----
  // RingCentral rings the DISPATCHER's phone first; when they answer it dials
  // the driver from the company number. Each dispatcher saves which phone rings.
  const myPhoneKey = 'taRcMyPhone';
  const userKey = (req) => String(req.user.id || req.user.email || req.user.name || 'me');
  const e164 = (p) => { const d = String(p || '').replace(/\D+/g, ''); return d.length === 10 ? `+1${d}` : d.length === 11 && d.startsWith('1') ? `+${d}` : d.length > 6 ? `+${d}` : null; };
  async function ringOut(owner, { from, to, callerId }) {
    const body = { from: { phoneNumber: from }, to: { phoneNumber: to }, playPrompt: false };
    if (callerId) body.callerId = { phoneNumber: callerId };
    const out = await rcFetch(owner, '/restapi/v1.0/account/~/extension/~/ring-out', { method: 'POST', body: JSON.stringify(body) });
    return { id: out.id, status: out.status && out.status.callStatus };
  }
  app.get('/ringcentral/my-phone', requireAuth, async (req, res) => {
    if (!db || !db.enabled) return res.json({ phone: null });
    res.json({ phone: ((await db.get(myPhoneKey, {}))[userKey(req)] || null) });
  });
  app.put('/ringcentral/my-phone', requireAuth, async (req, res) => {
    if (!db || !db.enabled) return res.status(503).json({ error: 'Needs DATABASE_URL.' });
    const phone = e164(req.body && req.body.phone);
    if (!phone) return res.status(400).json({ error: 'Enter the phone that should ring (10 digits).' });
    await db.update(myPhoneKey, (cur) => ({ ...(cur || {}), [userKey(req)]: phone }), {});
    res.json({ phone });
  });
  // POST { to, trip?, label? } — every call is a dispatcher's click.
  app.post('/ringcentral/call', requireAuth, async (req, res) => {
    const b = req.body || {};
    const to = e164(b.to);
    if (!to) return res.status(400).json({ error: 'That phone number does not look right.' });
    try {
      const mine = db && db.enabled ? (await db.get(myPhoneKey, {}))[userKey(req)] : null;
      if (!mine) return res.status(428).json({ error: 'Set the phone that should ring first.', needPhone: true });
      const owner = String(req.user.company || req.user.id);
      const cfg = await configFor(owner);
      const r = await ringOut(owner, { from: mine, to, callerId: cfg && cfg.fromNumber });
      if (onCall) { try { await onCall({ req, to, trip: b.trip ? String(b.trip) : null, label: b.label ? String(b.label).slice(0, 80) : null, by: (req.user && (req.user.name || req.user.email)) || 'dispatcher' }); } catch { /* logging only */ } }
      res.json({ ok: true, ...r, ringing: mine });
    } catch (e) { res.status(502).json({ error: e.message }); }
  });

  // Texts the company line sent to one cell (Dec 4, Nadim Tellez: "add a text count … so you can see all the 14 text it sent me
  // today"): RingCentral's own sent history, so it counts everything — Jarvis's automatic texts and a dispatcher's — even ones
  // sent before this existed. Admins only. ?phone= (default Nadim's cell) &hours= (default since midnight Miami, max 7 days).
  app.get('/ringcentral/sent-to', requireAuth, async (req, res) => {
    const u = req.user || {};
    if (!(u.admin || u.companyAdmin || u.role === 'admin')) return res.status(403).json({ error: 'Admins only.' });
    const phone = String(req.query.phone || '3055040711').replace(/\D/g, '').slice(-10);
    if (phone.length !== 10) return res.status(400).json({ error: 'That phone number does not look right.' });
    const hours = Number(req.query.hours);
    const since = hours > 0 ? new Date(Date.now() - Math.min(hours, 168) * 3600000) : miamiMidnight(new Date());
    try {
      const texts = [];
      let page = 1;
      for (; page <= 10; page += 1) {
        const q = new URLSearchParams({ messageType: 'SMS', direction: 'Outbound', dateFrom: since.toISOString(), perPage: '250', page: String(page) });
        const j = await rcFetch('__shared', `/restapi/v1.0/account/~/extension/~/message-store?${q}`); // eslint-disable-line no-await-in-loop
        texts.push(...sentTo(j.records || [], phone));
        if (!(j.navigation && j.navigation.nextPage)) break;
      }
      res.json({ phone, since: since.toISOString(), count: texts.length, texts });
    } catch (e) { res.status(502).json({ error: e.message }); }
  });

  // Inbound texts since a time (message store) — for driver replies.
  async function inboundSince(owner, sinceIso) {
    const q = new URLSearchParams({ messageType: 'SMS', direction: 'Inbound', dateFrom: sinceIso, perPage: '100' });
    const j = await rcFetch(owner, `/restapi/v1.0/account/~/extension/~/message-store?${q}`);
    return (j.records || []).map((m) => ({ id: String(m.id), from: m.from && m.from.phoneNumber, text: m.subject || '', at: m.creationTime, media: mmsImages(m) }));
  }
  // the bytes of a picture in a text. The token only ever goes to RingCentral
  async function mediaBytes(owner, uri) {
    if (!/(^|\.)ringcentral\.com$/i.test(new URL(uri).hostname)) throw new Error('Not a RingCentral link.');
    const r = await fetch(uri, { headers: { Authorization: `Bearer ${await accessToken(owner)}` } });
    if (!r.ok) throw new Error(`RingCentral ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  }
  let onCall = null;
  const setOnCall = (fn) => { onCall = fn; };

  const hasOwnConfig = async (owner) => !!((await db.get(cfgKey, {})) || {})[owner];
  sharedLine = sendSms;
  return { api: (owner, path, init) => rcFetch(owner, path, init), mainNumber, hasOwnConfig, mediaBytes, sendSms, wasCalled, callLogWith, accessToken, ringOut, inboundSince, configFor, autoFrom, wasHeld, setOnCall, setNameResolver: (fn) => { nameFor = fn; } };
}
