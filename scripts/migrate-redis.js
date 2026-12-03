import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { readConfig } from '../src/config.js';
import { parseSubscriptionData } from '../src/storage.js';
import { RedisBackend } from '../src/redis-backend.js';

const config = readConfig();
const backend = new RedisBackend(config);
try {
  const text = await readFile(config.subscriptionsFile, 'utf8');
  const data = parseSubscriptionData(text);
  await backend.acquire({ timeoutMs: 0 });
  const existing = await backend.read();
  if (existing !== null && JSON.stringify(parseSubscriptionData(existing)) !== JSON.stringify(data)) {
    throw new Error('Refusing to overwrite an existing different Redis store');
  }
  await backend.backup(text);
  await backend.write(data);
  if (JSON.stringify(parseSubscriptionData(await backend.read())) !== JSON.stringify(data)) throw new Error('Migration readback did not match');
  console.info(`Migration verified: ${Object.values(data).reduce((sum, subs) => sum + subs.length, 0)} subscriptions in Redis. Original local file preserved.`);
} catch (error) {
  console.error(`Migration failed (${error.name}); private store details omitted.`);
  process.exitCode = 1;
} finally { await backend.close(); }
