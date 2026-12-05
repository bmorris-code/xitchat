// Multiplayer game sessions over private messages.
//
// Every game message is a private, gift-wrapped DM sent with
// hybridMesh.sendMessage(json, opponentPubkey): it works over Nostr relays and
// the local mesh alike, and never touches a public channel. The receiver gets
// it through hybridMesh's 'gameMessage' event, whose `from` is the VERIFIED
// sender key. Only the game's opponent can change a game (see applyRemote).

import { hybridMesh } from '../hybridMesh';
import { contactPolicy } from '../contactPolicy';
import {
  applyRemote, expireIfStale, isTerminal, isValidGameMessage, newOutgoingGame, playLocalMove,
  type GameMessage, type GameState
} from './tictactoeLogic';
import { gameRewards } from './gameRewards';

const GAMES_KEY = 'xitchat_games_v1';
const SEEN_INVITES_KEY = 'xitchat_game_invites_seen_v1';
const MAX_GAMES = 30;
const MAX_OPEN_INCOMING_PER_SENDER = 2;

export interface GameContact { pubkey: string; name: string }

type Listener = (games: GameState[]) => void;

const normalize = (pk: string) => String(pk || '').replace(/^0x/i, '').toLowerCase();
const isPubkey = (pk: string) => /^[0-9a-f]{64}$/.test(normalize(pk));

function readJson<T>(key: string, fallback: T): T {
  try { const v = JSON.parse(localStorage.getItem(key) || 'null'); return (v ?? fallback) as T; } catch { return fallback; }
}

function newGameId(): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  return 'ttt_' + Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

class GameSessionService {
  private games = new Map<string, GameState>();
  private listeners = new Set<Listener>();
  private started = false;

  start() {
    if (this.started || typeof window === 'undefined') return;
    this.started = true;
    for (const g of readJson<GameState[]>(GAMES_KEY, [])) if (g?.gameId) this.games.set(g.gameId, g);
    hybridMesh.subscribe('gameMessage', (evt: any) => this.onRemote(evt?.from, evt?.data));
    setInterval(() => this.sweep(), 30_000);
    this.sweep();
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    fn(this.list());
    return () => this.listeners.delete(fn);
  }

  list(): GameState[] {
    return Array.from(this.games.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(gameId: string) { return this.games.get(gameId); }

  /** People you can invite: added contacts and accepted message requests. */
  contacts(): GameContact[] {
    const out = new Map<string, GameContact>();
    const chats = readJson<any[]>('xitchat_chats_v2', []);
    const handleOf = (pk: string) => chats.find(c => normalize(c?.participant?.id) === pk)?.participant?.handle;
    for (const p of readJson<any[]>('xitchat_trusted_peers_v1', [])) {
      const pk = normalize(p?.pubkey);
      if (isPubkey(pk) && !contactPolicy.isBlocked(pk)) out.set(pk, { pubkey: pk, name: p.label || handleOf(pk) || `@${pk.slice(0, 8)}` });
    }
    for (const raw of readJson<string[]>('xitchat_accepted_v1', [])) {
      const pk = normalize(raw);
      if (isPubkey(pk) && !out.has(pk) && !contactPolicy.isBlocked(pk)) out.set(pk, { pubkey: pk, name: handleOf(pk) || `@${pk.slice(0, 8)}` });
    }
    return Array.from(out.values());
  }

  nameOf(pk: string): string {
    return this.contacts().find(c => c.pubkey === normalize(pk))?.name || `@${normalize(pk).slice(0, 8)}`;
  }

  async invite(opponent: string, rematchOf?: string): Promise<GameState | null> {
    const pk = normalize(opponent);
    if (!isPubkey(pk) || !contactPolicy.isAllowed(pk) || contactPolicy.isBlocked(pk)) return null;
    const now = Date.now();
    const state = newOutgoingGame(newGameId(), pk, now, rematchOf);
    this.put(state);
    await this.send(pk, { type: 'xitchat_game', game: 'tictactoe', v: 1, gameId: state.gameId, action: 'invite', rematchOf, ts: now });
    return state;
  }

  async accept(gameId: string) {
    const g = this.games.get(gameId);
    if (!g || g.status !== 'incoming') return;
    this.put({ ...g, status: 'active', updatedAt: Date.now() });
    await this.send(g.opponent, { type: 'xitchat_game', game: 'tictactoe', v: 1, gameId, action: 'accept', ts: Date.now() });
  }

  async decline(gameId: string) {
    const g = this.games.get(gameId);
    if (!g || g.status !== 'incoming') return;
    this.put({ ...g, status: 'declined', updatedAt: Date.now() });
    await this.send(g.opponent, { type: 'xitchat_game', game: 'tictactoe', v: 1, gameId, action: 'decline', ts: Date.now() });
  }

  async resign(gameId: string) {
    const g = this.games.get(gameId);
    if (!g || g.status !== 'active') return;
    this.put({ ...g, status: 'resigned', updatedAt: Date.now() });
    await this.send(g.opponent, { type: 'xitchat_game', game: 'tictactoe', v: 1, gameId, action: 'resign', ts: Date.now() });
  }

  async move(gameId: string, cell: number): Promise<string | null> {
    const g = this.games.get(gameId);
    if (!g) return 'unknown_game';
    const r = playLocalMove(g, cell, Date.now());
    if ('error' in r) return r.error;
    this.put(r.state);
    this.payIfFinished(g, r.state);
    await this.send(g.opponent, r.message);
    return null;
  }

  async rematch(gameId: string) {
    const g = this.games.get(gameId);
    if (!g || !isTerminal(g.status)) return null;
    return this.invite(g.opponent, gameId);
  }

  dismiss(gameId: string) {
    const g = this.games.get(gameId);
    if (!g) return;
    if (!isTerminal(g.status)) return;
    this.games.delete(gameId);
    this.persist();
    this.emit();
  }

  // ── internals ────────────────────────────────────────────────────────────

  private onRemote(from: unknown, data: unknown) {
    if (typeof from !== 'string' || !isValidGameMessage(data)) return;
    const sender = normalize(from);
    if (contactPolicy.isBlocked(sender)) return;
    const msg = data as GameMessage;

    if (msg.action === 'invite') {
      // Strangers cannot start games; accept a message request first.
      if (!contactPolicy.isAllowed(sender)) return;
      const seen = readJson<string[]>(SEEN_INVITES_KEY, []);
      if (seen.includes(msg.gameId)) return; // re-delivered after a reload
      const openFromSender = this.list().filter(g => g.opponent === sender && g.status === 'incoming').length;
      if (openFromSender >= MAX_OPEN_INCOMING_PER_SENDER) return;
      try { localStorage.setItem(SEEN_INVITES_KEY, JSON.stringify([...seen, msg.gameId].slice(-200))); } catch { /* best effort */ }
    }

    const before = this.games.get(msg.gameId);
    const result = applyRemote(before, sender, msg, Date.now());
    if (result.kind === 'ignored') return;
    this.put(result.state);
    if (result.kind === 'new_invite') {
      this.notify(`GAME: ${this.nameOf(sender)} invited you to Tic-Tac-Toe. Open Apps → Play Lounge.`);
    } else if (before) {
      this.payIfFinished(before, result.state);
      if (result.state.status === 'active' && before.status === 'invited') this.notify(`GAME: ${this.nameOf(sender)} accepted. Your move.`);
    }
  }

  private payIfFinished(before: GameState, after: GameState) {
    if (isTerminal(before.status)) return;
    if (after.status === 'won' || after.status === 'draw') {
      gameRewards.multiplayerResult(after.gameId, after.opponent, after.status);
    }
  }

  private async send(to: string, msg: GameMessage) {
    try {
      await hybridMesh.sendMessage(JSON.stringify(msg), to);
    } catch (e) {
      console.warn('[games] send failed', e);
    }
  }

  private sweep() {
    const now = Date.now();
    let changed = false;
    for (const g of this.games.values()) {
      const next = expireIfStale(g, now);
      if (next !== g) { this.games.set(g.gameId, next); changed = true; }
    }
    if (changed) { this.persist(); this.emit(); }
  }

  private put(state: GameState) {
    this.games.set(state.gameId, state);
    // Keep the newest games; drop old finished ones first.
    if (this.games.size > MAX_GAMES) {
      const victims = this.list().reverse().filter(g => isTerminal(g.status));
      for (const v of victims) { if (this.games.size <= MAX_GAMES) break; this.games.delete(v.gameId); }
    }
    this.persist();
    this.emit();
  }

  private persist() {
    try { localStorage.setItem(GAMES_KEY, JSON.stringify(this.list())); } catch { /* storage full */ }
  }

  private emit() {
    const games = this.list();
    this.listeners.forEach(fn => { try { fn(games); } catch { /* listener error */ } });
  }

  private notify(message: string) {
    try { window.dispatchEvent(new CustomEvent('newTransmission', { detail: { message, type: 'system' } })); } catch { /* non-browser */ }
  }
}

export const gameSession = new GameSessionService();
