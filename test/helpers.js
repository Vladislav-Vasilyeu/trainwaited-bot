import { readFile } from 'node:fs/promises';
import { readConfig } from '../src/config.js';

export const config = (extra = {}) => ({ ...readConfig({
  RAILWAY_BASE_URL: 'https://railway.test', RAILWAY_STATIONS_PATH: '/test/stations',
  RAILWAY_CAR_PLACES_PATH: '/test/places', RAILWAY_ROUTE_PATH: '/test/purchase',
  RAILWAY_TIMETABLE_BASE_URL: 'https://schedule.test', RAILWAY_TIMETABLE_PATH: '/test/trains',
  RAILWAY_API_KEY: 'test-key-not-a-real-key',
}), ...extra });
export const fixture = async name => JSON.parse(await readFile(new URL(`../tests/fixtures/${name}.json`, import.meta.url), 'utf8'));
export const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });
export const route = () => ({ from: 'Минск-Пассажирский', to: 'Брест-Центральный', from_exp: '2100001', to_exp: '2100035', date: '2099-12-04' });
export const subscription = () => ({ ...route(), id: 'legacy01', train: '007М', car_type: 'platzkart', seat_filter: 'lower', notified: false });
