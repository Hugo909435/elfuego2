/*
 * server/party.js — Salon global ("party") transversal à tous les jeux.
 * Gère la création/jonction d'un salon, le choix d'équipe (effectif libre),
 * le mode (tournoi aléatoire / choix libre) et le score A/B. Les modules de
 * jeu (foot, tir, arena, colorhunt) appellent `reportGameResult` à la fin
 * d'une manche pour faire avancer le score et déclencher la suite.
 */
'use strict';

const crypto = require('crypto');

const GAMES = [
  { id: 'foot', label: 'elfutbolistico', path: '/foot/' },
  { id: 'tir', label: 'Bloc Ops', path: '/tir/' },
  { id: 'colorhunt', label: 'Color Hunt', path: '/colorhunt/' },
  { id: 'racing', label: 'El Muerto Racing', path: '/racing/' },
  { id: 'tanks', label: 'El Muerto Tanks', path: '/tanks/' },
  { id: 'sumo', label: 'El Muerto Sumo', path: '/sumo/' },
];

const WIN_SCORE = 5;
// Délai avant suppression d'une party dont plus personne n'est connecté
// (permet de survivre à un rechargement de page ou une coupure brève).
const CLEANUP_MS = 60000;

class Party {
  constructor(code, hostPid) {
    this.code = code;
    this.hostPid = hostPid;
    this.members = new Map(); // pid -> { name, team, connected }
    this.mode = null;         // 'tournament' | 'freepick'
    this.score = { A: 0, B: 0 };
    this.state = 'lobby';     // 'lobby' | 'inGame'
    this.currentGame = null;
    this.lastGame = null;
    this.cleanupTimer = null;
  }

  publicState() {
    return {
      code: this.code,
      hostPid: this.hostPid,
      mode: this.mode,
      score: this.score,
      state: this.state,
      currentGame: this.currentGame,
      games: GAMES,
      winScore: WIN_SCORE,
      members: Array.from(this.members.entries()).map(([pid, m]) => ({
        pid, name: m.name, team: m.team, connected: m.connected, host: pid === this.hostPid,
      })),
    };
  }
}

function attachParty(io) {
  const nsp = io.of('/party');
  /** @type {Map<string, Party>} */
  const parties = new Map();

  function genCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code;
    do {
      code = Array.from({ length: 5 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
    } while (parties.has(code));
    return code;
  }

  function broadcast(party) {
    nsp.to(party.code).emit('partyState', party.publicState());
  }

  function getParty(socket) {
    const code = socket.data.code;
    return code ? parties.get(code) : null;
  }

  function scheduleCleanup(party) {
    if (party.cleanupTimer) clearTimeout(party.cleanupTimer);
    party.cleanupTimer = setTimeout(() => {
      const anyoneConnected = Array.from(party.members.values()).some((m) => m.connected);
      if (!anyoneConnected) parties.delete(party.code);
    }, CLEANUP_MS);
  }

  function pickRandomGame(excludeId) {
    const pool = excludeId && GAMES.length > 1 ? GAMES.filter((g) => g.id !== excludeId) : GAMES;
    return pool[Math.floor(Math.random() * pool.length)].id;
  }

  function launchGame(party, gameId) {
    party.state = 'inGame';
    party.currentGame = gameId;
    party.lastGame = gameId;
    const g = GAMES.find((x) => x.id === gameId);
    nsp.to(party.code).emit('launchGame', { gameId, path: g.path });
    broadcast(party);
  }

  // Appelée par les modules de jeu (foot/tir/arena/colorhunt) quand une
  // manche se termine. `winnerTeam` vaut 'A', 'B', ou null (égalité/annulée).
  function reportGameResult(code, gameId, winnerTeam) {
    const party = parties.get(code);
    if (!party) return;
    if (winnerTeam === 'A' || winnerTeam === 'B') party.score[winnerTeam]++;
    party.state = 'lobby';
    party.currentGame = null;
    const finished = party.mode === 'tournament' && (party.score.A >= WIN_SCORE || party.score.B >= WIN_SCORE);
    if (finished) party.mode = null; // il faut re-choisir un mode pour rejouer
    nsp.to(party.code).emit('roundResult', { gameId, winnerTeam, score: party.score, finished });
    broadcast(party);
  }

  nsp.on('connection', (socket) => {
    socket.on('createParty', ({ name } = {}, cb) => {
      const code = genCode();
      const pid = crypto.randomUUID();
      const party = new Party(code, pid);
      party.members.set(pid, { name: (name || 'Joueur').slice(0, 20), team: null, connected: true });
      parties.set(code, party);
      socket.join(code);
      socket.data.code = code;
      socket.data.pid = pid;
      cb && cb({ ok: true, code, pid });
      broadcast(party);
    });

    socket.on('joinParty', ({ code, pid, name } = {}, cb) => {
      code = (code || '').toUpperCase().trim();
      const party = parties.get(code);
      if (!party) return cb && cb({ ok: false, error: 'Salon introuvable' });
      let myPid = pid && party.members.has(pid) ? pid : null;
      if (myPid) {
        const m = party.members.get(myPid);
        m.connected = true;
        if (name) m.name = name.slice(0, 20);
      } else {
        myPid = crypto.randomUUID();
        party.members.set(myPid, { name: (name || 'Joueur').slice(0, 20), team: null, connected: true });
      }
      socket.join(code);
      socket.data.code = code;
      socket.data.pid = myPid;
      if (party.cleanupTimer) { clearTimeout(party.cleanupTimer); party.cleanupTimer = null; }
      cb && cb({ ok: true, code, pid: myPid });
      broadcast(party);
    });

    socket.on('chooseTeam', ({ team } = {}) => {
      const party = getParty(socket);
      if (!party || (team !== 'A' && team !== 'B')) return;
      const m = party.members.get(socket.data.pid);
      if (m) { m.team = team; broadcast(party); }
    });

    socket.on('setMode', ({ mode } = {}) => {
      const party = getParty(socket);
      if (!party || socket.data.pid !== party.hostPid) return;
      if (mode !== 'tournament' && mode !== 'freepick') return;
      party.mode = mode;
      party.score = { A: 0, B: 0 };
      broadcast(party);
    });

    socket.on('startRound', ({ gameId } = {}) => {
      const party = getParty(socket);
      if (!party || socket.data.pid !== party.hostPid || !party.mode || party.state !== 'lobby') return;
      const teams = Array.from(party.members.values()).map((m) => m.team);
      if (!teams.includes('A') || !teams.includes('B')) return;
      if (party.mode === 'freepick') {
        if (!gameId || !GAMES.some((g) => g.id === gameId)) return;
        launchGame(party, gameId);
      } else {
        launchGame(party, pickRandomGame(party.lastGame));
      }
    });

    socket.on('leaveParty', () => {
      const party = getParty(socket);
      if (!party) return;
      party.members.delete(socket.data.pid);
      socket.leave(party.code);
      socket.data.code = null;
      if (socket.data.pid === party.hostPid) {
        party.hostPid = party.members.keys().next().value || null;
      }
      if (party.members.size === 0) parties.delete(party.code);
      else broadcast(party);
    });

    socket.on('disconnect', () => {
      const party = getParty(socket);
      if (!party) return;
      const m = party.members.get(socket.data.pid);
      if (m) m.connected = false;
      if (party.hostPid === socket.data.pid) {
        const nextConnected = Array.from(party.members.entries()).find(([, mm]) => mm.connected);
        if (nextConnected) party.hostPid = nextConnected[0];
      }
      broadcast(party);
      scheduleCleanup(party);
    });
  });

  return { reportGameResult, GAMES };
}

module.exports = { attachParty, GAMES };
