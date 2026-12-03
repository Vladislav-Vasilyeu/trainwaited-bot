export const POPULAR_STATIONS = [
  'Минск-Пассажирский', 'Брест-Центральный', 'Гомель-Пассажирский',
  'Витебск-Пассажирский', 'Могилёв-1', 'Гродно', 'Барановичи-Полесские', 'Орша-Центральная',
];

export function readConfig(env = process.env) {
  const number = (key, fallback, min, max = Number.MAX_SAFE_INTEGER) => {
    const raw = env[key] ?? String(fallback);
    const value = Number(raw);
    if (!String(raw).trim() || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`Invalid ${key}: expected an integer between ${min} and ${max}`);
    }
    return value;
  };
  const storageBackend = env.STORAGE_BACKEND || (env.VERCEL ? 'redis' : 'file');
  if (!['file', 'redis'].includes(storageBackend)) throw new Error('Invalid STORAGE_BACKEND');
  return {
    token: env.BOT_TOKEN?.trim() || '',
    subscriptionsFile: env.SUBSCRIPTIONS_FILE || 'subscriptions.json',
    checkInterval: number('CHECK_INTERVAL', 60, 10),
    concurrency: number('MAX_CONCURRENT_CHECKS', 2, 1, 50),
    cacheTtl: number('CACHE_TTL', 45, 0),
    timeout: number('RAILWAY_TIMEOUT', 20, 1, 120),
    timezone: 'Europe/Minsk',
    baseUrl: env.RAILWAY_BASE_URL?.trim().replace(/\/+$/, '') || '',
    stationsPath: env.RAILWAY_STATIONS_PATH?.trim() || '',
    carPlacesPath: env.RAILWAY_CAR_PLACES_PATH?.trim() || '',
    routePath: env.RAILWAY_ROUTE_PATH?.trim() || '',
    timetableBaseUrl: env.RAILWAY_TIMETABLE_BASE_URL?.trim().replace(/\/+$/, '') || '',
    timetablePath: env.RAILWAY_TIMETABLE_PATH?.trim() || '',
    apiKey: env.RAILWAY_API_KEY?.trim() || '',
    storageBackend,
    redisUrl: env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL || '',
    redisToken: env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN || '',
    redisPrefix: env.REDIS_KEY_PREFIX || 'trainwaited:v2',
  };
}

export function validateRailwayConfig(config) {
  for (const [field, variable] of [['baseUrl', 'RAILWAY_BASE_URL'], ['timetableBaseUrl', 'RAILWAY_TIMETABLE_BASE_URL']]) {
    let url;
    try { url = new URL(config[field]); } catch { /* reported below */ }
    if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password
        || url.search || url.hash || url.pathname !== '/') {
      throw new Error(`Set ${variable} to an HTTP(S) origin in .env`);
    }
  }
  if (!config.apiKey) throw new Error('Set RAILWAY_API_KEY in .env');
  for (const [field, variable] of [
    ['stationsPath', 'RAILWAY_STATIONS_PATH'], ['carPlacesPath', 'RAILWAY_CAR_PLACES_PATH'],
    ['routePath', 'RAILWAY_ROUTE_PATH'],
    ['timetablePath', 'RAILWAY_TIMETABLE_PATH'],
  ]) {
    const value = config[field];
    if (!value?.startsWith('/') || value.startsWith('//') || /[?#\\\s]/.test(value)) {
      throw new Error(`Set ${variable} to an absolute URL path in .env`);
    }
  }
}
