import { setTimeout as delay } from 'node:timers/promises';
import { Semaphore } from './async.js';
import { validateRailwayConfig } from './config.js';

export class RailwayError extends Error {}
export class VerificationError extends RailwayError {}
export class StationLookupError extends RailwayError {}

const seatFields = {
  lowerPlaces: 'Нижние', upperPlaces: 'Верхние',
  lowerSidePlaces: 'Нижние боковые', upperSidePlaces: 'Верхние боковые',
};
export const CAR_TYPES = { platzkart: '3', coupe: '4' };
export const SEAT_FILTERS = ['lower', 'lower_any', 'upper', 'upper_any', 'lower_side', 'upper_side', 'side_any'];

export function parseStations(payload) {
  if (!Array.isArray(payload)) throw new StationLookupError('Invalid station response');
  const stations = payload.filter(item => item && typeof item === 'object').map(item => ({
    label: String(item.label || '').trim(), value: String(item.value || '').trim(), exp: String(item.exp || '').trim(),
  })).filter(item => item.label && item.value && item.exp);
  if (payload.length && !stations.length) throw new StationLookupError('No valid station records');
  return stations;
}

function count(value) {
  if ((typeof value !== 'number' && typeof value !== 'string') || !/^\d+$/.test(String(value))
      || !Number.isSafeInteger(Number(value))) throw new RailwayError('Invalid carriage count');
  return Number(value);
}

export function parseCarPlaces(payload, trainNumber, carType) {
  if (!payload || payload.trainNumber !== trainNumber || !Array.isArray(payload.tariffs)) {
    throw new RailwayError('Invalid train or carriage response');
  }
  const result = { items: [], seats: {}, countsComplete: true, schedule: {
    departure: payload.route?.startTime || '', arrival: payload.route?.endTime || '', duration: payload.route?.timeInWay || '',
  } };
  if (payload.allow_order === false) return result;
  const seen = new Set();
  for (const tariff of payload.tariffs) {
    if (!tariff || !Array.isArray(tariff.cars)) throw new RailwayError('Invalid tariff');
    if (tariff.is_car_for_disabled || tariff.isBicycle) continue;
    let quantity = 0;
    for (const car of tariff.cars) {
      if (!car || typeof car !== 'object') throw new RailwayError('Invalid carriage');
      if (car.ticket_selling_allowed === false) continue;
      const total = count(car.totalPlaces);
      if (!car.number) throw new RailwayError('Missing carriage number');
      if (seen.has(String(car.number))) continue;
      seen.add(String(car.number));
      quantity += total;
      if (total) {
        if (Object.keys(seatFields).every(field => Object.hasOwn(car, field))) {
          let sum = 0;
          for (const [field, label] of Object.entries(seatFields)) {
            const amount = count(car[field]);
            sum += amount;
            result.seats[label] = (result.seats[label] || 0) + amount;
          }
          if (sum !== total) result.countsComplete = false;
        } else result.countsComplete = false;
      }
    }
    if (quantity) {
      let name = String(tariff.type || payload.carType || carType).trim();
      if (name.startsWith('(')) name = `${payload.carType || carType} ${name}`;
      result.items.push({ type: name, quantity: String(quantity), price: String(tariff.price_byn || ''), car_type_code: carType });
    }
  }
  return result;
}

export function countMatchingSeats(seats, filter) {
  if (!filter || filter === 'any') return Object.values(seats).reduce((a, b) => a + b, 0);
  if (!SEAT_FILTERS.includes(filter)) throw new RailwayError('Unknown seat filter');
  return Object.entries(seats).reduce((total, [label, amount]) => {
    const lower = label.toLowerCase().startsWith('нижние');
    const upper = label.toLowerCase().startsWith('верхние');
    const side = label.toLowerCase().includes('боковые');
    const matches = {
      lower: lower && !side, upper: upper && !side, lower_any: lower, upper_any: upper,
      lower_side: lower && side, upper_side: upper && side, side_any: side,
    };
    return total + (matches[filter] ? amount : 0);
  }, 0);
}

export function normalizeTrain(value) {
  const normalized = String(value || '').trim().toUpperCase().replace(/\s+/g, '');
  return /^\d{1,4}[А-ЯЁA-Z]{0,2}$/u.test(normalized) ? normalized : null;
}

export function parseTimetable(payload, date) {
  if (!payload || !Array.isArray(payload.routes) || payload.e?.exceptions || payload.e?.friendly) {
    throw new RailwayError('Invalid timetable response');
  }
  return payload.routes.map(train => {
    if (!train || !normalizeTrain(train.train_number) || !Array.isArray(train.places)) throw new RailwayError('Invalid timetable train');
    const time = value => {
      const match = /^\d{4}-\d{2}-\d{2} (\d{2}:\d{2}):\d{2}$/.exec(value || '');
      if (!match) throw new RailwayError('Invalid timetable time');
      return match[1];
    };
    if (!train.from_station_exp || !train.to_station_exp) throw new RailwayError('Timetable station codes are missing');
    return {
      number: train.train_number,
      departure: time(train.from_time_formatted_local || train.from_time_formatted),
      arrival: time(train.to_time_formatted_local || train.to_time_formatted),
      duration: String(train.duration || ''),
      selling: train.ticket_selling_allowed === true,
      route: { from_exp: String(train.from_station_exp), to_exp: String(train.to_station_exp), date },
      carRequests: train.places.map(place => {
        if (!place || !/^\d+$/.test(String(place.car_type))) throw new RailwayError('Invalid timetable carriage');
        return { car_type: String(place.car_type), apply_modificator: place.modificator ? String(place.modificator) : '', from_time_unix: String(train.from_time) };
      }),
    };
  });
}

export class RailwayClient {
  #cache = new Map();
  #pending = new Map();
  #abort = new AbortController();
  #cooldownUntil = 0;
  constructor(config, { fetch: fetchImpl = globalThis.fetch, now = Date.now, sleep = delay } = {}) {
    validateRailwayConfig(config);
    this.config = config;
    this.fetch = fetchImpl;
    this.now = now;
    this.sleep = sleep;
    this.semaphore = new Semaphore(config.concurrency);
  }

  async close() {
    this.#abort.abort();
    await Promise.allSettled([...this.#pending.values()]);
    this.#cache.clear();
  }

  async #json(path, params, baseUrl = this.config.baseUrl) {
    return this.semaphore.run(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (this.#abort.signal.aborted) throw new RailwayError('Railway client is closed');
        if (this.now() < this.#cooldownUntil) throw new RailwayError('Railway API cooldown');
        try {
          const url = new URL(path, baseUrl);
          url.search = new URLSearchParams(params);
          const response = await this.fetch(url, {
            signal: AbortSignal.any([this.#abort.signal, AbortSignal.timeout(this.config.timeout * 1000)]),
            headers: { Accept: 'application/json', 'Accept-Language': 'ru-RU', 'User-Agent': 'TrainWaited/2.0' },
          });
          if (response.status === 429) {
            const header = response.headers.get('retry-after') || '60';
            const seconds = /^\d+$/.test(header) ? Number(header) : (Date.parse(header) - this.now()) / 1000;
            this.#cooldownUntil = this.now() + Math.min(Math.max(Number.isFinite(seconds) ? seconds : 60, 1), 3600) * 1000;
            throw new RailwayError('Railway API rate limit');
          }
          if (response.status >= 500 && attempt === 0) {
            await response.body?.cancel();
            await this.sleep(500, undefined, { signal: this.#abort.signal });
            continue;
          }
          if (!response.ok) throw new RailwayError(`Railway HTTP status ${response.status}`);
          const text = await response.text();
          // Recognize an access challenge, but never parse HTML for railway data.
          if (/<title[^>]*>\s*verification\s*<\/title>/i.test(text)) throw new VerificationError('Railway access challenge');
          try { return JSON.parse(text); }
          catch { throw new RailwayError('Railway API did not return JSON'); }
        } catch (error) {
          if (error instanceof RailwayError) throw error;
          if (attempt || this.#abort.signal.aborted) throw new RailwayError('Railway request failed or timed out');
          await this.sleep(500, undefined, { signal: this.#abort.signal });
        }
      }
    });
  }

  async #cached(key, ttl, loader) {
    const cached = this.#cache.get(key);
    if (cached && this.now() - cached.at < ttl * 1000) {
      this.#cache.delete(key);
      this.#cache.set(key, cached);
      return structuredClone(cached.value);
    }
    if (!this.#pending.has(key)) {
      const promise = (async () => {
        try {
          const value = await loader();
          if (ttl > 0) {
            this.#cache.delete(key);
            this.#cache.set(key, { at: this.now(), value });
            if (this.#cache.size > 512) this.#cache.delete(this.#cache.keys().next().value);
          }
          return value;
        } finally { this.#pending.delete(key); }
      })();
      this.#pending.set(key, promise);
    }
    return structuredClone(await this.#pending.get(key));
  }

  async searchStations(query) {
    query = query.trim();
    if (query.length < 2) return [];
    if (query.length > 100) throw new StationLookupError('Station query is too long');
    return this.#cached(`stations:${query.toLowerCase()}`, 86400, async () =>
      parseStations(await this.#json(this.config.stationsPath, { term: query })));
  }

  async carPlaces(route, train, request) {
    const code = request.car_type;
    const params = { from: String(route.from_exp || ''), to: String(route.to_exp || ''), date: route.date, train_number: train, ...request };
    if (!params.from || !params.to || !params.date) throw new RailwayError('Station codes and date are required');
    return this.#cached(`places:${JSON.stringify(params)}`, this.config.cacheTtl, async () => {
      const payload = await this.#json(this.config.carPlacesPath, params);
      if (String(payload?.fromCode) !== params.from || String(payload?.toCode) !== params.to) throw new RailwayError('Unexpected route in API response');
      return parseCarPlaces(payload, train, code);
    });
  }

  async resolveRoute(sub) {
    const route = { ...sub };
    for (const side of ['from', 'to']) {
      if (!route[`${side}_exp`]) {
        const stations = await this.searchStations(route[side]);
        const normalize = value => value.toLocaleLowerCase('ru').replaceAll('ё', 'е').trim();
        const station = stations.find(item => normalize(item.value) === normalize(route[side]));
        if (!station) throw new RailwayError('Reselect a precise station');
        route[`${side}_exp`] = station.exp;
      }
    }
    return route;
  }

  async trains(sub) {
    const route = await this.resolveRoute(sub);
    const params = { from_exp: route.from_exp, to_exp: route.to_exp, date: route.date, format: 'json', user_key: this.config.apiKey };
    const key = `trains:${route.from_exp}:${route.to_exp}:${route.date}`;
    return this.#cached(key, this.config.cacheTtl, async () => parseTimetable(
      await this.#json(this.config.timetablePath, params, this.config.timetableBaseUrl), route.date,
    ));
  }

  purchaseUrl(sub) {
    const url = new URL(this.config.routePath, this.config.baseUrl);
    url.search = new URLSearchParams(Object.fromEntries(
      ['from', 'to', 'date', 'from_exp', 'to_exp'].filter(key => sub[key]).map(key => [key, sub[key]]),
    ));
    return url.toString();
  }

  async checkTickets(sub) {
    const base = { url: this.purchaseUrl(sub), items: [], seats: {} };
    try {
      if (!normalizeTrain(sub.train)) throw new RailwayError('Invalid train number');
      if (sub.car_type && !CAR_TYPES[sub.car_type]) throw new RailwayError('Unknown carriage type');
      if (sub.seat_filter && !SEAT_FILTERS.includes(sub.seat_filter)) throw new RailwayError('Unknown seat filter');
      const trains = await this.trains(sub);
      const train = trains.find(train => train.number === sub.train);
      if (!train) return { ...base, status: 'train_not_found' };
      if (!train.selling) return { ...base, status: 'no_tickets' };
      const requests = train.carRequests.filter(request => !sub.car_type || request.car_type === CAR_TYPES[sub.car_type]);
      const result = { ...base, status: 'no_tickets', schedule: {} };
      const seen = new Set();
      for (const request of requests) {
        const key = JSON.stringify(request);
        if (seen.has(key)) continue;
        seen.add(key);
        const detail = await this.carPlaces(train.route, sub.train, request);
        result.schedule = detail.schedule;
        if (sub.seat_filter && detail.items.length && !detail.countsComplete) throw new RailwayError('Incomplete seat counts');
        result.items.push(...detail.items);
        for (const [label, amount] of Object.entries(detail.seats)) result.seats[label] = (result.seats[label] || 0) + amount;
      }
      if (result.items.length) {
        result.status = 'tickets';
        if (sub.seat_filter) {
          result.matched_seats = countMatchingSeats(result.seats, sub.seat_filter);
          if (!result.matched_seats) result.status = 'no_matching_seats';
        }
      }
      return result;
    } catch (error) {
      if (!(error instanceof RailwayError)) throw error;
      return { ...base, status: error instanceof VerificationError ? 'page_error' : 'error' };
    }
  }
}
