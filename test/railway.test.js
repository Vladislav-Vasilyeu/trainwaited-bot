import test from 'node:test';
import assert from 'node:assert/strict';
import { RailwayClient, RailwayError, parseCarPlaces, parseTimetable, countMatchingSeats, parseStations } from '../src/railway.js';
import { config, fixture, json, route, subscription } from './helpers.js';

const places = await fixture('car_places');
const seated = await fixture('seated');
const schedule = await fixture('schedule');

test('real JSON timetable yields trains, times and carriage API parameters', () => {
  const trains = parseTimetable(schedule, '2026-12-04');
  assert.equal(trains.length, 3);
  const train = trains.find(train => train.number === '007М');
  assert.equal(train.departure, '07:04');
  assert.equal(train.arrival, '10:58');
  assert.deepEqual(train.route, { from_exp: '2100001', to_exp: '2100035', date: '2026-12-04' });
  assert.deepEqual(train.carRequests.map(r => r.car_type), ['3', '4']);
});

test('an explicit empty JSON timetable is valid; malformed JSON shape is not', () => {
  assert.deepEqual(parseTimetable({ routes: [] }, '2026-12-04'), []);
  for (const payload of [null, {}, { routes: [], e: { friendly: 'failure' } }, { routes: [{}] }]) {
    assert.throws(() => parseTimetable(payload, '2026-12-04'), RailwayError);
  }
});

test('all carriage tariffs and seat categories are counted', () => {
  const detail = parseCarPlaces(places, '007М', '3');
  assert.equal(detail.items.reduce((sum, item) => sum + Number(item.quantity), 0), 173);
  assert.deepEqual(detail.seats, { 'Нижние': 45, 'Верхние': 69, 'Нижние боковые': 26, 'Верхние боковые': 33 });
  const expected = { lower: 45, lower_any: 71, upper: 69, upper_any: 102, lower_side: 26, upper_side: 33, side_any: 59 };
  for (const [filter, count] of Object.entries(expected)) assert.equal(countMatchingSeats(detail.seats, filter), count);
  assert.throws(() => countMatchingSeats(detail.seats, 'unknown'), RailwayError);
});

test('duplicate tariffs, restricted tickets and closed sales are handled', () => {
  const payload = structuredClone(places);
  payload.tariffs.push(structuredClone(payload.tariffs[0]));
  assert.equal(parseCarPlaces(payload, '007М', '3').items.reduce((sum, item) => sum + Number(item.quantity), 0), 173);
  payload.tariffs.forEach(tariff => { tariff.is_car_for_disabled = true; });
  assert.deepEqual(parseCarPlaces(payload, '007М', '3').items, []);
  assert.deepEqual(parseCarPlaces({ ...places, allow_order: false }, '007М', '3').items, []);
});

test('invalid counts and wrong train fail; seated carriages need no berth categories', () => {
  for (const value of [-1, true, null, 'unknown']) {
    const payload = structuredClone(places);
    payload.tariffs[0].cars[0].totalPlaces = value;
    assert.throws(() => parseCarPlaces(payload, '007М', '3'), RailwayError);
  }
  assert.throws(() => parseCarPlaces(places, '999Б', '3'), RailwayError);
  const result = parseCarPlaces(seated, '727Б', '2');
  assert.equal(result.countsComplete, false);
  assert.match(result.items[0].type, /^Сидячий/);
});

test('station responses are validated and keep exact station codes', () => {
  assert.deepEqual(parseStations([{ label: 'Вокзал', value: 'Станция', exp: 123 }, null]), [{ label: 'Вокзал', value: 'Станция', exp: '123' }]);
  assert.throws(() => parseStations({}));
  assert.throws(() => parseStations([{}]));
});

function clientFor(t, fetch, overrides = {}) {
  const client = new RailwayClient(config(overrides), { fetch, sleep: async () => {} });
  t.after(() => client.close());
  return client;
}

test('parallel filtered subscriptions share two requests and receive independent objects', async t => {
  let calls = 0;
  const client = clientFor(t, async url => {
    calls++;
    await new Promise(resolve => setTimeout(resolve, 5));
    if (url.pathname === '/test/trains') {
      assert.equal(url.origin, 'https://schedule.test');
      assert.equal(url.searchParams.get('user_key'), 'test-key-not-a-real-key');
      assert.equal(url.searchParams.get('format'), 'json');
      return json(schedule);
    }
    assert.equal(url.searchParams.get('from'), '2100001');
    return json(places);
  });
  const [a, b] = await Promise.all([client.checkTickets(subscription()), client.checkTickets({ ...subscription(), seat_filter: 'upper_side' })]);
  assert.equal(a.matched_seats, 45);
  assert.equal(b.matched_seats, 33);
  assert.equal(calls, 2);
  a.seats['Нижние'] = 999;
  assert.equal((await client.checkTickets(subscription())).seats['Нижние'], 45);
  assert.equal(calls, 2);
});

test('HTML is an error, never a fallback or empty timetable, and is not cached', async t => {
  let calls = 0;
  const client = clientFor(t, async () => ++calls === 1 ? new Response('<html>Failure</html>') : json(schedule));
  await assert.rejects(client.trains(route()), RailwayError);
  assert.equal((await client.trains(route())).length, 3);
  assert.equal(calls, 2);
});

test('zero TTL disables cache and elapsed TTL refreshes data', async t => {
  let calls = 0;
  const client = clientFor(t, async () => { calls++; return json(schedule); }, { cacheTtl: 0 });
  await client.trains(route()); await client.trains(route());
  assert.equal(calls, 2);
  let now = 0;
  const cached = new RailwayClient(config({ cacheTtl: 1 }), { fetch: async () => { calls++; return json(schedule); }, now: () => now });
  t.after(() => cached.close());
  await cached.trains(route()); now = 999; await cached.trains(route());
  assert.equal(calls, 3);
  now = 1001; await cached.trains(route());
  assert.equal(calls, 4);
});

test('API rate limit pauses other requests and server errors retry only once', async t => {
  let calls = 0;
  const limited = clientFor(t, async () => { calls++; return json({}, 429, { 'Retry-After': '60' }); });
  await assert.rejects(limited.trains(route()), RailwayError);
  await assert.rejects(limited.searchStations('Минск'), RailwayError);
  assert.equal(calls, 1);
  calls = 0;
  const transient = clientFor(t, async () => ++calls === 1 ? json({}, 503) : json(schedule));
  assert.equal((await transient.trains(route())).length, 3);
  assert.equal(calls, 2);
});

test('unknown train, closed sale, no matching berth, and failed API remain distinct', async t => {
  let current = structuredClone(places);
  const client = clientFor(t, async url => url.pathname === '/test/trains' ? json(schedule) : json(current), { cacheTtl: 0 });
  assert.equal((await client.checkTickets({ ...subscription(), train: '999Б' })).status, 'train_not_found');
  assert.equal((await client.checkTickets({ ...subscription(), train: '725Ф' })).status, 'no_tickets');
  for (const tariff of current.tariffs) for (const car of tariff.cars) {
    car.upperPlaces = car.totalPlaces; car.lowerPlaces = 0; car.upperSidePlaces = 0; car.lowerSidePlaces = 0;
  }
  assert.equal((await client.checkTickets(subscription())).status, 'no_matching_seats');
  delete current.tariffs[0].cars[0].lowerPlaces;
  assert.equal((await client.checkTickets(subscription())).status, 'error');
});

test('wrong station codes and unexpected API authentication errors do not notify', async t => {
  const client = clientFor(t, async url => url.pathname === '/test/trains' ? json(schedule) : json({ ...places, fromCode: 'wrong' }));
  assert.equal((await client.checkTickets(subscription())).status, 'error');
  const unauthorized = clientFor(t, async () => json({}, 403));
  assert.equal((await unauthorized.checkTickets(subscription())).status, 'error');
});

test('v1 subscriptions without codes resolve stations through JSON', async t => {
  const client = clientFor(t, async url => {
    if (url.pathname === '/test/stations') return json([{ value: url.searchParams.get('term'), label: 'Station', exp: url.searchParams.get('term').startsWith('Минск') ? '2100001' : '2100035' }]);
    if (url.pathname === '/test/trains') return json(schedule);
    return json(places);
  });
  assert.equal((await client.checkTickets({ ...subscription(), from_exp: null, to_exp: null })).status, 'tickets');
});

test('shutdown aborts pending requests without leaving shared cache promises running', async () => {
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const client = new RailwayClient(config(), { fetch: async (url, { signal }) => {
    started();
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true }));
  } });
  const request = client.trains(route());
  const rejected = assert.rejects(request, RailwayError);
  await ready;
  await client.close();
  await rejected;
});
