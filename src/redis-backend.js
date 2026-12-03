import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Redis } from '@upstash/redis';

export class LeaseLostError extends Error {}

// Every write checks the lease in the same Redis transaction. An old instance
// cannot overwrite subscriptions after a replacement instance takes ownership.
export const WRITE_SCRIPT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[2], ARGV[2])
return 1`;
export const RENEW_SCRIPT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call('PEXPIRE', KEYS[1], ARGV[2])`;
export const RELEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call('DEL', KEYS[1])`;

export class RedisBackend {
  #timer;
  #renewal;
  #closed = false;
  #owned = false;
  constructor(config, { redis, owner = randomUUID(), now = Date.now, wait = sleep } = {}) {
    if (!redis && (!config.redisUrl || !config.redisToken)) throw new Error('Set Redis REST credentials in Vercel environment variables');
    this.redis = redis || new Redis({
      url: config.redisUrl, token: config.redisToken, automaticDeserialization: false,
      retry: { retries: 2, backoff: attempt => Math.min(500 * 2 ** attempt, 2000) },
    });
    this.owner = owner;
    this.now = now;
    this.wait = wait;
    this.lockKey = `${config.redisPrefix}:worker-lease`;
    this.dataKey = `${config.redisPrefix}:subscriptions`;
    this.backupKey = `${config.redisPrefix}:pre-v2-backup`;
  }

  async acquire({ timeoutMs = 120000 } = {}) {
    const deadline = this.now() + timeoutMs;
    do {
      if (this.#closed) throw new LeaseLostError('Worker lease is closed');
      if (await this.redis.set(this.lockKey, this.owner, { nx: true, px: 90000 }) === 'OK') {
        if (this.#closed) {
          await this.redis.eval(RELEASE_SCRIPT, [this.lockKey], [this.owner]);
          throw new LeaseLostError('Worker lease is closed');
        }
        this.#owned = true;
        return;
      }
      if (this.now() >= deadline) break;
      await this.wait(2000);
    } while (this.now() <= deadline);
    throw new LeaseLostError('Another TrainWaited worker owns the lease');
  }

  read() { return this.redis.get(this.dataKey); }
  async backup(text) {
    if (!this.#owned) throw new LeaseLostError('Worker lease is not owned');
    await this.redis.set(this.backupKey, text, { nx: true });
  }
  async write(data) {
    if (!this.#owned || this.#closed) throw new LeaseLostError('Worker lease is not owned');
    const result = await this.redis.eval(WRITE_SCRIPT, [this.lockKey, this.dataKey], [this.owner, JSON.stringify(data)]);
    if (Number(result) !== 1) { this.#owned = false; throw new LeaseLostError('Worker lease lost before persistence'); }
  }

  startHeartbeat(onLost) {
    const renew = async () => {
      try {
        const renewed = await this.redis.eval(RENEW_SCRIPT, [this.lockKey], [this.owner, '90000']);
        if (Number(renewed) !== 1) throw new LeaseLostError('Worker lease renewal failed');
      } catch {
        this.#owned = false;
        if (!this.#closed) {
          try { await onLost(); } catch { console.error('Worker shutdown failed after lease loss.'); }
        }
        return;
      }
      if (!this.#closed) this.#timer = setTimeout(tick, 20000);
    };
    const tick = () => { this.#renewal = renew(); };
    this.#timer = setTimeout(tick, 20000);
  }

  async close() {
    this.#closed = true;
    clearTimeout(this.#timer);
    // Do not await #renewal here: onLost can call close from that task.
    if (this.#owned) {
      this.#owned = false;
      await this.redis.eval(RELEASE_SCRIPT, [this.lockKey], [this.owner]);
    }
  }
}
