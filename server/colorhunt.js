/* server/colorhunt.js — Mode réseau synchronisé de Color Hunt (namespace
   Socket.io /colorhunt). Le serveur tire la couleur de chaque manche et la
   diffuse à tout le salon en même temps ; chaque joueur photographie de son
   côté (caméra + notation ΔE inchangées, voir public/colorhunt/color.js) et
   renvoie son score de manche, qui s'additionne à celui de son équipe.
   Après la dernière manche, l'équipe au score cumulé le plus haut remporte
   le point de tournoi (reportGameResult). */
'use strict';

const crypto = require('crypto');

// Même palette que public/colorhunt/color.js — dupliquée ici pour que le
// serveur (CommonJS) puisse tirer une couleur sans dépendre du module ES
// client. Les deux doivent rester synchronisées si la palette évolue.
const COLOR_PALETTE = [
  { name: 'Blanc', hex: '#FFFFFF' }, { name: 'Noir', hex: '#000000' },
  { name: 'Gris Clair', hex: '#D9D9D9' }, { name: 'Gris Foncé', hex: '#555555' },
  { name: 'Rouge', hex: '#FF0000' }, { name: 'Rouge Bordeaux', hex: '#7B1E3A' },
  { name: 'Rouge Brique', hex: '#B5533C' }, { name: 'Rose', hex: '#FFC0CB' },
  { name: 'Rose Fuchsia', hex: '#FF4FA3' }, { name: 'Orange', hex: '#FFA500' },
  { name: 'Orange Brûlé', hex: '#CC5500' }, { name: 'Jaune', hex: '#FFFF00' },
  { name: 'Jaune Moutarde', hex: '#D4A017' }, { name: 'Beige', hex: '#F5F5DC' },
  { name: 'Crème', hex: '#FFFDD0' }, { name: 'Marron', hex: '#8B4513' },
  { name: 'Marron Chocolat', hex: '#5A3825' }, { name: 'Taupe', hex: '#8B7D6B' },
  { name: 'Bleu Ciel', hex: '#90D5FF' }, { name: 'Bleu Foncé', hex: '#111184' },
  { name: 'Bleu Marine', hex: '#001F54' }, { name: 'Bleu Turquoise', hex: '#40E0D0' },
  { name: 'Bleu Pétrole', hex: '#1F6F78' }, { name: 'Vert', hex: '#00A651' },
  { name: 'Vert Clair', hex: '#90EE90' }, { name: 'Vert Foncé', hex: '#1E5631' },
  { name: 'Vert Olive', hex: '#708238' }, { name: 'Vert Menthe', hex: '#98FF98' },
  { name: 'Vert Kaki', hex: '#8F9779' }, { name: 'Violet', hex: '#8000FF' },
  { name: 'Violet Lavande', hex: '#B57EDC' }, { name: 'Lilas', hex: '#C8A2C8' },
  { name: 'Mauve', hex: '#A060A0' }, { name: 'Cyan', hex: '#00FFFF' },
  { name: 'Aqua', hex: '#7FFFD4' }, { name: 'Turquoise Clair', hex: '#AFEEEE' },
  { name: 'Corail', hex: '#FF7F50' }, { name: 'Saumon', hex: '#FA8072' },
  { name: 'Pêche', hex: '#FFDAB9' }, { name: 'Or', hex: '#D4AF37' },
  { name: 'Argent', hex: '#C0C0C0' }, { name: 'Bronze', hex: '#CD7F32' },
  { name: 'Ivoire', hex: '#FFFFF0' }, { name: 'Bordeaux Sombre', hex: '#5E0B15' },
  { name: 'Prune', hex: '#701C3A' }, { name: 'Terracotta', hex: '#C96A4A' },
  { name: 'Sable', hex: '#CDB79E' }, { name: 'Ardoise', hex: '#708090' },
  { name: 'Indigo', hex: '#4B0082' }, { name: 'Anis', hex: '#DFFF00' },
];

function hexToRgb(hex) {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}
function randomTarget(excludeName) {
  let entry;
  do { entry = COLOR_PALETTE[Math.floor(Math.random() * COLOR_PALETTE.length)]; }
  while (COLOR_PALETTE.length > 1 && entry.name === excludeName);
  return { rgb: hexToRgb(entry.hex), name: entry.name };
}

const TOTAL_ROUNDS = 5;
const ROUND_ADVANCE_DELAY_MS = 3500; // temps pour voir le tableau avant la manche suivante
const ROUND_TIMEOUT_MS = 30000;      // au cas où un joueur ne renvoie jamais son score

function cleanName(s) {
  s = String(s || '').trim().slice(0, 20);
  return s || 'Joueur';
}

function attachColorhunt(io, { reportGameResult } = {}) {
  const nsp = io.of('/colorhunt');
  const rooms = new Map(); // code -> room

  function publicState(room) {
    return {
      code: room.code,
      hostPid: room.hostPid,
      state: room.state,
      round: room.round,
      totalRounds: TOTAL_ROUNDS,
      teamTotals: room.teamTotals,
      members: Array.from(room.members.entries()).map(([pid, m]) => ({
        pid, name: m.name, team: m.team, connected: m.connected, host: pid === room.hostPid,
      })),
    };
  }
  function broadcastState(room) {
    nsp.to(room.code).emit('state', publicState(room));
  }
  function getRoom(socket) {
    return socket.data.code ? rooms.get(socket.data.code) : null;
  }
  function clearRoundTimer(room) {
    if (room.roundTimer) { clearTimeout(room.roundTimer); room.roundTimer = null; }
  }

  function startRound(room) {
    clearRoundTimer(room);
    room.round += 1;
    room.target = randomTarget(room.target && room.target.name);
    room.roundReports = new Map();
    room.state = 'playing';
    nsp.to(room.code).emit('target', {
      round: room.round, totalRounds: TOTAL_ROUNDS, rgb: room.target.rgb, name: room.target.name,
    });
    broadcastState(room);
    room.roundTimer = setTimeout(() => resolveRound(room), ROUND_TIMEOUT_MS);
  }

  function resolveRound(room) {
    clearRoundTimer(room);
    const entries = [];
    for (const [pid, points] of room.roundReports) {
      const m = room.members.get(pid);
      if (!m) continue;
      if (m.team) room.teamTotals[m.team] += points;
      entries.push({ pid, name: m.name, team: m.team, points });
    }
    room.roundReports = new Map();
    nsp.to(room.code).emit('roundTally', { round: room.round, entries, teamTotals: room.teamTotals });

    if (room.round >= TOTAL_ROUNDS) {
      const { A, B } = room.teamTotals;
      const winner = A === B ? null : (A > B ? 'A' : 'B');
      room.state = 'ended';
      nsp.to(room.code).emit('gameOver', { teamTotals: room.teamTotals, winner });
      if (reportGameResult) reportGameResult(room.code, 'colorhunt', winner);
      broadcastState(room);
    } else {
      room.state = 'lobby'; // bref retour "entre les manches" avant le lancement auto
      broadcastState(room);
      room.roundTimer = setTimeout(() => startRound(room), ROUND_ADVANCE_DELAY_MS);
    }
  }

  function maybeResolveEarly(room) {
    if (room.state !== 'playing') return;
    const assigned = Array.from(room.members.entries()).filter(([, m]) => m.team && m.connected);
    if (assigned.length > 0 && assigned.every(([pid]) => room.roundReports.has(pid))) resolveRound(room);
  }

  nsp.on('connection', (socket) => {
    socket.on('partyEnter', ({ code, pid, name, team } = {}, cb) => {
      code = String(code || '').toUpperCase().trim();
      if (!code) return cb && cb({ ok: false, error: 'Code manquant' });
      let room = rooms.get(code);
      if (!room) {
        room = {
          code, hostPid: null, members: new Map(), state: 'lobby', round: 0, target: null,
          teamTotals: { A: 0, B: 0 }, roundReports: new Map(), roundTimer: null,
        };
        rooms.set(code, room);
      }
      let myPid = pid && room.members.has(pid) ? pid : null;
      if (myPid) {
        const m = room.members.get(myPid);
        m.connected = true;
        if (name) m.name = cleanName(name);
        if (team === 'A' || team === 'B') m.team = team;
      } else {
        myPid = crypto.randomUUID();
        room.members.set(myPid, {
          name: cleanName(name), team: (team === 'A' || team === 'B') ? team : null, connected: true,
        });
      }
      if (!room.hostPid) room.hostPid = myPid;
      socket.join(code);
      socket.data.code = code;
      socket.data.pid = myPid;
      cb && cb({ ok: true, code, pid: myPid });
      if (room.state === 'playing' && room.target) {
        socket.emit('target', { round: room.round, totalRounds: TOTAL_ROUNDS, rgb: room.target.rgb, name: room.target.name });
      }
      broadcastState(room);
    });

    socket.on('hostStart', () => {
      const room = getRoom(socket);
      if (!room || socket.data.pid !== room.hostPid || room.state !== 'lobby' || room.round > 0) return;
      const teams = Array.from(room.members.values()).map((m) => m.team);
      if (!teams.includes('A') || !teams.includes('B')) return;
      startRound(room);
    });

    socket.on('roundScore', ({ round, points } = {}) => {
      const room = getRoom(socket);
      if (!room || room.state !== 'playing' || round !== room.round) return;
      room.roundReports.set(socket.data.pid, Math.max(0, Number(points) || 0));
      maybeResolveEarly(room);
    });

    socket.on('disconnect', () => {
      const room = getRoom(socket);
      if (!room) return;
      const m = room.members.get(socket.data.pid);
      if (m) m.connected = false;
      if (room.hostPid === socket.data.pid) {
        const next = Array.from(room.members.entries()).find(([, mm]) => mm.connected);
        room.hostPid = next ? next[0] : null;
      }
      const anyConnected = Array.from(room.members.values()).some((mm) => mm.connected);
      if (!anyConnected) {
        clearRoundTimer(room);
        rooms.delete(room.code);
      } else {
        broadcastState(room);
      }
    });
  });
}

module.exports = { attachColorhunt };
