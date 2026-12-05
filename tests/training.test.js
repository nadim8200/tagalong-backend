import test from 'node:test';
import assert from 'node:assert/strict';
import { initTraining, redirectEmail, heldCopy, sentByHand, asStatusAsk, asLive } from '../training.js';
import { sender } from '../ringcentral.js';

function memDb() { const m = new Map(); return { enabled: true, get: async (k, fb) => (m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : fb), set: async (k, v) => m.set(k, JSON.parse(JSON.stringify(v))) }; }

test('training: emails go to the test addresses with who they were for; texts / calls are held and copied', async () => {
  const r = redirectEmail({ to: ['ops@broker.com'], subject: 'Location update — Load 1', html: '<p>hi</p>' }, ['test1@floridabeauty.us', 'test2@floridabeauty.us']);
  assert.deepEqual(r.to, ['test1@floridabeauty.us', 'test2@floridabeauty.us']);
  assert.match(r.subject, /^\[TRAINING → ops@broker\.com\] Location update/);
  assert.match(r.html, /would have gone to: <b>ops@broker\.com/);
  assert.match(heldCopy('text', { to: '+13055550117', text: 'Pick up at 9', trip: '623869' }).subject, /would have texted \+13055550117 · load 623869/);

  const db = memDb(); const sent = []; const routes = {};
  const app = { get: (p, ...h) => { routes[`GET ${p}`] = h.at(-1); }, put: (p, ...h) => { routes[`PUT ${p}`] = h.at(-1); } };
  const t = initTraining(app, { requireAuth: (q, s, n) => n(), requireAdmin: (q, s, n) => n(), db, sendDirect: async (m) => { sent.push(m); } });
  // off: everything passes through untouched
  assert.deepEqual(await t.mailGuard({ to: ['a@x.com'], subject: 's', html: '' }), { to: ['a@x.com'], subject: 's', html: '' });
  assert.equal(await t.hold('text', { to: '+1305', text: 'x' }), null);
  let out; let code = 200; const res = { status(c) { code = c; return this; }, json(j) { out = j; } };
  await routes['PUT /admin/training']({ body: { on: true, to: [] } }, res);
  assert.equal(code, 400, 'needs a test email');
  await routes['PUT /admin/training']({ body: { on: true, to: ['Test1@FloridaBeauty.us', 'test2@floridabeauty.us'] }, user: { name: 'Nadim' } }, res);
  assert.deepEqual(out.to, ['test1@floridabeauty.us', 'test2@floridabeauty.us']);
  assert.deepEqual((await t.mailGuard({ to: ['ops@broker.com'], subject: 'S', html: '' })).to, ['test1@floridabeauty.us', 'test2@floridabeauty.us']);
  const held = await t.hold('call', { to: '+13055550117', trip: '623869', purpose: 'pickup check' });
  assert.equal(held.training, true);
  assert.equal(sent.length, 1); assert.match(sent[0].subject, /would have called/);
  // held texts are dropped quietly: no copy email, until an admin turns text copies on
  const quiet = await t.hold('text', { to: '+13055550117', text: 'Pick up at 9', trip: '623869' });
  assert.equal(quiet.training, true); assert.equal(quiet.quiet, true); assert.equal(sent.length, 1);
  await routes['PUT /admin/training']({ body: { textCopies: true } }, res);
  assert.equal(out.textCopies, true); assert.equal(out.on, true);
  await t.hold('text', { to: '+13055550117', text: 'Pick up at 9', trip: '623869' });
  assert.equal(sent.length, 2); assert.match(sent[1].subject, /would have texted/);
  await routes['GET /truckmate/training']({ user: { admin: true } }, res);
  assert.equal(out.on, true); assert.equal(out.show, true);
  // only the platform admin can tell: a dispatcher or company admin sees nothing, and no addresses
  await routes['GET /truckmate/training']({ user: { role: 'dispatcher', companyAdmin: true } }, res);
  assert.deepEqual([out.on, out.show, out.to.length, out.allow.length], [false, false, 0, 0]);
});

import { guardWithAllow, allowedMatch, DEFAULT_ALLOW } from '../training.js';
test('training mode: approved staff (Ronen) get Jarvis\'s email for real; everyone else is still redirected', () => {
  assert.ok(DEFAULT_ALLOW.includes('ronen@floridabeauty.us'));
  const only = guardWithAllow({ to: ['Ronen@floridabeauty.us'], subject: 'Trip manifest', html: '<p>x</p>' }, ['ntellez@floridabeauty.us'], DEFAULT_ALLOW);
  assert.deepEqual(only.to, ['Ronen@floridabeauty.us']); assert.equal(only.subject, 'Trip manifest');
  const mixed = guardWithAllow({ to: ['ops@broker.com', 'ronen@floridabeauty.us'], subject: 'Update', html: '<p>x</p>' }, ['ntellez@floridabeauty.us'], DEFAULT_ALLOW);
  assert.deepEqual(mixed.to, ['ntellez@floridabeauty.us', 'ronen@floridabeauty.us']); assert.match(mixed.subject, /^\[TRAINING → ops@broker\.com\]/);
  const other = guardWithAllow({ to: ['ops@broker.com'], subject: 'Update', html: '' }, ['ntellez@floridabeauty.us'], DEFAULT_ALLOW);
  assert.deepEqual(other.to, ['ntellez@floridabeauty.us']);
  assert.equal(allowedMatch(['305-555-0100'], '+13055550100'), true);
});

test('training: a dispatcher\'s own texts / app messages go to anyone; what Jarvis sends on its own reaches only Nadim', async () => {
  const db = memDb(); const app = { get: () => {}, put: () => {} };
  await db.set('taTrainingMode', { on: true, to: ['ntellez@floridabeauty.us'], allow: ['7863142671', 'ronen@floridabeauty.us'] });
  const t = initTraining(app, { requireAuth: (q, s, n) => n(), requireAdmin: (q, s, n) => n(), db, sendDirect: async () => {} });
  assert.ok(await t.active());
  // sent by hand (the send routes run inside sentByHand): out for real, to any number
  await new Promise((done) => sentByHand({}, {}, async () => {
    assert.equal(await t.hold('text', { to: '+17865682446', text: 'hi' }), null, 'any number, by hand');
    assert.equal(await t.hold('app', { to: 'driver 1344', phones: ['7865682446'], text: 'x' }), null, 'app message by hand');
    assert.equal(await t.hold('call', { to: '7865682446', text: 'x' }), null, 'a call a dispatcher starts goes out too');
    done();
  }));
  // any screen a signed-in dispatcher uses (the request carries who they are): nothing is held
  await new Promise((done) => sender.run({ user: { name: 'Giovanni', role: 'dispatcher' } }, async () => {
    assert.equal(await t.hold('text', { to: '+17863283645', text: 'tracking link' }), null, 'tracking text from the trip card');
    done();
  }));
  // a driver's own app request is not a dispatcher: what it sets off stays Jarvis's
  await new Promise((done) => sender.run({ user: { name: 'Ferney', role: 'driver' } }, async () => {
    assert.equal((await t.hold('text', { to: '+17865682446', text: 'x' })).held, 'text');
    done();
  }));
  // Jarvis on its own: only Nadim's cell — not Ferney (still on the email allow list), not anyone else
  assert.equal(await t.hold('text', { to: '(305) 504-0711', text: 'temp alert' }), null, 'Nadim: goes out');
  assert.equal((await t.hold('app', { to: 'driver 986', phones: ['(786) 314-2671'], text: 'Is load 627549 delivered?' })).held, 'app', 'Ferney: Jarvis push held');
  assert.equal((await t.hold('text', { to: '+13052063095', text: 'hi' })).held, 'text', 'Ronen: held');
  // Jarvis's status-check pushes ("Delivered?", "Rolling to your pickup?") go to every driver's app; the same ask by text stays held
  assert.equal(await asStatusAsk(() => t.hold('app', { to: 'driver 1344', phones: ['7865682446'], text: 'Is load 627549 delivered?' })), null, 'status push: out');
  assert.equal((await asStatusAsk(() => t.hold('text', { to: '7865682446', text: 'Delivered?' }))).held, 'text', 'status text: held');
});

test('training: callback requests are live — their email, texts and calls go out for real; other emails stay redirected', async () => {
  const db = memDb(); const app = { get: () => {}, put: () => {} };
  await db.set('taTrainingMode', { on: true, to: ['ntellez@floridabeauty.us'], allow: ['ntellez@floridabeauty.us'] });
  const t = initTraining(app, { requireAuth: (q, s, n) => n(), requireAdmin: (q, s, n) => n(), db, sendDirect: async () => {} });
  const mail = { to: ['giovanni@floridabeauty.us'], subject: 'Call back Test Driver', html: '<p>x</p>' };
  const live = await asLive(async () => ({ m: await t.mailGuard(mail), text: await t.hold('text', { to: '3055550100', text: 'Call back' }), call: await t.hold('call', { to: '3055550100' }) }));
  assert.deepEqual(live.m.to, ['giovanni@floridabeauty.us']); assert.equal(live.text, null); assert.equal(live.call, null);
  assert.deepEqual((await t.mailGuard(mail)).to, ['ntellez@floridabeauty.us'], 'anything else: still to the test address');
});

test('quiet (Dec 4): Jarvis emails only Nadim would get are skipped and logged; wrong-site, live and sign-in emails still go; no copies', async () => {
  const db = memDb(); db.update = async (k, fn, fb) => { const v = fn(await db.get(k, fb)); await db.set(k, v); return v; }; const routes = {}; const sent = [];
  const app = { get: (p, ...h) => { routes[`GET ${p}`] = h.at(-1); }, put: (p, ...h) => { routes[`PUT ${p}`] = h.at(-1); } };
  const t = initTraining(app, { requireAuth: (q, s, n) => n(), requireAdmin: (q, s, n) => n(), db, sendDirect: async (m) => { sent.push(m); } });
  const me = ['ntellez@floridabeauty.us'];
  assert.equal(await t.quietCheck({ subject: 'Late' }, me), null, 'off: as before');
  await routes['PUT /admin/training']({ body: { on: true, to: me, quiet: true } }, { json() {}, status() { return this; } });
  assert.equal(await t.quietCheck({ subject: '[TRAINING → ops@broker.com] Late' }, me), 'skip');
  assert.equal(await t.quietCheck({ subject: 'Wrong site', kind: 'wrong-site' }, me), null);
  assert.equal(await t.quietCheck({ subject: 'Reset your Dynamic Dispatch password' }, me), null);
  assert.equal(await asLive(() => t.quietCheck({ subject: 'Call back' }, ['ana@floridabeauty.us'])), 'nocopy');
  assert.equal(await t.quietCheck({ subject: 'Rundown' }, ['ronen@floridabeauty.us']), 'nocopy', 'a real person still gets it, without the copy');
  assert.equal(await sender.run({ user: { email: 'ntellez@floridabeauty.us', admin: true } }, () => t.quietCheck({ subject: '[EXAMPLE] x' }, me)), null, 'asked for it himself');
  assert.deepEqual(await t.hold('call', { to: '3055550100' }), { training: true, held: 'call', to: '3055550100', quiet: true }); assert.equal(sent.length, 0, 'no "would have called" email');
  await new Promise((r) => setTimeout(r, 5));
  assert.equal((await db.get('taQuietMail', []))[0].subject, '[TRAINING → ops@broker.com] Late');
});
