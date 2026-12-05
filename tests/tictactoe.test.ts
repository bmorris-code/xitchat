// Two-player Tic-Tac-Toe rules: turns, replays, opponents, expiry (services/games/tictactoeLogic.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../services/games/tictactoeLogic.ts';

const A = 'a'.repeat(64), B = 'b'.repeat(64), C = 'c'.repeat(64);
const now = 1_800_000_000_000;
const invite = (gameId: string): L.GameMessage => ({ type: 'xitchat_game', game: 'tictactoe', v: 1, gameId, action: 'invite', ts: now } as L.GameMessage);

test('winner detection', () => {
  assert.equal(L.winnerOf(['X', 'X', 'X', null, null, null, null, null, null])?.mark, 'X');
  assert.equal(L.winnerOf(['O', null, null, null, 'O', null, null, null, 'O'])?.mark, 'O');
  assert.equal(L.winnerOf(L.emptyBoard()), null);
});

test('full game between two players with replay and impersonation checks', () => {
  let a = L.newOutgoingGame('ttt_0123456789ab', B, now);
  const inv = invite(a.gameId);

  let r: any = L.applyRemote(undefined, A, inv, now);
  assert.equal(r.kind, 'new_invite');
  let b: L.GameState = r.state;
  assert.equal(b.myMark, 'O');
  assert.equal(b.status, 'incoming');
  assert.equal(L.applyRemote(b, A, inv, now).kind, 'ignored', 'duplicate invite');
  assert.equal(L.applyRemote(undefined, A, { ...inv, gameId: 'ttt_zzzzzzzzzz', ts: now - L.INVITE_TTL_MS - 1 }, now).kind, 'ignored', 'stale invite');

  b = { ...b, status: 'active' };
  r = L.applyRemote(a, C, { ...inv, action: 'accept' }, now);
  assert.equal(r.kind, 'ignored');
  assert.equal(r.reason, 'not_opponent');
  r = L.applyRemote(a, B, { ...inv, action: 'accept' }, now);
  assert.equal(r.state.status, 'active');
  a = r.state;

  assert.ok('error' in L.playLocalMove(b, 0, now), 'O cannot move first');
  const m: any = L.playLocalMove(a, 0, now);
  assert.ok(!('error' in m));
  a = m.state;
  assert.ok('error' in L.playLocalMove(a, 1, now), 'X cannot move twice');

  r = L.applyRemote(b, A, m.message, now);
  assert.equal(r.kind, 'updated');
  b = r.state;
  assert.equal(L.applyRemote(b, A, m.message, now).kind, 'ignored', 'replayed move');
  assert.equal(L.applyRemote(b, A, { ...m.message, moveNo: 3, cell: 5 }, now).kind, 'ignored', 'out of order');
  assert.equal(L.applyRemote(b, A, { ...m.message, moveNo: 2, cell: 5 }, now).kind, 'ignored', "playing the opponent's turn");
  assert.equal(L.applyRemote(b, C, { ...m.message, moveNo: 2, cell: 5 }, now).kind, 'ignored', 'third party move');

  const play = (who: 'a' | 'b', cell: number) => {
    const me = who === 'a' ? a : b;
    const res: any = L.playLocalMove(me, cell, now);
    assert.ok(!('error' in res), `local move ${cell}`);
    const rr: any = L.applyRemote(who === 'a' ? b : a, who === 'a' ? A : B, res.message, now);
    assert.equal(rr.kind, 'updated', `remote apply ${cell}`);
    if (who === 'a') { a = res.state; b = rr.state; } else { b = res.state; a = rr.state; }
  };
  play('b', 3);
  assert.equal(L.applyRemote(b, A, { ...m.message, moveNo: 3, cell: 3 }, now).kind, 'ignored', 'taken cell');
  play('a', 1);
  play('b', 4);
  play('a', 2);
  assert.equal(a.status, 'won');
  assert.equal(b.status, 'lost');
  assert.deepEqual(a.winLine, [0, 1, 2]);
  assert.equal(L.applyRemote(b, A, { ...m.message, moveNo: 6, cell: 8 }, now).kind, 'ignored', 'no moves after game over');
});

test('resign, expiry, validation, draw', () => {
  const g2 = { ...L.newOutgoingGame('ttt_resign000000', B, now), status: 'active' as const };
  const r: any = L.applyRemote(g2, B, { ...invite(g2.gameId), action: 'resign' }, now);
  assert.equal(r.state.status, 'opponent_resigned');
  assert.equal(L.expireIfStale({ ...g2, updatedAt: now - L.GAME_IDLE_TTL_MS - 1 }, now).status, 'expired');
  assert.equal(L.expireIfStale({ ...L.newOutgoingGame('ttt_expire0000000', B, now), updatedAt: now - L.INVITE_TTL_MS - 1 }, now).status, 'expired');
  assert.equal(L.isValidGameMessage({ ...invite('bad id!') }), false);
  assert.equal(L.isValidGameMessage({ ...invite('ttt_0123456789ab'), action: 'move', moveNo: 1, cell: 9 }), false);
  const d = { ...L.newOutgoingGame('ttt_draw00000000', B, now), status: 'active' as const, myMark: 'X' as const,
    board: ['X', 'O', 'X', 'X', 'O', 'O', 'O', 'X', null] as L.Board, moveNo: 8 };
  const dm: any = L.playLocalMove(d, 8, now);
  assert.equal(dm.state.status, 'draw');
});

test('computer opponent takes wins and blocks', () => {
  assert.equal(L.aiMove(['O', 'O', null, 'X', 'X', null, null, null, null], 'O'), 2);
  assert.equal(L.aiMove(['X', 'X', null, null, 'O', null, null, null, null], 'O'), 2);
});
