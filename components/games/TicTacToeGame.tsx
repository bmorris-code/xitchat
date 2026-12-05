import React, { useEffect, useMemo, useState } from 'react';
import { gameSession, type GameContact } from '../../services/games/gameSession';
import { aiMove, emptyBoard, isTerminal, markToMove, winnerOf, type Board, type GameState } from '../../services/games/tictactoeLogic';
import { gameRewards } from '../../services/games/gameRewards';

interface TicTacToeGameProps {
  /** Kept for compatibility; rewards now go through gameRewards (rate-limited). */
  onWinXC?: (amount: number) => void;
  onBack?: () => void;
}

type Mode = 'menu' | 'solo' | 'online';

const STATUS_TEXT: Record<string, string> = {
  invited: 'Invite sent: waiting for them to accept',
  incoming: 'They invited you',
  won: 'You won',
  lost: 'You lost',
  draw: 'Draw',
  declined: 'Invite declined',
  resigned: 'You resigned',
  opponent_resigned: 'Opponent resigned',
  expired: 'Game expired'
};

const BoardGrid: React.FC<{
  board: Board;
  winLine?: number[];
  canPlay: (i: number) => boolean;
  onPlay: (i: number) => void;
}> = ({ board, winLine, canPlay, onPlay }) => (
  <div className="grid grid-cols-3 gap-2 max-w-xs mx-auto w-full">
    {board.map((cell, i) => (
      <button
        key={i}
        onClick={() => canPlay(i) && onPlay(i)}
        disabled={!canPlay(i)}
        aria-label={`cell ${i + 1}${cell ? `: ${cell}` : ''}`}
        className={`aspect-square border-2 border-green-500/50 flex items-center justify-center font-bold
          min-h-[80px] min-w-[80px] text-3xl md:text-2xl transition-all active:scale-95
          ${canPlay(i) ? 'hover:bg-green-500/20 cursor-pointer' : 'cursor-default'}
          ${cell === 'X' ? 'text-blue-400 bg-blue-500/20' : ''}
          ${cell === 'O' ? 'text-red-400 bg-red-500/20' : ''}
          ${winLine?.includes(i) ? 'animate-pulse border-yellow-400' : ''}`}
      >
        {cell}
      </button>
    ))}
  </div>
);

const TicTacToeGame: React.FC<TicTacToeGameProps> = ({ onBack }) => {
  const [mode, setMode] = useState<Mode>('menu');
  const [games, setGames] = useState<GameState[]>([]);
  const [activeGameId, setActiveGameId] = useState<string | null>(null);
  const [contacts, setContacts] = useState<GameContact[]>([]);
  const [notice, setNotice] = useState<string | null>(null);

  // Solo vs computer (local only)
  const [soloBoard, setSoloBoard] = useState<Board>(emptyBoard());
  const [soloResult, setSoloResult] = useState<string | null>(null);

  useEffect(() => {
    gameSession.start();
    setContacts(gameSession.contacts());
    return gameSession.subscribe(setGames);
  }, []);

  const active = useMemo(() => games.find(g => g.gameId === activeGameId) || null, [games, activeGameId]);
  const incoming = games.filter(g => g.status === 'incoming');
  const ongoing = games.filter(g => g.status === 'active' || g.status === 'invited');
  const finished = games.filter(g => isTerminal(g.status)).slice(0, 5);

  // ── Solo ───────────────────────────────────────────────────────────────
  const playSolo = (i: number) => {
    if (soloResult || soloBoard[i]) return;
    const b = soloBoard.slice();
    b[i] = 'X';
    let w = winnerOf(b);
    if (!w && b.every(Boolean)) { setSoloBoard(b); setSoloResult('Draw'); return; }
    if (w) {
      setSoloBoard(b);
      const xc = gameRewards.soloWin();
      setSoloResult(xc > 0 ? `You won! +${xc} XC` : 'You won! (daily XC limit reached)');
      return;
    }
    const ai = aiMove(b, 'O');
    if (ai >= 0) b[ai] = 'O';
    w = winnerOf(b);
    setSoloBoard(b);
    if (w) setSoloResult('Computer won');
    else if (b.every(Boolean)) setSoloResult('Draw');
  };

  // ── Online ─────────────────────────────────────────────────────────────
  const invite = async (pk: string) => {
    const g = await gameSession.invite(pk);
    if (!g) { setNotice('Could not invite: you can only play contacts or accepted message requests.'); return; }
    setActiveGameId(g.gameId);
    setNotice(null);
  };

  const play = async (i: number) => {
    if (!active) return;
    const err = await gameSession.move(active.gameId, i);
    if (err) setNotice(err === 'not_your_turn' ? 'Not your turn yet.' : `Move not allowed (${err}).`);
    else setNotice(null);
  };

  const header = (title: string, sub: string, back: () => void) => (
    <div className="flex justify-between items-center mb-4 border-b border-green-500/30 pb-4">
      <div className="flex items-center gap-4">
        <button onClick={back} className="terminal-btn text-xs px-2 py-1 h-8 min-h-0 uppercase">back</button>
        <div>
          <h2 className="text-xl font-bold">{title}</h2>
          <p className="text-xs opacity-60">{sub}</p>
        </div>
      </div>
    </div>
  );

  if (mode === 'solo') {
    return (
      <div className="flex-1 flex flex-col bg-black text-green-400 font-mono p-4">
        {header('TIC-TAC-TOE', 'You (X) vs computer (O), on this device', () => setMode('menu'))}
        <div className="text-center text-lg font-bold mb-4">{soloResult || 'Your turn'}</div>
        <div className="flex-1 flex items-center justify-center">
          <BoardGrid board={soloBoard} winLine={winnerOf(soloBoard)?.line} canPlay={i => !soloResult && !soloBoard[i]} onPlay={playSolo} />
        </div>
        <div className="mt-4 text-center">
          <button onClick={() => { setSoloBoard(emptyBoard()); setSoloResult(null); }} className="terminal-btn active px-6 py-3 text-sm font-bold uppercase">
            new game
          </button>
        </div>
      </div>
    );
  }

  if (mode === 'online' && active) {
    const opponentName = gameSession.nameOf(active.opponent);
    const myTurn = active.status === 'active' && markToMove(active.moveNo) === active.myMark;
    const statusLine = active.status === 'active'
      ? (myTurn ? `Your turn (you are ${active.myMark})` : `Waiting for ${opponentName}…`)
      : STATUS_TEXT[active.status] || active.status;
    return (
      <div className="flex-1 flex flex-col bg-black text-green-400 font-mono p-4">
        {header('TIC-TAC-TOE', `vs ${opponentName} · private, end-to-end encrypted`, () => setActiveGameId(null))}
        <div className="text-center text-lg font-bold mb-2">{statusLine}</div>
        {notice && <div className="text-center text-xs text-amber-400 mb-2">{notice}</div>}
        {active.status === 'incoming' && (
          <div className="flex justify-center gap-2 mb-4">
            <button onClick={() => gameSession.accept(active.gameId)} className="terminal-btn active px-4 py-2 text-xs uppercase font-bold">accept</button>
            <button onClick={() => gameSession.decline(active.gameId)} className="terminal-btn px-4 py-2 text-xs uppercase font-bold text-red-400">decline</button>
          </div>
        )}
        <div className="flex-1 flex items-center justify-center">
          <BoardGrid board={active.board} winLine={active.winLine} canPlay={i => myTurn && !active.board[i]} onPlay={play} />
        </div>
        <div className="mt-4 flex justify-center gap-2">
          {active.status === 'active' && (
            <button onClick={() => { if (confirm('Resign this game?')) gameSession.resign(active.gameId); }} className="terminal-btn px-4 py-2 text-xs uppercase font-bold text-red-400">
              resign
            </button>
          )}
          {isTerminal(active.status) && active.status !== 'expired' && (
            <button
              onClick={async () => { const g = await gameSession.rematch(active.gameId); if (g) setActiveGameId(g.gameId); }}
              className="terminal-btn active px-4 py-2 text-xs uppercase font-bold"
            >
              rematch
            </button>
          )}
        </div>
      </div>
    );
  }

  if (mode === 'online') {
    const row = (g: GameState) => (
      <button key={g.gameId} onClick={() => setActiveGameId(g.gameId)}
        className="w-full text-left border border-green-500/30 p-3 hover:bg-green-500/10 flex justify-between gap-2">
        <span className="truncate">{gameSession.nameOf(g.opponent)}</span>
        <span className="text-xs opacity-60 shrink-0">
          {g.status === 'active' ? (markToMove(g.moveNo) === g.myMark ? 'your turn' : 'their turn') : (STATUS_TEXT[g.status] || g.status)}
        </span>
      </button>
    );
    return (
      <div className="flex-1 flex flex-col bg-black text-green-400 font-mono p-4 overflow-y-auto">
        {header('TIC-TAC-TOE', 'Play a contact · moves are private messages', () => setMode('menu'))}
        {notice && <div className="text-xs text-amber-400 mb-3">{notice}</div>}
        {incoming.length > 0 && (
          <section className="mb-4 space-y-2">
            <h3 className="text-xs font-bold uppercase tracking-widest text-amber-400">invites ({incoming.length})</h3>
            {incoming.map(row)}
          </section>
        )}
        {ongoing.length > 0 && (
          <section className="mb-4 space-y-2">
            <h3 className="text-xs font-bold uppercase tracking-widest">games</h3>
            {ongoing.map(row)}
          </section>
        )}
        <section className="mb-4 space-y-2">
          <h3 className="text-xs font-bold uppercase tracking-widest">invite a contact</h3>
          {contacts.length === 0 ? (
            <p className="text-xs opacity-60">
              No contacts yet. Add someone with an invite link, or accept their message request, then invite them here.
            </p>
          ) : contacts.map(c => (
            <div key={c.pubkey} className="flex items-center justify-between border border-green-500/20 p-3 gap-2">
              <span className="truncate">{c.name}</span>
              <button onClick={() => invite(c.pubkey)} className="terminal-btn px-3 py-1 text-xs uppercase font-bold shrink-0">invite</button>
            </div>
          ))}
        </section>
        {finished.length > 0 && (
          <section className="space-y-2 opacity-70">
            <h3 className="text-xs font-bold uppercase tracking-widest">recent</h3>
            {finished.map(row)}
          </section>
        )}
      </div>
    );
  }

  // Menu
  return (
    <div className="flex-1 flex flex-col bg-black text-green-400 font-mono p-4">
      {header('TIC-TAC-TOE', 'Classic strategy', () => onBack?.())}
      <div className="flex-1 flex flex-col items-center justify-center gap-3 max-w-xs mx-auto w-full">
        <button onClick={() => setMode('solo')} className="terminal-btn active w-full py-3 text-sm font-bold uppercase">vs computer</button>
        <button onClick={() => setMode('online')} className="terminal-btn w-full py-3 text-sm font-bold uppercase">
          play a contact{incoming.length > 0 ? ` (${incoming.length} invite${incoming.length > 1 ? 's' : ''})` : ''}
        </button>
        <p className="text-[10px] opacity-50 text-center mt-2">
          Contact games work over the internet and the local mesh. Wins earn a little XC, up to {gameRewards.remainingToday()} more today.
        </p>
      </div>
    </div>
  );
};

export default TicTacToeGame;
