// ---------------------------------------------------------------
// Training mode — while we watch how Jarvis behaves, nothing it sends reaches
// people outside: every email goes to the test addresses instead (the subject
// and a banner say who it was really for), and texts, Jarvis calls and driver-app
// messages are NOT sent — a copy of what would have gone out is emailed to the
// test addresses. Password-reset emails still go to the person (they're private).
// Inbound calls / emails work as usual. Admins turn it on and off.
// ---------------------------------------------------------------
import { AsyncLocalStorage } from 'node:async_hooks';
import { TRAINING_SLOT, trainingRow } from './latemail.js';
import { sender } from './ringcentral.js';
import { setMailQuiet } from './mailer.js';

const KEY = 'taTrainingMode';
const okEmail = (e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(e || ''));
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// An email rewritten for training. Pure.
export function redirectEmail(m, to) {
  const split = (v) => (Array.isArray(v) ? v : String(v || '').split(/[,;\s]+/)).filter(Boolean);
  const orig = [...split(m.to), ...split(m.cc).map((x) => `${x} (cc)`)];
  const banner = `<div style="font-family:Arial,sans-serif;font-size:13px;background:#fff7cc;border:1px solid #e6c200;padding:8px 10px;margin-bottom:12px"><b>TRAINING PREVIEW — Not sent to customer.</b> It would have gone to: <b>${esc(orig.join(', ') || '(nobody)')}</b></div>`;
  // an email with its own spot for the notice (the late-for-committed-time email) gets the compact one there
  const html = String(m.html || '').includes(TRAINING_SLOT) ? String(m.html).replace(TRAINING_SLOT, trainingRow(orig.join(', '))) : banner + (m.html || '');
  return { ...m, to, cc: [], subject: `[TRAINING → ${orig.slice(0, 3).join(', ')}${orig.length > 3 ? '…' : ''}] ${m.subject || ''}`.slice(0, 250), html, ...(m.text ? { text: `TRAINING PREVIEW — Not sent to customer. It would have gone to: ${orig.join(', ') || '(nobody)'}\n\n${m.text}` } : {}) };
}
// The copy for a text / call / app message that was held. Pure.
export function heldCopy(kind, { to, text, trip, purpose }) {
  const what = { text: 'texted', call: 'called', app: 'sent a driver-app message to' }[kind] || 'contacted';
  return {
    subject: `[TRAINING] Jarvis would have ${what} ${to || 'someone'}${trip ? ` · load ${trip}` : ''}`,
    html: `<div style="font-family:Arial,sans-serif;font-size:14px"><p><b>🧪 TRAINING MODE</b> — nothing was sent.</p><p>Jarvis would have <b>${esc(what)} ${esc(to || '')}</b>${trip ? ` about load <b>${esc(trip)}</b>` : ''}${purpose ? ` (${esc(purpose)})` : ''}:</p>${text ? `<blockquote style="border-left:3px solid #94a3b8;margin:0;padding:4px 10px;color:#334155">${esc(text)}</blockquote>` : ''}<p style="color:#64748b">Turn training mode off in Calls, texts &amp; email to let Jarvis contact people for real.</p></div>`,
  };
}

// People Jarvis may reach FOR REAL while training mode is on (our own staff who asked Jarvis for something —
// e.g. Ronen). Emails and phone numbers; everyone else stays redirected / held.
export const DEFAULT_ALLOW = ['ronen@floridabeauty.us'];
const digits = (x) => String(x || '').replace(/\D/g, '').slice(-10);
export function allowedMatch(allow = [], who = '') {
  const w = String(who || '').trim().toLowerCase();
  return (allow || []).some((a) => { const x = String(a).trim().toLowerCase(); return x.includes('@') ? x === w : (digits(x).length === 10 && digits(x) === digits(w)); });
}
// training mail with approved people: they get the real email; the rest is redirected as before. Pure.
export function guardWithAllow(m, to, allow) {
  const split = (v) => (Array.isArray(v) ? v : String(v || '').split(/[,;\s]+/)).filter(Boolean);
  const rec = split(m.to); const cc = split(m.cc);
  const ok = rec.filter((x) => allowedMatch(allow, x)); const okCc = cc.filter((x) => allowedMatch(allow, x));
  const rest = rec.filter((x) => !allowedMatch(allow, x)); const restCc = cc.filter((x) => !allowedMatch(allow, x));
  if (!rest.length && !restCc.length) return m;                       // only approved people → as is
  const r = redirectEmail({ ...m, to: rest, cc: restCc }, to);
  return ok.length || okCc.length ? { ...r, to: [...new Set([...r.to, ...ok, ...okCc])] } : r;
}

// Sent by hand: a dispatcher typed it and pressed Send (Phone & Messages, the trip card's Text / app chat, the tracking-link text).
// Those go out for real to anyone while training is on (Nov 20, Nadim Tellez: "open all numbers so dispatch can work with the
// text and calling app"). What Jarvis sends on its own is still held — except to AUTO_ALLOW (Nadim's cell only).
export const byHand = new AsyncLocalStorage();
// Nov 20 (later): nothing a person does is held any more — anything a signed-in dispatcher / admin triggers goes out, on any screen.
// Only what Jarvis does on its own (timers, webhooks, inbound mail) stays held.
const STAFF = (u) => !!(u && (u.admin || u.companyAdmin || ['admin', 'dispatcher'].includes(u.role)));
export const byPerson = () => { const st = sender.getStore(); return !!(byHand.getStore() || (st && STAFF(st.user))); };
export const sentByHand = (req, res, next) => byHand.run(true, next);   // Express middleware on the send routes
export const AUTO_ALLOW = ['3055040711'];
// Live on purpose while training is on: callback requests (Nov 20, Nadim Tellez: "call back no need to hold them for anyone, have
// them live, only this until I say"). Their email, texts and Jarvis calls to the staff member go out for real.
export const liveNow = new AsyncLocalStorage();
export const asLive = (fn) => liveNow.run(true, fn);
// Jarvis's status-check pushes in the driver app ("Delivered?", "Loaded & leaving?", "Rolling to your pickup?") stay on for every
// driver (Nov 20, Nadim Tellez: "only on push, not text messages") — the text fallback is still held.
export const statusAsk = new AsyncLocalStorage();
export const asStatusAsk = (fn) => statusAsk.run(true, fn);

export function initTraining(app, { requireAuth, requireAdmin, db, sendDirect }) {
  const enabled = !!(db && db.enabled);
  let cache = { at: 0, cfg: { on: false, to: [] } };
  async function cfg() {
    if (!enabled) return { on: false, to: [] };
    if (Date.now() - cache.at < 10000) return cache.cfg;
    const c = { on: false, to: [], ...((await db.get(KEY, {})) || {}) };
    if (!Array.isArray(c.allow)) c.allow = DEFAULT_ALLOW;
    cache = { at: Date.now(), cfg: c };
    return c;
  }
  const active = async () => { const c = await cfg(); return c.on && (c.to || []).length ? c : null; };

  // email: redirect (null = not training)
  async function mailGuard(m) { const c = await active(); return c && !liveNow.getStore() ? guardWithAllow(m, c.to, c.allow) : m; }
  // text / call / app message: hold it and email a copy → returns a stand-in result, or null when live
  async function hold(kind, info) {
    const c = await active();
    if (!c) return null;
    if (byPerson() || liveNow.getStore()) return null;   // a dispatcher's own text, app message or call; a callback request
    if (kind === 'app' && statusAsk.getStore()) return null;   // a status-check push to the driver app
    // Jarvis on its own reaches only Nadim (Nov 20: "do not send any automatic communications to anybody … only to me")
    const auto = Array.isArray(c.autoAllow) ? c.autoAllow : AUTO_ALLOW;
    if (info && [info.to, ...(Array.isArray(info.phones) ? info.phones : [])].some((x) => x && allowedMatch(auto, x))) return null;
    // held texts are dropped quietly — no "Jarvis would have texted" email — unless an admin turns copies back on
    if (kind === 'text' && !c.textCopies) return { training: true, held: kind, to: info.to || null, quiet: true };
    if (c.quiet) return { training: true, held: kind, to: info.to || null, quiet: true };   // quiet: no "would have" email (Dec 4)
    const copy = heldCopy(kind, info);
    try { await sendDirect({ to: c.to, subject: copy.subject, html: copy.html }); } catch (e) { console.warn('[training] copy:', e.message); }
    return { training: true, held: kind, to: info.to || null };
  }

  // Quiet (Dec 4, Nadim Tellez: "stop all emails from jarvis to me except the wrong site one. but still look and learn keep doing the
  // work"): an email Jarvis sends on its own that would land only in Nadim's inbox (the training previews, alerts, copies) is not sent —
  // logged instead, and everything behind it (tracking, alerts on the board, answers) goes on. No copies to him either. Still sent:
  // the wrong-site email, live ones (callbacks), password / sign-in emails, and anything a signed-in person sent to their own address.
  const QUIET_LOG = 'taQuietMail';
  const AUTH_MAIL = /password|sign[- ]?in|login|security|verif/i;
  async function quietCheck(m, recipients, { env = process.env } = {}) {
    const c = await cfg();
    if (!c.quiet || (m && m.kind === 'wrong-site') || AUTH_MAIL.test(String((m && m.subject) || ''))) return null;
    if (liveNow.getStore()) return 'nocopy';
    const mine = new Set([...(c.to || []), 'ntellez@floridabeauty.us', ...String(env.MAIL_COPY_TO || '').split(',')].map((x) => String(x).trim().toLowerCase()).filter(Boolean));
    const st = sender.getStore(); const me = String((st && st.user && st.user.email) || '').toLowerCase();
    const list = (recipients || []).map((x) => String(x).trim().toLowerCase());
    if (me && byPerson() && list.includes(me)) return null;   // asked for it themselves (a preview, an example)
    if (!list.length || !list.every((x) => mine.has(x))) return 'nocopy';   // real people get it; Nadim no copy
    if (enabled) Promise.resolve().then(() => db.update(QUIET_LOG, (cur) => [{ at: new Date().toISOString(), subject: String((m && m.subject) || '').slice(0, 200), to: list }, ...(Array.isArray(cur) ? cur : [])].slice(0, 300), [])).catch(() => {});
    return 'skip';
  }
  setMailQuiet(quietCheck);

  app.get('/truckmate/training', requireAuth, async (req, res) => { const c = await cfg(); const u = req.user || {}; if (!(u.admin || u.role === 'admin')) return res.json({ on: false, show: false, to: [], allow: [] }); return res.json({ on: !!c.on, quiet: !!c.quiet, show: true, to: c.to || [], allow: c.allow || [], textCopies: !!c.textCopies, since: c.since || null, by: c.by || null }); });   // only the platform admin sees it's on
  // what quiet held back (newest first) — to look over while we fine-tune
  app.get('/admin/training/quiet-log', requireAdmin, async (req, res) => res.json({ quiet: !!(await cfg()).quiet, held: enabled ? ((await db.get(QUIET_LOG, [])) || []) : [] }));
  app.put('/admin/training', requireAdmin, async (req, res) => {
    if (!enabled) return res.status(503).json({ error: 'Needs the database.' });
    const b = req.body || {};
    const to = [...new Set((Array.isArray(b.to) ? b.to : String(b.to || '').split(/[,;\s]+/)).map((x) => String(x).trim().toLowerCase()).filter(okEmail))].slice(0, 5);
    if (b.on && !to.length) return res.status(400).json({ error: 'Add at least one test email first.' });
    const cur = (await db.get(KEY, {})) || {};
    const allow = Array.isArray(b.allow) ? [...new Set(b.allow.map((x) => String(x).trim().toLowerCase()).filter((x) => okEmail(x) || digits(x).length === 10))].slice(0, 20) : (Array.isArray(cur.allow) ? cur.allow : DEFAULT_ALLOW);
    const next = { on: b.on != null ? !!b.on : !!cur.on, to: to.length || b.to != null ? to : (cur.to || []), allow, textCopies: b.textCopies != null ? !!b.textCopies : !!cur.textCopies, quiet: b.quiet != null ? !!b.quiet : !!cur.quiet, since: b.on ? (cur.on ? cur.since : new Date().toISOString()) : (b.on == null ? cur.since || null : null), by: (req.user && (req.user.name || req.user.email)) || 'admin' };
    await db.set(KEY, next);
    cache = { at: 0, cfg: next };
    res.json(next);
  });
  return { cfg, mailGuard, hold, active, quietCheck };
}
