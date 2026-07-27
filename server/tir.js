/* server/tir.js — Bloc Ops multijoueur : WebSocket (ws) attaché au serveur HTTP
   partagé du projet fusionné, sur le chemin dédié /tir-ws (pour cohabiter avec
   Socket.io, utilisé par le jeu de foot, sur le même serveur).
   Salons privés à code 4 lettres. Le serveur fait autorité sur les dégâts :
   il valide chaque tir (cadence, dégâts, équipe, portée, protection), tient
   les PV / kills / scores et annonce les éliminations et la victoire.
   Les positions restent simulées par les clients (relais d'états à ~15 Hz). */
'use strict';
const { WebSocketServer } = require('ws');

const TIR_WS_PATH = '/tir-ws';

/* ---------- Règles (mêmes valeurs que js/game.js — source de vérité serveur) ---------- */
const RULES = {
  maxHP: 200, scoreToWin: 20, respawnDelay: 3, protectionTime: 2,
  regenDelay: 5, regenRate: 60,
  nadeDmg: 170, nadeRadius: 6.5,
  maxPlayers: 8, hitMaxDist: 130, // la map fait ~60 m de long, marge large
};
/* Mêmes valeurs que js/game.js. Fusil à pompe : dégâts par plomb, pleins
   jusqu'à rangeFull m puis décroissance vers dmgMin à rangeMax (0 au-delà). */
const WEAPONS = {
  ar: { dmg: 20, interval: 0.1 },
  smg: { dmg: 14, interval: 0.068 },
  shotgun: { dmg: 26, interval: 0.8, pellets: 8, headMul: 1.5, rangeFull: 9, rangeMax: 24, dmgMin: 0.25 },
  dmr: { dmg: 55, interval: 0.33 },
  lmg: { dmg: 24, interval: 0.12 },
  sniper: { dmg: 100, interval: 1.4 },
  deagle: { dmg: 70, interval: 0.42 },
};
function falloff(w, d) {
  if (!w.rangeFull || d <= w.rangeFull) return w.rangeFull && d >= w.rangeMax ? 0 : 1;
  if (d >= w.rangeMax) return 0;
  return 1 - (d - w.rangeFull) / (w.rangeMax - w.rangeFull) * (1 - w.dmgMin);
}

function attachTir(server, { reportGameResult } = {}) {
  // Équipes de la party ('A'/'B') <-> équipes internes à Bloc Ops ('blue'/'red').
  const teamNameFor = (t) => (t === 'B' ? 'red' : 'blue');
  const partyTeamFor = (name) => (name === 'red' ? 'B' : 'A');
  /* ---------- Salons ---------- */
  const now = () => Date.now() / 1000;
  const rooms = new Map(); // code → room
  let nextId = 1;

  function makeCode() { // 4 lettres sans ambiguïté (pas de I/O)
    const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    let c;
    do { c = Array.from({ length: 4 }, () => A[Math.random() * A.length | 0]).join(''); }
    while (rooms.has(c));
    return c;
  }
  function cleanName(s) {
    s = String(s || '').replace(/[<>&"' -]/g, '').trim().slice(0, 14);
    return s || 'Joueur';
  }
  function send(p, obj) {
    if (p.ws.readyState === 1) p.ws.send(JSON.stringify(obj));
  }
  function broadcast(room, obj, exceptId) {
    const s = JSON.stringify(obj);
    for (const p of room.players.values()) {
      if (p.id !== exceptId && p.ws.readyState === 1) p.ws.send(s);
    }
  }
  function lobbyList(room) {
    return [...room.players.values()].map(p =>
      ({ id: p.id, name: p.name, team: p.team, host: p.id === room.hostId }));
  }
  function sendLobby(room) {
    broadcast(room, { t: 'plist', players: lobbyList(room) });
  }
  function pickTeam(room) { // équilibre : rejoint l'équipe la moins nombreuse
    let blue = 0, red = 0;
    for (const p of room.players.values()) p.team === 'blue' ? blue++ : red++;
    return blue <= red ? 'blue' : 'red';
  }
  function makePlayer(ws, name, weapon) {
    return {
      id: String(nextId++), ws, room: null,
      name: cleanName(name), weapon: WEAPONS[weapon] ? weapon : 'ar', team: 'blue',
      hp: RULES.maxHP, hpT: 0, dead: false, diedAt: 0, protectedUntil: 0, lastDamage: -99,
      allowance: 2, lastHitT: 0, boom: null,
      kills: 0, deaths: 0, pos: [0, 0, 0],
    };
  }
  // Régénération paresseuse (recalculée au moment où les PV sont consultés),
  // identique au client : 60 PV/s après 5 s sans dégâts.
  function regenNow(p) {
    const t = now();
    if (!p.dead && p.hp < RULES.maxHP && t - p.lastDamage >= RULES.regenDelay) {
      const start = Math.max(p.lastDamage + RULES.regenDelay, p.hpT);
      if (t > start) p.hp = Math.min(RULES.maxHP, p.hp + (t - start) * RULES.regenRate);
    }
    p.hpT = t;
  }
  function dist(a, b) {
    return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  }

  /* ---------- Dégâts / éliminations (autorité serveur) ---------- */
  function applyDamage(room, target, dmg, attacker, head) {
    if (room.state !== 'play' || target.dead || now() < target.protectedUntil) return;
    regenNow(target);
    target.hp -= dmg;
    target.lastDamage = now();
    if (target.hp <= 0) {
      doKill(room, target, attacker, head);
    } else {
      send(target, { t: 'hp', hp: Math.ceil(target.hp), from: attacker.id });
    }
  }
  function doKill(room, victim, killer, head) {
    victim.dead = true;
    victim.diedAt = now();
    victim.hp = 0;
    victim.deaths++;
    // le point d'un suicide (sa propre grenade) va à l'équipe adverse
    const team = killer.team === victim.team
      ? (victim.team === 'blue' ? 'red' : 'blue') : killer.team;
    if (killer !== victim) killer.kills++;
    room.scores[team]++;
    broadcast(room, {
      t: 'kill', killer: killer.id, victim: victim.id, head: !!head, scores: room.scores,
      kd: { [killer.id]: [killer.kills, killer.deaths], [victim.id]: [victim.kills, victim.deaths] },
    });
    if (room.scores[team] >= RULES.scoreToWin) {
      room.state = 'lobby'; // la partie est finie, le salon redevient un lobby
      broadcast(room, { t: 'win', team, scores: room.scores });
      if (room.partyCode && reportGameResult) reportGameResult(room.partyCode, 'tir', partyTeamFor(team));
      room.scores = { blue: 0, red: 0 };
      for (const p of room.players.values()) {
        p.hp = RULES.maxHP; p.dead = false; p.kills = p.deaths = 0; p.protectedUntil = 0;
      }
      sendLobby(room);
    }
  }

  /* ---------- Messages ---------- */
  const handlers = {
    create(p, m) {
      if (p.room) return;
      p.name = cleanName(m.name);
      p.weapon = WEAPONS[m.weapon] ? m.weapon : 'ar';
      const room = {
        code: makeCode(), hostId: p.id, state: 'lobby',
        players: new Map([[p.id, p]]), scores: { blue: 0, red: 0 }, partyCode: null,
      };
      rooms.set(room.code, room);
      p.room = room;
      p.team = 'blue';
      send(p, { t: 'room', code: room.code, id: p.id, players: lobbyList(room) });
      console.log(`[${room.code}] créé par ${p.name}`);
    },
    // Arrivée depuis la party (hub multijoueur) : rejoint (ou crée) le salon
    // portant exactement le code de la party, avec l'équipe déjà choisie.
    // Idempotent si le joueur a déjà un salon.
    partyEnter(p, m) {
      if (p.room) return send(p, { t: 'room', code: p.room.code, id: p.id, players: lobbyList(p.room) });
      const code = String(m.code || '').toUpperCase().trim();
      if (!code) return send(p, { t: 'err', msg: 'Code manquant.' });
      p.name = cleanName(m.name);
      p.weapon = WEAPONS[m.weapon] ? m.weapon : 'ar';
      let room = rooms.get(code);
      if (!room) {
        room = {
          code, hostId: p.id, state: 'lobby',
          players: new Map([[p.id, p]]), scores: { blue: 0, red: 0 }, partyCode: code,
        };
        rooms.set(code, room);
        p.room = room;
        p.team = teamNameFor(m.team);
        send(p, { t: 'room', code: room.code, id: p.id, players: lobbyList(room) });
        console.log(`[${room.code}] créé par ${p.name} (party)`);
        return;
      }
      if (room.state !== 'lobby') return send(p, { t: 'err', msg: 'Partie déjà en cours dans ce salon.' });
      if (room.players.size >= RULES.maxPlayers) return send(p, { t: 'err', msg: 'Salon complet (8 joueurs max).' });
      const names = new Set([...room.players.values()].map(x => x.name));
      let n = p.name, i = 2;
      while (names.has(n)) n = p.name + i++;
      p.name = n;
      p.room = room;
      p.team = (m.team === 'A' || m.team === 'B') ? teamNameFor(m.team) : pickTeam(room);
      room.players.set(p.id, p);
      send(p, { t: 'room', code: room.code, id: p.id, players: lobbyList(room) });
      sendLobby(room);
      console.log(`[${room.code}] ${p.name} a rejoint (party, ${room.players.size} joueurs)`);
    },
    join(p, m) {
      if (p.room) return;
      const room = rooms.get(String(m.code || '').toUpperCase().trim());
      if (!room) return send(p, { t: 'err', msg: 'Code introuvable. Vérifie les 4 lettres.' });
      if (room.state !== 'lobby') return send(p, { t: 'err', msg: 'Partie déjà en cours dans ce salon.' });
      if (room.players.size >= RULES.maxPlayers) return send(p, { t: 'err', msg: 'Salon complet (8 joueurs max).' });
      p.name = cleanName(m.name);
      p.weapon = WEAPONS[m.weapon] ? m.weapon : 'ar';
      // pseudos identiques : on suffixe pour distinguer les lignes du kill feed
      const names = new Set([...room.players.values()].map(x => x.name));
      let n = p.name, i = 2;
      while (names.has(n)) n = p.name + i++;
      p.name = n;
      p.room = room;
      p.team = pickTeam(room);
      room.players.set(p.id, p);
      send(p, { t: 'room', code: room.code, id: p.id, players: lobbyList(room) });
      sendLobby(room);
      console.log(`[${room.code}] ${p.name} a rejoint (${room.players.size} joueurs)`);
    },
    start(p) {
      const room = p.room;
      if (!room || room.hostId !== p.id || room.state !== 'lobby') return;
      if (room.players.size < 2) return send(p, { t: 'err', msg: 'Il faut au moins 2 joueurs pour lancer.' });
      room.state = 'play';
      room.scores = { blue: 0, red: 0 };
      const t = now();
      for (const q of room.players.values()) {
        q.hp = RULES.maxHP; q.hpT = t; q.dead = false; q.kills = q.deaths = 0;
        q.protectedUntil = t + RULES.protectionTime; q.lastDamage = -99; q.allowance = 2;
      }
      broadcast(room, {
        t: 'start',
        players: [...room.players.values()].map(q =>
          ({ id: q.id, name: q.name, team: q.team, weapon: q.weapon })),
      });
      console.log(`[${room.code}] partie lancée (${room.players.size} joueurs)`);
    },
    // état de mouvement (~15 Hz) : position/yaw/pitch/posture/arme — relayé aux autres
    st(p, m) {
      const room = p.room;
      if (!room || room.state !== 'play' || !Array.isArray(m.p)) return;
      p.pos = [+m.p[0] || 0, +m.p[1] || 0, +m.p[2] || 0];
      if (WEAPONS[m.w]) p.weapon = m.w;
      broadcast(room, { t: 'st', id: p.id, p: p.pos, y: +m.y || 0, a: +m.a || 0, c: m.c ? 1 : 0, s: +m.s || 0, w: p.weapon, r: m.r ? 1 : 0 }, p.id);
    },
    // trace d'un tir (visuel/son chez les autres) — aucun dégât ici
    shoot(p, m) {
      const room = p.room;
      if (!room || room.state !== 'play' || p.dead) return;
      if (Array.isArray(m.f) && Array.isArray(m.e)) {
        broadcast(room, { t: 'shoot', id: p.id, f: m.f, e: m.e, w: WEAPONS[m.w] ? m.w : 'ar' }, p.id);
      }
    },
    // revendication de touche : le serveur valide et applique les dégâts.
    // Fusil à pompe : une revendication par coup avec nb/nh plombs corps/tête,
    // dégâts dégressifs avec la distance (même formule que le client).
    hit(p, m) {
      const room = p.room;
      if (!room || room.state !== 'play' || p.dead) return;
      const target = room.players.get(String(m.target));
      const w = WEAPONS[m.w];
      if (!target || !w || target === p || target.team === p.team) return;
      // cadence de tir : seau à jetons (tolère la gigue réseau, bloque le spam)
      const t = now();
      p.allowance = Math.min(2, p.allowance + (t - p.lastHitT) / w.interval);
      p.lastHitT = t;
      if (p.allowance < 1) return;
      p.allowance -= 1;
      const d = dist(p.pos, target.pos);
      if (d > (w.rangeMax ? w.rangeMax + 4 : RULES.hitMaxDist)) return;
      const max = w.pellets || 1;
      let nb = Math.max(0, Math.min(max, m.nb | 0));
      let nh = Math.max(0, Math.min(max - nb, m.nh | 0));
      if (nb + nh === 0) { nb = m.head ? 0 : 1; nh = m.head ? 1 : 0; }
      const dmg = w.dmg * (nb + (w.headMul || 2) * nh) * falloff(w, d);
      if (dmg <= 0) return;
      applyDamage(room, target, dmg, p, nh > 0);
    },
    // grenade lancée : relais du projectile (simulation visuelle chez les autres)
    nade(p, m) {
      const room = p.room;
      if (!room || room.state !== 'play' || p.dead) return;
      if (Array.isArray(m.p) && Array.isArray(m.v)) {
        broadcast(room, { t: 'nade', id: p.id, p: m.p, v: m.v }, p.id);
      }
    },
    // explosion : mémorisée pour valider les dégâts de zone qui suivent
    boom(p, m) {
      const room = p.room;
      if (!room || room.state !== 'play' || !Array.isArray(m.p)) return;
      p.boom = { pos: [+m.p[0] || 0, +m.p[1] || 0, +m.p[2] || 0], at: now() };
      broadcast(room, { t: 'boom', id: p.id, p: p.boom.pos }, p.id);
    },
    // dégâts de grenade revendiqués cible par cible (le lanceur peut se blesser lui-même)
    nadeHit(p, m) {
      const room = p.room;
      if (!room || room.state !== 'play' || !p.boom || now() - p.boom.at > 1.5) return;
      const target = room.players.get(String(m.target));
      if (!target || (target !== p && target.team === p.team)) return;
      if (dist(p.boom.pos, target.pos) > RULES.nadeRadius + 2.5) return;
      const dmg = Math.min(RULES.nadeDmg, Math.max(0, +m.dmg || 0));
      applyDamage(room, target, dmg, p, false);
    },
    // réapparition (le client choisit son point de spawn, le serveur tient le timing)
    spawn(p, m) {
      const room = p.room;
      if (!room || room.state !== 'play' || !p.dead) return;
      if (now() < p.diedAt + RULES.respawnDelay - 0.5) return;
      p.dead = false;
      p.hp = RULES.maxHP;
      p.hpT = now();
      p.protectedUntil = now() + RULES.protectionTime;
      p.lastDamage = -99;
      if (Array.isArray(m.p)) p.pos = [+m.p[0] || 0, +m.p[1] || 0, +m.p[2] || 0];
      broadcast(room, { t: 'spawn', id: p.id, p: p.pos });
    },
  };

  function leaveRoom(p) {
    const room = p.room;
    if (!room) return;
    room.players.delete(p.id);
    p.room = null;
    if (room.players.size === 0) {
      rooms.delete(room.code);
      console.log(`[${room.code}] salon fermé`);
      return;
    }
    if (room.hostId === p.id) room.hostId = room.players.keys().next().value;
    broadcast(room, { t: 'pleave', id: p.id, name: p.name });
    sendLobby(room);
  }

  /* ---------- WebSocket : noServer + routage manuel sur /tir-ws ----------
     (permet de cohabiter avec Socket.io, attaché au même serveur HTTP pour
     le jeu de foot, chacun ignorant les requêtes qui ne le concernent pas). */
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    let pathname;
    try { pathname = new URL(req.url, `http://${req.headers.host}`).pathname; }
    catch { return; }
    if (pathname !== TIR_WS_PATH) return; // laisse Socket.io (ou autre) gérer
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', ws => {
    const p = makePlayer(ws, '', 'ar');
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', data => {
      if (data.length > 2048) return;
      let m;
      try { m = JSON.parse(data); } catch { return; }
      const h = handlers[m.t];
      if (h) h(p, m);
    });
    ws.on('close', () => leaveRoom(p));
    ws.on('error', () => {});
  });
  // nettoyage des connexions mortes (mobile qui perd le réseau, etc.)
  setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000);
}

module.exports = { attachTir, TIR_WS_PATH };
