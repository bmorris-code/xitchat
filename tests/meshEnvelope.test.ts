// Signed mesh envelopes and NIP-17 private messages (services/meshEnvelope.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as nt from 'nostr-tools';
import * as env from '../services/meshEnvelope.ts';

const alice = nt.generateSecretKey();
const bob = nt.generateSecretKey();
const eve = nt.generateSecretKey();
const A = nt.getPublicKey(alice);
const B = nt.getPublicKey(bob);

test('gift wrap is addressed to the recipient and hides sender and content', () => {
  const wrap = env.wrapDirectMessage(alice, B, JSON.stringify({ content: 'hi bob', messageId: 'm1' }));
  assert.equal(wrap.kind, env.GIFT_WRAP_KIND);
  assert.equal(env.giftWrapRecipient(wrap), B);
  assert.notEqual(wrap.pubkey, A, 'outer signer must be a one-time key');
  assert.ok(!wrap.content.includes('hi bob'), 'content must be encrypted');
  assert.ok(env.verifySignedEvent(wrap));
});

test('recipient unwraps and the sender is authenticated', () => {
  const wrap = env.wrapDirectMessage(alice, B, JSON.stringify({ content: 'hi bob' }));
  const frame = env.parseFrame(env.encodeFrame(wrap, 4, 0));
  assert.ok(frame);
  assert.equal(frame!.ttl, 4);
  assert.equal(frame!.ev.id, wrap.id);
  const dm = env.unwrapDirectMessage(frame!.ev, bob);
  assert.ok(dm);
  assert.equal(dm!.sender, A);
  assert.equal(JSON.parse(dm!.content).content, 'hi bob');
});

test('a third party cannot open the gift wrap', () => {
  const wrap = env.wrapDirectMessage(alice, B, 'secret');
  assert.equal(env.unwrapDirectMessage(wrap, eve), null);
});

test('forged sender (seal key != rumor pubkey) is rejected', () => {
  const rumor: any = { kind: 14, created_at: Math.floor(Date.now() / 1000), tags: [['p', B]], content: 'fake', pubkey: A };
  rumor.id = nt.getEventHash(rumor);
  const seal = nt.finalizeEvent({
    kind: 13, created_at: rumor.created_at, tags: [],
    content: nt.nip44.encrypt(JSON.stringify(rumor), nt.nip44.getConversationKey(eve, B))
  }, eve);
  const rk = nt.generateSecretKey();
  const forged = nt.finalizeEvent({
    kind: 1059, created_at: rumor.created_at, tags: [['p', B]],
    content: nt.nip44.encrypt(JSON.stringify(seal), nt.nip44.getConversationKey(rk, B))
  }, rk);
  assert.equal(env.unwrapDirectMessage(forged as any, bob), null);
});

test('public events are signed and tampering is detected', () => {
  const pub = env.signPublicEvent(alice, '{"content":"hello"}');
  assert.equal(pub.kind, env.MESH_PUBLIC_KIND);
  assert.ok(env.verifySignedEvent(pub));
  const tampered = { ...JSON.parse(JSON.stringify(pub)), content: '{"content":"evil"}' };
  assert.equal(env.verifySignedEvent(tampered), false);
});

test('legacy unsigned payloads are not frames', () => {
  assert.equal(env.parseFrame('{"content":"legacy"}'), null);
  assert.equal(env.parseFrame('not json'), null);
  assert.equal(env.parseFrame(42 as any), null);
});

test('seen cache is bounded and dedupes', () => {
  const seen = new env.SeenCache(2);
  assert.equal(seen.add('a'), true);
  seen.add('b');
  seen.add('c');
  assert.equal(seen.has('a'), false, 'oldest evicted');
  assert.equal(seen.has('c'), true);
  assert.equal(seen.add('c'), false, 'duplicate rejected');
});

test('pubkey helper accepts only 64-hex', () => {
  assert.equal(env.isPubkeyHex(A), true);
  assert.equal(env.isPubkeyHex('npub1xyz'), false);
  assert.equal(env.isPubkeyHex('g'.repeat(64)), false);
});
