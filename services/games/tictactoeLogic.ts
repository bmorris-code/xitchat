// Pure Tic-Tac-Toe rules and multiplayer state machine. No I/O, no globals:
// unit-testable with `node --experimental-strip-types`.

export type Mark = 'X' | 'O';
export type Cell = Mark | null;
export type Board = Cell[];

export type GameStatus =
  | 'invited'      // we sent an invite, waiting for the opponent
  | 'incoming'     // opponent invited us, waiting for our answer
  | 'active'
  | 'won' | 'lost' | 'draw'
  | 'declined'     // opponent declined our invite (or we declined theirs)
  | 'resigned'     // we resigned
  | 'opponent_resigned'
  | 'expired';

export interface GameState {
  gameId: string;
  opponent: string;          // opponent pubkey (lowercase hex) — the only key allowed to move as them
  myMark: Mark;
  board: Board;
  moveNo: number;            // number of moves played so far
  status: GameStatus;
  createdAt: number;
  updatedAt: number;
  winLine?: number[];
  rematchOf?: string;
}

export type GameAction = 'invite' | 'accept' | 'decline' | 'move' | 'resign';

export interface GameMessage {
  type: 'xitchat_game';
  game: 'tictactoe';
  v: 1;
  gameId: string;
  action: GameAction;
  moveNo?: number;   // for 'move': the move's sequence number (1-based)
  cell?: number;     // for 'move': 0..8
  rematchOf?: string;
  ts: number;
}

export const INVITE_TTL_MS = 10 * 60 * 1000;      // unanswered invites expire after 10 min
export const GAME_IDLE_TTL_MS = 30 * 60 * 1000;   // active games with no move for 30 min expire

const LINES = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6]
];

export const emptyBoard = (): Board => Array(9).fill(null);

export function winnerOf(board: Board): { mark: Mark; line: number[] } | null {
  for (const line of LINES) {
    const [a, b, c] = line;
    const m = board[a];
    if (m && m === board[b] && m === board[c]) return { mark: m, line };
  }
  return null;
}

export const isFull = (board: Board) => board.every(c => c !== null);

/** X always moves first; whose turn it is follows from the move count. */
export const markToMove = (moveNo: number): Mark => (moveNo % 2 === 0 ? 'X' : 'O');

export const isTerminal = (s: GameStatus) =>
  ['won', 'lost', 'draw', 'declined', 'resigned', 'opponent_resigned', 'expired'].includes(s);

const normalize = (pk: string) => String(pk || '').replace(/^0x/i, '').toLowerCase();

export function isValidGameMessage(m: any): m is GameMessage {
  if (!m || m.type !== 'xitchat_game' || m.game !== 'tictactoe' || m.v !== 1) return false;
  if (typeof m.gameId !== 'string' || !/^[a-z0-9_-]{8,64}$/i.test(m.gameId)) return false;
  if (!['invite', 'accept', 'decline', 'move', 'resign'].includes(m.action)) return false;
  if (typeof m.ts !== 'number' || !Number.isFinite(m.ts)) return false;
  if (m.action === 'move') {
    if (!Number.isInteger(m.moveNo) || m.moveNo < 1 || m.moveNo > 9) return false;
    if (!Number.isInteger(m.cell) || m.cell < 0 || m.cell > 8) return false;
  }
  if (m.rematchOf !== undefined && (typeof m.rematchOf !== 'string' || m.rematchOf.length > 64)) return false;
  return true;
}

/** Recompute the outcome after a move, from our point of view. */
function settle(state: GameState): GameState {
  const w = winnerOf(state.board);
  if (w) return { ...state, status: w.mark === state.myMark ? 'won' : 'lost', winLine: w.line };
  if (isFull(state.board)) return { ...state, status: 'draw' };
  return state;
}

export function newOutgoingGame(gameId: string, opponent: string, now: number, rematchOf?: string): GameState {
  // The inviter plays X and moves first.
  return {
    gameId, opponent: normalize(opponent), myMark: 'X', board: emptyBoard(),
    moveNo: 0, status: 'invited', createdAt: now, updatedAt: now, rematchOf
  };
}

/** Our own move. Returns the new state and the message to send, or an error. */
export function playLocalMove(state: GameState, cell: number, now: number):
  { state: GameState; message: GameMessage } | { error: string } {
  if (state.status !== 'active') return { error: 'game_not_active' };
  if (markToMove(state.moveNo) !== state.myMark) return { error: 'not_your_turn' };
  if (!Number.isInteger(cell) || cell < 0 || cell > 8) return { error: 'bad_cell' };
  if (state.board[cell] !== null) return { error: 'cell_taken' };
  const board = state.board.slice();
  board[cell] = state.myMark;
  const next = settle({ ...state, board, moveNo: state.moveNo + 1, updatedAt: now });
  return {
    state: next,
    message: { type: 'xitchat_game', game: 'tictactoe', v: 1, gameId: state.gameId, action: 'move', moveNo: next.moveNo, cell, ts: now }
  };
}

export type RemoteResult =
  | { kind: 'new_invite'; state: GameState }
  | { kind: 'updated'; state: GameState }
  | { kind: 'ignored'; reason: string };

/**
 * Apply a message received from `from` (a VERIFIED sender pubkey supplied by
 * the transport — never a field from the payload).
 *  - Only the game's opponent can change a game.
 *  - Moves must be the exact next move number, for the opponent's mark, on an
 *    empty cell; earlier or repeated move numbers are replays and ignored.
 */
export function applyRemote(existing: GameState | undefined, from: string, msg: GameMessage, now: number): RemoteResult {
  const sender = normalize(from);
  if (!isValidGameMessage(msg)) return { kind: 'ignored', reason: 'invalid' };

  if (msg.action === 'invite') {
    if (existing) return { kind: 'ignored', reason: 'duplicate_invite' };
    if (now - msg.ts > INVITE_TTL_MS || msg.ts - now > 5 * 60 * 1000) return { kind: 'ignored', reason: 'stale_invite' };
    return {
      kind: 'new_invite',
      state: {
        gameId: msg.gameId, opponent: sender, myMark: 'O', board: emptyBoard(), moveNo: 0,
        status: 'incoming', createdAt: now, updatedAt: now, rematchOf: msg.rematchOf
      }
    };
  }

  if (!existing) return { kind: 'ignored', reason: 'unknown_game' };
  if (existing.opponent !== sender) return { kind: 'ignored', reason: 'not_opponent' };
  if (isTerminal(existing.status)) return { kind: 'ignored', reason: 'game_over' };

  switch (msg.action) {
    case 'accept':
      if (existing.status !== 'invited') return { kind: 'ignored', reason: 'unexpected_accept' };
      return { kind: 'updated', state: { ...existing, status: 'active', updatedAt: now } };
    case 'decline':
      if (existing.status !== 'invited') return { kind: 'ignored', reason: 'unexpected_decline' };
      return { kind: 'updated', state: { ...existing, status: 'declined', updatedAt: now } };
    case 'resign':
      if (existing.status !== 'active') return { kind: 'ignored', reason: 'unexpected_resign' };
      return { kind: 'updated', state: { ...existing, status: 'opponent_resigned', updatedAt: now } };
    case 'move': {
      if (existing.status !== 'active') return { kind: 'ignored', reason: 'game_not_active' };
      if (msg.moveNo! <= existing.moveNo) return { kind: 'ignored', reason: 'replay' };
      if (msg.moveNo !== existing.moveNo + 1) return { kind: 'ignored', reason: 'out_of_order' };
      const theirMark: Mark = existing.myMark === 'X' ? 'O' : 'X';
      if (markToMove(existing.moveNo) !== theirMark) return { kind: 'ignored', reason: 'not_their_turn' };
      if (existing.board[msg.cell!] !== null) return { kind: 'ignored', reason: 'cell_taken' };
      const board = existing.board.slice();
      board[msg.cell!] = theirMark;
      return { kind: 'updated', state: settle({ ...existing, board, moveNo: msg.moveNo!, updatedAt: now }) };
    }
  }
  return { kind: 'ignored', reason: 'unknown_action' };
}

/** Expire unanswered invites and idle games. */
export function expireIfStale(state: GameState, now: number): GameState {
  if (isTerminal(state.status)) return state;
  const pendingInvite = state.status === 'invited' || state.status === 'incoming';
  const ttl = pendingInvite ? INVITE_TTL_MS : GAME_IDLE_TTL_MS;
  return now - state.updatedAt > ttl ? { ...state, status: 'expired', updatedAt: now } : state;
}

/** Simple solo opponent: win, block, centre, corner, any. */
export function aiMove(board: Board, ai: Mark): number {
  const human: Mark = ai === 'X' ? 'O' : 'X';
  const tryFor = (m: Mark) => {
    for (let i = 0; i < 9; i++) {
      if (board[i]) continue;
      const b = board.slice(); b[i] = m;
      if (winnerOf(b)?.mark === m) return i;
    }
    return -1;
  };
  const win = tryFor(ai); if (win >= 0) return win;
  const block = tryFor(human); if (block >= 0) return block;
  if (!board[4]) return 4;
  for (const c of [0, 2, 6, 8]) if (!board[c]) return c;
  return board.findIndex(c => c === null);
}
