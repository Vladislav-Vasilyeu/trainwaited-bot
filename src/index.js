import 'dotenv/config';
import { readConfig, validateRailwayConfig } from './config.js';
import { RailwayClient } from './railway.js';
import { SubscriptionStore } from './storage.js';
import { createApplication } from './app.js';
import { COMMANDS } from './ui.js';

async function main() {
  const config = readConfig();
  validateRailwayConfig(config);
  if (!config.token) throw new Error('Set BOT_TOKEN in .env');
  const store = new SubscriptionStore(config.subscriptionsFile);
  await store.load();
  const railway = new RailwayClient(config);
  const { bot, checker } = createApplication({ config, store, railway });
  let stopping;
  const shutdown = () => stopping ||= (async () => {
    if (bot.isRunning()) await bot.stop();
    await railway.close();
    await checker.stop();
    await store.close();
  })();
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  try {
    await bot.api.setMyCommands(COMMANDS);
    await bot.start({
      // Unlike v1, keep updates received while the worker was offline.
      drop_pending_updates: false,
      onStart: () => { console.info('TrainWaited 2.0 started (JavaScript, JSON API)'); checker.start(); },
    });
  } finally { await shutdown(); }
}

main().catch(error => {
  const safe = /^Set |^Invalid |^Missing /.test(error.message || '') ? error.message : `Startup failed (${error.name})`;
  console.error(safe);
  process.exitCode = 1;
});
