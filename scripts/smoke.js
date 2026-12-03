import 'dotenv/config';
import { readConfig } from '../src/config.js';
import { todayISO } from '../src/dates.js';
import { RailwayClient } from '../src/railway.js';

const client = new RailwayClient(readConfig());
try {
  const start = performance.now();
  const from = (await client.searchStations('Минск')).find(station => station.value === 'Минск-Пассажирский');
  const to = (await client.searchStations('Брест')).find(station => station.value === 'Брест-Центральный');
  if (!from || !to) throw new Error('Station lookup failed');
  const tomorrow = new Date(`${todayISO()}T12:00:00Z`);
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  const route = { from: from.value, to: to.value, from_exp: from.exp, to_exp: to.exp, date: tomorrow.toISOString().slice(0, 10) };
  const trains = await client.trains(route);
  console.info(`JSON API: stations OK; ${trains.length} trains on ${route.date}.`);
  const selected = trains.find(train => train.selling && train.carRequests.some(request => request.car_type === '3'));
  if (selected) {
    const result = await client.checkTickets({ ...route, train: selected.number, car_type: 'platzkart', seat_filter: 'lower' });
    console.info(`Train ${selected.number}: ${result.status}; matching lower berths: ${result.matched_seats ?? 'n/a'}.`);
    if (['error', 'page_error'].includes(result.status)) throw new Error('Carriage API check failed');
  } else console.info('No open platzkart train to check; timetable request succeeded.');
  console.info(`Read-only smoke completed in ${((performance.now() - start) / 1000).toFixed(2)}s; Telegram was not started.`);
} catch (error) {
  console.error(`Smoke failed (${error.name}); private request details omitted.`);
  process.exitCode = 1;
} finally { await client.close(); }
