import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BotController } from '../src/bot.js';
import { SubscriptionStore } from '../src/storage.js';
import { calendar, flowData, PREFERENCES, subscriptionsScreen, escape } from '../src/ui.js';
import { parseDate, todayISO } from '../src/dates.js';
import { Bot } from 'grammy';
import { createApplication } from '../src/app.js';
import { config } from './helpers.js';

function context(messages, { text, data, user = 123, type = 'private' }) {
  const record = async (text, options) => { messages.push({ text, options }); return { message_id: messages.length }; };
  return {
    from: { id: user }, chat: { id: user, type }, message: text ? { text } : undefined,
    callbackQuery: data ? { data, message: {} } : undefined,
    answerCallbackQuery: async () => {}, editMessageText: record, reply: record,
  };
}
const findButton = (messages, fragment) => messages.at(-1).options.reply_markup.inline_keyboard.flat().find(b => b.callback_data?.includes(fragment))?.callback_data;

test('full search flow saves exact station codes, date, train and compound berth filter', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'trainwaited-bot-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const store = new SubscriptionStore(join(dir, 'subscriptions.json'), { today: () => '2026-12-03' });
  const messages = [], checks = [];
  const railway = {
    searchStations: async query => [{ label: `ст. ${query}`, value: query, exp: query === 'Минск' ? '2100001' : '2100035' }],
    trains: async route => [{ number: '007М', departure: '07:04', arrival: '10:58', duration: '03:54', route }],
  };
  const controller = new BotController({ store, railway, checker: { check: async (user, id) => { checks.push([user, id]); return { status: 'no_tickets' }; } } });
  const send = options => controller.handle(context(messages, options));
  await send({ text: '/search' });
  await send({ text: 'Минск' });
  const stale = findButton(messages, 'frompick:');
  await send({ data: stale });
  await send({ text: 'Брест' });
  await send({ data: findButton(messages, 'topick:') });
  await send({ text: '04.12.2099' });
  assert.match(messages.at(-1).text, /007М/);
  await send({ data: findButton(messages, ':train:0') });
  await send({ data: findButton(messages, ':pref:lower_any') });
  const [sub] = store.list('123');
  assert.equal(sub.train, '007М'); assert.equal(sub.from_exp, '2100001'); assert.equal(sub.to_exp, '2100035');
  assert.equal(sub.date, '2099-12-04'); assert.equal(sub.seat_filter, 'lower_any');
  assert.equal(checks.length, 1);
  await send({ data: stale });
  assert.equal(store.list('123').length, 1);
});

test('stale station results, cross-user buttons and group chats cannot alter a subscription', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'trainwaited-bot-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const store = new SubscriptionStore(join(dir, 'subscriptions.json'));
  const messages = [];
  let deleted = 0;
  const controller = new BotController({
    store: { ...store, find: () => undefined, remove: async () => { deleted++; return false; } },
    railway: { searchStations: async query => [{ label: query, value: query, exp: '123' }] }, checker: {},
  });
  await controller.handle(context(messages, { text: '/search' }));
  await controller.handle(context(messages, { text: 'First' }));
  const old = findButton(messages, 'frompick:');
  await controller.handle(context(messages, { text: 'Second' }));
  await controller.handle(context(messages, { data: old }));
  assert.match(messages.at(-1).text, /устарела/);
  await controller.handle(context(messages, { data: 'delete_confirm_other', user: 456 }));
  assert.equal(deleted, 0);
  await controller.handle(context(messages, { text: '/my', type: 'group' }));
  assert.match(messages.at(-1).text, /личный чат/);
});

test('calendar uses Minsk date, blocks the past, and handles year boundaries', () => {
  assert.equal(todayISO(new Date('2026-12-03T22:30:00Z')), '2026-12-04');
  assert.equal(parseDate('31.02.2027', '2026-12-03'), null);
  assert.equal(parseDate('02.12.2026', '2026-12-03'), null);
  assert.equal(parseDate('03.12.2026', '2026-12-03'), '2026-12-03');
  const data = calendar({ token: 'test' }, '2026-12', '2026-12-03').inline_keyboard.flat().map(b => b.callback_data);
  assert.ok(!data.includes('f:test:date:2026-12-02'));
  assert.ok(data.includes('f:test:month:2027-01'));
});

test('subscription pages stay within Telegram message/button limits and escape HTML', () => {
  const subs = Array.from({ length: 1000 }, (_, i) => ({ id: String(i), train: '007М', date: '2099-12-04', from: '<script>', to: 'Брест', car_type: null, seat_filter: null }));
  const screen = subscriptionsScreen(subs, 1);
  assert.ok(screen.text.length < 4096);
  assert.match(screen.text, /&lt;script&gt;/);
  assert.ok(screen.keyboard.inline_keyboard.flat().some(b => b.callback_data === 'check_sub_8'));
  assert.equal(escape('<&>'), '&lt;&amp;&gt;');
  for (const preference of Object.keys(PREFERENCES)) assert.ok(Buffer.byteLength(flowData({ token: '12345678' }, `pref:${preference}`)) < 64);
});

test('real grammY middleware routes text and callback updates through an offline Telegram transport', async () => {
  const bot = new Bot('123456:offline-test', { botInfo: { id: 123456, is_bot: true, first_name: 'Test', username: 'trainwaited_test' } });
  const calls = [];
  bot.api.config.use(async (previous, method, payload) => {
    calls.push({ method, payload });
    return { ok: true, result: method === 'answerCallbackQuery' ? true : { message_id: 1, date: 0, chat: { id: 123, type: 'private' }, text: payload.text } };
  });
  createApplication({ config: config(), bot, store: { list: () => [] }, railway: {} });
  await bot.handleUpdate({ update_id: 1, message: { message_id: 1, date: 0, from: { id: 123, is_bot: false, first_name: 'User' }, chat: { id: 123, type: 'private' }, text: '/start' } });
  assert.ok(calls.some(call => call.payload.text?.includes('TrainWaited 2.0')));
  await bot.handleUpdate({ update_id: 2, callback_query: { id: 'callback1', chat_instance: '123', from: { id: 123, is_bot: false, first_name: 'User' }, message: { message_id: 1, date: 0, chat: { id: 123, type: 'private' } }, data: 'my_subscriptions' } });
  assert.ok(calls.some(call => call.method === 'answerCallbackQuery'));
  assert.ok(calls.some(call => call.method === 'editMessageText' && call.payload.text.includes('Подписок пока нет')));
});
