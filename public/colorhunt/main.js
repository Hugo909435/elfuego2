import { CameraManager } from './camera.js';
import { Game } from './game.js';
import { rgbToCss } from './color.js';

const $ = (id) => document.getElementById(id);

// ---- DOM ----
const els = {
  shutter:      $('shutter'),
  liveChip:     $('live-chip'),
  targetSwatch: $('target-swatch'),
  targetName:   $('target-name'),
  hudTimer:     $('hud-timer'),
  hudRound:     $('hud-round'),
  hudTotal:     $('hud-total'),
  hud:          $('hud'),
  // Rules / start
  rulesOverlay: $('rules-overlay'),
  startBtn:     $('start-btn'),
  // Solo
  resultOverlay: $('result-overlay'),
  resultPhoto:   $('result-photo'),
  resTarget:     $('res-target'),
  resCaptured:   $('res-captured'),
  resRating:     $('res-rating'),
  resPoints:     $('res-points'),
  resDe:         $('res-de'),
  nextBtn:       $('next-btn'),
  endOverlay:    $('end-overlay'),
  endScore:      $('end-score'),
  endDetail:     $('end-detail'),
  replayBtn:     $('replay-btn'),
  errorOverlay:  $('error-overlay'),
  errorMsg:      $('error-msg'),
  retryBtn:      $('retry-btn'),
  // Multijoueur (party)
  mpStatus:      $('mp-status'),
  mpTallyOverlay:$('mp-tally-overlay'),
  mpTallyList:   $('mp-tally-list'),
  mpTallySub:    $('mp-tally-sub'),
  endPartyWait:  $('end-party-wait'),
};

function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

const camera = new CameraManager($('cam'));
const game   = new Game(5);

const show = el => el.classList.remove('hidden');
const hide = el => el.classList.add('hidden');

// ---- Live sampling (RAF) ----
let rafId = null;

function liveLoop() {
  if (game.phase === 'aiming') {
    const rgb = camera.sampleCenter();
    if (rgb) els.liveChip.style.background = rgbToCss(rgb);
  }
  rafId = requestAnimationFrame(liveLoop);
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden && rafId) { cancelAnimationFrame(rafId); rafId = null; }
  else if (!document.hidden && !rafId && game.phase === 'aiming') liveLoop();
});

// ---- Arrivée depuis la party (hub multijoueur) ? ----
const partyParams = new URLSearchParams(location.search);
const PARTY_ROOM = partyParams.get('room') || null;
const PARTY_PID = partyParams.get('pid') || '';
const PARTY_NAME = partyParams.get('name') || '';
const PARTY_TEAM = partyParams.get('team') || '';

if (!PARTY_ROOM) {
  // ==========================================================================
  // SOLO — comportement d'origine, inchangé.
  // ==========================================================================
  const startGame = async () => {
    try {
      await camera.start();
    } catch (e) {
      els.errorMsg.textContent = e?.name === 'NotAllowedError'
        ? 'Accès à la caméra refusé.'
        : "Impossible d'accéder à la caméra.";
      hide(els.rulesOverlay);
      show(els.errorOverlay);
      return;
    }
    hide(els.rulesOverlay);
    hide(els.errorOverlay);
    game.reset();
    els.hudTotal.textContent = String(game.totalRounds);
    show(els.hud);
    show(els.shutter);
    beginRound();
    if (!rafId) liveLoop();
  };

  const beginRound = () => {
    const target = game.nextRound();
    els.targetSwatch.style.background = rgbToCss(target.rgb);
    els.targetName.textContent = target.name;
    els.hudRound.textContent = String(game.round);
    els.hudTimer.textContent = String(game.totalScore);
    els.shutter.disabled = false;
    hide(els.resultOverlay);
  };

  const capture = () => {
    if (game.phase !== 'aiming') return;
    const rgb = camera.sampleCenter();
    if (!rgb) return;
    els.shutter.disabled = true;
    const result = game.evaluate(rgb);
    camera.capturePhoto(els.resultPhoto);
    els.resTarget.style.background   = rgbToCss(result.target);
    els.resCaptured.style.background = rgbToCss(result.captured);
    els.resRating.textContent        = result.rating;
    els.resPoints.textContent        = `+${result.points} pts`;
    els.resDe.textContent            = `ΔE = ${result.deltaE.toFixed(1)}`;
    els.nextBtn.textContent = game.isLastRound ? 'Voir le score' : 'Manche suivante';
    show(els.resultOverlay);
  };

  const nextRound = () => {
    hide(els.resultOverlay);
    if (game.phase === 'ended') {
      const max = game.totalRounds * 100;
      els.endScore.textContent  = `${game.totalScore} / ${max}`;
      els.endDetail.textContent = `Précision moyenne : ${game.averageAccuracy} / 100`;
      show(els.endOverlay);
    } else {
      beginRound();
    }
  };

  show(els.rulesOverlay);
  els.startBtn.addEventListener('click', startGame);

  els.retryBtn.addEventListener('click', () => {
    hide(els.errorOverlay);
    show(els.rulesOverlay);
  });

  els.nextBtn.addEventListener('click', nextRound);
  els.replayBtn.addEventListener('click', () => {
    hide(els.endOverlay);
    game.reset();
    els.hudTimer.textContent = '0';
    beginRound();
  });
  els.shutter.addEventListener('click', capture);
} else {
  // ==========================================================================
  // MULTIJOUEUR (party) — la couleur de chaque manche est tirée par le
  // serveur et partagée par tous ; chaque joueur capture de son côté et son
  // score s'ajoute à celui de son équipe (voir server/colorhunt.js).
  // ==========================================================================
  const socket = window.io('/colorhunt');
  let myPid = PARTY_PID;
  let isHost = false;
  let currentRound = 0;
  let hasReported = false;

  els.nextBtn.classList.add('hidden'); // pas d'action manuelle : le serveur avance tout seul
  show(els.rulesOverlay);

  socket.on('connect', () => {
    socket.emit('partyEnter', { code: PARTY_ROOM, pid: myPid, name: PARTY_NAME, team: PARTY_TEAM }, (res) => {
      if (res && res.ok) myPid = res.pid;
    });
  });

  socket.on('state', (s) => {
    isHost = s.hostPid === myPid;
    els.startBtn.textContent = isHost ? 'Démarrer la partie' : 'Je suis prêt !';
    show(els.mpStatus);
    els.mpStatus.textContent = isHost
      ? `Salon ${s.code} — ${s.members.length} joueur(s), à toi de lancer`
      : `Salon ${s.code} — en attente que l'hôte lance la partie…`;
  });

  els.startBtn.addEventListener('click', async () => {
    try {
      await camera.start();
    } catch (e) {
      els.errorMsg.textContent = e?.name === 'NotAllowedError'
        ? 'Accès à la caméra refusé.'
        : "Impossible d'accéder à la caméra.";
      hide(els.rulesOverlay);
      show(els.errorOverlay);
      return;
    }
    hide(els.rulesOverlay);
    hide(els.errorOverlay);
    show(els.hud);
    show(els.shutter);
    els.hudTotal.textContent = '5';
    if (!rafId) liveLoop();
    if (isHost) socket.emit('hostStart');
  });
  els.retryBtn.addEventListener('click', () => {
    hide(els.errorOverlay);
    show(els.rulesOverlay);
  });

  socket.on('target', (t) => {
    currentRound = t.round;
    hasReported = false;
    game.setRound(t.round, { rgb: t.rgb, name: t.name });
    els.targetSwatch.style.background = rgbToCss(t.rgb);
    els.targetName.textContent = t.name;
    els.hudRound.textContent = String(t.round);
    els.hudTimer.textContent = String(game.totalScore);
    els.shutter.disabled = false;
    hide(els.resultOverlay);
    hide(els.mpTallyOverlay);
  });

  const capture = () => {
    if (game.phase !== 'aiming' || hasReported) return;
    const rgb = camera.sampleCenter();
    if (!rgb) return;
    els.shutter.disabled = true;
    hasReported = true;
    const result = game.evaluate(rgb);
    camera.capturePhoto(els.resultPhoto);
    els.resTarget.style.background   = rgbToCss(result.target);
    els.resCaptured.style.background = rgbToCss(result.captured);
    els.resRating.textContent        = result.rating;
    els.resPoints.textContent        = `+${result.points} pts`;
    els.resDe.textContent            = `ΔE = ${result.deltaE.toFixed(1)}`;
    show(els.resultOverlay);
    socket.emit('roundScore', { round: currentRound, points: result.points });
  };
  els.shutter.addEventListener('click', capture);

  socket.on('roundTally', (t) => {
    hide(els.resultOverlay);
    els.mpTallyList.innerHTML = t.entries
      .map((e) => `<div>${escapeHtml(e.name)} (Équipe ${e.team || '?'}) : +${e.points} pts</div>`)
      .join('');
    els.mpTallySub.textContent = `Équipe A ${t.teamTotals.A} — ${t.teamTotals.B} Équipe B`;
    show(els.mpTallyOverlay);
  });

  socket.on('gameOver', (g) => {
    hide(els.mpTallyOverlay);
    hide(els.resultOverlay);
    const winnerLabel = g.winner === 'A' ? 'Équipe A' : g.winner === 'B' ? 'Équipe B' : 'Égalité';
    els.endScore.textContent = `${g.teamTotals.A} — ${g.teamTotals.B}`;
    els.endDetail.textContent = `${winnerLabel} remporte la manche !`;
    els.replayBtn.classList.add('hidden');
    show(els.endPartyWait);
    els.endPartyWait.textContent = 'Retour au tournoi…';
    show(els.endOverlay);
    setTimeout(() => {
      location.href = `/?room=${encodeURIComponent(PARTY_ROOM)}&pid=${encodeURIComponent(myPid)}&name=${encodeURIComponent(PARTY_NAME)}`;
    }, 4000);
  });
}
