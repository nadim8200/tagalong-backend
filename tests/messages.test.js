import test from 'node:test';
import assert from 'node:assert/strict';
import { initMessages, loadsOf, samePeople, unreadOf, rankContacts, contactMatches } from '../messages.js';

const mem = () => { const s = {}; return { enabled: true, s, get: async (k, d) => (k in s ? JSON.parse(JSON.stringify(s[k])) : d), set: async (k, v) => { s[k] = v; }, update: async (k, f, d) => { s[k] = f(k in s ? JSON.parse(JSON.stringify(s[k])) : d); return s[k]; } }; };
const fakeApp = () => { const r = {}; const reg = (m) => (p, ...h) => { r[`${m} ${p}`] = h[h.length - 1]; }; return { r, get: reg('GET'), post: reg('POST'), put: reg('PUT'), delete: reg('DELETE') }; };
const call = async (app, key, user, { params = {}, query = {}, body = {} } = {}) => { let out = null; let code = 200; await app.r[key]({ user, params, query, body }, { status(c) { code = c; return this; }, json(b) { out = b; } }); return { code, body: out }; };
const GEO = { id: 'u1', name: 'Geo', role: 'dispatcher' };
const VAL = { id: 'u2', name: 'Valeria', role: 'dispatcher' };
const OUT = { id: 'x9', name: 'Broker Bob', role: 'customer' };
const BOARD = [{ trip: { tripNumber: '626130', powerUnit: '4566', trailer: '7300' }, _samsara: { driver1: 'Carlos Rojas', driver1Info: { phone: '+1 (305) 555-0101' }, driver2: 'Miguel Lopez', driver2Info: { phone: '305-555-0102' } } },
  { trip: { tripNumber: '626200', powerUnit: '2403' }, _samsara: { driver1: 'Ana Diaz', driver1Info: { phone: '7865550199' } } }];

const setup = ({ live = false, appResult = { sent: true, via: 'app (push)' }, docs = null } = {}) => {
  const db = mem(); const app = fakeApp(); const sent = []; const appPhones = []; let t = Date.parse('2026-11-04T15:00:00Z');
  const comms = { log: async () => {} };
  const driverLinks = { messageDriver: async (site, trip, text, by, opts = {}) => { sent.push(['app', trip, text, by, ...((opts.docIds || []).length ? [opts.docIds] : [])]); appPhones.push(opts.phones); return appResult; } };
  const ringcentral = { configFor: async () => (live ? { fromNumber: '+17867233912' } : {}), sendSms: async (o, m) => { if (m.attachments && /FAILPIC/.test(m.text)) throw new Error('MMS not allowed'); sent.push(['sms', m.to, m.text, m.by, ...(m.attachments ? [m.attachments.map((x) => [x.name, x.contentType])] : [])]); return { id: 'm1', status: 'Queued' }; }, wasHeld: (to, text) => /^HELD/.test(String(text)) };
  const inbox = initMessages(app, { requireAuth: () => {}, db, getBoard: async () => ({ trips: BOARD }), activity: { lookup: async (p) => (String(p).endsWith('0199') ? { role: 'driver', name: 'Ana Diaz' } : { role: 'unknown' }) }, ringcentral, driverLinks, comms, docs, now: () => t });
  return { db, app, sent, appPhones, inbox, at: (ms) => { t = ms; } };
};

test('the drivers on each load, with clean phones; same people regardless of order', () => {
  const l = loadsOf(BOARD);
  assert.deepEqual(l[0], { trip: '626130', truck: '4566', trailer: '7300', drivers: [{ name: 'Carlos Rojas', phone: '3055550101' }, { name: 'Miguel Lopez', phone: '3055550102' }] });
  assert.equal(samePeople([{ phone: '3055550102' }, { phone: '3055550101' }], l[0].drivers), true);
  assert.equal(samePeople([{ phone: '3055550101' }], l[0].drivers), false);
  assert.equal(unreadOf({ inbound: ['a', 'c', 'd'] }, 'b'), 2);
});

test('two dispatchers see the same conversation; each send keeps who sent it; unread is per dispatcher', async () => {
  const h = setup();
  await h.inbox.fromApp('626200', { type: 'reply', from: 'driver app', by: 'Ana Diaz (app)', text: 'At the receiver.', at: '2026-11-04T14:00:00Z', extId: 'a1' });
  let g = await call(h.app, 'GET /truckmate/messages', GEO); let v = await call(h.app, 'GET /truckmate/messages', VAL);
  assert.equal(g.body.threads.length, 1); assert.equal(g.body.threads[0].id, 'p:7865550199');
  assert.equal(g.body.threads[0].unread, 1); assert.equal(v.body.threads[0].unread, 1);
  await call(h.app, 'GET /truckmate/messages/thread/:id', GEO, { params: { id: 'p:7865550199' } });
  g = await call(h.app, 'GET /truckmate/messages', GEO); v = await call(h.app, 'GET /truckmate/messages', VAL);
  assert.equal(g.body.threads[0].unread, 0, 'Geo read it'); assert.equal(v.body.threads[0].unread, 1, 'still unread for Valeria');
  const s = await call(h.app, 'POST /truckmate/messages/send', VAL, { body: { thread: 'p:7865550199', text: 'Thanks Ana', via: 'app', clientId: 'c-1' } });
  assert.equal(s.code, 200); assert.deepEqual(h.sent[0], ['app', '626200', 'Thanks Ana', 'Valeria']);
  assert.deepEqual(h.appPhones[0], ['7865550199'], 'the load\'s driver cells go along, so training mode lets approved drivers through');
  // the load-log echo of our own app send isn't stored twice
  await h.inbox.fromApp('626200', { type: 'text', kind: 'app-message', to: 'driver app', text: 'Thanks Ana', by: 'Valeria' });
  const th = await call(h.app, 'GET /truckmate/messages/thread/:id', GEO, { params: { id: 'p:7865550199' } });
  assert.deepEqual(th.body.messages.map((m) => [m.dir, m.by, m.text]), [['in', 'Ana Diaz (app)', 'At the receiver.'], ['out', 'Valeria', 'Thanks Ana']]);
  // retried send with the same clientId: sent once
  const again = await call(h.app, 'POST /truckmate/messages/send', VAL, { body: { thread: 'p:7865550199', text: 'Thanks Ana', via: 'app', clientId: 'c-1' } });
  assert.equal(again.body.duplicate, true); assert.equal(h.sent.length, 1);
  // a repeated provider event is stored once
  await h.inbox.fromApp('626200', { type: 'reply', from: 'driver app', by: 'Ana Diaz (app)', text: 'At the receiver.', at: '2026-11-04T14:00:00Z', extId: 'a1' });
  assert.equal((await call(h.app, 'GET /truckmate/messages/thread/:id', GEO, { params: { id: 'p:7865550199' } })).body.messages.length, 2);
});

test('team drivers: the load app chat is one group, replies labeled by sender, separate from a driver\'s own thread', async () => {
  const h = setup();
  await h.inbox.fromApp('626130', { type: 'reply', from: 'driver app', by: 'Carlos Rojas (app)', text: 'Received.', extId: 'x1' });
  await h.inbox.fromApp('626130', { type: 'reply', from: 'driver app', by: 'Miguel Lopez (app)', text: 'Confirmed.', extId: 'x2' });
  await h.inbox.fromSms('3055550101', { type: 'reply', from: '3055550101', text: 'Carlos here by text', extId: 's1' });
  const list = (await call(h.app, 'GET /truckmate/messages', GEO)).body.threads;
  const g = list.find((t) => t.kind === 'group');
  assert.equal(list.length, 2); assert.equal(g.name, 'Carlos Rojas + Miguel Lopez'); assert.equal(g.trip, '626130'); assert.equal(g.truck, '4566');
  const th = (await call(h.app, 'GET /truckmate/messages/thread/:id', GEO, { params: { id: g.id } })).body;
  assert.deepEqual(th.messages.map((m) => m.by), ['Carlos Rojas (app)', 'Miguel Lopez (app)']);
  assert.equal(th.can.app.ok, true); assert.equal(th.can.sms.ok, false, 'texting not live yet');
  const s = await call(h.app, 'POST /truckmate/messages/send', GEO, { body: { thread: g.id, text: 'Appointment 8 AM', via: 'app', clientId: 'c-2' } });
  assert.equal(s.code, 200); assert.deepEqual(h.sent[0], ['app', '626130', 'Appointment 8 AM', 'Geo']);
  const sms = await call(h.app, 'POST /truckmate/messages/send', GEO, { body: { thread: g.id, text: 'x', via: 'sms', clientId: 'c-3' } });
  assert.equal(sms.code, 409); assert.equal(h.sent.length, 1, 'nothing texted while texting is not live');
});

test('a group is made only after confirming members; truck/trip only when verified; members never change', async () => {
  const h = setup();
  const one = await call(h.app, 'POST /truckmate/messages/groups', GEO, { body: { members: [{ phone: '3055550101', name: 'Carlos Rojas' }] } });
  assert.equal(one.code, 400);
  const r = await call(h.app, 'POST /truckmate/messages/groups', GEO, { body: { members: [{ phone: '3055550101', name: 'Carlos Rojas', role: 'driver' }, { phone: '3055550102', name: 'Miguel Lopez', role: 'driver' }] } });
  assert.equal(r.body.thread.trip, '626130'); assert.equal(r.body.thread.truck, '4566');
  const mixed = await call(h.app, 'POST /truckmate/messages/groups', GEO, { body: { members: [{ phone: '3055550101', name: 'Carlos' }, { phone: '7865550199', name: 'Ana' }] } });
  assert.equal(mixed.body.thread.trip, null, 'not the drivers of one load: no truck/trip');
  // the load's drivers change: the group keeps its members and can't use that load's app chat any more
  BOARD[0]._samsara.driver2Info = { phone: '3055550999' };
  h.at(Date.parse('2026-11-04T15:01:00Z'));   // past the 30-second load cache: one read starts the refresh
  await call(h.app, 'GET /truckmate/messages/thread/:id', GEO, { params: { id: r.body.thread.id } }); await new Promise((ok) => setImmediate(ok));
  const th = (await call(h.app, 'GET /truckmate/messages/thread/:id', GEO, { params: { id: r.body.thread.id } })).body;
  assert.equal(th.thread.members.length, 2); assert.equal(th.can.app.ok, false);
  BOARD[0]._samsara.driver2Info = { phone: '305-555-0102' };
});

test('texting waits for RingCentral; when live, a text goes on the company line with the dispatcher; failures show as failed', async () => {
  const off = setup();
  const r = await call(off.app, 'POST /truckmate/messages/send', GEO, { body: { phone: '(786) 555-1234', text: 'hi', via: 'sms', clientId: 'c-9' } });
  assert.equal(r.code, 409); assert.match(r.body.error, /RingCentral approves/);
  const on = setup({ live: true });
  const ok = await call(on.app, 'POST /truckmate/messages/send', VAL, { body: { phone: '(786) 555-1234', text: 'hi', via: 'sms', clientId: 'c-10' } });
  assert.equal(ok.code, 200); assert.deepEqual(on.sent[0], ['sms', '7865551234', 'hi', 'Valeria']);
  const consent = await call(on.app, 'POST /truckmate/messages/send', VAL, { body: { phone: '7865550199', text: 'hi', via: 'sms', clientId: 'c-11' } });
  assert.equal(consent.code, 409, 'drivers need recorded consent'); assert.match(consent.body.error, /agreed to texts/);
  // the provider refuses: shown as failed, once; sending again is a new send
  const fail = setup({ live: true });
  const rc = { configFor: async () => ({ fromNumber: '+17867233912' }), sendSms: async () => { throw new Error('Carrier rejected'); } };
  const f2 = fakeApp(); initMessages(f2, { requireAuth: () => {}, db: fail.db, getBoard: async () => ({ trips: [] }), ringcentral: rc, driverLinks: {}, now: () => Date.now() });
  const x = await call(f2, 'POST /truckmate/messages/send', GEO, { body: { phone: '7865551234', text: 'hi', via: 'sms', clientId: 'c-12' } });
  assert.equal(x.code, 502);
  const again = await call(f2, 'POST /truckmate/messages/send', GEO, { body: { phone: '7865551234', text: 'hi', via: 'sms', clientId: 'c-12' } });
  assert.equal(again.body.duplicate, true, 'a repeated request is not sent twice');
  const msgs = (await call(f2, 'GET /truckmate/messages/thread/:id', GEO, { params: { id: 'p:7865551234' } })).body.messages;
  assert.deepEqual(msgs.map((m) => [m.status, m.note]), [['failed', 'Carrier rejected']]);
});

test('only dispatch logins; outsiders get nothing', async () => {
  const h = setup();
  const r = await call(h.app, 'GET /truckmate/messages', OUT);
  assert.equal(r.code, 403);
  assert.equal((await call(h.app, 'GET /truckmate/messages/contacts', OUT)).code, 403);
});

test('contacts: every driver profile (on a load or not), with extra cells', async () => {
  const db = mem(); const app = fakeApp();
  initMessages(app, { requireAuth: () => {}, db, getBoard: async () => ({ trips: BOARD }), drivers: async () => [{ code: 'D9', name: 'Ferney Urrego', phone: '+1 786 555 0300', phones: [{ number: '7865550300', label: 'Samsara' }, { number: '305-555-0301', label: 'Wife' }], truck: '2619' }] });
  const r = (await call(app, 'GET /truckmate/messages/contacts', GEO, { query: { q: 'ferne' } })).body;
  assert.deepEqual(r.contacts.map((c) => [c.name, c.phone, c.truck]), [['Ferney Urrego', '7865550300', '2619'], ['Ferney Urrego', '3055550301', '2619']]);
});

test('contacts: drivers with truck and trip; a new 10-digit number can be texted', async () => {
  const h = setup();
  const r = (await call(h.app, 'GET /truckmate/messages/contacts', GEO, { query: { q: '4566' } })).body;
  assert.deepEqual(r.contacts.map((c) => c.name), ['Carlos Rojas', 'Miguel Lopez']);
  assert.equal((await call(h.app, 'GET /truckmate/messages/contacts', GEO, { query: { q: '(954) 555-0000' } })).body.newNumber, '9545550000');
  const pins = await call(h.app, 'PUT /truckmate/messages/pins', GEO, { body: { pins: ['p:3055550101', 'junk', 'g:abcdef0123'] } });
  assert.deepEqual(pins.body.pins, ['p:3055550101', 'g:abcdef0123']);
});

test('a truck search offers its team drivers as one group; the same group is reused', async () => {
  const h = setup();
  const r = (await call(h.app, 'GET /truckmate/messages/contacts', GEO, { query: { q: '4566' } })).body;
  assert.deepEqual(r.teams.map((t) => [t.truck, t.trip, t.drivers.map((d) => d.name)]), [['4566', '626130', ['Carlos Rojas', 'Miguel Lopez']]]);
  assert.deepEqual((await call(h.app, 'GET /truckmate/messages/contacts', GEO, { query: { q: '2403' } })).body.teams, [], 'one driver: no team');
  const a = await call(h.app, 'POST /truckmate/messages/groups', GEO, { body: { members: r.teams[0].drivers.map((d) => ({ ...d, role: 'driver' })), trip: '626130' } });
  const b = await call(h.app, 'POST /truckmate/messages/groups', VAL, { body: { members: r.teams[0].drivers.map((d) => ({ ...d, role: 'driver' })), trip: '626130' } });
  assert.equal(b.body.existing, true); assert.equal(a.body.thread.id, b.body.thread.id);
});

test('pictures and PDFs: stored, sent with the app message, shown on the thread; by text the picture itself (a PDF as a link); a photo-only message is fine', async () => {
  const stored = [];
  const docs = { storeDocs: async ({ kind, files }) => { stored.push([kind, files.map((f) => f.filename)]); return files.map((f, i) => ({ id: 500 + i, fileIndex: i })); } };
  const h = setup({ docs });
  const files = [{ filename: 'door.jpg', mediaType: 'image/jpeg', dataBase64: 'AAAA' }, { filename: 'ratecon.pdf', mediaType: 'application/pdf', dataBase64: 'BBBB' }];
  const r = await call(h.app, 'POST /truckmate/messages/send', GEO, { body: { thread: 'p:7865550199', text: '', files, via: 'app', clientId: 'f-1' } });
  assert.equal(r.code, 200);
  assert.deepEqual(stored, [['message', ['door.jpg', 'ratecon.pdf']]]);
  assert.deepEqual(h.sent[0], ['app', '626200', '', 'Geo', ['500', '501']]);
  assert.deepEqual(r.body.message.files, [{ id: '500', name: 'door.jpg', type: 'image/jpeg' }, { id: '501', name: 'ratecon.pdf', type: 'application/pdf' }]);
  const list = (await call(h.app, 'GET /truckmate/messages', GEO)).body.threads;
  assert.equal(list[0].last.text, '📎 2 attachments');
  const live = setup({ live: true, docs });
  const sms = await call(live.app, 'POST /truckmate/messages/send', GEO, { body: { phone: '7865551234', text: 'hi', files, via: 'sms', clientId: 'f-2' } });
  // Dec 2: by text the picture goes as the picture itself (MMS); a PDF still goes as a link that opens it
  assert.equal(sms.code, 200);
  const smsSent = live.sent.find((x) => x[0] === 'sms');
  assert.match(smsSent[2], /^hi\n📄 File: https:\/\/tagalong-backend-fdzx\.onrender\.com\/m\/f\/\S+$/);
  assert.deepEqual(smsSent[4], [['door.jpg', 'image/jpeg']]);
  // the picture message is refused → the same text goes with a link for the picture too
  const fb = await call(live.app, 'POST /truckmate/messages/send', GEO, { body: { phone: '7865551234', text: 'FAILPIC', files, via: 'sms', clientId: 'f-3' } });
  assert.equal(fb.code, 200);
  assert.match(live.sent.filter((x) => x[0] === 'sms').at(-1)[2], /^FAILPIC\n📷 Picture: https:\/\/\S+\n📄 File: https:\/\/\S+$/);
  assert.equal(sms.body.message.text, 'hi'); assert.equal(sms.body.message.files.length, 2);
  // a driver's photo from the app lands on the thread with its file
  await h.inbox.fromApp('626200', { type: 'reply', from: 'driver app', by: 'Ana Diaz (app)', text: 'Seal [1 photo]', docIds: ['777'], extId: 'p1' });
  const th = (await call(h.app, 'GET /truckmate/messages/thread/:id', GEO, { params: { id: 'p:7865550199' } })).body.messages;
  assert.deepEqual([th[1].text, th[1].files], ['Seal', [{ id: '777' }]]);
});

test('a load without a driver-app chat: it is opened on the first send, then the message goes', async () => {
  const db = { enabled: true }; const h = setup();
  let linked = false; const sent = [];
  const app = fakeApp();
  initMessages(app, { requireAuth: () => {}, db: h.db, getBoard: async () => ({ trips: BOARD }), activity: { lookup: async () => ({ role: 'driver', name: 'Ana Diaz' }) }, ringcentral: { configFor: async () => ({}) },
    driverLinks: { messageDriver: async (site, trip, text) => { if (!linked) return { skipped: 'no active driver link on this load' }; sent.push([trip, text]); return { sent: true, via: 'app (shows when opened)' }; }, ensureDocsLink: async (site, trip) => { linked = trip; return 'https://x/t/abc'; } },
    now: () => Date.now() });
  const r = await call(app, 'POST /truckmate/messages/send', GEO, { body: { thread: 'p:7865550199', text: 'test', via: 'app', clientId: 'l-1' } });
  assert.equal(r.code, 200); assert.equal(linked, '626200'); assert.deepEqual(sent, [['626200', 'test']]);
  assert.equal(r.body.message.note, 'app (shows when opened)');
  void db;
});

test('contacts: drivers first, then team, brokers, customers; note-like names last; words in any order', () => {

  const list = [{ name: '**ALEX, alexp', role: 'customer' }, { name: 'Ana Diaz', role: 'driver' }, { name: 'Bob', role: 'broker' }, { name: '1800 FLOWERS', role: 'customer' }, { name: 'Adrian Hernandez', role: 'driver' }, { name: 'Maria', role: 'team' }, { name: 'ACME', role: 'customer' }];
  assert.deepEqual(rankContacts(list).map((c) => c.name), ['Adrian Hernandez', 'Ana Diaz', 'Maria', 'Bob', 'ACME', '**ALEX, alexp', '1800 FLOWERS']);
  assert.equal(contactMatches({ name: 'Rene Jose Garcia', phone: '3055550100' }, 'jose rene'), true);
  assert.equal(contactMatches({ name: 'Rene Valle', phone: '3055550100' }, 'jose rene'), false);
  assert.equal(contactMatches({ name: 'X', phone: '3055550100' }, '555-01'), true);
});

test('the ⋮ menu: rename a group; delete takes it off everyone\'s list (and pins) until someone writes again', async () => {
  const h = setup();
  const g = (await call(h.app, 'POST /truckmate/messages/groups', GEO, { body: { members: [{ phone: '3055550101', name: 'Carlos Rojas' }, { phone: '3055550102', name: 'Miguel Lopez' }] } })).body.thread;
  assert.equal((await call(h.app, 'POST /truckmate/messages/thread/:id/rename', GEO, { params: { id: g.id }, body: { name: '  Truck 4566 team ' } })).body.name, 'Truck 4566 team');
  assert.equal((await call(h.app, 'POST /truckmate/messages/thread/:id/rename', GEO, { params: { id: 'p:7865550199' }, body: { name: 'x y' } })).code, 400);
  assert.equal((await call(h.app, 'GET /truckmate/messages', VAL)).body.threads.find((t) => t.id === g.id).name, 'Truck 4566 team');
  await call(h.app, 'PUT /truckmate/messages/pins', VAL, { body: { pins: [g.id] } });
  assert.equal((await call(h.app, 'POST /truckmate/messages/thread/:id/delete', GEO, { params: { id: g.id } })).code, 200);
  const after = (await call(h.app, 'GET /truckmate/messages', VAL)).body;
  assert.equal(after.threads.some((t) => t.id === g.id), false); assert.deepEqual(after.pins, []);
  assert.equal(h.db.s['taMsgThreads:florida-beauty'][g.id].deleted.by, 'Geo', 'kept on record');
  await h.inbox.add(h.db.s['taMsgThreads:florida-beauty'][g.id], { dir: 'in', via: 'app', text: 'Back again', by: 'Carlos Rojas (app)' });
  assert.equal((await call(h.app, 'GET /truckmate/messages', VAL)).body.threads.some((t) => t.id === g.id), true);
});

test('company drivers signed the text agreement at hire: every cell on the driver list is on file (new ones too); STOP and existing entries are kept', async () => {
  const db = mem();
  db.s.taSmsOptOut = { 3055550303: { at: '2026-11-01T00:00:00Z', text: 'STOP' } };
  db.s['taSmsConsent:florida-beauty'] = { 3055550101: { by: 'Gio', at: '2026-10-01T00:00:00Z', how: 'verbal' } };
  let list = [{ code: '0986', name: 'Frank U', phone: '3055550101', phones: [{ number: '3055550101' }, { number: '7865550102' }] }, { code: '1200', name: 'Stopped Driver', phone: '3055550303', phones: [{ number: '3055550303' }] }, { code: '1300', name: 'No Cell', phone: null, phones: [] }];
  const inbox = initMessages(fakeApp(), { requireAuth: () => {}, db, drivers: async () => list, now: () => Date.parse('2026-11-05T17:00:00Z') });
  assert.equal(await inbox.companyConsent(), 1);
  const c = db.s['taSmsConsent:florida-beauty'];
  assert.deepEqual(c['3055550101'], { by: 'Gio', at: '2026-10-01T00:00:00Z', how: 'verbal' }, 'their own entry stays');
  assert.deepEqual(c['7865550102'], { by: 'Nadim Tellez', how: 'signed text agreement at hire (company driver)', at: '2026-11-05T17:00:00.000Z', confirmSentAt: 'not sent: signed at hire', name: 'Frank U' });
  assert.equal(c['3055550303'], undefined, 'replied STOP: stays off');
  list = [...list, { code: '1400', name: 'New Hire', phone: '9545550404', phones: [{ number: '+1 (954) 555-0404' }] }];
  assert.equal(await inbox.companyConsent(), 1, 'a new driver is covered on the next run');
  assert.equal(db.s['taSmsConsent:florida-beauty']['9545550404'].name, 'New Hire');
});

test('a text Jarvis tried that training mode held never shows in the inbox (it never went out); a sent one does', async () => {
  const h = setup({ live: true });
  await h.inbox.fromSms('7865550199', { type: 'text', to: '7865550199', text: 'HELD reefer photo reminder', at: '2026-11-05T19:00:00Z', by: 'Jarvis (reefer temp photos)' });
  await h.inbox.fromSms('7865550199', { type: 'text', to: '7865550199', text: 'Real text', at: '2026-11-05T19:01:00Z', by: 'Jarvis' });
  const v = await call(h.app, 'GET /truckmate/messages/thread/:id', GEO, { params: { id: 'p:7865550199' } });
  assert.deepEqual(v.body.messages.map((m) => [m.text, m.status]), [['Real text', 'sent']]);
  await h.inbox.fromApp('626200', { type: 'text', to: 'driver app', kind: 'app-message', text: 'Held app ask', held: true, by: 'Jarvis' });
  const after = await call(h.app, 'GET /truckmate/messages/thread/:id', GEO, { params: { id: 'p:7865550199' } });
  assert.ok(!after.body.messages.some((m) => m.text === 'Held app ask'), 'a held app message is not shown either');
});

test('group text: once texting is live and everyone agreed to texts, the same text goes to each person from the company number', async () => {
  const h = setup({ live: true });
  await h.inbox.fromApp('626130', { type: 'reply', from: 'driver app', by: 'Carlos Rojas (app)', text: 'Received.', extId: 'x1' });
  const g = (await call(h.app, 'GET /truckmate/messages', GEO)).body.threads.find((t) => t.kind === 'group');
  // Miguel's agreement isn't on file yet: named
  await h.db.set('taSmsConsent:florida-beauty', { 3055550101: { by: 'Nadim Tellez', how: 'signed at hire' } });
  let th = (await call(h.app, 'GET /truckmate/messages/thread/:id', GEO, { params: { id: g.id } })).body;
  assert.equal(th.can.sms.ok, false); assert.match(th.can.sms.why, /Miguel Lopez agreed to texts/);
  await h.db.set('taSmsConsent:florida-beauty', { 3055550101: { by: 'Nadim Tellez' }, 3055550102: { by: 'Nadim Tellez' } });
  th = (await call(h.app, 'GET /truckmate/messages/thread/:id', GEO, { params: { id: g.id } })).body;
  assert.equal(th.can.sms.ok, true);
  const s = await call(h.app, 'POST /truckmate/messages/send', GEO, { body: { thread: g.id, text: 'Appointment moved to 9 AM', via: 'sms', clientId: 'c-9' } });
  assert.equal(s.code, 200);
  assert.deepEqual(h.sent.filter((x) => x[0] === 'sms').map((x) => [x[1], x[2]]), [['3055550101', 'Appointment moved to 9 AM'], ['3055550102', 'Appointment moved to 9 AM']]);
  assert.equal(s.body.message.status, 'sent'); assert.match(s.body.message.note, /texted each person \(2 of 2\)/);
  // the group text shows only in the group, not in Carlos's own conversation (comms hands each copy back tagged with the group)
  await h.inbox.fromSms('3055550101', { type: 'text', to: '3055550101', text: 'Appointment moved to 9 AM', by: 'Nadim Tellez', group: g.id });
  const own = (await call(h.app, 'GET /truckmate/messages', GEO)).body.threads.find((t) => t.id === 'p:3055550101');
  assert.ok(!own || !/Appointment moved/.test((own.last || {}).text || ''), 'not in his own conversation');
  // his text reply goes back to the group…
  await h.inbox.fromSms('3055550101', { type: 'reply', from: '3055550101', text: 'Copy 9 AM', extId: 'gr1' });
  let gm = (await call(h.app, 'GET /truckmate/messages/thread/:id', GEO, { params: { id: g.id } })).body.messages;
  assert.equal(gm[gm.length - 1].text, 'Copy 9 AM'); assert.equal(gm[gm.length - 1].dir, 'in');
  // …until dispatch texts him one-on-one: then his replies come back to his own conversation
  await h.inbox.fromSms('3055550101', { type: 'text', to: '3055550101', text: 'Just you: call me', by: 'Nadim Tellez' });
  await h.inbox.fromSms('3055550101', { type: 'reply', from: '3055550101', text: 'Calling', extId: 'gr2' });
  gm = (await call(h.app, 'GET /truckmate/messages/thread/:id', GEO, { params: { id: g.id } })).body.messages;
  assert.ok(!gm.some((m) => m.text === 'Calling'));
  const mine = (await call(h.app, 'GET /truckmate/messages/thread/:id', GEO, { params: { id: 'p:3055550101' } })).body.messages;
  assert.deepEqual(mine.map((m) => m.text).slice(-2), ['Just you: call me', 'Calling']);
  // nothing recorded (a group text from before): the conversation dispatch last texted him in decides
  await h.db.set('taMsgReplyTo', {});
  await call(h.app, 'POST /truckmate/messages/send', GEO, { body: { thread: g.id, text: 'Group: dock 4', via: 'sms', clientId: 'c-20' } });
  await h.db.set('taMsgReplyTo', {});
  await h.inbox.fromSms('3055550102', { type: 'reply', from: '3055550102', text: 'Miguel ok', extId: 'gr3' });
  gm = (await call(h.app, 'GET /truckmate/messages/thread/:id', GEO, { params: { id: g.id } })).body.messages;
  assert.equal(gm[gm.length - 1].text, 'Miguel ok', 'back to the group');
});

test('conversations go newest first by the last message in or out; a message logged without a time never sticks to the top', async () => {
  const h = setup({ live: true });
  await h.inbox.fromSms('7865550199', { type: 'text', to: '7865550199', text: 'Jarvis reminder with no time', by: 'Jarvis' });   // no `at`: "now"
  h.at(Date.parse('2026-11-05T20:00:00Z'));
  await h.inbox.fromSms('3055040711', { type: 'reply', from: '3055040711', text: 'Yes copy', at: '2026-11-05T20:00:00Z', extId: 'y1' });
  const list = (await call(h.app, 'GET /truckmate/messages', GEO)).body.threads;
  assert.equal(list[0].phone, '3055040711', 'the newest text is on top');
  assert.ok(!Number.isNaN(Date.parse(list[1].last.at)), 'the reminder has a real time');
  // a conversation stored earlier with a bad time doesn't jump the list, and the next message fixes it
  await h.db.update('taMsgThreads:florida-beauty', (cur) => ({ ...cur, 'p:7865550199': { ...cur['p:7865550199'], last: { ...cur['p:7865550199'].last, at: undefined } } }), {});
  const fixed = (await call(h.app, 'GET /truckmate/messages', GEO)).body.threads;
  assert.equal(fixed[0].phone, '3055040711');
  assert.equal(fixed[1].last.at, '2026-11-04T15:00:00.000Z', 'repaired from its own history');
  h.at(Date.parse('2026-11-05T20:05:00Z'));
  await h.inbox.fromSms('7865550199', { type: 'reply', from: '7865550199', text: 'Sent the photo', at: '2026-11-05T20:05:00Z', extId: 'y2' });
  assert.equal((await call(h.app, 'GET /truckmate/messages', GEO)).body.threads[0].phone, '7865550199');
});

test('peek: the inbox loading a conversation in the background never marks it read; opening it does', async () => {
  const h = setup();
  await h.inbox.fromSms('7865550199', { type: 'reply', from: '7865550199', text: 'Arrived', at: '2026-11-04T15:00:00Z', extId: 'pk1' });
  const unread = async () => (await call(h.app, 'GET /truckmate/messages', GEO)).body.threads.find((t) => t.phone === '7865550199').unread;
  assert.equal(await unread(), 1);
  await call(h.app, 'GET /truckmate/messages/thread/:id', GEO, { params: { id: 'p:7865550199' }, query: { peek: '1' } });
  assert.equal(await unread(), 1, 'still unread after a peek');
  await call(h.app, 'GET /truckmate/messages/thread/:id', GEO, { params: { id: 'p:7865550199' } });
  assert.equal(await unread(), 0);
});

test('admins move misplaced messages to the right conversation, or take out duplicates; nothing is sent', async () => {
  const h = setup({ live: true });
  const ADMIN = { id: 'a1', name: 'Nadim Tellez', role: 'admin' };
  await h.inbox.fromSms('3055550101', { type: 'text', to: '3055550101', text: 'Old group copy', by: 'Giovanni', extId: 'x1' });
  await h.inbox.fromSms('3055550101', { type: 'reply', from: '3055550101', text: 'Ok', extId: 'x2' });
  await h.inbox.add({ id: 'g:aaaaaaaaaa', kind: 'group', members: [{ phone: '3055550101' }, { phone: '3055550102' }], name: 'Team' }, { dir: 'out', via: 'sms', text: 'Old group copy', by: 'Giovanni' });
  const own = (await call(h.app, 'GET /truckmate/messages/thread/:id', ADMIN, { params: { id: 'p:3055550101' } })).body.messages;
  const [copy, ok] = own.map((m) => m.id);
  assert.equal((await call(h.app, 'POST /admin/messages/move', GEO, { body: { from: 'p:3055550101', ids: [copy] } })).code, 403, 'admins only');
  const r1 = await call(h.app, 'POST /admin/messages/move', ADMIN, { body: { from: 'p:3055550101', ids: [copy] } });
  assert.equal(r1.body.moved, 1);
  const r2 = await call(h.app, 'POST /admin/messages/move', ADMIN, { body: { from: 'p:3055550101', to: 'g:aaaaaaaaaa', ids: [ok] } });
  assert.equal(r2.body.moved, 1);
  assert.deepEqual((await call(h.app, 'GET /truckmate/messages/thread/:id', ADMIN, { params: { id: 'p:3055550101' } })).body.messages, []);
  const g = (await call(h.app, 'GET /truckmate/messages/thread/:id', ADMIN, { params: { id: 'g:aaaaaaaaaa' } })).body.messages;
  assert.deepEqual(g.map((m) => m.text), ['Old group copy', 'Ok']);
  const list = (await call(h.app, 'GET /truckmate/messages', ADMIN)).body.threads;
  assert.equal(list.find((t) => t.id === 'g:aaaaaaaaaa').last.text, 'Ok');
  assert.equal(h.sent.length, 0, 'nothing sent');
});

test('live: an open console gets each incoming message the moment it is stored; our own sends are not pushed', async () => {
  const h = setup({ live: true });
  const chunks = []; let closeFn = null;
  const res = { set() { return this; }, flushHeaders() {}, write(x) { chunks.push(x); return true; }, flush() {}, status() { return this; }, json() {} };
  const req = { user: GEO, on: (ev, fn) => { if (ev === 'close') closeFn = fn; } };
  h.app.r['GET /truckmate/messages/stream'](req, res);
  assert.match(chunks[0], /^: live/);
  await h.inbox.fromSms('7865550199', { type: 'reply', from: '7865550199', text: 'Llegué al receiver', extId: 'live1' });
  const ev = chunks.find((c) => c.startsWith('event: text'));
  assert.ok(ev, 'pushed at once');
  const data = JSON.parse(ev.split('data: ')[1]);
  assert.deepEqual([data.thread, data.text, data.name], ['p:7865550199', 'Llegué al receiver', 'Ana Diaz']);
  await h.inbox.fromSms('7865550199', { type: 'text', to: '7865550199', text: 'Ok, thanks', by: 'Geo', extId: 'live2' });
  assert.equal(chunks.filter((c) => c.startsWith('event: text')).length, 1, 'outgoing messages are not pushed');
  closeFn();
  await h.inbox.fromSms('7865550199', { type: 'reply', from: '7865550199', text: 'Again', extId: 'live3' });
  assert.equal(chunks.filter((c) => c.startsWith('event: text')).length, 1, 'a closed console gets nothing');
});

test('a long text (a load message with many stops) goes in numbered parts under 1,000 characters, cut at line breaks', async () => {
  const { smsParts } = await import('../messages.js');
  assert.deepEqual(smsParts('short'), ['short']);
  const long = Array.from({ length: 60 }, (_, i) => `DELIVERY #${i}: SOME STORE, 1 MAIN ST, TOWN, FL 33000`).join('\n');
  const parts = smsParts(long);
  assert.ok(parts.length >= 3); assert.ok(parts.every((p) => p.length <= 1000));
  assert.match(parts[0], /\(1\/\d\)$/); assert.ok(parts[0].startsWith('DELIVERY #0:'));
  assert.equal(parts.map((p) => p.replace(/\n\(\d+\/\d+\)$/, '')).join('\n'), long);
});
