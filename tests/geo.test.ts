// Geohash utilities used by radar, rooms and presence (services/geo.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as geo from '../services/geo.ts';

test('known geohash values', () => {
  assert.equal(geo.encodeGeohash(-26.2041, 28.0473, 5), 'ke7fy', 'Johannesburg');
  assert.equal(geo.encodeGeohash(57.64911, 10.40744, 11), 'u4pruydqqvj', 'Wikipedia reference');
  assert.equal(geo.encodeGeohash(51.5074, -0.1278, 6), 'gcpvj0', 'London');
  assert.equal(geo.encodeGeohash(NaN, 0), '');
});

test('decode round-trips inside the cell', () => {
  const d = geo.decodeGeohash('ke7fy')!;
  assert.ok(Math.abs(d.lat - -26.2041) <= d.latErr + 1e-9);
  assert.ok(Math.abs(d.lng - 28.0473) <= d.lngErr + 1e-9);
  assert.equal(geo.decodeGeohash('not-a-hash!'), null);
});

test('presence never publishes more than ~5 km precision', () => {
  assert.equal(geo.PRESENCE_PRECISION, 5);
  assert.equal(geo.coarsen('ke7fyjx12'), 'ke7fy');
  assert.equal(geo.isGeohash('ke7fy'), true);
  assert.equal(geo.isGeohash('KE7FY!'), false);
});

test('prefixes, shared length and distance labels', () => {
  assert.deepEqual(geo.geohashPrefixes('ke7fy'), ['ke', 'ke7', 'ke7f', 'ke7fy']);
  assert.equal(geo.sharedPrefixLength('ke7fy', 'ke7gz'), 3);
  assert.equal(geo.sharedPrefixLength('ke7fy', 'u4pru'), 0);
  assert.equal(typeof geo.distanceBucket('ke7fy', 'ke7fy'), 'string');
  const near = geo.approxDistanceKm('ke7fy', 'ke7fy');
  assert.ok(near !== null && near < 10);
});
