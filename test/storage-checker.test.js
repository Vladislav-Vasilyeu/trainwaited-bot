import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SubscriptionStore } from '../src/storage.js';
import { SubscriptionChecker } from '../src/checker.js';
import { subscription } from './helpers.js';

export async function makeStore(t) {
  const dir = await mkdtemp(join(tmpdir(), 'trainwaited-v2-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new SubscriptionStore(join(dir, 'subscriptions.json'), { today: () => '2026-12-03' });
  return { store, dir };
}

test('reads Python v1 JSON, backs up once, expires old records and preserves fields', async t => {
  const { store, dir } = await makeStore(t);
  const legacy = { '123': [{ ...subscription(), from_exp: null, to_exp: null, departure: '07:04' }, { ...subscription(), id: 'expired', date: '2020-01-01' }] };
  const text = JSON.stringify(legacy);
  await writeFile(store.file, text);
  await store.load();
  assert.equal(store.list('123').length, 1);
  assert.equal(store.list('123')[0].departure, '07:04');
  assert.equal(await readFile(`${store.file}.pre-v2.bak`, 'utf8'), text);
  const clone = store.list('123'); clone[0].notified = true;
  assert.equal(store.find('123', 'legacy01').notified, false);
  assert.equal((await readdir(dir)).filter(name => name.endsWith('.tmp')).length, 0);
});

test('corrupt subscription files fail without replacing data', async t => {
  const { store } = await makeStore(t);
  await writeFile(store.file, '{');
  await assert.rejects(store.load());
  assert.equal(await readFile(store.file, 'utf8'), '{');
});

test('serialized concurrent creates do not lose updates; duplicate active subscriptions coalesce', async t => {
  const { store } = await makeStore(t);
  await Promise.all(Array.from({ length: 20 }, (_, i) => store.create(String(i + 1), subscription())));
  assert.equal(store.active().length, 20);
  const [a, b] = await Promise.all([store.create('50', subscription()), store.create('50', subscription())]);
  assert.equal(a.id, b.id);
  await store.update('50', a.id, { notified: true });
  const second = await store.create('50', subscription());
  assert.notEqual(a.id, second.id);
  const loaded = new SubscriptionStore(store.file, { today: () => '2026-12-03' });
  await loaded.load();
  assert.equal(loaded.list('50').length, 2);
});

test('only the owner can read, update or delete their subscription', async t => {
  const { store } = await makeStore(t);
  const sub = await store.create('123', subscription());
  assert.equal(store.find('456', sub.id), undefined);
  assert.equal(await store.remove('456', sub.id), false);
  assert.equal(await store.update('456', sub.id, { notified: true }), false);
  assert.equal(await store.remove('123', sub.id), true);
});

test('a successful notification is saved once despite overlapping manual/background checks', async t => {
  const { store } = await makeStore(t);
  const sub = await store.create('123', subscription());
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let calls = 0, sent = 0;
  const checker = new SubscriptionChecker({ store, railway: { checkTickets: async () => { calls++; await gate; return { status: 'tickets' }; } }, notify: async () => { sent++; } });
  const a = checker.check('123', sub.id);
  const b = checker.check('123', sub.id, { manual: true });
  release(); await Promise.all([a, b]);
  assert.equal(calls, 1); assert.equal(sent, 1);
  assert.equal(store.find('123', sub.id).notified, true);
  await checker.check('123', sub.id, { manual: true });
  assert.equal(sent, 1);
});

test('delivery failure leaves subscription active for retry', async t => {
  const { store } = await makeStore(t);
  const sub = await store.create('123', subscription());
  const checker = new SubscriptionChecker({ store, railway: { checkTickets: async () => ({ status: 'tickets' }) }, notify: async () => { throw new Error('simulated delivery failure'); } });
  await assert.rejects(checker.check('123', sub.id));
  assert.equal(store.find('123', sub.id).notified, false);
});

test('deleting a subscription while HTTP is running suppresses its notification', async t => {
  const { store } = await makeStore(t);
  const sub = await store.create('123', subscription());
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let sent = 0;
  const checker = new SubscriptionChecker({ store, railway: { checkTickets: async () => { await gate; return { status: 'tickets' }; } }, notify: async () => { sent++; } });
  const checking = checker.check('123', sub.id);
  await store.remove('123', sub.id);
  release();
  assert.equal((await checking).status, 'removed');
  assert.equal(sent, 0);
});

test('1000 subscriptions use bounded workers, isolated failures and one overlapping cycle', async () => {
  const subs = Array.from({ length: 1000 }, (_, i) => ({ user: String(i), sub: { id: String(i) } }));
  const store = { cleanup: async () => {}, active: () => subs, find: (user, id) => ({ id }), update: async () => {} };
  let active = 0, peak = 0, calls = 0, errors = 0;
  const checker = new SubscriptionChecker({
    store, concurrency: 3, notify: async () => {}, log: { error: () => { errors++; } },
    railway: { checkTickets: async sub => {
      calls++; active++; peak = Math.max(peak, active);
      await new Promise(resolve => setImmediate(resolve)); active--;
      if (sub.id === '500') throw new Error('isolated');
      return { status: 'error' };
    } },
  });
  await Promise.all([checker.runCycle(), checker.runCycle()]);
  assert.equal(calls, 1000); assert.equal(peak, 3); assert.equal(errors, 1);
});
