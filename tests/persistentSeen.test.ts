// Message ids that survive restarts, so relayed messages aren't processed twice (services/persistentSeen.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installBrowserStubs } from './helpers.ts';

const { store } = installBrowserStubs();
const { PersistentSeenSet } = await import('../services/persistentSeen.ts');

test('dedupes and caps the set', () => {
  const s = new PersistentSeenSet('t_seen_cap', 3);
  assert.equal(s.add('a'), true);
  assert.equal(s.add('a'), false);
  s.add('b'); s.add('c'); s.add('d');
  assert.equal(s.has('a'), false, 'oldest evicted');
  assert.equal(s.has('d'), true);
  assert.equal(s.add(''), false);
});

test('reloads saved ids and drops expired or corrupt entries', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  store['t_seen_load'] = JSON.stringify({ v: 1, items: [['fresh', nowSec], ['old', nowSec - 30 * 24 * 3600], [42, nowSec]] });
  const s = new PersistentSeenSet('t_seen_load');
  assert.equal(s.has('fresh'), true);
  assert.equal(s.has('old'), false);
  store['t_seen_bad'] = '{corrupt';
  const bad = new PersistentSeenSet('t_seen_bad');
  assert.equal(bad.has('anything'), false);
});
