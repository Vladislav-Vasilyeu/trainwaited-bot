import { POPULAR_STATIONS } from './config.js';
import { todayISO, displayDate } from './dates.js';

export const escape = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
export const button = (text, data) => ({ text, callback_data: data });
export const inline = rows => ({ inline_keyboard: rows });
export const PAGE_SIZE = 8;
export const BUTTONS = { search: '🔍 Новый поиск', subs: '📋 Мои подписки', help: '❓ Помощь' };
export const replyKeyboard = { keyboard: [[{ text: BUTTONS.search }, { text: BUTTONS.subs }], [{ text: BUTTONS.help }]], resize_keyboard: true, is_persistent: true };
export const mainKeyboard = () => inline([
  [button('🔍 Найти билеты', 'start_search')], [button(BUTTONS.subs, 'my_subscriptions')], [button(BUTTONS.help, 'help')],
]);
export const cancelKeyboard = () => inline([[button('❌ Отмена', 'main_menu')]]);
export const flowData = (flow, action) => `f:${flow.token}:${action}`;
export const WELCOME = '<b>🚆 TrainWaited 2.0</b>\n\nНайду поезда и сообщу, когда появятся нужные места. Выберите маршрут, дату, рейс и тип места.';
export const HELP = '<b>Как пользоваться</b>\n\n1. Выберите станции и дату.\n2. Выберите рейс из расписания.\n3. Укажите тип вагона и места.\n\nУведомление придёт при появлении подходящих билетов. Бот не покупает и не резервирует места. После уведомления подписка завершена.\n\n/search — новый поиск\n/my — подписки\n/cancel — отмена\n/help — помощь';
export const COMMANDS = [
  { command: 'start', description: 'Главное меню' }, { command: 'search', description: 'Найти поезд и создать подписку' },
  { command: 'my', description: 'Мои подписки' }, { command: 'help', description: 'Помощь' }, { command: 'cancel', description: 'Отменить поиск' },
];

export function popularKeyboard(flow, side) {
  const rows = [];
  POPULAR_STATIONS.forEach((name, i) => {
    if (i % 2 === 0) rows.push([]);
    rows.at(-1).push(button(name.split('-')[0], flowData(flow, `${side}popular:${i}`)));
  });
  return inline([...rows, [button('✏️ Ввести станцию', flowData(flow, `${side}manual`))], [button('❌ Отмена', 'main_menu')]]);
}

export function pageBounds(length, page) {
  const pages = Math.max(1, Math.ceil(length / PAGE_SIZE));
  page = Math.max(0, Math.min(Number.isSafeInteger(page) ? page : 0, pages - 1));
  return { page, pages, start: page * PAGE_SIZE };
}

function navigation(page, pages, data) {
  if (pages <= 1) return [];
  const buttons = [];
  if (page) buttons.push(button('⬅️', data(page - 1)));
  buttons.push(button(`${page + 1}/${pages}`, data(page)));
  if (page < pages - 1) buttons.push(button('➡️', data(page + 1)));
  return [buttons];
}

export function stationsScreen(flow, side, page = 0) {
  const { suggestions, query } = flow;
  const bounds = pageBounds(suggestions.length, page);
  const rows = suggestions.slice(bounds.start, bounds.start + PAGE_SIZE).map((station, i) =>
    [button(station.label.slice(0, 60), flowData(flow, `${side}pick:${bounds.start + i}`))]);
  return {
    text: `🔎 По запросу «<b>${escape(query)}</b>» найдено: ${suggestions.length}.\nВыберите точную станцию или вокзал.`,
    keyboard: inline([...rows, ...navigation(bounds.page, bounds.pages, p => flowData(flow, `${side}page:${p}`)),
      [button('✏️ Другой запрос', flowData(flow, `${side}manual`))], [button('❌ Отмена', 'main_menu')]]),
  };
}

export function calendar(flow, month = todayISO().slice(0, 7), today = todayISO()) {
  const [year, m] = month.split('-').map(Number);
  const first = new Date(Date.UTC(year, m - 1, 1));
  const monthName = new Intl.DateTimeFormat('ru', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(first);
  const shift = amount => new Date(Date.UTC(year, m - 1 + amount, 1)).toISOString().slice(0, 7);
  const rows = [[
    button('◀️', shift(-1) >= today.slice(0, 7) ? flowData(flow, `month:${shift(-1)}`) : 'noop'),
    button(monthName, 'noop'), button('▶️', year < 9999 ? flowData(flow, `month:${shift(1)}`) : 'noop'),
  ], ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'].map(day => button(day, 'noop'))];
  const days = new Date(Date.UTC(year, m, 0)).getUTCDate();
  let week = Array.from({ length: (first.getUTCDay() + 6) % 7 }, () => button('·', 'noop'));
  for (let day = 1; day <= days; day++) {
    const iso = `${month}-${String(day).padStart(2, '0')}`;
    week.push(button(String(day), iso >= today ? flowData(flow, `date:${iso}`) : 'noop'));
    if (week.length === 7) { rows.push(week); week = []; }
  }
  if (week.length) rows.push([...week, ...Array.from({ length: 7 - week.length }, () => button('·', 'noop'))]);
  return inline([...rows, [button('✏️ Ввести дату', flowData(flow, 'datemanual'))],
    [button('◀️ Изменить станции', flowData(flow, 'backstation'))], [button('❌ Отмена', 'main_menu')]]);
}

export function trainsScreen(flow, page = 0) {
  const bounds = pageBounds(flow.trains.length, page);
  const slice = flow.trains.slice(bounds.start, bounds.start + PAGE_SIZE);
  return {
    text: `📋 <b>${escape(flow.from.value)} → ${escape(flow.to.value)}</b>\n${displayDate(flow.date)} · поездов: ${flow.trains.length}\n\n`
      + slice.map(train => `№${escape(train.number)} · <b>${escape(train.departure)} → ${escape(train.arrival)}</b> · ${escape(train.duration)}`).join('\n')
      + '\n\nВыберите рейс:',
    keyboard: inline([
      ...slice.map((train, i) => [button(`№${train.number} · ${train.departure} → ${train.arrival}`, flowData(flow, `train:${bounds.start + i}`))]),
      ...navigation(bounds.page, bounds.pages, p => flowData(flow, `trainpage:${p}`)),
      [button('◀️ Изменить дату', flowData(flow, 'backdate'))], [button('❌ Отмена', 'main_menu')],
    ]),
  };
}

export const PREFERENCES = {
  any: { car_type: null, seat_filter: null, label: '🎫 Любые билеты' },
  platzkart: { car_type: 'platzkart', seat_filter: null, label: '🛏 Плацкарт — любые' },
  coupe: { car_type: 'coupe', seat_filter: null, label: '🛋 Купе — любые' },
  lower: { car_type: 'platzkart', seat_filter: 'lower', label: '🛏 Нижние, не боковые' },
  lower_any: { car_type: 'platzkart', seat_filter: 'lower_any', label: '🛏 Любые нижние' },
  upper: { car_type: 'platzkart', seat_filter: 'upper', label: '🛏 Верхние, не боковые' },
  upper_any: { car_type: 'platzkart', seat_filter: 'upper_any', label: '🛏 Любые верхние' },
  lower_side: { car_type: 'platzkart', seat_filter: 'lower_side', label: '🛏 Нижние боковые' },
  upper_side: { car_type: 'platzkart', seat_filter: 'upper_side', label: '🛏 Верхние боковые' },
  side_any: { car_type: 'platzkart', seat_filter: 'side_any', label: '🛏 Любые боковые' },
};
export function preferenceLabel(sub) {
  return Object.values(PREFERENCES).find(p => p.car_type === (sub.car_type || null) && p.seat_filter === (sub.seat_filter || null))?.label || '🎫 Особые места';
}
export function preferencesKeyboard(flow) {
  return inline([...Object.entries(PREFERENCES).map(([key, p]) => [button(p.label, flowData(flow, `pref:${key}`))]),
    [button('◀️ К поездам', flowData(flow, 'backtrains'))], [button('❌ Отмена', 'main_menu')]]);
}

export function subscriptionsScreen(subs, page = 0) {
  const bounds = pageBounds(subs.length, page);
  const slice = subs.slice(bounds.start, bounds.start + PAGE_SIZE);
  return {
    text: '<b>📋 Мои подписки</b>\n\n' + (slice.length ? slice.map(sub =>
      `${sub.notified ? '✅' : '⏳'} <b>№${escape(sub.train)}</b> · ${displayDate(sub.date)}\n${escape(sub.from_label || sub.from)} → ${escape(sub.to_label || sub.to)}\n${escape(preferenceLabel(sub))}`,
    ).join('\n\n') : 'Подписок пока нет.'),
    keyboard: inline([
      ...slice.map(sub => [button(`🔍 №${sub.train} · ${displayDate(sub.date)}`, `check_sub_${sub.id}`), button('🗑', `delete_confirm_${sub.id}`)]),
      ...navigation(bounds.page, bounds.pages, p => `subs_page_${p}`),
      [button('➕ Новый поиск', 'start_search')], [button('🏠 Главное меню', 'main_menu')],
    ]),
  };
}

export function resultText(result) {
  return ({
    no_tickets: 'ℹ️ Подходящих билетов пока нет. Продолжаю следить.',
    no_matching_seats: 'ℹ️ Билеты есть, но нужных мест пока нет. Продолжаю следить.',
    train_not_found: 'ℹ️ Поезд не найден в расписании. Подписка сохранена, повторю проверку.',
    error: '⚠️ Не удалось получить корректные данные БЖД. Это не означает, что билетов нет. Повторю позже.',
    page_error: '⚠️ БЖД временно ограничила доступ. Повторю проверку позже.',
    tickets: '✅ Подходящие билеты найдены! Уведомление отправлено.',
    removed: 'Подписка уже удалена.', busy: '⏳ Проверка уже выполняется.',
  })[result.status] || 'Проверка завершена.';
}

export function ticketsText(sub, result) {
  const lines = [`🎉 <b>Появились билеты! №${escape(sub.train)}</b>`,
    `${displayDate(sub.date)} · ${escape(sub.from)} → ${escape(sub.to)}`, escape(preferenceLabel(sub)), ''];
  for (const item of result.items) {
    const line = `• ${escape(String(item.type).slice(0, 120))}: <b>${escape(item.quantity)}</b> мест${item.price ? ` · ${escape(String(item.price).slice(0, 30))} BYN` : ''}`;
    if (lines.join('\n').length + line.length > 3500) { lines.push('Остальные варианты доступны на странице покупки.'); break; }
    lines.push(line);
  }
  if (sub.seat_filter) lines.push('', `Подходящих мест: <b>${result.matched_seats}</b>`);
  lines.push('', 'Наличие может измениться до покупки.');
  return lines.join('\n');
}
