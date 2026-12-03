import test from 'node:test';
import assert from 'node:assert/strict';
import { readConfig, validateRailwayConfig } from '../src/config.js';
import { config } from './helpers.js';

test('no real API addresses or keys are provided by default', () => {
  const empty = readConfig({});
  assert.equal(empty.baseUrl, ''); assert.equal(empty.apiKey, '');
  assert.throws(() => validateRailwayConfig(empty), /RAILWAY_BASE_URL/);
  validateRailwayConfig(config());
});

test('invalid intervals, credentials in URL and ambiguous endpoint paths fail early', () => {
  for (const env of [{ CHECK_INTERVAL: '9' }, { MAX_CONCURRENT_CHECKS: '-1' }, { CACHE_TTL: 'NaN' }, { RAILWAY_TIMEOUT: '0' }]) assert.throws(() => readConfig(env));
  for (const override of [{ baseUrl: 'https://user:pass@railway.test' }, { timetableBaseUrl: 'file:///path' }, { stationsPath: '//other.test/path' }, { carPlacesPath: 'relative' }, { timetablePath: '/path?key=value' }, { apiKey: '' }]) {
    assert.throws(() => validateRailwayConfig(config(override)));
  }
});
