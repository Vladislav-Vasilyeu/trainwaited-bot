import { boundedMap } from './async.js';

export class SubscriptionChecker {
  #running = new Map();
  #cycle = null;
  #timer = null;
  #stopped = false;
  constructor({ store, railway, notify, interval = 60, concurrency = 2, log = console }) {
    Object.assign(this, { store, railway, notify, interval, concurrency, log });
  }

  check(user, id, { manual = false } = {}) {
    const key = `${user}:${id}`;
    if (this.#running.has(key)) return this.#running.get(key);
    const promise = this.#check(user, id, manual).finally(() => this.#running.delete(key));
    this.#running.set(key, promise);
    return promise;
  }

  async #check(user, id, manual) {
    const sub = this.store.find(user, id);
    if (!sub || this.#stopped) return { status: 'removed' };
    const result = await this.railway.checkTickets(sub);
    const current = this.store.find(user, id);
    if (!current || this.#stopped) return { status: 'removed' };
    if (!manual && current.notified) return result;
    if (result.status === 'tickets' && !current.notified) {
      // Mark only after successful delivery. Failed sends are retried next cycle.
      await this.notify(user, current, result);
      await this.store.update(user, id, { notified: true, first_check_done: true, ...result.schedule });
    } else if (['no_tickets', 'no_matching_seats'].includes(result.status)) {
      if (!current.first_check_done) await this.store.update(user, id, { first_check_done: true, ...result.schedule });
    }
    return result;
  }

  runCycle() {
    if (this.#cycle) return this.#cycle;
    this.#cycle = (async () => {
      await this.store.cleanup();
      await boundedMap(this.store.active(), this.concurrency, async ({ user, sub }) => {
        if (this.#stopped) return;
        try { await this.check(user, sub.id); }
        catch (error) { this.log.error(`Subscription check failed (${error.name}); will retry`); }
      });
    })().finally(() => { this.#cycle = null; });
    return this.#cycle;
  }

  start() {
    const tick = async () => {
      try { await this.runCycle(); }
      catch (error) { this.log.error(`Check cycle failed (${error.name})`); }
      if (!this.#stopped) this.#timer = setTimeout(tick, this.interval * 1000);
    };
    this.#stopped = false;
    this.#timer = setTimeout(tick, 1000);
  }

  async stop() {
    this.#stopped = true;
    clearTimeout(this.#timer);
    await Promise.allSettled([...this.#running.values(), this.#cycle].filter(Boolean));
  }
}
