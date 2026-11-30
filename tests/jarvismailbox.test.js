import test from 'node:test';
import assert from 'node:assert/strict';
import { initJarvisMailbox, deletable, cutoffOf, emailText, archiveEntry, searchArchive } from '../jarvismailbox.js';

function memDb() { const m = new Map(); return { enabled: true, m, get: async (k, fb) => (m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : fb), set: async (k, v) => m.set(k, JSON.parse(JSON.stringify(v))), update: async (k, fn, fb) => { const v = fn(m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : fb); m.set(k, JSON.parse(JSON.stringify(v))); return v; } }; }

const NOW = Date.parse('2026-11-30T15:00:00Z');
test('only read, unflagged emails older than the cutoff can go', () => {
  const cut = cutoffOf(10, NOW);
  assert.equal(cut, '2026-11-20T15:00:00.000Z');
  assert.equal(deletable({ isRead: true, receivedDateTime: '2026-11-01T00:00:00Z' }, cut), true);
  assert.equal(deletable({ isRead: false, receivedDateTime: '2026-11-01T00:00:00Z' }, cut), false, 'unread = Jarvis has not handled it');
  assert.equal(deletable({ isRead: true, flag: { flagStatus: 'flagged' }, receivedDateTime: '2026-11-01T00:00:00Z' }, cut), false);
  assert.equal(deletable({ isRead: true, receivedDateTime: '2026-11-25T00:00:00Z' }, cut), false, 'newer than 10 days stays');
});

test('admins only; nothing is deleted without confirm; Deleted Items is cleaned last; unread stays', async () => {
  const routes = {}; const deleted = [];
  const app = { get: (p, ...h) => { routes[`GET ${p}`] = h; }, post: (p, ...h) => { routes[`POST ${p}`] = h; } };
  const box = {
    inbox: [{ id: 'a', isRead: true, receivedDateTime: '2026-11-01T00:00:00Z', subject: 'RXO LOAD # 24816337 - TK 4504 - B181175', from: { emailAddress: { name: 'Brian Karch', address: 'b@rxo.com' } }, hasAttachments: true, body: { content: '<p>At shipper? Trip 627988</p><p>From: x<br>Sent: y</p><p>old stuff</p>' } }, { id: 'b', isRead: false, receivedDateTime: '2026-11-01T00:00:00Z' }],
    sent: [{ id: 'c', isRead: true, receivedDateTime: '2026-11-02T00:00:00Z' }],
    del: [{ id: 'd', isRead: true, receivedDateTime: '2026-10-02T00:00:00Z' }],
  };
  const g = async (path, opts = {}) => {
    if (opts.method === 'DELETE') { const id = decodeURIComponent(path.split('/')[2]); deleted.push(id); Object.keys(box).forEach((k) => { box[k] = box[k].filter((m) => m.id !== id); }); return null; }
    if (path.startsWith('/mailFolders?')) return { value: [{ id: 'del', displayName: 'Deleted Items', totalItemCount: 1, sizeInBytes: 5e8 }, { id: 'inbox', displayName: 'Inbox', totalItemCount: 2, sizeInBytes: 3e9 }, { id: 'sent', displayName: 'Sent Items', totalItemCount: 1, sizeInBytes: 9e9 }] };
    const f = path.split('/')[2];
    if (path.includes('$count=true')) return { '@odata.count': box[f].length, value: [] };
    if (path.includes('/attachments')) return { value: [{ name: 'ratecon.pdf' }] };
    return { value: box[f] };
  };
  const db = memDb();
  initJarvisMailbox(app, { requireAuth: (q, r, n) => n(), g, db, env: {}, now: () => NOW });
  const hit = async (route, body = {}, query = {}, user = { admin: true, name: 'Nadim' }) => {
    let code = 200; let out; const res = { status(c) { code = c; return this; }, json(j) { out = j; } };
    const hs = routes[route]; let i = 0; const next = async () => { const h = hs[i++]; if (h) await h({ body, query, user }, res, next); }; await next();
    return { code, out };
  };
  assert.equal((await hit('GET /truckmate/jarvis-mailbox', {}, {}, { role: 'dispatcher' })).code, 403);
  const scan = (await hit('GET /truckmate/jarvis-mailbox', {}, { days: 10 })).out;
  assert.deepEqual(scan.folders.map((f) => f.folder), ['Sent Items', 'Inbox', 'Deleted Items']);
  assert.equal(scan.olderThan, 4); assert.equal(deleted.length, 0, 'looking deletes nothing');
  assert.equal((await hit('POST /truckmate/jarvis-mailbox/clean', { days: 10 })).code, 400);
  const go = await hit('POST /truckmate/jarvis-mailbox/clean', { days: 10, confirm: true });
  assert.equal(go.out.started, true);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(deleted, ['a', 'c', 'd'], 'inbox and sent first, Deleted Items last; the unread one stays');
  const after = (await hit('GET /truckmate/jarvis-mailbox', {}, { days: 10 })).out;
  assert.equal(after.cleaning.status, 'done'); assert.equal(after.cleaning.deleted, 3); assert.equal(after.cleaning.skipped, 1); assert.equal(after.cleaning.archived, 3);
  // Jarvis can still find what the deleted emails said
  const found = await searchArchive(db, { trip: '627988', days: 3650 });
  assert.equal(found.length, 1);
  assert.deepEqual([found[0].from, found[0].text, found[0].attachments, found[0].bills], ['Brian Karch <b@rxo.com>', 'At shipper? Trip 627988', ['ratecon.pdf'], ['B181175']]);
  assert.equal((await searchArchive(db, { query: 'shipper', from: 'rxo', days: 3650 })).length, 1);
});

test('the archive keeps only the new part of an email as text; no archive → nothing deleted', async () => {
  assert.equal(emailText('<style>p{}</style><div>Driver is loaded.</div><div>On Mon, Nov 2, 2026 Bob wrote:</div><div>older</div>'), 'Driver is loaded.');
  assert.equal(emailText('Hola&nbsp;Gus<br>Saludos'), 'Hola Gus\nSaludos');
  const e = archiveEntry({ id: 'x', internetMessageId: '<m1>', receivedDateTime: '2026-11-01T00:00:00Z', subject: 'B181103 / 627708', toRecipients: [{ emailAddress: { address: 'a@b.com' } }], body: { content: 'ok' } }, 'Inbox');
  assert.deepEqual([e.id, e.trips, e.bills, e.to], ['<m1>', ['627708'], ['B181103'], ['<a@b.com>']]);
  const routes = {}; const deleted = [];
  const app = { get: (p, ...h) => { routes[`GET ${p}`] = h; }, post: (p, ...h) => { routes[`POST ${p}`] = h; } };
  const g = async (path, opts = {}) => { if (opts.method === 'DELETE') { deleted.push(path); return null; } if (path.startsWith('/mailFolders?')) return { value: [{ id: 'inbox', displayName: 'Inbox' }] }; return { value: [{ id: 'a', isRead: true, receivedDateTime: '2026-11-01T00:00:00Z' }] }; };
  const api = initJarvisMailbox(app, { requireAuth: (q, r, n) => n(), g, db: { enabled: false }, env: {}, now: () => NOW });
  const r = await api.clean(10, 'test');
  assert.equal(r.status, 'stopped'); assert.match(r.error, /archive/); assert.deepEqual(deleted, []);
});
