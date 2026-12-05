// ---------------------------------------------------------------
// Outlook / Microsoft 365 email (Microsoft Graph, app-only).
//
// Set in Render (never in the code or the chat):
//   MS_TENANT_ID      — the company's Microsoft 365 tenant (directory) ID
//   MS_CLIENT_ID      — the Azure app registration's application (client) ID
//   MS_CLIENT_SECRET  — that app's client secret
//   MAIL_FROM         — the mailbox it sends from, e.g. dispatch-reports@floridabeauty.us
// The app needs the Microsoft Graph *application* permission Mail.Send with
// admin consent; IT can limit it to just MAIL_FROM (application access policy).
// ---------------------------------------------------------------

const GRAPH = 'https://graph.microsoft.com/v1.0';
let cached = { token: null, exp: 0 };

export function mailConfig(env = process.env) {
  const cfg = { tenant: env.MS_TENANT_ID, clientId: env.MS_CLIENT_ID, secret: env.MS_CLIENT_SECRET, from: env.MAIL_FROM };
  const missing = Object.entries({ MS_TENANT_ID: cfg.tenant, MS_CLIENT_ID: cfg.clientId, MS_CLIENT_SECRET: cfg.secret, MAIL_FROM: cfg.from }).filter(([, v]) => !v).map(([k]) => k);
  return { ...cfg, ready: !missing.length, missing };
}

async function token(cfg, fetchFn) {
  if (cached.token && cached.exp > Date.now() + 60000) return cached.token;
  const r = await fetchFn(`https://login.microsoftonline.com/${encodeURIComponent(cfg.tenant)}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: cfg.clientId, client_secret: cfg.secret, scope: 'https://graph.microsoft.com/.default' }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Outlook sign-in failed (${r.status}): ${j.error_description || j.error || 'unknown'}`);
  cached = { token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return cached.token;
}

// Any Graph call as the app (used by the Jarvis inbox).
export async function graph(path, { method = 'GET', body = null } = {}, { env = process.env, fetchFn = globalThis.fetch } = {}) {
  const cfg = mailConfig(env);
  if (!cfg.ready) throw new Error(`Outlook is not connected yet (missing ${cfg.missing.join(', ')} in Render).`);
  const t = await token(cfg, fetchFn);
  const r = await fetchFn(`${GRAPH}/users/${encodeURIComponent(cfg.from)}${path}`, { method, headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  if (r.status === 202 || r.status === 204) return null;
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(`Outlook (${r.status}): ${(j.error && j.error.message) || 'unknown'}`); e.status = r.status; throw e; }
  return j;
}

// raw bytes from Graph (e.g. an attached email's MIME: /messages/{id}/attachments/{aid}/$value) → Buffer
export async function graphRaw(path, { env = process.env, fetchFn = globalThis.fetch } = {}) {
  const cfg = mailConfig(env);
  if (!cfg.ready) throw new Error('Outlook is not connected yet.');
  const t = await token(cfg, fetchFn);
  const r = await fetchFn(`${GRAPH}/users/${encodeURIComponent(cfg.from)}${path}`, { headers: { Authorization: `Bearer ${t}` } });
  if (!r.ok) throw new Error(`Outlook (${r.status})`);
  return Buffer.from(await r.arrayBuffer());
}

// The owner gets a hidden copy of everything Jarvis sends, so recipients never see that address. MAIL_COPY_TO changes it; empty turns it
// off. Pure.
export function mailCopy(env = process.env, already = []) {
  const who = (env.MAIL_COPY_TO ?? 'ntellez@floridabeauty.us').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  const have = already.map((x) => String(x).toLowerCase());
  return who.filter((x) => !have.includes(x)).map((address) => ({ emailAddress: { address } }));
}

// sendMail({ to: [..], subject, html, attachments: [{ name, contentType, bytes, cid? }] }) — cid: shown inside the body (<img src="cid:…">)
// training mode (training.js) rewrites every email unless sent { direct: true }
let guard = null;
export const setMailGuard = (fn) => { guard = fn; };
// Quiet (Dec 4, training.js): fn(message, recipients) → 'skip' (not sent; the work behind it goes on), 'nocopy' (sent, no copy to
// MAIL_COPY_TO) or null. Runs on every email, direct ones too.
let quiet = null;
export const setMailQuiet = (fn) => { quiet = fn; };

// Every picture shown inside an email gets a name no other email has. Outlook keeps a chain together and, when two emails on it both
// say "bkphoto1" or "truckmap", shows the first email's picture in the later one (the 1:18 PM tire photo instead of the update's axle
// photo). Pure: → { html, attachments } with each cid made unique and the body pointing at the new names.
let cidSeq = 0;
export function uniqueCids(message, tag = `${Date.now().toString(36)}${(cidSeq += 1).toString(36)}`) {
  const list = message.attachments || [];
  if (!list.some((a) => a && a.cid)) return { html: message.html, attachments: list };
  let html = String(message.html || '');
  const attachments = list.map((a) => {
    if (!a || !a.cid) return a;
    const next = `${a.cid}.${tag}`;
    html = html.replace(new RegExp(`cid:${String(a.cid).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=["'\\s>)])`, 'g'), `cid:${next}`);
    return { ...a, cid: next };
  });
  return { html, attachments };
}

export async function sendMail(message, { env = process.env, fetchFn = globalThis.fetch, direct = false, noCopy = false } = {}) {
  const guarded = guard && !direct ? await guard(message) : message;
  const { to, cc = [], subject, text = null } = guarded;
  const { html, attachments = [] } = uniqueCids(guarded);
  const cfg = mailConfig(env);
  if (!cfg.ready) throw new Error(`Outlook is not connected yet (missing ${cfg.missing.join(', ')} in Render).`);
  const list = (Array.isArray(to) ? to : String(to || '').split(/[,;\s]+/)).map((x) => String(x).trim()).filter((x) => /@/.test(x));
  if (!list.length) throw new Error('No recipients.');
  const ccList = (Array.isArray(cc) ? cc : String(cc || '').split(/[,;\s]+/)).map((x) => String(x).trim()).filter((x) => /@/.test(x) && !list.includes(x));
  const q = quiet ? await Promise.resolve(quiet(guarded, [...list, ...ccList], { env })).catch(() => null) : null;
  if (q === 'skip') return { ok: true, to: list, from: cfg.from, skipped: 'quiet' };
  const t = await token(cfg, fetchFn);
  const bcc = noCopy || q === 'nocopy' ? [] : mailCopy(env, [...list, ...ccList]);
  // a threaded email with pictures (Nov 26, breakdowns): MIME multipart/mixed so the thread headers survive (Graph's JSON send drops them)
  if (attachments.length && guarded.headers && typeof guarded.headers === 'object') {
    const b64 = (x) => Buffer.from(x).toString('base64').replace(/.{76}/g, '$&\r\n');
    const hdr = Object.entries(guarded.headers).filter(([k, v]) => /^(Message-ID|In-Reply-To|References|Thread-Topic)$/i.test(k) && /^[^\r\n]{1,300}$/.test(String(v || ''))).map(([k, v]) => `${k}: ${v}`);
    const mixed = `jvm_${Date.now().toString(36)}`;
    const safeName = (n) => String(n || 'file').replace(/[^\w.\- ]+/g, '_').slice(0, 80);
    const mime = [...hdr, `From: ${cfg.from}`, `To: ${list.join(', ')}`, ...(ccList.length ? [`Cc: ${ccList.join(', ')}`] : []), ...(bcc.length ? [`Bcc: ${bcc.map((x) => x.emailAddress.address).join(', ')}`] : []), `Subject: =?UTF-8?B?${Buffer.from(String(subject || ''), 'utf8').toString('base64')}?=`, 'MIME-Version: 1.0', `Content-Type: multipart/mixed; boundary="${mixed}"`, '',
      `--${mixed}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64(Buffer.from(String(html), 'utf8')),
      ...attachments.flatMap((a) => [`--${mixed}`, `Content-Type: ${a.contentType || 'application/octet-stream'}; name="${safeName(a.name)}"`, 'Content-Transfer-Encoding: base64', `Content-Disposition: attachment; filename="${safeName(a.name)}"`, '', b64(Buffer.from(a.bytes))]),
      `--${mixed}--`, ''].join('\r\n');
    const r = await fetchFn(`${GRAPH}/users/${encodeURIComponent(cfg.from)}/sendMail`, { method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'text/plain' }, body: Buffer.from(mime, 'utf8').toString('base64') });
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(`Outlook could not send (${r.status}): ${(j.error && j.error.message) || 'unknown'}`); }
    return { ok: true, to: list, from: cfg.from, mime: true };
  }
  // with a plain-text twin (and no files): send MIME multipart/alternative so every mail app has a readable version
  if (text && !attachments.length) {
    const b64 = (x) => Buffer.from(String(x), 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n');
    const replyTo = (Array.isArray(guarded.replyTo) ? guarded.replyTo : []).map(String).filter((x) => /^[^@\s<>]+@[^@\s<>]+$/.test(x));
    const boundary = `jv_${Date.now().toString(36)}`;
    // one email chain (Nov 26, breakdowns): Message-ID / In-Reply-To / References / Thread-Topic when the caller gives them
    const hdr = Object.entries((guarded.headers && typeof guarded.headers === 'object') ? guarded.headers : {}).filter(([k, v]) => /^(Message-ID|In-Reply-To|References|Thread-Topic)$/i.test(k) && /^[^\r\n]{1,300}$/.test(String(v || ''))).map(([k, v]) => `${k}: ${v}`);
    const mime = [...hdr, ...(replyTo.length ? [`Reply-To: ${replyTo.join(', ')}`] : []), `From: ${cfg.from}`, `To: ${list.join(', ')}`, ...(ccList.length ? [`Cc: ${ccList.join(', ')}`] : []), ...(bcc.length ? [`Bcc: ${bcc.map((x) => x.emailAddress.address).join(', ')}`] : []), `Subject: =?UTF-8?B?${Buffer.from(String(subject || ''), 'utf8').toString('base64')}?=`, 'MIME-Version: 1.0', `Content-Type: multipart/alternative; boundary="${boundary}"`, '',
      `--${boundary}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64(text),
      `--${boundary}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64(html), `--${boundary}--`, ''].join('\r\n');
    const r = await fetchFn(`${GRAPH}/users/${encodeURIComponent(cfg.from)}/sendMail`, { method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'text/plain' }, body: Buffer.from(mime, 'utf8').toString('base64') });
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(`Outlook could not send (${r.status}): ${(j.error && j.error.message) || 'unknown'}`); }
    return { ok: true, to: list, from: cfg.from, mime: true };
  }
  const body = {
    message: {
      subject,
      body: { contentType: 'HTML', content: html },
      toRecipients: list.map((address) => ({ emailAddress: { address } })),
      ccRecipients: ccList.map((address) => ({ emailAddress: { address } })),
      bccRecipients: bcc,
      ...(Array.isArray(guarded.replyTo) && guarded.replyTo.length ? { replyTo: guarded.replyTo.filter((x) => /@/.test(String(x))).map((address) => ({ emailAddress: { address } })) } : {}),   // replies go to the dispatcher (broker info email)
      attachments: attachments.map((a) => ({ '@odata.type': '#microsoft.graph.fileAttachment', name: a.name, contentType: a.contentType || 'application/pdf', contentBytes: Buffer.from(a.bytes).toString('base64'), ...(a.cid ? { isInline: true, contentId: a.cid } : {}) })),
    },
    saveToSentItems: true,
  };
  const r = await fetchFn(`${GRAPH}/users/${encodeURIComponent(cfg.from)}/sendMail`, { method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    throw new Error(`Outlook could not send (${r.status}): ${(j.error && j.error.message) || 'unknown'}`);
  }
  return { ok: true, to: list, from: cfg.from };
}

// A real reply on an email Jarvis sent earlier, found by its subject in Sent Items, so Outlook keeps one thread. For our own people only
// (direct: training mode has nothing to rewrite). If that email can't be found or the reply fails, it goes as a normal email: the news matters more.
export async function sendInThread(message, originalSubject, { env = process.env, fetchFn = globalThis.fetch, direct = false } = {}) {
  message = { ...message, ...uniqueCids(message) };   // eslint-disable-line no-param-reassign -- pictures named once, for the reply and the fallback alike
  const plain = () => sendMail(message, { env, fetchFn, direct });
  const cfg = mailConfig(env);
  if (!direct || !cfg.ready || !originalSubject) return plain();
  try {
    const t = await token(cfg, fetchFn);
    const api = async (path, method = 'GET', body = null) => {
      const r = await fetchFn(`${GRAPH}/users/${encodeURIComponent(cfg.from)}${path}`, { method, headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      if (!r.ok) throw new Error(`Outlook ${r.status}`);
      return r.status === 202 || r.status === 204 ? null : r.json().catch(() => null);
    };
    const found = await api(`/mailFolders/sentitems/messages?$filter=${encodeURIComponent(`subject eq '${String(originalSubject).replace(/'/g, "''")}'`)}&$top=1&$select=id`);
    const first = found && found.value && found.value[0];
    if (!first) return plain();
    const draft = await api(`/messages/${encodeURIComponent(first.id)}/createReply`, 'POST', {});
    await api(`/messages/${encodeURIComponent(draft.id)}`, 'PATCH', { subject: message.subject, body: { contentType: 'HTML', content: message.html }, toRecipients: message.to.map((address) => ({ emailAddress: { address } })), bccRecipients: mailCopy(env, message.to) });
    for (const a of message.attachments || []) await api(`/messages/${encodeURIComponent(draft.id)}/attachments`, 'POST', { '@odata.type': '#microsoft.graph.fileAttachment', name: a.name, contentType: a.contentType || 'application/pdf', contentBytes: Buffer.from(a.bytes).toString('base64'), ...(a.cid ? { isInline: true, contentId: a.cid } : {}) }); // eslint-disable-line no-await-in-loop
    await api(`/messages/${encodeURIComponent(draft.id)}/send`, 'POST');
    return { ok: true, to: message.to, threaded: true };
  } catch (e) { console.warn('[mail] thread reply, sending plain:', e.message); return plain(); }
}
