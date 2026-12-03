import test from 'node:test';
import assert from 'node:assert/strict';
import { RedisBackend, LeaseLostError } from '../src/redis-backend.js';
import { SubscriptionStore } from '../src/storage.js';
import { subscription, config } from './helpers.js';

class FakeRedis {
  values = new Map();
  async set(key, value, options = {}) {
    if (options.nx && this.values.has(key)) return null;
    this.values.set(key, value); return 'OK';
  }
  async get(key) { return this.values.get(key) ?? null; }
  async eval(script, keys, args) {
    if (this.values.get(keys[0]) !== args[0]) return 0;
    if (script.includes('PEXPIRE')) return 1;
    if (script.includes("'DEL'")) { this.values.delete(keys[0]); return 1; }
    this.values.set(keys[1], args[1]); return 1;
  }
}
const backendFor = (redis, owner) => new RedisBackend({ ...config(), redisPrefix: 'test:trainwaited' }, { redis, owner });

test('one worker owns Redis; a second cannot poll or release the first lease', async () => {
  const redis = new FakeRedis();
  const first = backendFor(redis, 'first'), second = backendFor(redis, 'second');
  await first.acquire();
  await assert.rejects(second.acquire({ timeoutMs: 0 }), LeaseLostError);
  await second.close();
  assert.equal(redis.values.get(first.lockKey), 'first');
  await first.close();
  assert.equal(redis.values.has(first.lockKey), false);
});

test('subscriptions survive Redis-backed worker replacement without local filesystem writes', async () => {
  const redis = new FakeRedis();
  const first = backendFor(redis, 'first');
  await first.acquire();
  const store = new SubscriptionStore('/path-that-must-not-be-written/subscriptions.json', { backend: first, today: () => '2026-12-03' });
  await store.load();
  const sub = await store.create('123', subscription());
  await store.close(); await first.close();
  const second = backendFor(redis, 'second');
  await second.acquire();
  const restored = new SubscriptionStore('/path-that-must-not-be-written/subscriptions.json', { backend: second, today: () => '2026-12-03' });
  await restored.load();
  assert.equal(restored.list('123')[0].id, sub.id);
  assert.ok(redis.values.has(second.backupKey));
  await second.close();
});

test('lost lease fences stale writes and prevents a stale in-memory success', async () => {
  const redis = new FakeRedis();
  const first = backendFor(redis, 'first');
  await first.acquire();
  await first.write({});
  const store = new SubscriptionStore('/not-used.json', { backend: first });
  await store.load();
  redis.values.set(first.lockKey, 'replacement');
  await assert.rejects(store.create('123', subscription()), LeaseLostError);
  assert.equal(store.list('123').length, 0);
  assert.equal(await first.read(), '{}');
  await first.close();
  assert.equal(redis.values.get(first.lockKey), 'replacement');
});

test('lease heartbeat invokes shutdown when a replacement owns the lock', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const redis = new FakeRedis();
  const backend = backendFor(redis, 'first');
  await backend.acquire();
  let lost = 0;
  backend.startHeartbeat(async () => { lost++; await backend.close(); });
  redis.values.set(backend.lockKey, 'replacement');
  t.mock.timers.tick(20000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lost, 1);
  assert.equal(redis.values.get(backend.lockKey), 'replacement');
});
