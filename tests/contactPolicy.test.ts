// Message requests, block list, contact labels and link defanging (services/contactPolicy.ts).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installBrowserStubs } from './helpers.ts';

const { store } = installBrowserStubs();
const { contactPolicy, defangLinks, containsLink, SAFETY_EMAIL } = await import('../services/contactPolicy.ts');

const K = 'e5a4e5e42c01879b10024a4ac9179d55deb72a385f48316f86de38527d01ba10';

beforeEach(() => { for (const k of Object.keys(store)) delete store[k]; });

test('strangers are not allowed until accepted', () => {
  assert.equal(contactPolicy.isAllowed(K), false);
  contactPolicy.accept(K);
  assert.equal(contactPolicy.isAccepted(K), true);
  assert.equal(contactPolicy.isAllowed(K), true);
});

test('block is case-insensitive and clears acceptance', () => {
  contactPolicy.accept(K);
  contactPolicy.block(K.toUpperCase());
  assert.equal(contactPolicy.isBlocked(K), true);
  assert.equal(contactPolicy.isAccepted(K), false);
  assert.deepEqual(contactPolicy.listBlocked(), [K]);
  contactPolicy.unblock(K);
  assert.equal(contactPolicy.isBlocked(K), false);
});

test('known contacts come from the trusted list, with their saved label', () => {
  store['xitchat_trusted_peers_v1'] = JSON.stringify([{ pubkey: K, label: '@tester_b' }]);
  assert.equal(contactPolicy.isKnownContact(K), true);
  assert.equal(contactPolicy.isAllowed(K), true);
  assert.equal(contactPolicy.contactLabel(K), '@tester_b');
  assert.equal(contactPolicy.isKnownContact('a'.repeat(64)), false);
});

test('corrupt storage never throws', () => {
  store['xitchat_trusted_peers_v1'] = '{not json';
  store['xitchat_blocked_v1'] = '{not json';
  assert.equal(contactPolicy.isKnownContact(K), false);
  assert.equal(contactPolicy.isBlocked(K), false);
});

test('links are defanged so they cannot be tapped', () => {
  assert.equal(defangLinks('open https://is.gd/LAx5GS now'), 'open hxxps://is[.]gd/LAx5GS now');
  assert.equal(defangLinks('see http://evil.example.com/x?y=1'), 'see hxxp://evil[.]example[.]com/x?y=1');
  assert.equal(defangLinks('www.evil.com/path'), 'www.evil[.]com/path');
  assert.equal(defangLinks('no links here'), 'no links here');
  assert.equal(containsLink('hi https://a.b'), true);
  assert.equal(containsLink('hello'), false);
});

test('reports are saved, capped and turned into a mailto draft', () => {
  const report = { pubkey: K.toUpperCase(), handle: '@x', reason: 'scam', reportedAt: 0, messages: [{ id: '1', text: 'click https://is.gd/x', timestamp: 0 }] };
  contactPolicy.saveReport(report);
  const saved = contactPolicy.listReports();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].pubkey, K, 'pubkey normalised');
  for (let i = 0; i < 60; i++) contactPolicy.saveReport(report);
  assert.equal(contactPolicy.listReports().length, 50, 'capped at 50');
  const mail = contactPolicy.reportMailto(report);
  assert.ok(mail.startsWith(`mailto:${SAFETY_EMAIL}?`));
  const body = decodeURIComponent(mail.split('body=')[1]);
  assert.match(body, /Reason: scam/);
  assert.match(body, /hxxps:\/\/is\[\.\]gd\/x/, 'links in the report are defanged');
});
