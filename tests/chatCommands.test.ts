// Slash-command parsing and recipient resolution (services/chatCommands.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installBrowserStubs } from './helpers.ts';

installBrowserStubs();
const c = await import('../services/chatCommands.ts');
const P = c.parseChatInput;
const K = 'e5a4e5e42c01879b10024a4ac9179d55deb72a385f48316f86de38527d01ba10';

test('plain text and escaped slashes are not commands', () => {
  assert.deepEqual(P('hello'), { kind: 'text' });
  assert.deepEqual(P('/'), { kind: 'text' });
  assert.deepEqual(P('//not a command'), { kind: 'text' });
  assert.equal(c.unescapeSlash('//shrug'), '/shrug');
});

test('commands, aliases and arguments are parsed', () => {
  assert.deepEqual(P('/foo bar'), { kind: 'unknown', name: 'foo' });
  let r: any = P('/join #joburg');
  assert.equal(r.command.name, 'join');
  assert.deepEqual(r.command.args, ['#joburg']);
  r = P('  /MSG @tester_b   hello   there ');
  assert.equal(r.command.name, 'msg');
  assert.equal(r.command.rest, '@tester_b   hello   there');
  assert.equal(r.command.args[0], '@tester_b');
  assert.equal((P('/j #x') as any).command.name, 'join');
  assert.equal((P('/?') as any).command.name, 'help');
  assert.equal((P('/me waves hello') as any).command.rest, 'waves hello');
});

test('room ids are normalised', () => {
  assert.equal(c.roomIdFromName('#Joburg Cafe!'), 'room-joburg-cafe');
  assert.equal(c.roomIdFromName('##'), null);
});

test('/msg only resolves saved contacts or explicit keys, never strangers by handle', () => {
  const contacts = [{ pubkey: K, label: '@tester_b' }, { pubkey: 'a'.repeat(64), label: '@dup' }, { pubkey: 'b'.repeat(64), label: 'dup' }];
  assert.deepEqual(c.resolveRecipient('@Tester_B', contacts), { ok: true, pubkey: K, label: '@tester_b' });
  assert.equal(c.resolveRecipient('tester_b', contacts).ok, true);
  assert.equal(c.resolveRecipient('@stranger', contacts).ok, false);
  assert.equal(c.resolveRecipient('@dup', contacts).ok, false, 'ambiguous labels refused');
  assert.equal((c.resolveRecipient(K.toUpperCase(), []) as any).pubkey, K);
  assert.equal((c.resolveRecipient('npub1abc', [], () => K) as any).pubkey, K);
  assert.equal(c.resolveRecipient('npub1abc', [], () => { throw new Error('x'); }).ok, false);
  assert.equal(c.resolveRecipient('npub1abc', []).ok, false);
});

test('nicknames are cleaned', () => {
  assert.equal(c.cleanNick('@Bra Man!'), 'braman');
  assert.equal(c.cleanNick('x'), null);
});

test('suggestions depend on where you are', () => {
  assert.deepEqual(c.commandSuggestions('/m', 'room').map((s: any) => s.name), ['msg', 'me', 'mute']);
  assert.deepEqual(c.commandSuggestions('/b', 'room').map((s: any) => s.name), []);
  assert.deepEqual(c.commandSuggestions('/b', 'dm').map((s: any) => s.name), ['block']);
  assert.deepEqual(c.commandSuggestions('/msg x', 'dm'), []);
  assert.match(c.helpText('room'), /\/who/);
  assert.doesNotMatch(c.helpText('room'), /\/block/);
});

test('room mute and clear preferences persist', () => {
  assert.equal(c.roomPrefs.mute('@Spammer'), 'spammer');
  assert.equal(c.roomPrefs.isMuted(undefined, '@SPAMMER'), true);
  assert.equal(c.roomPrefs.isMuted(K, '@ok'), false);
  c.roomPrefs.mute(K);
  assert.equal(c.roomPrefs.isMuted(K.toUpperCase(), ''), true);
  assert.equal(c.roomPrefs.unmute('spammer'), true);
  assert.equal(c.roomPrefs.isMuted('', '@spammer'), false);
  c.roomPrefs.markCleared('room-x', 123);
  assert.equal(c.roomPrefs.clearedAt('room-x'), 123);
  assert.equal(c.roomPrefs.clearedAt('room-y'), 0);
});

test('/who lists recent speakers, newest first, without system messages', () => {
  const msgs = [
    { senderId: 'a', senderHandle: '@a', timestamp: 1 },
    { senderId: 'me', timestamp: 3 },
    { senderId: 'b', senderHandle: '@b', timestamp: 2 },
    { senderId: 'a', senderHandle: '@a', timestamp: 4 },
    { senderId: 'system', timestamp: 9 }
  ];
  assert.deepEqual(c.recentSpeakers(msgs as any), ['@a', 'you', '@b']);
});
