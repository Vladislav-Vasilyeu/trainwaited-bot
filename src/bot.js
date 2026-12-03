import { randomBytes } from 'node:crypto';
import { POPULAR_STATIONS } from './config.js';
import { parseDate, displayDate, todayISO, validDate } from './dates.js';
import * as ui from './ui.js';

const token = () => randomBytes(4).toString('hex');
const indexOf = text => /^\d+$/.test(text || '') && Number.isSafeInteger(Number(text)) ? Number(text) : -1;

export class BotController {
  #sessions = new Map();
  constructor({ store, railway, checker, now = Date.now }) { Object.assign(this, { store, railway, checker, now }); }

  async show(ctx, text, keyboard = ui.mainKeyboard()) {
    const options = { parse_mode: 'HTML', reply_markup: keyboard };
    if (ctx.callbackQuery?.message) {
      try { return await ctx.editMessageText(text, options); }
      catch (error) {
        if (error.description?.includes('message is not modified')) return;
        if (!error.description?.includes("message can't be edited") && !error.description?.includes('message to edit not found')) throw error;
      }
    }
    return ctx.reply(text, options);
  }

  async handle(ctx) {
    if (!ctx.from || !ctx.chat) return;
    if (ctx.callbackQuery) await ctx.answerCallbackQuery();
    if (ctx.chat.type !== 'private') return ctx.reply('Откройте личный чат с ботом, чтобы управлять подписками.');
    const user = String(ctx.from.id);
    // Drop abandoned conversations, retaining no more than a day of drafts.
    for (const [id, session] of this.#sessions) if (this.now() - session.touched > 86400000) this.#sessions.delete(id);
    const text = ctx.message?.text?.trim();
    const command = text?.split(/\s/)[0]?.split('@')[0];
    const callback = ctx.callbackQuery?.data;
    if (command === '/start' || command === '/cancel' || callback === 'main_menu') {
      this.#sessions.delete(user);
      if (text) await ctx.reply('Быстрые действия 👇', { reply_markup: ui.replyKeyboard });
      return this.show(ctx, ui.WELCOME);
    }
    if (command === '/help' || text === ui.BUTTONS.help || callback === 'help') {
      this.#sessions.delete(user);
      return this.show(ctx, ui.HELP);
    }
    if (command === '/search' || text === ui.BUTTONS.search || callback === 'start_search') {
      const flow = { token: token(), state: 'from', touched: this.now() };
      this.#sessions.set(user, flow);
      return this.stationStep(ctx, flow, 'from');
    }
    if (command === '/my' || text === ui.BUTTONS.subs || callback === 'my_subscriptions' || callback?.startsWith('subs_page_')) {
      this.#sessions.delete(user);
      return this.showSubscriptions(ctx, user, indexOf(callback?.slice('subs_page_'.length)));
    }
    if (callback?.startsWith('check_sub_')) {
      const id = callback.slice('check_sub_'.length);
      if (!this.store.find(user, id)) return this.show(ctx, 'Подписка не найдена.');
      await this.show(ctx, '🔍 Проверяю билеты…', ui.cancelKeyboard());
      const result = await this.checker.check(user, id, { manual: true });
      return this.show(ctx, ui.resultText(result), ui.subscriptionsScreen(this.store.list(user)).keyboard);
    }
    if (callback?.startsWith('delete_confirm_')) {
      const id = callback.slice('delete_confirm_'.length);
      const sub = this.store.find(user, id);
      if (!sub) return this.show(ctx, 'Подписка не найдена.');
      return this.show(ctx, `🗑 Удалить подписку <b>№${ui.escape(sub.train)}</b> на ${displayDate(sub.date)}?`, ui.inline([
        [ui.button('Да, удалить', `delete_sub_${id}`)], [ui.button('Нет, оставить', 'my_subscriptions')],
      ]));
    }
    if (callback?.startsWith('delete_sub_')) {
      await this.store.remove(user, callback.slice('delete_sub_'.length));
      return this.showSubscriptions(ctx, user);
    }
    if (callback === 'noop') return;
    const flow = this.#sessions.get(user);
    if (!flow) return this.show(ctx, 'Начните новый поиск через /search.');
    flow.touched = this.now();
    if (callback) {
      const [prefix, id, action, arg] = callback.split(':');
      if (prefix !== 'f' || id !== flow.token) return ctx.reply('Эта кнопка устарела. Используйте последний экран или /search.');
      return this.flowAction(ctx, user, flow, action, arg);
    }
    if (text && ['from', 'to'].includes(flow.state)) return this.searchStation(ctx, flow, flow.state, text);
    if (text && flow.state === 'date') {
      const date = parseDate(text);
      if (!date) return this.show(ctx, 'Введите будущую дату в формате ДД.ММ.ГГГГ или выберите её в календаре.', ui.calendar(flow));
      return this.searchTrains(ctx, flow, date);
    }
    return ctx.reply('Выберите вариант кнопкой или начните новый поиск: /search.');
  }

  showSubscriptions(ctx, user, page = 0) {
    const screen = ui.subscriptionsScreen(this.store.list(user), page);
    return this.show(ctx, screen.text, screen.keyboard);
  }

  stationStep(ctx, flow, side) {
    flow.state = side;
    return this.show(ctx, `${side === 'from' ? '📍 Шаг 1 из 3 — откуда едем?' : `✅ ${ui.escape(flow.from.label)}\n\n📍 Шаг 2 из 3 — куда едем?`}\nВыберите популярную станцию или введите город/вокзал.`, ui.popularKeyboard(flow, side));
  }

  async searchStation(ctx, flow, side, query, popular = false) {
    if (query.length < 2 || query.length > 100) return this.show(ctx, 'Введите от 2 до 100 символов.', ui.popularKeyboard(flow, side));
    await this.show(ctx, '🔎 Ищу станции…', ui.cancelKeyboard());
    let stations;
    try { stations = await this.railway.searchStations(query); }
    catch { return this.show(ctx, '⚠️ Не удалось получить станции БЖД. Попробуйте ещё раз.', ui.popularKeyboard(flow, side)); }
    if (!stations.length) return this.show(ctx, 'Станция не найдена. Попробуйте другое название.', ui.popularKeyboard(flow, side));
    if (popular) {
      const norm = value => value.toLocaleLowerCase('ru').replaceAll('ё', 'е');
      const station = stations.find(station => norm(station.value) === norm(query));
      if (station) return this.pickStation(ctx, flow, side, station);
    }
    flow.token = token();
    flow.suggestions = stations;
    flow.query = query;
    const screen = ui.stationsScreen(flow, side);
    return this.show(ctx, screen.text, screen.keyboard);
  }

  pickStation(ctx, flow, side, station) {
    if (side === 'to' && station.exp === flow.from.exp) return this.show(ctx, 'Выберите другую станцию прибытия.', ui.popularKeyboard(flow, 'to'));
    flow[side] = station;
    delete flow.suggestions;
    flow.token = token();
    if (side === 'from') { delete flow.to; return this.stationStep(ctx, flow, 'to'); }
    return this.dateStep(ctx, flow);
  }

  dateStep(ctx, flow) {
    flow.state = 'date';
    return this.show(ctx, `📅 Шаг 3 из 3 — дата поездки\n<b>${ui.escape(flow.from.value)} → ${ui.escape(flow.to.value)}</b>\n\nВыберите дату или введите ДД.ММ.ГГГГ.`, ui.calendar(flow));
  }

  async searchTrains(ctx, flow, date) {
    flow.date = date;
    flow.token = token();
    await this.show(ctx, '🔍 Получаю расписание БЖД…', ui.cancelKeyboard());
    try {
      flow.trains = await this.railway.trains({ from: flow.from.value, to: flow.to.value, from_exp: flow.from.exp, to_exp: flow.to.exp, date });
    } catch {
      return this.show(ctx, '⚠️ Не удалось получить расписание. Попробуйте выбрать дату ещё раз.', ui.calendar(flow));
    }
    if (!flow.trains.length) return this.show(ctx, 'На эту дату рейсы не найдены. Выберите другую дату.', ui.calendar(flow));
    flow.state = 'train';
    const screen = ui.trainsScreen(flow);
    return this.show(ctx, screen.text, screen.keyboard);
  }

  async flowAction(ctx, user, flow, action, arg) {
    const side = flow.state;
    if (['from', 'to'].includes(side)) {
      if (action === `${side}manual`) {
        delete flow.suggestions;
        flow.token = token();
        return this.show(ctx, '✏️ Введите город или название вокзала:', ui.cancelKeyboard());
      }
      if (action === `${side}popular`) {
        const station = POPULAR_STATIONS[indexOf(arg)];
        if (station) return this.searchStation(ctx, flow, side, station, true);
      }
      if (action === `${side}pick`) {
        const station = flow.suggestions?.[indexOf(arg)];
        if (station) return this.pickStation(ctx, flow, side, station);
      }
      if (action === `${side}page` && flow.suggestions) {
        const screen = ui.stationsScreen(flow, side, indexOf(arg));
        return this.show(ctx, screen.text, screen.keyboard);
      }
    }
    if (side === 'date') {
      if (action === 'backstation') { flow.token = token(); return this.stationStep(ctx, flow, 'from'); }
      if (action === 'datemanual') return this.show(ctx, 'Введите дату поездки в формате ДД.ММ.ГГГГ:', ui.calendar(flow));
      if (action === 'month' && validDate(`${arg}-01`) && arg >= todayISO().slice(0, 7)) {
        return this.show(ctx, '📅 Выберите дату поездки:', ui.calendar(flow, arg));
      }
      if (action === 'date' && parseDate(arg)) return this.searchTrains(ctx, flow, arg);
    }
    if (['train', 'preference'].includes(side)) {
      if (action === 'backdate') { flow.token = token(); return this.dateStep(ctx, flow); }
      if (action === 'backtrains' || (action === 'trainpage' && side === 'train')) {
        flow.state = 'train';
        const screen = ui.trainsScreen(flow, indexOf(arg));
        return this.show(ctx, screen.text, screen.keyboard);
      }
      if (action === 'train' && side === 'train' && flow.trains[indexOf(arg)]) {
        flow.train = flow.trains[indexOf(arg)];
        flow.state = 'preference';
        return this.show(ctx, `🚆 <b>№${ui.escape(flow.train.number)}</b> · ${flow.train.departure} → ${flow.train.arrival}\n${displayDate(flow.date)}\n\nКакие места отслеживать?`, ui.preferencesKeyboard(flow));
      }
    }
    if (side === 'preference' && action === 'pref' && ui.PREFERENCES[arg]) {
      if (!parseDate(flow.date)) return this.dateStep(ctx, flow);
      const { car_type, seat_filter } = ui.PREFERENCES[arg];
      const sub = await this.store.create(user, {
        train: flow.train.number, date: flow.date, from: flow.from.value, to: flow.to.value,
        from_label: flow.from.label, to_label: flow.to.label,
        from_exp: flow.train.route.from_exp, to_exp: flow.train.route.to_exp,
        departure: flow.train.departure, arrival: flow.train.arrival, duration: flow.train.duration,
        car_type, seat_filter,
      });
      this.#sessions.delete(user);
      await this.show(ctx, `✅ Подписка на <b>№${ui.escape(sub.train)}</b> сохранена.\n${displayDate(sub.date)} · ${ui.escape(ui.preferenceLabel(sub))}\n\nВыполняю первую проверку…`, ui.subscriptionsScreen([sub]).keyboard);
      const result = await this.checker.check(user, sub.id, { manual: true });
      return ctx.reply(ui.resultText(result), { reply_markup: ui.mainKeyboard() });
    }
    return ctx.reply('Эта кнопка больше не подходит к текущему шагу. Используйте последний экран или /search.');
  }
}
