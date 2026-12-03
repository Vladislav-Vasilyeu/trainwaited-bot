import { Bot } from 'grammy';
import { SubscriptionChecker } from './checker.js';
import { BotController } from './bot.js';
import { inline, button, ticketsText } from './ui.js';

export function createApplication({ config, store, railway, bot = new Bot(config.token) }) {
  const checker = new SubscriptionChecker({
    store, railway, interval: config.checkInterval, concurrency: config.concurrency,
    notify: (user, sub, result) => bot.api.sendMessage(user, ticketsText(sub, result), {
      parse_mode: 'HTML', reply_markup: inline([
        [{ text: '🎫 Открыть БЖД', url: result.url }], [button('📋 Мои подписки', 'my_subscriptions')],
      ]),
    }),
  });
  const controller = new BotController({ store, railway, checker });
  bot.on(['message:text', 'callback_query:data'], ctx => controller.handle(ctx));
  bot.catch(async ({ ctx, error }) => {
    // Error objects can contain a Telegram URL/token. Log only safe metadata.
    console.error(`Telegram update failed (${error.name}, code ${error.error_code || 'unknown'})`);
    try { await ctx.reply('⚠️ Не удалось выполнить действие. Попробуйте ещё раз или используйте /start.'); } catch { /* retry on next update */ }
  });
  return { bot, checker, controller };
}
