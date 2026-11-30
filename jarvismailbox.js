// ---------------------------------------------------------------
// Jarvis's mailbox space (Nov 30, Nadim: "jarvis email full — erase emails older than 10 days"). Admins only.
// GET  /truckmate/jarvis-mailbox?days=10      every folder: how many emails, how big, how many older than N days (nothing changes)
// POST /truckmate/jarvis-mailbox/clean        { days, confirm: true } → deletes READ, unflagged emails older than N days in every
//      folder (Inbox, Sent, Archive, Junk… and their subfolders), then the same from Deleted Items. Outlook keeps what leaves Deleted
//      Items in "Recoverable Items" (outside the mailbox's space) for about 14 days, so an admin can still bring one back.
// Unread and flagged emails are never touched (unread = Jarvis hasn't handled it yet). Runs in the background; progress is kept.
// Nothing Jarvis could learn is lost: before an email is deleted its text (who, when, subject, the new part of the body, the
// attachment names, the trips / bills it names) goes into Jarvis's email archive, and the email_archive tool searches it. If the
// archive can't be saved, that email is not deleted. Attachments filed on loads (rate cons, PODs…) were already kept by the inbox.
// Every night ~3 AM Miami the same clean runs on its own (JARVIS_MAILBOX_KEEP_DAYS, default 10; "off" stops it).
// ---------------------------------------------------------------
const STATE = 'taJarvisMailboxClean';
const isAdmin = (u) => !!(u && (u.admin === true || u.role === 'admin'));
const MB = (b) => Math.round((Number(b) || 0) / 1048576);

// cutoff for "older than N days" (1–365). Pure.
export const cutoffOf = (days, now = Date.now()) => new Date(now - Math.min(365, Math.max(1, Number(days) || 10)) * 86400000).toISOString();
// may this email be deleted? read, not flagged, older than the cutoff. Pure.
export const deletable = (m, cutoff) => !!m && m.isRead !== false && !(m.flag && m.flag.flagStatus === 'flagged') && String(m.receivedDateTime || m.createdDateTime || '') < cutoff && !!(m.receivedDateTime || m.createdDateTime);


// ---- the archive (what Jarvis keeps from deleted emails) ----
const DAY_KEY = (d) => `taMailArchive:day:${d}`;
const DAYS_INDEX = 'taMailArchive:days';
// the new part of an email as plain text (no HTML, no quoted history), at most 6000 characters. Pure.
export function emailText(html = '') {
  let t = String(html || '').replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n').replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#\d+;/g, ' ');
  const cut = t.search(/\n\s*(-{2,}\s*Original Message|From:\s.+\n\s*Sent:|On .{5,120} wrote:|De:\s.+\n\s*Enviado:|_{8,})/i);
  if (cut > 0) t = t.slice(0, cut);
  return t.replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim().slice(0, 6000);
}
// one Graph message → the archive entry. Pure.
export function archiveEntry(m, folder = '', attachments = []) {
  const addr = (r) => (r && r.emailAddress ? `${r.emailAddress.name || ''} <${r.emailAddress.address || ''}>`.trim() : '');
  const text = emailText(m.body && m.body.content);
  const all = `${m.subject || ''} ${text}`;
  return { id: m.internetMessageId || m.id, at: m.receivedDateTime || m.createdDateTime || null, folder, conversationId: m.conversationId || null,
    from: addr(m.from), to: (m.toRecipients || []).map(addr).slice(0, 10), cc: (m.ccRecipients || []).map(addr).slice(0, 10), subject: String(m.subject || '').slice(0, 300), text,
    attachments: attachments.slice(0, 20), trips: [...new Set(all.match(/\b6\d{5}\b/g) || [])].slice(0, 10), bills: [...new Set((all.match(/\bB\d{6,7}\b/gi) || []).map((x) => x.toUpperCase()))].slice(0, 10) };
}
// search the archive: words (all must appear), a trip / bill, a sender; newest first. → [entries]
export async function searchArchive(db, { query = '', trip = '', from = '', days = 365, limit = 15 } = {}) {
  if (!db || !db.enabled) return [];
  const index = (await db.get(DAYS_INDEX, [])) || [];
  const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  const words = String(query || '').toLowerCase().split(/\s+/).filter((w) => w.length > 1);
  const t = String(trip || '').trim().toUpperCase(); const f = String(from || '').trim().toLowerCase();
  const out = [];
  for (const d of index.filter((x) => x >= since).sort().reverse()) {
    const list = (await db.get(DAY_KEY(d), [])) || []; // eslint-disable-line no-await-in-loop
    for (const e of list) {
      const hay = `${e.subject} ${e.text} ${e.from} ${(e.to || []).join(' ')} ${(e.attachments || []).join(' ')}`.toLowerCase();
      if (t && !(e.trips || []).includes(t) && !(e.bills || []).includes(t) && !hay.includes(t.toLowerCase())) continue;
      if (f && !String(e.from || '').toLowerCase().includes(f)) continue;
      if (words.length && !words.every((w) => hay.includes(w))) continue;
      out.push(e);
    }
    if (out.length >= limit * 3) break;
  }
  return out.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, limit);
}

export function initJarvisMailbox(app, { requireAuth, g, db = null, env = process.env, now = () => Date.now() }) {
  let job = null;   // { at, days, cutoff, by, folder, deleted, skipped, failed, status, error }
  const admin = (req, res, next) => (isAdmin(req.user) ? next() : res.status(403).json({ error: 'Admins only.' }));
  const save = () => (db && db.enabled && job ? db.set(STATE, job).catch(() => {}) : null);

  // keep what Jarvis can learn from these emails (grouped by day, each email once). → true when saved
  async function archive(entries) {
    if (!db || !db.enabled) return false;
    const byDay = {};
    entries.forEach((e) => { const d = String(e.at || '').slice(0, 10) || 'unknown'; (byDay[d] = byDay[d] || []).push(e); });
    for (const [d, list] of Object.entries(byDay)) {
      await db.update(DAY_KEY(d), (cur) => { const have = new Set((cur || []).map((x) => x.id)); return [...(cur || []), ...list.filter((x) => !have.has(x.id))]; }, []); // eslint-disable-line no-await-in-loop
    }
    await db.update(DAYS_INDEX, (cur) => [...new Set([...(cur || []), ...Object.keys(byDay)])].sort(), []);
    return true;
  }
  // every mail folder, children too (2 levels)
  async function folders() {
    const top = ((await g('/mailFolders?$top=100&includeHiddenFolders=false&$select=id,displayName,totalItemCount,unreadItemCount,childFolderCount')) || {}).value || [];
    const out = [];
    for (const f of top) {
      out.push(f);
      if (f.childFolderCount) {
        const kids = ((await g(`/mailFolders/${encodeURIComponent(f.id)}/childFolders?$top=100&$select=id,displayName,totalItemCount,unreadItemCount,childFolderCount`).catch(() => null)) || {}).value || []; // eslint-disable-line no-await-in-loop
        kids.forEach((k) => out.push({ ...k, displayName: `${f.displayName} / ${k.displayName}` }));
      }
    }
    return out;
  }
  const oldCount = async (f, cutoff) => {
    const r = await g(`/mailFolders/${encodeURIComponent(f.id)}/messages?$filter=${encodeURIComponent(`receivedDateTime lt ${cutoff}`)}&$count=true&$top=1&$select=id`).catch(() => null);
    return r && r['@odata.count'] != null ? r['@odata.count'] : null;
  };

  async function clean(days, by) {
    const cutoff = cutoffOf(days, now());
    job = { at: new Date(now()).toISOString(), days, cutoff, by, folder: null, archived: 0, deleted: 0, skipped: 0, failed: 0, status: 'running', error: null };
    await save();
    try {
      const all = await folders();
      const del = all.find((f) => /^deleted items$/i.test(f.displayName));
      const order = [...all.filter((f) => f !== del), ...(del ? [del] : [])];   // Deleted Items last: it collects what the others delete
      for (const f of order) {
        job.folder = f.displayName;
        // only read emails are asked for (unread ones never come back to fill the first page), so each round starts at the top again
        let url = `/mailFolders/${encodeURIComponent(f.id)}/messages?$filter=${encodeURIComponent(`receivedDateTime lt ${cutoff} and isRead eq true`)}&$top=50&$select=id,isRead,flag,receivedDateTime,createdDateTime,subject,from,toRecipients,ccRecipients,conversationId,internetMessageId,hasAttachments,body`;
        const seen = new Set();
        for (let page = 0; page < 2000 && url; page += 1) {
          const r = await g(url); // eslint-disable-line no-await-in-loop
          const list = (r && r.value) || [];
          let removed = 0;
          const go = [];
          for (const m of list) {
            if (seen.has(m.id)) continue; seen.add(m.id);
            if (!deletable(m, cutoff)) { job.skipped += 1; continue; }
            go.push(m);
          }
          // first keep what Jarvis can learn from them (Deleted Items: already kept when they left their folder, unless they were deleted by hand)
          if (go.length) {
            const entries = [];
            for (const m of go) {
              let names = [];
              if (m.hasAttachments) names = (((await g(`/messages/${encodeURIComponent(m.id)}/attachments?$select=name,size`).catch(() => null)) || {}).value || []).map((a) => a.name).filter(Boolean); // eslint-disable-line no-await-in-loop
              entries.push(archiveEntry(m, f.displayName, names));
            }
            if (!(await archive(entries).catch(() => false))) throw new Error('Could not save the email archive — nothing more is deleted.'); // eslint-disable-line no-await-in-loop
            job.archived = (job.archived || 0) + entries.length;
          }
          for (const m of go) {
            try { await g(`/messages/${encodeURIComponent(m.id)}`, { method: 'DELETE' }); job.deleted += 1; removed += 1; } // eslint-disable-line no-await-in-loop
            catch (e) { job.failed += 1; if (e.status === 403) throw Object.assign(new Error('Outlook says Jarvis may not delete emails (the app needs Mail.ReadWrite).'), { stop: true }); }
          }
          if (job.deleted % 200 < 100) await save(); // eslint-disable-line no-await-in-loop
          // deleting shifts the pages: start over while this page removed something, else follow the next link
          const next = r && r['@odata.nextLink'] ? r['@odata.nextLink'].replace(/^https:\/\/graph\.microsoft\.com\/v1\.0\/users\/[^/]+/, '') : null;
          url = removed ? url : next;
          if (!list.length) break;
        }
      }
      job.status = 'done'; job.folder = null; job.doneAt = new Date(now()).toISOString();
    } catch (e) { job.status = 'stopped'; job.error = e.message; }
    await save();
    return job;
  }

  if (app && requireAuth) {
    app.get('/truckmate/jarvis-mailbox', requireAuth, admin, async (req, res) => {
      try {
        const days = Number(req.query.days) || 10; const cutoff = cutoffOf(days, now());
        const list = await folders();
        const rows = [];
        for (const f of list) rows.push({ folder: f.displayName, emails: f.totalItemCount, unread: f.unreadItemCount, mb: f.sizeInBytes != null ? MB(f.sizeInBytes) : null, olderThan: await oldCount(f, cutoff) }); // eslint-disable-line no-await-in-loop
        const last = job || (db && db.enabled ? await db.get(STATE, null) : null);
        res.json({ days, cutoff, folders: rows.sort((a, b) => (b.mb || 0) - (a.mb || 0)), totalMb: rows.reduce((n, r) => n + (r.mb || 0), 0), olderThan: rows.reduce((n, r) => n + (r.olderThan || 0), 0), cleaning: last });
      } catch (e) { res.status(e.status === 403 ? 403 : 502).json({ error: e.message }); }
    });
    app.post('/truckmate/jarvis-mailbox/clean', requireAuth, admin, async (req, res) => {
      const b = req.body || {};
      if (b.confirm !== true) return res.status(400).json({ error: 'Confirm first: nothing is deleted without confirm: true.' });
      if (job && job.status === 'running') return res.json({ ok: true, already: true, cleaning: job });
      const days = Math.min(365, Math.max(1, Number(b.days) || 10));
      clean(days, (req.user && (req.user.name || req.user.email)) || 'admin').catch(() => {});
      res.json({ ok: true, started: true, days, cutoff: cutoffOf(days, now()) });
    });
  }
  // every night ~3 AM Miami: the same clean on its own, so the mailbox never fills up again
  const keep = String(env.JARVIS_MAILBOX_KEEP_DAYS || '10');
  if (db && db.enabled && keep !== 'off' && env.NODE_ENV !== 'test' && !process.env.NODE_TEST_CONTEXT) {
    const tick = async () => {
      const m = new Date(new Date(now()).toLocaleString('en-US', { timeZone: 'America/New_York' }));
      if (m.getHours() !== 3 || (job && job.status === 'running')) return;
      const day = `${m.getFullYear()}-${m.getMonth() + 1}-${m.getDate()}`;
      const st = (await db.get(`${STATE}:night`, {})) || {};
      if (st.day === day) return;
      await db.set(`${STATE}:night`, { day });
      await clean(Number(keep) || 10, 'Jarvis (nightly)');
    };
    const t = setInterval(() => { tick().catch((e) => console.warn('[jarvis-mailbox] nightly:', e.message)); }, 15 * 60000); if (t.unref) t.unref();
  }
  return { folders, clean, status: () => job };
}
