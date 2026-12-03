export class Semaphore {
  #active = 0;
  #queue = [];
  constructor(limit) { this.limit = limit; }
  async run(fn) {
    if (this.#active >= this.limit) await new Promise(resolve => this.#queue.push(resolve));
    else this.#active++;
    try { return await fn(); }
    finally {
      const next = this.#queue.shift();
      if (next) next();
      else this.#active--;
    }
  }
}

export async function boundedMap(items, limit, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await fn(item);
    }
  }));
}
