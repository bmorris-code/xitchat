// XC Economy Service — the ONE ledger for XC.
//
// XC are game points with no cash value. They live only on this device, are
// not transferable for money, and cannot be bought or withdrawn. Earning is
// capped per source per day so the points cannot be farmed.

export const XC_DISCLAIMER = 'XC are game points with no cash value.';

// Most XC that each source can award per calendar day.
const DAILY_CAPS: Record<string, number> = {
  daily_bonus: 50,
  achievement: 500,
  buzz_post: 25,       // 5 posts
  interaction: 20,     // 20 likes
  comment: 0,
  mesh_connection: 45, // 3 new nodes
  channel_join: 15,
  profile_complete: 20,
  games: 50,
  marketplace_sale: 200,
};
const DEFAULT_DAILY_CAP = 50;

// Ledgers that existed before XC was unified. Their balances were never real
// (one defaulted to 1240) and are discarded, not merged.
const LEGACY_LEDGER_KEYS = ['mesh_wallet', 'mesh_transactions', 'joebanker_data'];

export interface XCTransaction {
  id: string;
  type: 'earn' | 'spend' | 'bonus' | 'achievement';
  amount: number;
  description: string;
  timestamp: number;
  source: string;
}

export interface XCAchievement {
  id: string;
  name: string;
  description: string;
  reward: number;
  completed: boolean;
  progress: number;
  maxProgress: number;
  icon: string;
}

export interface XCStreak {
  currentStreak: number;
  lastActiveDate: string;
  totalDays: number;
  nextBonus: number;
}

class XCEconomyService {
  private balance: number = 0;
  private transactions: XCTransaction[] = [];
  private achievements: XCAchievement[] = [];
  private streak: XCStreak = {
    currentStreak: 0,
    lastActiveDate: '',
    totalDays: 0,
    nextBonus: 10
  };
  private listeners: { [key: string]: ((data: any) => void)[] } = {};
  // ── FIX #3: cap transactions stored to prevent unbounded localStorage growth ──
  private readonly MAX_TRANSACTIONS = 200;
  private earnedToday: { day: string; bySource: Record<string, number> } = { day: '', bySource: {} };

  constructor() {
    this.removeLegacyLedgers();
    this.loadState();
    this.initializeAchievements();
    this.checkDailyStreak();
  }

  private removeLegacyLedgers() {
    try { LEGACY_LEDGER_KEYS.forEach(k => localStorage.removeItem(k)); } catch { /* storage unavailable */ }
  }

  /** How much more `source` may award today (0 = capped). */
  private remainingToday(source: string): number {
    const today = new Date().toDateString();
    if (this.earnedToday.day !== today) this.earnedToday = { day: today, bySource: {} };
    const cap = DAILY_CAPS[source] ?? DEFAULT_DAILY_CAP;
    return Math.max(0, cap - (this.earnedToday.bySource[source] || 0));
  }

  private loadState() {
    try {
      const saved = localStorage.getItem('xc_economy');
      if (saved) {
        const data = JSON.parse(saved);
        this.balance = data.balance || 0;
        this.transactions = data.transactions || [];
        this.streak = data.streak || this.streak;
        if (Array.isArray(data.achievements)) this.achievements = data.achievements;
        if (data.earnedToday?.day) this.earnedToday = data.earnedToday;
      }
    } catch (error) {
      console.error('Failed to load XC economy state:', error);
    }
  }

  private saveState() {
    // ── FIX #3: trim transaction history before saving ──
    if (this.transactions.length > this.MAX_TRANSACTIONS) {
      this.transactions = this.transactions
        .sort((a, b) => b.timestamp - a.timestamp)
        .slice(0, this.MAX_TRANSACTIONS);
    }

    const state = {
      balance: this.balance,
      transactions: this.transactions,
      streak: this.streak,
      achievements: this.achievements,
      earnedToday: this.earnedToday,
      timestamp: Date.now()
    };

    try {
      localStorage.setItem('xc_economy', JSON.stringify(state));
    } catch (error) {
      console.warn('Failed to save XC economy state:', error);
    }

    // Economy state is local-only — no Nostr sync (would flood relay rate limits)
  }

  private initializeAchievements() {
    // ── FIX #1: only initialise if not already loaded from saved state ──
    // Prevents resetting progress on every construction
    if (this.achievements.length > 0) return;

    this.achievements = [
      { id: 'first_post', name: 'First Steps', description: 'Post your first buzz message', reward: 25, completed: false, progress: 0, maxProgress: 1, icon: '📝' },
      { id: 'buzz_master', name: 'Buzz Master', description: 'Post 10 buzz messages', reward: 50, completed: false, progress: 0, maxProgress: 10, icon: '🎯' },
      { id: 'social_butterfly', name: 'Social Butterfly', description: 'Interact 100 times', reward: 100, completed: false, progress: 0, maxProgress: 100, icon: '🦋' },
      { id: 'mesh_pioneer', name: 'Mesh Pioneer', description: 'Connect to 10 mesh nodes', reward: 75, completed: false, progress: 0, maxProgress: 10, icon: '🌐' },
      { id: 'channel_hopper', name: 'Channel Hopper', description: 'Join 5 geohash channels', reward: 30, completed: false, progress: 0, maxProgress: 5, icon: '📍' },
      { id: 'profile_complete', name: 'Profile Complete', description: 'Complete your profile setup', reward: 20, completed: false, progress: 0, maxProgress: 4, icon: '👤' },
      { id: 'daily_warrior', name: 'Daily Warrior', description: 'Login for 7 consecutive days', reward: 100, completed: false, progress: 0, maxProgress: 7, icon: '🗓️' },
      { id: 'xc_collector', name: 'XC Collector', description: 'Earn 500 XC total', reward: 200, completed: false, progress: 0, maxProgress: 500, icon: '💰' }
    ];
  }

  private checkDailyStreak() {
    const today = new Date().toDateString();
    if (this.streak.lastActiveDate === today) return; // ── FIX #2: guard duplicate calls

    const yesterday = new Date(Date.now() - 86400000).toDateString();

    if (this.streak.lastActiveDate === yesterday) {
      this.streak.currentStreak++;
      this.streak.totalDays++;
      this.streak.nextBonus = Math.min(10 + this.streak.currentStreak * 5, 50);
    } else {
      this.streak.currentStreak = 1;
      this.streak.nextBonus = 10;
      if (this.streak.lastActiveDate !== '') {
        // Only increment totalDays if we've seen at least one prior login
        this.streak.totalDays++;
      }
    }

    this.streak.lastActiveDate = today;
    this.addXC(this.streak.nextBonus, 'Daily Login Bonus', 'daily_bonus');
    this.updateAchievement('daily_warrior', this.streak.currentStreak);
    this.saveState();
  }

  // ── PUBLIC API ──────────────────────────────────────────────────────────────

  getBalance(): number { return this.balance; }
  getTransactions(): XCTransaction[] { return [...this.transactions].sort((a, b) => b.timestamp - a.timestamp); }
  getAchievements(): XCAchievement[] { return this.achievements; }
  getStreak(): XCStreak { return { ...this.streak }; }

  addXC(amount: number, description: string, source: string): boolean {
    if (!Number.isFinite(amount) || amount <= 0) return false;
    amount = Math.min(Math.floor(amount), this.remainingToday(source));
    if (amount <= 0) return false; // daily cap reached for this source
    this.earnedToday.bySource[source] = (this.earnedToday.bySource[source] || 0) + amount;

    this.balance += amount;
    const transaction: XCTransaction = {
      id: `${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
      type: 'earn',
      amount,
      description,
      timestamp: Date.now(),
      source
    };

    this.transactions.push(transaction);
    this.updateAchievement('xc_collector', amount); // ── FIX #4: pass amount, not balance

    this.saveState();
    this.notifyListeners('balanceUpdated', this.balance);
    this.notifyListeners('transactionAdded', transaction);
    return true;
  }

  spendXC(amount: number, description: string, source: string): boolean {
    if (!Number.isFinite(amount) || amount <= 0 || this.balance < amount) return false;

    this.balance -= amount;
    const transaction: XCTransaction = {
      id: `${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
      type: 'spend',
      amount: -amount,
      description,
      timestamp: Date.now(),
      source
    };

    this.transactions.push(transaction);
    this.saveState();
    this.notifyListeners('balanceUpdated', this.balance);
    this.notifyListeners('transactionAdded', transaction);
    return true;
  }

  // ── EARNING METHODS ─────────────────────────────────────────────────────────

  awardDailyLogin(): void { this.checkDailyStreak(); }

  awardBuzzPost(): void {
    this.addXC(5, 'Posted buzz message', 'buzz_post');
    this.updateAchievement('first_post', 1);
    this.updateAchievement('buzz_master', 1);
  }

  awardInteraction(): void {
    this.addXC(1, 'Social interaction', 'interaction');
    this.updateAchievement('social_butterfly', 1);
  }

  awardMeshConnection(): void {
    this.addXC(15, 'Connected to mesh node', 'mesh_connection');
    this.updateAchievement('mesh_pioneer', 1);
  }

  awardChannelJoin(): void {
    this.addXC(3, 'Joined geohash channel', 'channel_join');
    this.updateAchievement('channel_hopper', 1);
  }

  awardProfileComplete(): void {
    this.addXC(20, 'Completed profile setup', 'profile_complete');
    this.updateAchievement('profile_complete', 1);
  }

  awardAchievement(achievementId: string): void {
    const achievement = this.achievements.find(a => a.id === achievementId);
    if (achievement && !achievement.completed) {
      achievement.completed = true;
      this.addXC(achievement.reward, `Achievement: ${achievement.name}`, 'achievement');
      this.saveState();
      this.notifyListeners('achievementCompleted', achievement);
    }
  }

  private updateAchievement(achievementId: string, increment: number): void {
    const achievement = this.achievements.find(a => a.id === achievementId);
    if (!achievement || achievement.completed) return;

    achievement.progress = Math.min(achievement.progress + increment, achievement.maxProgress);
    if (achievement.progress >= achievement.maxProgress) {
      this.awardAchievement(achievementId);
    }

    this.saveState();
    this.notifyListeners('achievementUpdated', achievement);
  }

  subscribe(event: string, callback: (data: any) => void): () => void {
    if (!this.listeners[event]) this.listeners[event] = [];
    this.listeners[event].push(callback);
    return () => { this.listeners[event] = this.listeners[event].filter(cb => cb !== callback); };
  }

  private notifyListeners(event: string, data: any) {
    (this.listeners[event] || []).forEach(cb => cb(data));
  }

  destroy() {
    this.listeners = {};
  }

  getStats() {
    return {
      balance: this.balance,
      totalEarned: this.transactions.filter(t => t.type === 'earn').reduce((sum, t) => sum + t.amount, 0),
      totalSpent: Math.abs(this.transactions.filter(t => t.type === 'spend').reduce((sum, t) => sum + t.amount, 0)),
      transactionCount: this.transactions.length,
      achievementsCompleted: this.achievements.filter(a => a.completed).length,
      currentStreak: this.streak.currentStreak
    };
  }
}

export const xcEconomy = new XCEconomyService();
