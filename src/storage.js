import { constants } from 'node:fs';
import { copyFile, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { todayISO, validDate } from './dates.js';

export function parseSubscriptionData(text) {
  const data = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error('Invalid subscription store');
  for (const [user, subs] of Object.entries(data)) {
    if (!/^\d+$/.test(user) || !Array.isArray(subs)) throw new Error('Invalid user subscriptions');
    const ids = new Set();
    for (const sub of subs) {
      if (!sub || !['id', 'train', 'from', 'to'].every(key => typeof sub[key] === 'string' && sub[key])
          || !validDate(sub.date) || ids.has(sub.id)) throw new Error('Invalid saved subscription');
      ids.add(sub.id);
    }
  }
  return data;
}

export class SubscriptionStore {
  #data = {};
  #queue = Promise.resolve();
  constructor(file, { today = todayISO, backend = null } = {}) {
    this.file = resolve(file); this.today = today; this.backend = backend;
  }

  async load() {
    let text;
    try { text = this.backend ? await this.backend.read() : await readFile(this.file, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (text === null) return;
    const data = parseSubscriptionData(text);
    // The v1 user -> subscriptions JSON schema is preserved. Keep a one-time
    // copy before v2 can expire or modify existing subscriptions.
    try {
      if (this.backend) await this.backend.backup(text);
      else await copyFile(this.file, `${this.file}.pre-v2.bak`, constants.COPYFILE_EXCL);
    }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    this.#data = data;
    await this.cleanup();
  }

  list(user) { return structuredClone(this.#data[String(user)] || []); }
  find(user, id) { return this.list(user).find(sub => sub.id === id); }
  active() {
    return Object.entries(this.#data).flatMap(([user, subs]) =>
      subs.filter(sub => !sub.notified).map(sub => ({ user, sub: structuredClone(sub) })));
  }

  #mutate(fn) {
    const task = this.#queue.then(async () => {
      const data = structuredClone(this.#data);
      const { result, changed = true } = fn(data);
      if (changed) {
        await this.#write(data);
        this.#data = data;
      }
      return structuredClone(result);
    });
    this.#queue = task.catch(() => {});
    return task;
  }

  async #write(data) {
    if (this.backend) return this.backend.write(data);
    await mkdir(dirname(this.file), { recursive: true });
    const temp = `${this.file}.${randomUUID()}.tmp`;
    let handle;
    try {
      handle = await open(temp, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify(data, null, 2)}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await rename(temp, this.file);
    } finally {
      await handle?.close();
      await rm(temp, { force: true });
    }
  }

  create(user, fields) {
    if (!/^\d+$/.test(String(user)) || !validDate(fields.date) || fields.date < this.today()
        || !['train', 'from', 'to', 'from_exp', 'to_exp'].every(key => fields[key])) {
      throw new Error('Invalid subscription fields');
    }
    return this.#mutate(data => {
      const subs = data[String(user)] ||= [];
      const keys = ['train', 'date', 'from_exp', 'to_exp', 'car_type', 'seat_filter'];
      const existing = subs.find(sub => !sub.notified && keys.every(key => (sub[key] || '') === (fields[key] || '')));
      if (existing) return { result: existing, changed: false };
      const sub = {
        ...fields, id: randomUUID().slice(0, 8), notified: false, first_check_done: false,
        created_at: new Date().toISOString(),
      };
      subs.push(sub);
      return { result: sub };
    });
  }

  update(user, id, fields) {
    return this.#mutate(data => {
      const sub = data[String(user)]?.find(sub => sub.id === id);
      if (!sub) return { result: false, changed: false };
      Object.assign(sub, fields);
      return { result: true };
    });
  }

  remove(user, id) {
    return this.#mutate(data => {
      const subs = data[String(user)];
      if (!subs?.some(sub => sub.id === id)) return { result: false, changed: false };
      data[String(user)] = subs.filter(sub => sub.id !== id);
      if (!data[String(user)].length) delete data[String(user)];
      return { result: true };
    });
  }

  cleanup() {
    return this.#mutate(data => {
      let changed = false;
      for (const user of Object.keys(data)) {
        const kept = data[user].filter(sub => sub.date >= this.today());
        if (kept.length !== data[user].length) changed = true;
        if (kept.length) data[user] = kept;
        else { delete data[user]; changed = true; }
      }
      return { result: changed, changed };
    });
  }

  async close() { await this.#queue; }
}
