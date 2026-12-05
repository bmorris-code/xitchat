// Small, rate-limited XC rewards for games. All grants go through xcEconomy.
// Limits stop farming: a daily cap across all games, and per-opponent caps
// for multiplayer wins (two accounts playing each other can't mint XC).

import { xcEconomy } from '../xcEconomy';

const KEY = 'xitchat_game_rewards_v1';
export const DAILY_GAME_XC_CAP = 20;
export const REWARDS = {
  snakePer50Points: 1,   // per 50 points, capped below
  snakeMaxPerRun: 3,
  soloWin: 1,
  multiplayerWin: 3,
  multiplayerDraw: 1
};
const MAX_PAID_RESULTS_PER_OPPONENT_PER_DAY = 2;

interface Ledger { day: string; total: number; perOpponent: Record<string, number>; paidGames: string[] }

const today = () => new Date().toISOString().slice(0, 10);

function load(): Ledger {
  try {
    const l = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (l && l.day === today()) return { perOpponent: {}, paidGames: [], ...l };
  } catch { /* fresh ledger */ }
  return { day: today(), total: 0, perOpponent: {}, paidGames: [] };
}

function save(l: Ledger) {
  try { localStorage.setItem(KEY, JSON.stringify({ ...l, paidGames: l.paidGames.slice(-100) })); } catch { /* best effort */ }
}

/** Grant up to `amount`, respecting the daily cap. Returns the amount actually granted. */
function grant(amount: number, description: string, ledger: Ledger): number {
  const room = Math.max(0, DAILY_GAME_XC_CAP - ledger.total);
  const granted = Math.min(Math.floor(amount), room);
  if (granted <= 0) return 0;
  xcEconomy.addXC(granted, description, 'games');
  ledger.total += granted;
  return granted;
}

export const gameRewards = {
  snakeRun(score: number): number {
    const l = load();
    const amount = Math.min(REWARDS.snakeMaxPerRun, Math.floor(score / 50) * REWARDS.snakePer50Points);
    const g = grant(amount, `Snake: ${score} points`, l);
    save(l);
    return g;
  },

  soloWin(): number {
    const l = load();
    const g = grant(REWARDS.soloWin, 'Tic-Tac-Toe win vs computer', l);
    save(l);
    return g;
  },

  /** Paid once per game id, and at most twice a day per opponent. */
  multiplayerResult(gameId: string, opponent: string, result: 'won' | 'draw'): number {
    const l = load();
    if (l.paidGames.includes(gameId)) return 0;
    const count = l.perOpponent[opponent] || 0;
    if (count >= MAX_PAID_RESULTS_PER_OPPONENT_PER_DAY) { l.paidGames.push(gameId); save(l); return 0; }
    const amount = result === 'won' ? REWARDS.multiplayerWin : REWARDS.multiplayerDraw;
    const g = grant(amount, result === 'won' ? 'Tic-Tac-Toe win' : 'Tic-Tac-Toe draw', l);
    l.paidGames.push(gameId);
    if (g > 0) l.perOpponent[opponent] = count + 1;
    save(l);
    return g;
  },

  remainingToday(): number {
    return Math.max(0, DAILY_GAME_XC_CAP - load().total);
  }
};
