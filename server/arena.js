/* server/arena.js — Relais WebSocket générique pour les jeux "client-autoritaire"
   (racing, tanks, sumo), attaché au serveur HTTP partagé sur /ws (cohabite avec
   Socket.io et /tir-ws, voir server/tir.js pour le même principe de routage
   manuel sur l'event 'upgrade').

   Ces 3 jeux embarquent déjà un client multijoueur complet (protocole
   race-hello / race-welcome / race-roster / race-go / race-start / race-peer /
   game-score / race-tolobby) qui n'avait jusqu'ici aucun serveur en face. Ce
   module se contente de tenir les salons (membres, équipes, hôte) et de
   relayer les états entre pairs ; la physique reste simulée côté client.

   Quand tous les joueurs d'un salon ont envoyé leur `game-score` (ou après un
   délai de sécurité), le score est agrégé par équipe et remonté à la party
   via `reportGameResult`. */
'use strict';

const { WebSocketServer } = require('ws');

const ARENA_WS_PATH = '/ws';
const GAME_IDS = new Set(['racing', 'tanks', 'sumo']);
// Délai de sécurité avant de clore une manche même si tout le monde n'a pas
// renvoyé son score (joueur parti sans finir, onglet fermé…).
const RESOLVE_TIMEOUT_MS = 45000;

function cleanName(s) {
  s = String(s || '').replace(/[<>&"']/g, '').trim().slice(0, 20);
  return s || 'Joueur';
}

function attachArena(server, { reportGameResult } = {}) {
  const rooms = new Map(); // code -> room

  function send(ws, obj) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  }
  function broadcastAll(room, obj, exceptPid) {
    const data = JSON.stringify(obj);
    for (const [pid, m] of room.members) {
      if (pid !== exceptPid && m.ws && m.ws.readyState === 1) m.ws.send(data);
    }
  }
  function roster(room) {
    return Array.from(room.members.entries()).map(([pid, m]) => ({
      id: pid, slot: m.slot, name: m.name, isHost: pid === room.hostId, connected: m.connected,
    }));
  }
  function broadcastRoster(room) {
    broadcastAll(room, { type: 'race-roster', hostId: room.hostId, players: roster(room) });
  }
  function getRoom(conn) {
    return conn.code ? rooms.get(conn.code) : null;
  }
  function clearResolveTimer(room) {
    if (room.resolveTimer) { clearTimeout(room.resolveTimer); room.resolveTimer = null; }
  }
  function armResolveTimer(room) {
    clearResolveTimer(room);
    room.resolveTimer = setTimeout(() => {
      if (room.scores.size > 0) resolveRound(room);
    }, RESOLVE_TIMEOUT_MS);
  }

  function resolveRound(room) {
    clearResolveTimer(room);
    const sums = { A: 0, B: 0 };
    for (const [pid, score] of room.scores) {
      const m = room.members.get(pid);
      if (m && m.team) sums[m.team] += score;
    }
    room.scores = new Map();
    if (sums.A === 0 && sums.B === 0) return; // personne n'a rien reporté, rien à faire
    const winner = sums.A === sums.B ? null : (sums.A > sums.B ? 'A' : 'B');
    if (reportGameResult) reportGameResult(room.code, room.gameId, winner);
  }

  function maybeResolve(room) {
    if (room.phase !== 'playing') return;
    const assigned = Array.from(room.members.entries()).filter(([, m]) => m.team && m.connected);
    if (assigned.length > 0 && assigned.every(([pid]) => room.scores.has(pid))) resolveRound(room);
  }

  const handlers = {
    'race-hello'(conn, ws, m) {
      const code = String(m.code || '').toUpperCase().trim();
      const pid = String(m.pid || '');
      if (!code || !pid) return;
      let room = rooms.get(code);
      if (!room) {
        room = {
          code, gameId: GAME_IDS.has(m.game) ? m.game : null, hostId: null,
          members: new Map(), nextSlot: 0, phase: 'lobby', mapIndex: m.mapIndex | 0 || 0,
          round: 1, total: 1, mapsCount: 1, scores: new Map(), resolveTimer: null,
        };
        rooms.set(code, room);
      } else if (!room.gameId && GAME_IDS.has(m.game)) {
        room.gameId = m.game;
      }
      let mem = room.members.get(pid);
      if (mem) {
        mem.ws = ws; mem.connected = true;
        if (m.name) mem.name = cleanName(m.name);
        if (m.team === 'A' || m.team === 'B') mem.team = m.team;
      } else {
        mem = {
          ws, name: cleanName(m.name), team: (m.team === 'A' || m.team === 'B') ? m.team : null,
          slot: room.nextSlot++, connected: true,
        };
        room.members.set(pid, mem);
      }
      if (!room.hostId) room.hostId = pid;
      conn.pid = pid; conn.code = code;
      send(ws, {
        type: 'race-welcome', you: pid, hostId: room.hostId, mapIndex: room.mapIndex,
        players: roster(room), phase: room.phase === 'playing' ? 'racing' : 'lobby',
      });
      broadcastRoster(room);
    },

    'race-setmap'(conn, ws, m) {
      const room = getRoom(conn);
      if (!room || conn.pid !== room.hostId || room.phase !== 'lobby') return;
      room.mapIndex = m.mapIndex | 0;
      broadcastAll(room, { type: 'race-map', mapIndex: room.mapIndex });
    },

    'race-go'(conn, ws, m) {
      const room = getRoom(conn);
      if (!room || conn.pid !== room.hostId || room.phase !== 'lobby') return;
      if (Number.isInteger(m.mapIndex)) room.mapIndex = m.mapIndex | 0;
      room.mapsCount = Math.max(1, m.maps | 0 || 1);
      room.total = m.single ? 1 : room.mapsCount;
      room.round = 1;
      room.phase = 'playing';
      room.scores = new Map();
      broadcastAll(room, {
        type: 'race-start', mapIndex: room.mapIndex, round: room.round, total: room.total, players: roster(room),
      });
      armResolveTimer(room);
    },

    'race-next'(conn) {
      const room = getRoom(conn);
      if (!room || conn.pid !== room.hostId || room.phase !== 'playing' || room.round >= room.total) return;
      room.round++;
      if (room.mapsCount > 1) {
        room.mapIndex = (room.mapIndex + 1 + Math.floor(Math.random() * (room.mapsCount - 1))) % room.mapsCount;
      }
      broadcastAll(room, {
        type: 'race-start', mapIndex: room.mapIndex, round: room.round, total: room.total, players: roster(room),
      });
    },

    'race-state'(conn, ws, m) {
      const room = getRoom(conn);
      if (!room || room.phase !== 'playing' || !Array.isArray(m.s)) return;
      broadcastAll(room, { type: 'race-peer', id: conn.pid, s: m.s }, conn.pid);
    },

    'race-finish'(conn, ws, m) {
      const room = getRoom(conn);
      if (!room) return;
      broadcastAll(room, { type: 'race-finished', id: conn.pid, time: +m.time || 0 }, conn.pid);
    },

    'game-score'(conn, ws, m) {
      const room = getRoom(conn);
      if (!room) return;
      room.scores.set(conn.pid, Number(m.score) || 0);
      maybeResolve(room);
    },

    relay(conn, ws, m) {
      const room = getRoom(conn);
      if (!room || room.phase !== 'playing') return;
      broadcastAll(room, { type: 'relay', from: conn.pid, data: m.data }, conn.pid);
    },

    'race-tomenu'(conn) {
      const room = getRoom(conn);
      if (!room || conn.pid !== room.hostId) return;
      if (room.scores.size > 0) resolveRound(room);
      room.phase = 'lobby';
      broadcastAll(room, { type: 'race-tolobby', mapIndex: room.mapIndex, hostId: room.hostId });
    },
  };

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    let pathname;
    try { pathname = new URL(req.url, `http://${req.headers.host}`).pathname; }
    catch { return; }
    if (pathname !== ARENA_WS_PATH) return; // laisse Socket.io / /tir-ws gérer
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws) => {
    const conn = { pid: null, code: null };
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', (data) => {
      if (data.length > 2048) return;
      let m;
      try { m = JSON.parse(data); } catch { return; }
      const h = handlers[m.type];
      if (h) h(conn, ws, m);
    });
    ws.on('close', () => {
      const room = getRoom(conn);
      if (!room) return;
      const mem = room.members.get(conn.pid);
      if (mem) mem.connected = false;
      if (room.hostId === conn.pid) {
        const next = Array.from(room.members.entries()).find(([, m]) => m.connected);
        room.hostId = next ? next[0] : null;
      }
      const anyConnected = Array.from(room.members.values()).some((m) => m.connected);
      if (!anyConnected) {
        clearResolveTimer(room);
        rooms.delete(room.code);
      } else {
        broadcastRoster(room);
      }
    });
    ws.on('error', () => {});
  });

  setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000);
}

module.exports = { attachArena, ARENA_WS_PATH };
