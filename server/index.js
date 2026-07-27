/*
 * server/index.js — Serveur unique du projet fusionné "elfuego".
 * Sert le menu d'accueil (choix du jeu) ainsi que les jeux :
 *   - /foot       : elfutbolistico (foot multijoueur, Socket.io)
 *   - /tir        : Bloc Ops (FPS multijoueur, WebSocket brut sur /tir-ws)
 *   - /colorhunt  : Color Hunt (solo, caméra)
 *   - /racing     : El Muerto Racing (solo)
 *   - /tanks      : El Muerto Tanks (solo contre bots)
 *   - /sumo       : El Muerto Sumo (solo contre bots)
 * Un seul serveur HTTP porte les deux : Socket.io et `ws` cohabitent sur le
 * même serveur en filtrant chacun sur son propre chemin d'upgrade.
 */
'use strict';

const path = require('path');
const http = require('http');
const os = require('os');
const express = require('express');
const { Server } = require('socket.io');
const QRCode = require('qrcode');

const { attachFoot } = require('./foot');
const { attachTir } = require('./tir');
const { attachParty } = require('./party');
const { attachArena } = require('./arena');
const { attachColorhunt } = require('./colorhunt');

// Détecte la première adresse IPv4 du réseau local (pour se connecter au tel).
function getLanIp() {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const i of ifaces[name]) {
      if (i.family === 'IPv4' && !i.internal) return i.address;
    }
  }
  return 'localhost';
}

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

// Menu d'accueil + assets communs
app.use(express.static(PUBLIC_DIR));
// Jeu de foot
app.use('/foot', express.static(path.join(PUBLIC_DIR, 'foot')));
// Jeu de tir
app.use('/tir', express.static(path.join(PUBLIC_DIR, 'tir')));
// Color Hunt (solo)
app.use('/colorhunt', express.static(path.join(PUBLIC_DIR, 'colorhunt')));
// El Muerto Racing (solo)
app.use('/racing', express.static(path.join(PUBLIC_DIR, 'racing')));
// El Muerto Tanks (solo contre bots)
app.use('/tanks', express.static(path.join(PUBLIC_DIR, 'tanks')));
// El Muerto Sumo (solo contre bots)
app.use('/sumo', express.static(path.join(PUBLIC_DIR, 'sumo')));
// Three.js servi en local (module ESM, jeu de foot) — pas de CDN, fonctionne hors-ligne
app.use('/vendor/three', express.static(path.join(__dirname, '..', 'node_modules', 'three', 'build')));
app.use('/vendor/three-addons', express.static(path.join(__dirname, '..', 'node_modules', 'three', 'examples', 'jsm')));

const PORT = Number(process.env.PORT) || 3000;
const LAN_IP = getLanIp();
// En production (VPS + nom de domaine, souvent derrière un reverse proxy sur
// 80/443), PUBLIC_URL fixe l'URL externe affichée (QR code, lien de partage) —
// sinon on retombe sur l'IP LAN + port, pratique en dev sur réseau local.
const PUBLIC_URL = process.env.PUBLIC_URL ? process.env.PUBLIC_URL.replace(/\/$/, '') : null;
let ACTIVE_PORT = PORT; // port réellement utilisé (peut changer si occupé)
const gameUrl = () => PUBLIC_URL || `http://${LAN_IP}:${ACTIVE_PORT}`;

const party = attachParty(io);
attachFoot(app, io, { gameUrl, reportGameResult: party.reportGameResult });
attachTir(server, { reportGameResult: party.reportGameResult });
attachArena(server, { reportGameResult: party.reportGameResult });
attachColorhunt(io, { reportGameResult: party.reportGameResult });

// Démarre l'écoute ; si le port est occupé, tente automatiquement le suivant.
function startListening(port) {
  ACTIVE_PORT = port;
  server.listen(port, '0.0.0.0');
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE' && ACTIVE_PORT - PORT < 10) {
    console.log(`   ⚠ Port ${ACTIVE_PORT} déjà utilisé, tentative sur ${ACTIVE_PORT + 1}…`);
    setTimeout(() => startListening(ACTIVE_PORT + 1), 150);
  } else {
    console.error('Erreur serveur :', err.message);
    process.exit(1);
  }
});

server.on('listening', async () => {
  const GAME_URL = gameUrl();
  console.log('\n🎮  elfuego — menu : ' + GAME_URL);
  console.log('   Sur cet ordinateur : http://localhost:' + ACTIVE_PORT);
  console.log('   Depuis un téléphone : ' + GAME_URL + '   (page QR du foot : ' + GAME_URL + '/qr)\n');
  try {
    const qr = await QRCode.toString(GAME_URL, { type: 'terminal', small: true });
    console.log(qr);
  } catch (e) { /* pas bloquant */ }
});

startListening(PORT);
