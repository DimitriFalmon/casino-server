/* ===================================================================
   STATISTIQUES DES JOUEURS (pour l'administration)
   Rangées dans a.stats, à part de la progression : elles ne sont pas
   remises à zéro au changement de saison.
   - temps de jeu (total, par jour, par page), sessions
   - parties, mises et gains par jeu
   - appareils (navigateur, système, ordinateur ou téléphone)
   - empreinte de la connexion : un code chiffré, impossible à retourner
     en adresse IP, qui sert seulement à repérer les comptes d'une même
     connexion internet
   =================================================================== */
'use strict';
const crypto = require('crypto');

const SALT = process.env.NET_SALT || crypto.createHash('sha256').update('carat:' + (process.env.MONGODB_URI || 'local')).digest('hex');
const DAYS_KEPT = 60, SESSIONS_KEPT = 30, DEVICES_KEPT = 10, NETS_KEPT = 10;
const parisDay = (ts = Date.now()) => new Date(ts).toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' });

function ensure(a) {
  const s = a.stats && typeof a.stats === 'object' ? a.stats : (a.stats = {});
  const now = Date.now();
  s.firstSeen = s.firstSeen || a.created || now;
  s.lastSeen = s.lastSeen || 0;
  s.lastAction = s.lastAction || 0;
  s.playMs = Number(s.playMs) || 0;
  s.sessions = Number(s.sessions) || 0;
  s.sessionLog = Array.isArray(s.sessionLog) ? s.sessionLog : [];
  s.days = s.days && typeof s.days === 'object' ? s.days : {};
  s.views = s.views && typeof s.views === 'object' ? s.views : {};
  s.games = s.games && typeof s.games === 'object' ? s.games : {};
  s.devices = s.devices && typeof s.devices === 'object' ? s.devices : {};
  s.nets = s.nets && typeof s.nets === 'object' ? s.nets : {};
  return s;
}

/* Navigateur, système et type d'appareil, lus dans l'en-tête du navigateur */
function device(ua) {
  ua = String(ua || '');
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Autre navigateur';
  const os = /iPhone|iPad|iPod/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X|Macintosh/.test(ua) ? 'macOS'
    : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : 'Autre système';
  const kind = /iPad|Tablet/.test(ua) ? 'tablette' : /Mobi|iPhone|Android/.test(ua) ? 'téléphone' : 'ordinateur';
  return `${browser} · ${os} · ${kind}`;
}
const netHash = ip => crypto.createHmac('sha256', SALT).update(String(ip || '')).digest('hex').slice(0, 12);
function trim(obj, max) { // garde les entrées les plus récentes
  const keys = Object.keys(obj);
  if (keys.length > max) keys.sort((x, y) => obj[x] - obj[y]).slice(0, keys.length - max).forEach(k => delete obj[k]);
}

/* Ouverture d'une session (connexion au compte) */
function session(a, socket, ip) {
  const s = ensure(a), now = Date.now(), dev = device(socket.handshake.headers['user-agent']);
  s.sessions++;
  s.lastSeen = now;
  s.sessionLog.unshift({ start: now, end: now, dev });
  s.sessionLog.length = Math.min(s.sessionLog.length, SESSIONS_KEPT);
  s.devices[dev] = now; trim(s.devices, DEVICES_KEPT);
  if (ip) { s.nets[netHash(ip)] = now; trim(s.nets, NETS_KEPT); }
  const lang = String(socket.handshake.headers['accept-language'] || '').slice(0, 2).toLowerCase();
  if (/^[a-z]{2}$/.test(lang)) s.lang = lang;
  socket.data.statSession = s.sessionLog[0];
}
/* Chaque seconde de connexion : temps total, du jour, de la page ouverte */
function tick(a, socket, view, ms) {
  const s = ensure(a), now = Date.now(), day = parisDay(now);
  s.playMs += ms;
  s.days[day] = (s.days[day] || 0) + ms;
  if (view) s.views[view] = (s.views[view] || 0) + ms;
  s.lastSeen = now;
  const cur = socket.data.statSession;
  if (cur) cur.end = now;
  const dayKeys = Object.keys(s.days);
  if (dayKeys.length > DAYS_KEPT) dayKeys.sort().slice(0, dayKeys.length - DAYS_KEPT).forEach(k => delete s.days[k]);
}
const action = a => { ensure(a).lastAction = Date.now(); };
function game(a, name, bet, payout) {
  const s = ensure(a), g = s.games[name] || (s.games[name] = { n: 0, bet: 0, back: 0, wins: 0 });
  g.n++; g.bet = Math.round((g.bet + bet) * 100) / 100; g.back = Math.round((g.back + payout) * 100) / 100;
  if (payout > bet) g.wins++;
  s.lastAction = Date.now();
}
/* Rapport pour la fiche d'un joueur dans l'administration */
function report(a, all) {
  const s = ensure(a), mine = Object.keys(s.nets);
  const linked = mine.length ? all.filter(o => o !== a && o.stats && o.stats.nets && Object.keys(o.stats.nets).some(h => mine.includes(h)))
    .map(o => ({ key: o._id, username: o.username, guest: !!o.guest, lastSeen: (o.stats && o.stats.lastSeen) || 0 })).slice(0, 20) : [];
  const today = parisDay(), days = [];
  for (let i = 13; i >= 0; i--) { const d = parisDay(Date.now() - i * 86400000); days.push({ day: d, ms: s.days[d] || 0 }); }
  const week = days.slice(-7).reduce((t, d) => t + d.ms, 0);
  return {
    firstSeen: s.firstSeen, lastSeen: s.lastSeen, lastAction: s.lastAction, playMs: s.playMs, sessions: s.sessions,
    today: s.days[today] || 0, week, activeDays: Object.values(s.days).filter(v => v > 60000).length,
    days, views: s.views, games: s.games, devices: s.devices, lang: s.lang || '',
    sessionLog: s.sessionLog.slice(0, 15), networks: mine.length, linked
  };
}
module.exports = { ensure, session, tick, action, game, report };
