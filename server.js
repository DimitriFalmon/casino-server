const express = require('express');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
app.get('/', (req, res) => res.send('Carat : serveur en ligne'));
app.get('/health', (req, res) => res.json({ ok: true, round: round ? round.id : null, loto: loto ? loto.id : null, season: season ? season.num : null }));

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

/* ===================================================================
   OUTILS
   =================================================================== */
const round2 = n => Math.round(Number(n) * 100) / 100;
const floor2 = n => Math.floor(n * 100 + 1e-9) / 100;
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const clean = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const lower = s => String(s || '').toLowerCase();
const reply = ack => (typeof ack === 'function' ? ack : () => {});

/* Limiteur simple : true si l'action est autorisée */
function allow(socket, key, ms) {
  const now = Date.now();
  socket.data.last = socket.data.last || {};
  if (now - (socket.data.last[key] || 0) < ms) return false;
  socket.data.last[key] = now;
  return true;
}

/* ===================================================================
   JOUEURS CONNECTÉS
   =================================================================== */
const users = {}; // socket.id -> { username, key } ; le solde et le titre viennent du compte, jamais du navigateur

const SERVER_STARTED = Date.now();
const isHidden = key => { const a = accounts.get(key); return !!(a && a.invisible && Admin.isAdmin(a)); };
function onlineList(full) {
  const byKey = new Map();
  for (const u of Object.values(users)) {
    if (!u.key || byKey.has(u.key)) continue;
    const a = accounts.get(u.key), st = a && a.state;
    byKey.set(u.key, { username: u.username, balance: st ? st.balance : 0, badge: st ? st.equippedBadge || '' : '', admin: Admin.isAdmin(a), invisible: isHidden(u.key), faction: Factions.badge(u.key) });
  }
  const list = [...byKey.values()];
  return full ? list : list.filter(u => !u.invisible).map(({ invisible, ...u }) => u);
}
/* Chaque connexion reçoit la liste qui lui revient : complète pour un administrateur, sans les invisibles pour les autres */
function sendOnline(target) {
  const full = onlineList(true), pub = full.filter(u => !u.invisible).map(({ invisible, ...u }) => u);
  const sockets = target ? [target] : [...io.of('/').sockets.values()];
  for (const s of sockets) {
    const a = s.data.active && s.data.account && accounts.get(s.data.account);
    s.emit('update_online_list', a && Admin.isAdmin(a) ? full : pub);
  }
}
let listTimer = null;
function broadcastList() {
  if (listTimer) return;
  listTimer = setTimeout(() => { listTimer = null; sendOnline(); }, 250);
}
function socketIdsOf(name) {
  const n = lower(name);
  return Object.keys(users).filter(id => lower(users[id].username) === n);
}

/* ===================================================================
   HANDICAPS (les prix doivent correspondre à ceux du site)
   =================================================================== */
const SABOTAGES = { halve: { price: 100000 }, clicker: { price: 125000 }, noboost: { price: 150000 } };
const SABOTAGE_MAX = 3;                    // handicaps reçus au maximum par un même joueur…
const SABOTAGE_WINDOW_MS = 10 * 60 * 1000; // …sur 10 minutes
const sabotageLog = new Map();
const bigWins = [];
const plinkoBig = [];                      // (ancienne version du site, plus utilisé)
const hourWins = [];                       // gains de la dernière heure, tous jeux et tous joueurs
const HOUR_MS = 3600 * 1000;
let lastTopJson = '';
function topHour() {
  const since = Date.now() - HOUR_MS;
  while (hourWins.length && hourWins[0].at < since) hourWins.shift(); // la liste est dans l'ordre d'arrivée
  return hourWins.slice().sort((a, b) => b.amount - a.amount).slice(0, 10);
}
let topTimer = null;
function broadcastTop(force) {
  if (topTimer) return;
  topTimer = setTimeout(() => {
    topTimer = null;
    const top = topHour(), json = JSON.stringify(top);
    if (force || json !== lastTopJson) { lastTopJson = json; io.emit('top_hour', top); }
  }, 800);
}
setInterval(() => broadcastTop(false), 60 * 1000); // les gains de plus d'une heure sortent du classement                       // dernières grosses victoires, pour les nouveaux arrivants             // pseudo visé -> dates des handicaps reçus

/* ===================================================================
   AVIATEUR PARTAGÉ
   Le point de crash est tiré par le serveur à partir d'une graine secrète.
   L'empreinte SHA-256 de la graine est publiée avant la manche, la graine
   est révélée après le crash : chacun peut vérifier qu'elle n'a pas changé.
   =================================================================== */
const K = 0.09;          // vitesse de montée : multiplicateur = e^(K * secondes)
const BET_MS = 6000;     // durée des mises
const PAUSE_MS = 3000;   // pause après le crash
const TICK_MS = 50;
const HOUSE = 0.97;      // 3 % d'avantage maison
const MIN_BET = 1;

function pointFromSeed(seed) {
  const h = sha256('point:' + seed);
  const r = parseInt(h.slice(0, 13), 16) / 2 ** 52; // 52 bits -> [0, 1)
  return Math.min(10000, Math.max(1, Math.floor((100 * HOUSE) / (1 - r)) / 100));
}

let round = null;
let tickTimer = null;
const history = [];          // 20 dernières manches terminées
const results = new Map();   // "roundId:pseudo" -> résultat final, pour reprendre après rechargement

function publicRound() {
  return {
    id: round.id,
    hash: round.hash,
    phase: round.phase,
    betEndsAt: round.betEndsAt,
    startedAt: round.startedAt,
    point: round.phase === 'crashed' ? round.point : null,
    seed: round.phase === 'crashed' ? round.seed : null,
    serverNow: Date.now()
  };
}
function betList() {
  return [...round.bets.values()].filter(b => !isHidden(b.key))
    .map(b => ({ username: b.username, amount: b.amount, cashedAt: b.cashedAt }))
    .sort((a, b) => b.amount - a.amount);
}
let betsTimer = null;
function broadcastBets() {
  if (betsTimer) return;
  betsTimer = setTimeout(() => { betsTimer = null; io.emit('crash_bets', betList()); }, 120);
}

function startBetting() {
  const seed = crypto.randomBytes(32).toString('hex');
  round = {
    id: crypto.randomBytes(5).toString('hex'),
    seed,
    hash: sha256(seed),
    point: pointFromSeed(seed),
    phase: 'betting',
    betEndsAt: Date.now() + BET_MS,
    startedAt: 0,
    bets: new Map() // pseudo en minuscules -> mise
  };
  io.emit('crash_betting', publicRound());
  io.emit('crash_bets', []);
  setTimeout(startRun, BET_MS);
}

function startRun() {
  round.phase = 'running';
  round.startedAt = Date.now();
  io.emit('crash_start', publicRound());
  tickTimer = setInterval(tick, TICK_MS);
}

const multAt = now => floor2(Math.exp((K * (now - round.startedAt)) / 1000));

function tick() {
  const m = multAt(Date.now());
  for (const b of round.bets.values()) {
    if (b.cashedAt == null && b.auto && b.auto <= round.point && m >= b.auto) cashout(b, b.auto);
  }
  if (m >= round.point) endRound();
}

function cashout(bet, mult) {
  bet.cashedAt = mult;
  bet.payout = round2(bet.amount * mult);
  const a = accounts.get(bet.key);
  if (a && a.state && a.state.season === bet.season) {
    const st = a.state, ev = [];
    if (mult > st.bestCrash) st.bestCrash = mult;
    bet.payout = Eco.settle(st, ev, 'Aviateur', bet.amount, bet.payout, mult);
    if (mult >= 2) Eco.bump(st, 'crash2', 1);
    if (mult >= 5) Eco.bump(st, 'crash5', 1);
    changed(a, ev);
    io.to('u:' + bet.key).emit('crash_cashed', { roundId: round.id, mult, payout: bet.payout, st: Eco.snapshot(st) });
  }
  broadcastBets();
}

function endRound() {
  clearInterval(tickTimer);
  round.phase = 'crashed';
  for (const [key, b] of round.bets) {
    results.set(`${round.id}:${key}`, b.cashedAt != null
      ? { status: 'cashed', mult: b.cashedAt, payout: b.payout }
      : { status: 'lost', point: round.point });
    const a = b.cashedAt == null && accounts.get(b.key);
    if (a && a.state && a.state.season === b.season) { const ev = []; Eco.settle(a.state, ev, 'Aviateur', b.amount, 0, round.point); changed(a, ev, true); }
  }
  while (results.size > 5000) results.delete(results.keys().next().value);
  history.unshift({ id: round.id, point: round.point, seed: round.seed, hash: round.hash });
  history.length = Math.min(history.length, 20);
  io.emit('crash_end', publicRound());
  broadcastBets();
  setTimeout(startBetting, PAUSE_MS);
}

/* ===================================================================
   COURSE DE CHEVAUX PARTAGÉE
   Le serveur fixe les cotes, tire le gagnant et prépare le déroulé de la
   course (temps d'arrivée et accélérations), puis l'envoie à tout le monde :
   chaque joueur voit exactement la même course.
   =================================================================== */
const RACE_HORSES = 6;
const RACE_PROBS = [0.30, 0.22, 0.17, 0.13, 0.10, 0.08];
const RACE_EDGE = 0.96;          // 4 % d'avantage maison
const RACE_BET_MS = 20000;       // durée des paris
const RACE_RUN_MS = 9000;        // temps du gagnant
const RACE_PAUSE_MS = 7000;      // pause après l'arrivée
const RACE_MIN_BET = 1;
const rand = () => crypto.randomBytes(6).readUIntBE(0, 6) / 2 ** 48; // [0, 1) sur 48 bits

let race = null;
const raceHistory = [];          // derniers gagnants
const raceResults = new Map();   // "raceId:pseudo" -> résultat, pour reprendre après rechargement

function raceOdds(p) { return Math.floor((RACE_EDGE / p) * 10) / 10; }
function publicRace() {
  return {
    id: race.id, phase: race.phase, betEndsAt: race.betEndsAt, startedAt: race.startedAt,
    p: race.p, odds: race.odds, plan: race.phase === 'betting' ? null : race.plan,
    winner: race.phase === 'finished' ? race.winner : null,
    history: raceHistory.slice(0, 10), serverNow: Date.now()
  };
}
function raceBetList() {
  return [...race.bets.values()].filter(b => !isHidden(b.key)).map(b => ({ username: b.username, horse: b.horse, amount: b.amount })).sort((a, b) => b.amount - a.amount);
}
let raceBetsTimer = null;
function broadcastRaceBets() {
  if (raceBetsTimer) return;
  raceBetsTimer = setTimeout(() => { raceBetsTimer = null; io.emit('race_bets', raceBetList()); }, 150);
}
function startRaceBetting() {
  const perm = [0, 1, 2, 3, 4, 5];
  for (let i = perm.length - 1; i > 0; i--) { const j = crypto.randomInt(0, i + 1); [perm[i], perm[j]] = [perm[j], perm[i]]; }
  const p = perm.map(i => RACE_PROBS[i]);
  race = {
    id: crypto.randomBytes(5).toString('hex'), phase: 'betting', betEndsAt: Date.now() + RACE_BET_MS, startedAt: 0,
    p, odds: p.map(raceOdds), bets: new Map(), plan: null, winner: null
  };
  io.emit('race_state', publicRace());
  io.emit('race_bets', []);
  setTimeout(startRaceRun, RACE_BET_MS);
}
function startRaceRun() {
  let x = rand(), winner = 0;
  while (winner < RACE_HORSES - 1 && x >= race.p[winner]) { x -= race.p[winner]; winner++; }
  race.winner = winner;
  race.plan = race.p.map((_, i) => {
    const finish = Math.round(i === winner ? RACE_RUN_MS : RACE_RUN_MS * (1.04 + rand() * 0.22));
    const w = Array.from({ length: 10 }, () => 0.55 + rand() * 0.9), sum = w.reduce((a, b) => a + b, 0);
    let acc = 0;
    return { finish, marks: [0, ...w.map(v => Math.round((acc += v / sum) * 10000) / 10000)] };
  });
  race.plan.forEach(pl => { pl.marks[10] = 1; });
  race.phase = 'running';
  race.startedAt = Date.now();
  io.emit('race_state', publicRace());
  setTimeout(endRace, Math.max(...race.plan.map(pl => pl.finish)) + 300);
}
function endRace() {
  race.phase = 'finished';
  for (const [key, b] of race.bets) {
    const won = b.horse === race.winner, odds = race.odds[b.horse];
    let payout = won ? Math.round(b.amount * odds * 100) / 100 : 0;
    const a = accounts.get(b.key);
    if (a && a.state && a.state.season === b.season) {
      const st = a.state, ev = [];
      if (won && odds >= 9 && Eco.counts(b.amount)) st.c.outsider++;
      if (Eco.counts(b.amount)) Eco.bump(st, 'races', 1);
      payout = Eco.settle(st, ev, 'Course', b.amount, payout, won ? odds : 0);
      changed(a, ev);
      io.to('u:' + b.key).emit('race_mine', { raceId: race.id, won, payout, horse: b.horse, amount: b.amount, st: Eco.snapshot(st) });
    }
    raceResults.set(`${race.id}:${key}`, { status: won ? 'won' : 'lost', horse: b.horse, amount: b.amount, odds, payout, winner: race.winner });
  }
  while (raceResults.size > 5000) raceResults.delete(raceResults.keys().next().value);
  raceHistory.unshift(race.winner);
  raceHistory.length = Math.min(raceHistory.length, 20);
  io.emit('race_state', publicRace());
  setTimeout(startRaceBetting, RACE_PAUSE_MS);
}

/* ===================================================================
   LOTO QUOTIDIEN (tirage chaque soir à 21 h, heure de Paris)
   La cagnotte réunit 90 % des tickets et 1 000 $ offerts par le casino.
   Trois tickets sont tirés : 60 %, 25 % et 15 % de la cagnotte. Les parts
   non attribuées (moins de 3 tickets) sont reportées au tirage suivant.
   L'état est aussi écrit dans loto.json pour survivre à un redémarrage.
   =================================================================== */
const TRANSFER_FEE = 0.05;      // 5 % de frais sur les transferts entre joueurs
const DUEL_RAKE = 0.05;         // 5 % du pot des duels pour le casino
const LOTO_PRICE = 100;
const LOTO_MAX_TICKETS = 20;      // par joueur et par tirage
const LOTO_SEED = 1000;           // offert par le casino à chaque tirage
const LOTO_SHARE = 0.9;           // part du prix des tickets reversée
const LOTO_PRIZES = [0.6, 0.25, 0.15];
const LOTO_HOUR = 21;             // heure du tirage, à Paris
const LOTO_FILE = path.join(__dirname, 'loto.json');

function parisOffsetMs(d) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Paris', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(d).map(x => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(d.getTime() / 1000) * 1000;
}
function parisDay(ts) {
  const l = new Date(ts + parisOffsetMs(new Date(ts)));
  return `${l.getUTCFullYear()}-${String(l.getUTCMonth() + 1).padStart(2, '0')}-${String(l.getUTCDate()).padStart(2, '0')}`;
}
function nextDrawAt(now = Date.now()) {
  if (process.env.LOTO_TEST_MS) return now + Number(process.env.LOTO_TEST_MS); // pour les tests uniquement
  const off = parisOffsetMs(new Date(now)), l = new Date(now + off);
  let t = Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate(), LOTO_HOUR) - off;
  if (t <= now) t += 24 * 3600 * 1000;
  return t;
}

let loto = null, lotoLast = null, lotoClaims = {};
function saveLoto() {
  fs.writeFile(LOTO_FILE, JSON.stringify({ loto, lotoLast, lotoClaims }), () => {});
}
function newLoto(carry) {
  const drawAt = nextDrawAt();
  // identifiant = date du tirage (un tirage par jour) ; en mode test, plusieurs tirages par jour
  const id = process.env.LOTO_TEST_MS ? `${parisDay(drawAt)}-${drawAt.toString(36)}` : parisDay(drawAt);
  loto = { id, drawAt, carry: round2(carry || 0), tickets: {} };
  saveLoto();
}
const lotoCount = () => Object.values(loto.tickets).reduce((s, t) => s + t.n, 0);
const lotoPot = () => round2(LOTO_SEED + loto.carry + lotoCount() * LOTO_PRICE * LOTO_SHARE);
function lotoPublic() {
  return {
    id: loto.id, drawAt: loto.drawAt, pot: lotoPot(), tickets: lotoCount(), price: LOTO_PRICE, max: LOTO_MAX_TICKETS,
    players: Object.entries(loto.tickets).filter(([k]) => !isHidden(k)).map(([, t]) => t).sort((a, b) => b.n - a.n).slice(0, 40).map(t => ({ username: t.username, n: t.n })),
    last: lotoLast, serverNow: Date.now()
  };
}
let lotoTimer = null;
function broadcastLoto() {
  if (lotoTimer) return;
  lotoTimer = setTimeout(() => { lotoTimer = null; io.emit('loto_state', lotoPublic()); }, 300);
}
function runDraw() {
  const entries = [];
  for (const [key, t] of Object.entries(loto.tickets)) for (let i = 0; i < t.n; i++) entries.push(key);
  for (let i = entries.length - 1; i > 0; i--) { const j = crypto.randomInt(0, i + 1); [entries[i], entries[j]] = [entries[j], entries[i]]; }
  const pot = lotoPot(), winners = [], results = {};
  let given = 0;
  for (const [key, t] of Object.entries(loto.tickets)) results[key] = { tickets: t.n, win: 0, claimed: false };
  LOTO_PRIZES.forEach((share, i) => {
    if (i >= entries.length) return;
    const key = entries[i], amount = round2(pot * share);
    given += amount;
    results[key].win = round2(results[key].win + amount);
    winners.push({ rank: i + 1, username: loto.tickets[key].username, amount });
  });
  lotoClaims[loto.id] = results;
  payLotoWinners(loto.id, results);
  const ids = Object.keys(lotoClaims).sort();
  while (ids.length > 14) delete lotoClaims[ids.shift()];
  lotoLast = { id: loto.id, pot, tickets: entries.length, winners };
  const carry = entries.length ? round2(pot - given) : loto.carry; // sans ticket, les 1 000 $ offerts ne s'accumulent pas
  io.emit('loto_drawn', lotoLast);
  newLoto(carry);
  io.emit('loto_state', lotoPublic());
}
try {
  const saved = JSON.parse(fs.readFileSync(LOTO_FILE, 'utf8'));
  if (saved && saved.loto && saved.loto.id) { loto = saved.loto; lotoLast = saved.lotoLast || null; lotoClaims = saved.lotoClaims || {}; }
} catch {}
if (!loto) newLoto(0);
setInterval(() => { if (Date.now() >= loto.drawAt) runDraw(); }, 10000);

/* ===================================================================
   DUELS : deux joueurs misent la même somme, le serveur tire le gagnant
   (50/50, aléatoire cryptographique) qui remporte la mise de l'autre.
   =================================================================== */
const DUEL_MIN = 1;
const DUEL_MAX_OPEN = 3;              // défis ouverts au maximum par joueur
const DUEL_TTL = 5 * 60 * 1000;       // un défi non accepté expire après 5 minutes
const duels = new Map();              // id -> défi ouvert
const duelResults = new Map();        // id -> résultat ou annulation, pour reprendre après rechargement
const money2 = n => n.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + '\u00a0$';

function duelList() {
  return [...duels.values()].sort((a, b) => b.at - a.at).map(d => ({ id: d.id, from: d.from, to: d.toName || null, amount: d.amount, at: d.at }));
}
let duelTimer = null;
function broadcastDuels() {
  if (duelTimer) return;
  duelTimer = setTimeout(() => { duelTimer = null; io.emit('duel_list', duelList()); }, 150);
}
function closeDuel(id, status) {
  const d = duels.get(id);
  if (!d) return;
  duels.delete(id);
  duelResults.set(id, { id, status, amount: d.amount });
  const a = accounts.get(d.fromKey);
  if (a && a.state && a.state.season === d.season) { Eco.credit(a.state, d.amount); changed(a, []); }
  io.to('u:' + d.fromKey).emit('duel_closed', { id, status, amount: d.amount, st: a && a.state ? Eco.snapshot(a.state) : null });
  broadcastDuels();
}
function keepResults() { while (duelResults.size > 3000) duelResults.delete(duelResults.keys().next().value); }
setInterval(() => {
  const now = Date.now();
  for (const d of [...duels.values()]) if (now - d.at > DUEL_TTL) closeDuel(d.id, 'expired');
}, 15000);

/* ===================================================================
   COMPTES EN LIGNE
   Pseudo, mot de passe (haché avec scrypt) et progression complète.
   Stockage : MongoDB Atlas si la variable MONGODB_URI est définie (recommandé,
   permanent), sinon un fichier accounts.json (pratique pour tester, mais effacé
   par Render gratuit à chaque mise en veille).
   =================================================================== */
const NAME_RE = /^[\p{L}\p{N}_.\-]{3,16}$/u;
const MAX_STATE_BYTES = 400 * 1024;
const accounts = new Map();             // pseudo en minuscules -> compte (cache)
let mongo = null;                       // collection MongoDB si configurée
let mongoDb = null;
const ACCOUNTS_FILE = path.join(__dirname, 'accounts.json');

async function initAccounts() {
  if (process.env.MONGODB_URI) {
    try {
      const { MongoClient } = require('mongodb');
      const client = new MongoClient(process.env.MONGODB_URI);
      await client.connect();
      mongoDb = client.db(process.env.MONGODB_DB || 'emeraude');
      mongo = mongoDb.collection('accounts');
      console.log('Comptes : MongoDB connecté');
      return;
    } catch (e) { console.error('MongoDB indisponible, repli sur le fichier :', e.message); mongo = null; }
  }
  try {
    const saved = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8'));
    for (const a of saved) accounts.set(a._id, a);
  } catch {}
  console.log(`Comptes : fichier local (${accounts.size} comptes). Définissez MONGODB_URI pour un stockage permanent.`);
}
async function getAccount(key) {
  if (accounts.has(key)) return accounts.get(key);
  if (!mongo) return null;
  const a = await mongo.findOne({ _id: key });
  if (a) accounts.set(key, a);
  return a;
}
// Écriture au plus une fois par seconde, mais toujours effectuée : un joueur qui joue sans arrêt
// ne doit pas repousser indéfiniment la sauvegarde.
const dirty = new Set();
let flushTimer = null;
function persist(a) {
  accounts.set(a._id, a);
  dirty.add(a._id);
  if (!flushTimer) flushTimer = setTimeout(flushAccounts, 1000);
}
function removeAccount(key) { // supprime un compte (invité transformé, ou invité inactif)
  try { Factions.removeMember(key); } catch {}
  accounts.delete(key);
  dirty.delete(key);
  if (mongo) mongo.deleteOne({ _id: key }).catch(e => console.error('Suppression impossible :', e.message));
  else { if (!flushTimer) flushTimer = setTimeout(flushAccounts, 1000); }
}
async function flushAccounts() {
  flushTimer = null;
  const ids = [...dirty];
  dirty.clear();
  if (!ids.length && mongo) return;
  if (mongo) {
    await Promise.all(ids.map(id => mongo.replaceOne({ _id: id }, accounts.get(id), { upsert: true })
      .catch(e => { console.error('Sauvegarde du compte impossible :', e.message); dirty.add(id); })));
    if (dirty.size && !flushTimer) flushTimer = setTimeout(flushAccounts, 5000); // nouvel essai
  } else {
    fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify([...accounts.values()]));
  }
}
// Render arrête le serveur avec SIGTERM (mise en veille, redéploiement) : on enregistre tout avant de partir
['SIGTERM', 'SIGINT'].forEach(sig => process.on(sig, async () => {
  clearTimeout(flushTimer);
  try { await flushAccounts(); } catch {}
  process.exit(0);
}));
const scryptHash = (pw, salt) => new Promise((res, rej) => crypto.scrypt(String(pw), salt, 32, (e, k) => (e ? rej(e) : res(k.toString('hex')))));
const tokenHash = t => sha256('tok:' + t);
function newToken(a) {
  const t = crypto.randomBytes(32).toString('hex');
  a.tokens = (a.tokens || []).filter(x => Date.now() - x.at < 90 * 24 * 3600 * 1000).slice(-4); // 5 appareils retenus au maximum, 90 jours
  a.tokens.push({ t: tokenHash(t), at: Date.now() });
  return t;
}
function cleanState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return null;
  const json = JSON.stringify(state);
  return json.length <= MAX_STATE_BYTES ? JSON.parse(json) : null;
}
const loginFails = new Map(); // pseudo -> tentatives ratées récentes (anti force brute)
function tooManyFails(key) {
  const l = (loginFails.get(key) || []).filter(t => Date.now() - t < 10 * 60 * 1000);
  loginFails.set(key, l);
  return l.length >= 8;
}
/* Associe la connexion au compte ; les autres appareils ouverts sur ce compte sont déconnectés */
function bindAccount(socket, a) {
  if (socket.data.account && socket.data.account !== a._id) { socket.leave('u:' + socket.data.account); delete users[socket.id]; }
  socket.data.account = a._id;
  socket.data.active = true;
  for (const [id, s] of io.of('/').sockets) {
    if (id !== socket.id && s.data.account === a._id && s.data.active) {
      s.data.active = false;
      s.leave('u:' + a._id);
      delete users[id];
      s.emit('session_replaced');
    }
  }
  socket.join('u:' + a._id);
  users[socket.id] = { username: a.username, key: a._id, since: Date.now(), view: '', viewAt: Date.now() };
  Stats.session(a, socket, ipOf(socket));
  const session = openSession(a);
  broadcastList();
  return session;
}
/* ===================================================================
   ÉCONOMIE : le serveur est le seul à modifier les soldes (economie.js)
   =================================================================== */
const ECO_VERSION = 1;                 // remise en forme des anciennes progressions, venues du navigateur
const startBalance = () => { const c = season && Seasons.seasonConfig(season.num); return (c && c.rules && c.rules.startBalance) || 150; };
function ensureState(a) {
  if (!season) return null;
  if (!a.state || Number(a.state.season) !== season.num) {
    a.state = Eco.newState(startBalance()); a.priv = {}; a.eco = ECO_VERSION; a.notes = [];
  } else if (a.eco !== ECO_VERSION) {
    a.state = Eco.normalize(a.state, startBalance()); a.priv = {}; a.eco = ECO_VERSION;
  }
  a.state.season = season.num;
  if (Number(a.state.passVersion) !== Seasons.PASS_VERSION) Seasons.resetPassState(a.state);
  a.priv = a.priv || {};
  Eco.ensureDay(a.state);
  return a.state;
}
/* Après chaque changement d'un compte : enregistrement, annonces, liste des joueurs */
function changed(a, ev, sendState) {
  Eco.touch(a.state);
  persist(a);
  for (const e of ev || []) if (e.type === 'game') Stats.game(a, e.game, e.bet, e.payout);
  for (const e of (a.invisible || Admin.isAdmin(a) ? [] : ev) || []) { // les administrateurs n'apparaissent ni dans l'activité ni dans les gains
    if (e.type === 'bet') io.emit('live_bet', { username: a.username, game: e.game, amount: e.amount });
    if (e.type === 'win') {
      hourWins.push({ username: a.username, game: e.game, amount: e.amount, mult: e.mult, at: Date.now() });
      if (hourWins.length > 20000) hourWins.splice(0, hourWins.length - 20000);
      broadcastTop(false);
      if (e.amount >= 500 && (e.mult >= 5 || e.amount >= 5000)) {
        const win = { username: a.username, game: e.game, amount: e.amount, mult: e.mult, at: Date.now() };
        bigWins.unshift(win); bigWins.length = Math.min(bigWins.length, 10);
        io.emit('big_win', win);
      }
    }
  }
  if (sendState) io.to('u:' + a._id).emit('eco_state', { st: Eco.snapshot(a.state) });
  broadcastList();
}
async function payLotoWinners(id, results) {
  for (const [key, r] of Object.entries(results)) {
    if (!(r.win > 0)) continue;
    try {
      const a = await getAccount(key);
      if (!a || !a.state || !season || a.state.season !== season.num) continue;
      Eco.credit(a.state, r.win); a.state.c.lotoWins++; r.claimed = true;
      delete a.state.loto[id];
      a.notes = (a.notes || []).concat(`Loto du ${id} : vous gagnez ${money2(r.win)} !`).slice(-10);
      changed(a, [], true);
      if (socketIdsOf(a.username).length) { io.to('u:' + key).emit('loto_win', { id, win: r.win }); a.notes = []; }
    } catch (e) { console.error('Gain du loto non versé :', e.message); }
  }
  saveLoto();
}
/* Limite de créations de comptes par adresse (contre les comptes jetables) */
const ipLog = new Map();
function ipOf(socket) { return String(socket.handshake.headers['x-forwarded-for'] || socket.handshake.address || '').split(',')[0].trim(); }
function ipAllowed(socket, kind, max) {
  const k = kind + ':' + ipOf(socket), now = Date.now();
  const l = (ipLog.get(k) || []).filter(t => now - t < 3600 * 1000);
  if (l.length >= max) return false;
  l.push(now); ipLog.set(k, l);
  return true;
}
/* Mises en cours du joueur (Aviateur, Course), pour les réafficher après un rechargement */
function liveInfo(a) {
  const key = a._id, live = {};
  const cb = round && round.bets.get(key);
  if (cb) live.crash = { roundId: round.id, amount: cb.amount, auto: cb.auto, cashedAt: cb.cashedAt };
  const rb = race && race.bets.get(key);
  if (rb) live.race = { raceId: race.id, horse: rb.horse, amount: rb.amount, odds: race.odds[rb.horse] };
  return live;
}
/* Ouverture d'une session : parties interrompues réglées, gains hors ligne versés */
function openSession(a) {
  const st = ensureState(a);
  if (!st) return { notes: [] };
  const ev = [], notes = Eco.resolveActive(st, a.priv, ev).concat(a.notes || []);
  a.notes = [];
  if (season) Object.keys(st.loto).forEach(id => { if (!loto || id !== loto.id) delete st.loto[id]; });
  const gain = Eco.offline(st, a.priv);
  changed(a, ev);
  return { notes, offlineGain: gain };
}
function publicAccount(a, token, session) {
  const st = ensureState(a);
  return { ok: true, username: a.username, token, state: st ? Eco.snapshot(st) : null, heritage: a.heritage || [], season: season ? season.num : 0, guest: !!a.guest, admin: Admin.isAdmin(a), invisible: !!(Admin.isAdmin(a) && a.invisible),
    notes: (session && session.notes) || [], offlineGain: (session && session.offlineGain) || 0, live: liveInfo(a) };
}

/* ===================================================================
   SAISONS (configuration dans saisons.js)
   À la fin d'une saison : classement final archivé dans le Panthéon,
   titres d'Héritage attribués, puis remise à zéro de tous les comptes.
   =================================================================== */
const Seasons = require('./saisons');
const Eco = require('./economie');
const Stats = require('./stats');
Eco.setSeasonSource(() => (season ? Seasons.seasonConfig(season.num) : null));
const SEASON_FILE = path.join(__dirname, 'season.json');
let metaCol = null;      // collection MongoDB « meta » si configurée
let season = null;       // { num, startAt, endAt }
let hall = [];           // Panthéon : une entrée par saison terminée
let flags = {};          // opérations faites une seule fois (ex. relance de la saison de Noël)

function parisMidnight(day) { // 'AAAA-MM-JJ' -> minuit, heure de Paris
  const [y, m, d] = day.split('-').map(Number), guess = Date.UTC(y, m - 1, d);
  return guess - parisOffsetMs(new Date(guess));
}
function seasonEnd(startAt, num) { // un mois plus tard, à minuit heure de Paris (ou la date de fin fixée dans saisons.js)
  if (process.env.SEASON_TEST_MS) return startAt + Number(process.env.SEASON_TEST_MS); // pour les tests uniquement
  const until = num && Seasons.seasonConfig(num).until;
  if (until && parisMidnight(until) > startAt + 3600000) return parisMidnight(until);
  const l = new Date(startAt + parisOffsetMs(new Date(startAt)));
  const guess = Date.UTC(l.getUTCFullYear(), l.getUTCMonth() + 1, Math.min(l.getUTCDate(), 28));
  return guess - parisOffsetMs(new Date(guess));
}
function publicSeason() {
  if (!season) return null;
  const nx = Seasons.seasonConfig(season.num + 1);
  const admins = new Set(String(process.env.ADMIN_USERS || '').split(',').map(s => lower(s.trim())).filter(Boolean));
  const pubHall = hall.slice(0, 12).map(h => ({ ...h, top: (h.top || []).filter(t => !admins.has(lower(t.username))) })); // Panthéon sans les administrateurs
  return { num: season.num, startAt: season.startAt, endAt: season.endAt, config: Seasons.seasonConfig(season.num), hall: pubHall, serverNow: Date.now(),
    next: { num: season.num + 1, name: nx.name, layout: nx.layout || '' }, relaunch: !!season.relaunch };
}
async function saveMeta() {
  const doc = { _id: 'season', season, hall, flags };
  if (metaCol) await metaCol.replaceOne({ _id: 'season' }, doc, { upsert: true });
  else fs.writeFileSync(SEASON_FILE, JSON.stringify(doc));
}
async function allAccounts() {
  if (mongo) { const list = await mongo.find({}).toArray(); list.forEach(a => { if (!accounts.has(a._id)) accounts.set(a._id, a); }); }
  return [...accounts.values()];
}
const levelOf = state => Seasons.levelFromXp(Number(state && state.xp) || 0);
function addHeritage(a, tag, label, num, id) {
  a.heritage = a.heritage || [];
  if (!a.heritage.some(h => h.id === id)) a.heritage.push({ id, tag, label, season: num, at: Date.now() });
}
/* Clôture une saison (ou la bêta, num = 0) : classement, titres, remise à zéro */
async function closeSeason(num, name, quiet) { // quiet : remise à zéro seule, sans titres ni Panthéon
  const all = await allAccounts();
  const players = all.filter(a => a.state && !Admin.isAdmin(a) && (num === 0 || Number(a.state.season) === num) && (Number(a.state.gamesPlayed) > 0 || Number(a.state.totalClicks) > 0)); // les administrateurs sont hors classement
  const fortune = a => (Number(a.state.balance) || 0) + Eco.bankTotal(a.state); // le coffre de la banque compte dans la fortune
  const ranked = players.slice().sort((x, y) => fortune(y) - fortune(x));
  const short = num === 0 ? 'BÊTA' : `S${num}`, long = num === 0 ? 'de la bêta' : `de la saison ${num}`;
  if (!quiet) ranked.forEach((a, i) => {
    if (num === 0) addHeritage(a, 'PIONNIER BÊTA', 'Pionnier de la bêta', 0, 'beta');
    else addHeritage(a, `JOUEUR ${short}`, `Joueur ${long}`, num, `s${num}-joueur`);
    if (i === 0) addHeritage(a, `CHAMPION ${short}`, `Champion ${long}`, num, `s${num}-champion`);
    else if (i < 3) addHeritage(a, `PODIUM ${short}`, `Podium ${long}`, num, `s${num}-podium`);
    else if (i < 10) addHeritage(a, `TOP 10 ${short}`, `Top 10 ${long}`, num, `s${num}-top10`);
    const lvl = levelOf(a.state);
    if (lvl >= Seasons.MAX_LEVEL) addHeritage(a, `VÉTÉRAN ${short}`, `Niveau ${Seasons.MAX_LEVEL} ${long}`, num, `s${num}-veteran`);
    else if (num > 0 && lvl >= Seasons.PRESTIGE_LEVEL) addHeritage(a, `PRESTIGE ${short}`, `Piste Prestige ${long}`, num, `s${num}-prestige`);
  });
  await Factions.load();
  const factionTop = quiet ? [] : Factions.closeSeason(num, addHeritage, new Map(all.map(a => [a._id, a])));
  if (num === 0) all.forEach(a => addHeritage(a, 'PIONNIER BÊTA', 'Pionnier de la bêta', 0, 'beta')); // tous les comptes de la bêta
  if (!quiet) hall.unshift({ num, name, endedAt: Date.now(), players: players.length, factions: factionTop,
    top: ranked.slice(0, 10).map(a => ({ username: a.username, balance: Math.round(fortune(a) * 100) / 100, level: levelOf(a.state) })) });
  hall.length = Math.min(hall.length, 36);
  const next = num + 1;
  all.forEach(a => {
    if (a.guest && Date.now() - (a.savedAt || a.created || 0) > 30 * 24 * 3600 * 1000) return removeAccount(a._id);
    a.state = null; a.savedAt = Date.now(); a.season = next; persist(a);
  });
  return next;
}
async function initSeasons() {
  try {
    if (mongoDb) { metaCol = mongoDb.collection('meta'); const doc = await metaCol.findOne({ _id: 'season' }); if (doc) { season = doc.season; hall = doc.hall || []; flags = doc.flags || {}; } }
    else { const doc = JSON.parse(fs.readFileSync(SEASON_FILE, 'utf8')); season = doc.season; hall = doc.hall || []; flags = doc.flags || {}; }
  } catch {}
  if (!season) { // première mise en ligne des saisons : la bêta se termine, la saison 1 commence
    const next = await closeSeason(0, 'Bêta');
    const now = Date.now();
    season = { num: next, startAt: now, endAt: seasonEnd(now, next) };
    await saveMeta();
    console.log(`Saison ${season.num} lancée : fin le ${new Date(season.endAt).toLocaleString('fr-FR', { timeZone: 'Europe/Paris' })}`);
  }
  if (!flags.noelRelaunch && season && season.num === 2 && Seasons.seasonConfig(2).layout === 'noel') {
    // Relance de la saison de Noël : retour à la saison 1 pendant une heure, puis lancement automatique
    // (les résultats de la vraie saison 1, déjà au Panthéon, ne sont pas touchés)
    const now = Date.now();
    season = { num: 1, startAt: now, endAt: now + 3600000, relaunch: true };
    flags.noelRelaunch = now;
    await saveMeta();
    console.log(`Saison de Noël relancée : lancement le ${new Date(season.endAt).toLocaleString('fr-FR', { timeZone: 'Europe/Paris' })}`);
  }
  // Lancement de Noël fixé au 4 décembre à 18 h, heure de Saint-Martin (22 h UTC), une seule fois
  const NOEL_AT = Date.parse('2026-12-04T22:00:00Z');
  if (!flags.noelAt18 && flags.noelRelaunch && season && Date.now() < NOEL_AT) {
    if (season.relaunch) season.endAt = NOEL_AT;                                       // compte à rebours encore en cours
    else if (season.num === 2 && Seasons.seasonConfig(2).layout === 'noel') season = { num: 1, startAt: Date.now(), endAt: NOEL_AT, relaunch: true }; // déjà lancé : on revient au compte à rebours
    flags.noelAt18 = true;
    await saveMeta();
    console.log(`Lancement de Noël fixé au ${new Date(NOEL_AT).toLocaleString('fr-FR', { timeZone: 'America/Marigot' })} (heure de Saint-Martin)`);
  }
  await migratePass();
  setInterval(checkSeason, 2000); // vérification légère : le changement de saison tombe à la seconde près
  io.emit('season_info', publicSeason());
}
/* Nouvelle version du pass : remise à zéro du pass de tous les comptes, une seule fois */
async function migratePass() {
  let n = 0;
  for (const a of await allAccounts()) {
    if (a.state && Number(a.state.passVersion) !== Seasons.PASS_VERSION) { Seasons.resetPassState(a.state); persist(a); n++; }
  }
  if (n) console.log(`Pass de saison remis à zéro pour ${n} compte${n > 1 ? 's' : ''} (version ${Seasons.PASS_VERSION})`);
}
let rolling = false;
async function checkSeason() {
  if (!season || rolling || Date.now() < season.endAt) return;
  rolling = true;
  try {
    const ended = season, cfg = Seasons.seasonConfig(ended.num);
    const next = await closeSeason(ended.num, cfg.name, !!ended.relaunch);
    season = { num: next, startAt: ended.endAt, endAt: seasonEnd(Math.max(ended.endAt, Date.now()), next) };
    await saveMeta();
    console.log(`Saison ${ended.num} terminée, saison ${season.num} lancée`);
    io.emit('season_changed', publicSeason());
  } catch (e) { console.error('Changement de saison impossible :', e.message); }
  rolling = false;
}

/* ===================================================================
   CONNEXIONS
   =================================================================== */
/* ===================================================================
   ADMINISTRATION (admin.js)
   =================================================================== */
/* État du serveur et activité des joueurs, pour la page d'administration */
async function serverInfo() {
  const mem = process.memoryUsage(), keys = new Set(Object.values(users).map(u => u.key).filter(Boolean));
  let total = accounts.size;
  if (mongo) { try { total = await mongo.countDocuments(); } catch {} }
  const sum = m => [...m.values()].reduce((t, b) => t + (b.amount || 0), 0);
  const cfg = season && Seasons.seasonConfig(season.num);
  return {
    startedAt: SERVER_STARTED, now: Date.now(), node: process.version, rss: mem.rss, heap: mem.heapUsed,
    storage: mongo ? 'MongoDB' : 'Fichier local', accountsTotal: total, accountsLoaded: accounts.size,
    sockets: io.of('/').sockets.size, online: keys.size,
    guestsOnline: [...keys].filter(k => { const a = accounts.get(k); return a && a.guest; }).length,
    invisible: [...keys].filter(isHidden).length,
    season: season ? { num: season.num, name: cfg ? cfg.name : '', endAt: season.endAt } : null,
    crash: round ? { phase: round.phase, bets: round.bets.size, total: round2(sum(round.bets)) } : null,
    race: race ? { phase: race.phase, bets: race.bets.size, total: round2(sum(race.bets)) } : null,
    duels: duels.size, duelsTotal: round2([...duels.values()].reduce((t, d) => t + d.amount, 0)),
    loto: loto ? { tickets: lotoCount(), players: Object.keys(loto.tickets).length, pot: lotoPot(), drawAt: loto.drawAt } : null,
    winsHour: hourWins.filter(w => Date.now() - w.at < 3600000).length,
    admins: (process.env.ADMIN_USERS || '').split(',').map(x => x.trim()).filter(Boolean)
  };
}
function livePlayers() {
  const byKey = new Map();
  for (const [id, u] of Object.entries(users)) {
    if (!u.key) continue;
    const cur = byKey.get(u.key);
    if (!cur || (u.viewAt || 0) > (cur.viewAt || 0)) byKey.set(u.key, { ...u, devices: (cur ? cur.devices : 0) + 1 });
    else cur.devices++;
  }
  return [...byKey.values()].map(u => {
    const a = accounts.get(u.key), st = (a && a.state) || {}, priv = (a && a.priv) || {}, act = [];
    const cb = round && round.bets.get(u.key); if (cb) act.push({ g: 'crash', amount: cb.amount, cashedAt: cb.cashedAt });
    const rb = race && race.bets.get(u.key); if (rb) act.push({ g: 'course', amount: rb.amount, horse: rb.horse });
    if (priv.mines) act.push({ g: 'mines', amount: priv.mines.bet, found: priv.mines.found, bombs: priv.mines.bombs });
    if (priv.hilo) act.push({ g: 'hilo', amount: priv.hilo.bet, streak: priv.hilo.streak });
    if (priv.bj) act.push({ g: 'blackjack', amount: priv.bj.bet });
    if (priv.scratch) act.push({ g: 'grattage', amount: priv.scratch.bet });
    if (priv.tir) act.push({ g: 'tir' });
    if (priv.luge) act.push({ g: 'descente', amount: priv.luge.bet, since: priv.luge.at });
    if (priv.hotte) act.push({ g: 'hotte', amount: priv.hotte.bet, k: priv.hotte.k });
    if (priv.lac) act.push({ g: 'lac', amount: priv.lac.bet, k: priv.lac.k });
    if (priv.neige) act.push({ g: 'neige', amount: priv.neige.bet, since: priv.neige.at });
    const ar = st.arcade || {};
    if (ar.coffre && ar.coffre.live) act.push({ g: 'coffre', tries: ar.coffre.live.rows.length });
    if (ar.taquin && ar.taquin.live) act.push({ g: 'taquin', moves: ar.taquin.live.moves });
    const open = [...duels.values()].filter(d => d.fromKey === u.key);
    if (open.length) act.push({ g: 'duel', amount: round2(open.reduce((t, d) => t + d.amount, 0)), n: open.length });
    const sx = a ? Stats.ensure(a) : {};
    return {
      lastAction: sx.lastAction || 0, todayMs: (sx.days || {})[new Date().toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' })] || 0, playMs: sx.playMs || 0,
      key: u.key, username: u.username, guest: !!(a && a.guest), admin: Admin.isAdmin(a), invisible: !!(a && a.invisible),
      balance: round2(st.balance || 0), level: Eco.levelOf(Number(st.xp) || 0), games: st.gamesPlayed || 0,
      view: u.view || '', viewAt: u.viewAt || 0, since: u.since || 0, devices: u.devices, activity: act,
      ban: null, mute: a && a.mute ? a.mute : null, online: true, lastSeen: Date.now(), created: (a && a.created) || 0
    };
  }).sort((x, y) => y.activity.length - x.activity.length || (y.viewAt || 0) - (x.viewAt || 0));
}

const Admin = require('./admin')({
  Stats,
  serverInfo, livePlayers, sendOnline, refreshBets: () => { broadcastBets(); broadcastRaceBets(); broadcastLoto(); },
  io, accounts, users, getAccount, allAccounts, persist, removeAccount, ensureState, changed, broadcastList, Eco, Seasons, scryptHash, closeDuel,
  metaCol: () => metaCol, mongo: () => mongo, startBalance,
  seasonCfg: () => (season ? Seasons.seasonConfig(season.num) : null),
  openDuelsOf: key => [...duels.values()].filter(d => d.fromKey === key).map(d => d.id),
  endSeasonNow: async () => { if (!season) throw new Error('Aucune saison en cours.'); season.endAt = Date.now(); await checkSeason(); }
});
const Factions = require('./factions')({
  isAdmin: a => Admin.isAdmin(a),
  io, getAccount, persist, ensureState, changed, Eco,
  metaCol: () => metaCol, seasonNum: () => (season ? season.num : 0),
  isOnline: key => Object.values(users).some(u => u.key === key)
});

io.on('connection', socket => {
  socket.emit('crash_state', { ...publicRound(), history: history.slice(0, 14) });
  socket.emit('crash_bets', betList());
  socket.emit('race_state', publicRace());
  socket.emit('big_wins', bigWins);
  socket.emit('top_hour', topHour());
  socket.emit('duel_list', duelList());
  if (season) socket.emit('season_info', publicSeason());
  socket.emit('race_bets', raceBetList());
  socket.emit('loto_state', lotoPublic());
  sendOnline(socket);

  /* Compte actif de cette connexion (null si non connecté ou remplacé par un autre appareil) */
  const acct = () => { const a = socket.data.account && socket.data.active ? accounts.get(socket.data.account) : null; return a && ensureState(a) ? a : null; };
  const failMsg = (ack, e) => {
    // « aucune partie en cours » : le site se resynchronise (sa partie a déjà été réglée par le serveur)
    if (e instanceof Eco.Fail) return ack({ ok: false, msg: e.message, code: /^Aucune? .+ en cours\.$/.test(e.message) ? 'nogame' : undefined });
    console.error(e);
    ack({ ok: false, msg: 'Erreur du serveur, réessayez.' });
  };

  socket.on('time_sync', (_, ack) => reply(ack)(Date.now()));
  socket.data.connectedAt = Date.now();
  Factions.attach(socket, acct); // factions : création, invitations, cagnotte
  Admin.attach(socket, acct); // outils d'administration (réservés aux comptes de ADMIN_USERS)

  // Le site annonce sa présence : rien d'autre n'est lu (solde et titre viennent du compte)
  socket.on('user_join', () => { const a = acct(); if (a) { users[socket.id] = { ...(users[socket.id] || { since: Date.now(), view: '', viewAt: Date.now() }), username: a.username, key: a._id }; socket.join('u:' + a._id); broadcastList(); } });
  // page ou jeu ouvert par le joueur (affiché aux administrateurs)
  socket.on('presence', data => {
    const u = users[socket.id], v = String((data && data.view) || '');
    if (!u || !allow(socket, 'presence', 300)) return;
    if (/^[a-z-]{2,20}$/.test(v) && v !== u.view) { u.view = v; u.viewAt = Date.now(); }
  });
  // Anciennes versions du site : ces messages ne sont plus écoutés (le solde n'est plus fourni par le navigateur)
  ['update_balance', 'big_win', 'game_win', 'plinko_big', 'place_bet'].forEach(ev => socket.on(ev, () => {}));

  /* ----- Toutes les actions de jeu et d'économie (economie.js) ----- */
  const GAP = { clicks: 250, plinko_drop: 60, mines_pick: 40, taquin_move: 25, coin_play: 150, default: 120 };
  for (const [name, fn] of Object.entries(Eco.ACTIONS)) {
    socket.on(name, (data, ack) => {
      ack = reply(ack);
      const a = acct();
      if (!a) return ack({ ok: false, code: 'auth', msg: 'Connectez-vous d’abord.' });
      if (!allow(socket, 'act:' + name, GAP[name] || GAP.default)) return ack({ ok: false, msg: 'Doucement : une action à la fois.' });
      const ev = [];
      try {
        if (name === 'bank_deposit') a.priv.bankBonus = Factions.bankBonus(a._id); // bonus de taux des factions
        const res = fn(a.state, a.priv, data && typeof data === 'object' ? data : {}, ev);
        Stats.action(a);
        changed(a, ev);
        const st = a.state;
        // les clics arrivent souvent : on ne renvoie que ce qui change
        const out = name === 'clicks' ? { rev: st.rev, balance: st.balance, totalClicks: st.totalClicks, clicker: st.clicker, daily: st.daily, xp: st.xp } : Eco.snapshot(st);
        ack({ ok: true, ...res, st: out });
      } catch (e) { failMsg(ack, e); }
    });
  }

  socket.on('send_message', data => {
    const a = acct();
    const text = clean(data && data.text, 200);
    if (!a || !text || !allow(socket, 'chat', 700)) return;
    const mute = Admin.muteInfo(a);
    if (mute) return socket.emit('admin_notice', { text: `Vous ne pouvez pas écrire dans le tchat${mute.until ? ' pour le moment' : ''}${mute.reason ? ` : ${mute.reason}` : '.'}` });
    a.state.c.chats++;
    io.emit('chat_message', { username: a.username, text, badge: a.state.equippedBadge || '', admin: Admin.isAdmin(a), faction: Factions.badge(a._id) });
  });

  socket.on('send_money', (data, ack) => {
    ack = reply(ack);
    const a = acct();
    if (!a) return ack({ ok: false, msg: 'Connectez-vous avant d’envoyer de l’argent.' });
    if (a.guest) return ack({ ok: false, msg: 'Créez un compte pour envoyer de l’argent.' });
    if (!allow(socket, 'money', 1500)) return ack({ ok: false, msg: 'Attendez un instant entre deux transferts.' });
    const amount = round2(data && data.amount);
    if (!Number.isFinite(amount) || amount < 1) return ack({ ok: false, msg: 'Montant minimum : 1,00 $.' });
    const target = clean(data && data.targetUser, 24);
    if (lower(target) === a._id) return ack({ ok: false, msg: 'Vous ne pouvez pas vous envoyer de l’argent à vous-même.' });
    const ids = socketIdsOf(target), t = ids.length && accounts.get(users[ids[0]].key);
    if (!t || !ensureState(t)) return ack({ ok: false, msg: `${target} n’est pas connecté.` });
    try { Eco.debit(a.state, amount); } catch (e) { return failMsg(ack, e); }
    const fee = round2(amount * TRANSFER_FEE), got = round2(amount - fee); // frais du casino : limite les doubles comptes
    Eco.credit(t.state, got);
    changed(a, []); changed(t, []);
    io.to('u:' + t._id).emit('receive_money', { amount: got, from: a.username, st: Eco.snapshot(t.state) });
    ack({ ok: true, amount: got, sent: amount, fee, to: t.username, st: Eco.snapshot(a.state) });
  });

  /* ----- Handicaps : un joueur en ralentit un autre ----- */
  socket.on('sabotage', (data, ack) => {
    ack = reply(ack);
    const a = acct();
    if (!a) return ack({ ok: false, msg: 'Connectez-vous avant d’envoyer un handicap.' });
    const type = clean(data && data.type, 20), item = SABOTAGES[type];
    if (!item) return ack({ ok: false, msg: 'Handicap inconnu.' });
    if (!allow(socket, 'sabotage', 3000)) return ack({ ok: false, msg: 'Attendez quelques secondes entre deux handicaps.' });
    if (a.state.balance + 0.001 < item.price) return ack({ ok: false, msg: 'Solde insuffisant.' });
    const target = clean(data && data.targetUser, 24);
    if (!target || lower(target) === a._id) return ack({ ok: false, msg: 'Choisissez un autre joueur que vous-même.' });
    const ids = socketIdsOf(target), t = ids.length && accounts.get(users[ids[0]].key);
    if (!t || !ensureState(t)) return ack({ ok: false, msg: `${target} n’est plus connecté.` });
    const key = t._id, now = Date.now();
    const log = (sabotageLog.get(key) || []).filter(x => now - x < SABOTAGE_WINDOW_MS);
    if (log.length >= SABOTAGE_MAX) {
      const wait = Math.ceil((SABOTAGE_WINDOW_MS - (now - log[0])) / 60000);
      return ack({ ok: false, msg: `${t.username} a déjà reçu ${SABOTAGE_MAX} handicaps récemment. Réessayez dans ${wait} min.` });
    }
    log.push(now); sabotageLog.set(key, log);
    Eco.debit(a.state, item.price);
    a.state.c.sabotages++;
    Eco.receiveSabotage(t.state, type, a.username);
    changed(a, []); changed(t, []);
    io.to('u:' + key).emit('sabotaged', { type, from: a.username, st: Eco.snapshot(t.state) });
    ack({ ok: true, to: t.username, st: Eco.snapshot(a.state) });
  });

  /* ----- Aviateur ----- */
  socket.on('crash_bet', (data, ack) => {
    ack = reply(ack);
    const a = acct();
    if (!a) return ack({ ok: false, msg: 'Connectez-vous avant de miser.' });
    if (round.phase !== 'betting') return ack({ ok: false, msg: 'Les mises sont fermées pour cette manche.' });
    const key = a._id;
    if (round.bets.has(key)) return ack({ ok: false, msg: 'Vous avez déjà misé sur cette manche.' });
    const amount = round2(data && data.amount);
    if (!Number.isFinite(amount) || amount < MIN_BET) return ack({ ok: false, msg: `Mise minimum : ${MIN_BET} $.` });
    try { Eco.debit(a.state, amount); } catch (e) { return failMsg(ack, e); }
    let auto = Number(data && data.auto);
    auto = Number.isFinite(auto) && auto >= 1.01 ? floor2(Math.min(auto, 10000)) : 0;
    round.bets.set(key, { username: a.username, key, season: a.state.season, amount, auto, cashedAt: null, payout: 0 });
    changed(a, [{ type: 'bet', game: 'Aviateur', amount }]);
    broadcastBets();
    ack({ ok: true, roundId: round.id, amount, auto, st: Eco.snapshot(a.state) });
  });

  socket.on('crash_cancel', (_, ack) => {
    ack = reply(ack);
    const a = acct();
    if (!a) return ack({ ok: false, msg: 'Non connecté.' });
    if (round.phase !== 'betting') return ack({ ok: false, msg: 'Trop tard : l’avion a décollé.' });
    const b = round.bets.get(a._id);
    if (!b) return ack({ ok: false, msg: 'Aucune mise à annuler.' });
    round.bets.delete(a._id);
    Eco.credit(a.state, b.amount);
    changed(a, []);
    broadcastBets();
    ack({ ok: true, amount: b.amount, st: Eco.snapshot(a.state) });
  });

  socket.on('crash_cashout', (_, ack) => {
    ack = reply(ack);
    const a = acct();
    if (!a) return ack({ ok: false, msg: 'Non connecté.' });
    if (round.phase !== 'running') return ack({ ok: false, msg: 'Trop tard : l’avion a crashé.' });
    const b = round.bets.get(a._id);
    if (!b || b.cashedAt != null) return ack({ ok: false, msg: 'Aucune mise en vol.' });
    const m = multAt(Date.now());
    if (m >= round.point) return ack({ ok: false, msg: 'Trop tard : l’avion a crashé.' });
    cashout(b, m);
    ack({ ok: true, mult: m, payout: b.payout });
  });

  socket.on('crash_result', (data, ack) => {
    ack = reply(ack);
    const a = acct();
    if (!a) return ack({ status: 'unknown' });
    const roundId = clean(data && data.roundId, 20), key = a._id;
    if (round.id === roundId && round.bets.has(key) && round.phase !== 'crashed') {
      const b = round.bets.get(key);
      if (b.cashedAt != null) return ack({ status: 'cashed', mult: b.cashedAt, payout: b.payout });
      return ack({ status: 'active', amount: b.amount, auto: b.auto });
    }
    ack(results.get(`${roundId}:${key}`) || { status: 'unknown' });
  });

  /* ----- Comptes ----- */
  socket.on('account_register', async (data, ack) => {
    ack = reply(ack);
    if (!allow(socket, 'register', 1000)) return ack({ ok: false, msg: 'Doucement : réessayez dans une seconde.' });
    const username = String((data && data.username) || '').replace(/\s+/g, ' ').trim(), pw = String((data && data.password) || '');
    if (!NAME_RE.test(username)) return ack({ ok: false, msg: 'Pseudo invalide : 3 à 16 lettres, chiffres, point, tiret ou tiret bas.' });
    if (/^invit/i.test(username)) return ack({ ok: false, msg: 'Les pseudos commençant par « Invité » sont réservés.' });
    if (pw.length < 6 || pw.length > 200) return ack({ ok: false, msg: 'Mot de passe : 6 caractères minimum.' });
    if (!season) return ack({ ok: false, msg: 'Le serveur démarre : réessayez dans quelques secondes.' });
    const key = lower(username);
    if (await getAccount(key)) return ack({ ok: false, code: 'taken', msg: 'Ce pseudo est déjà pris.' });
    if (!ipAllowed(socket, 'register', 5)) return ack({ ok: false, msg: 'Trop de comptes créés depuis cette connexion : réessayez dans une heure.' });
    const salt = crypto.randomBytes(16).toString('hex');
    // La progression envoyée par le navigateur est ignorée : tout nouveau compte part du solde de départ
    const a = { _id: key, username, salt, hash: await scryptHash(pw, salt), state: null, savedAt: Date.now(), created: Date.now(), tokens: [], heritage: [], season: season.num };
    const token = newToken(a);
    persist(a);
    const session = bindAccount(socket, a);
    ack(publicAccount(a, token, session));
  });

  socket.on('account_login', async (data, ack) => {
    ack = reply(ack);
    if (!allow(socket, 'auth', 1000)) return ack({ ok: false, msg: 'Doucement : réessayez dans une seconde.' });
    const key = lower(String((data && data.username) || '').trim()), pw = String((data && data.password) || '');
    if (tooManyFails(key)) return ack({ ok: false, msg: 'Trop de tentatives : réessayez dans quelques minutes.' });
    const a = await getAccount(key);
    if (!a || a.guest || await scryptHash(pw, a.salt) !== a.hash) { loginFails.get(key).push(Date.now()); return ack({ ok: false, msg: 'Pseudo ou mot de passe incorrect.' }); }
    const ban = Admin.banInfo(a);
    if (ban) return ack({ ok: false, code: 'banned', msg: Admin.banMessage(ban) });
    const token = newToken(a);
    persist(a);
    const session = bindAccount(socket, a);
    ack(publicAccount(a, token, session));
  });

  socket.on('account_resume', async (data, ack) => { // reconnexion automatique avec le jeton de l'appareil
    ack = reply(ack);
    const key = lower(String((data && data.username) || '')), t = String((data && data.token) || '');
    const a = key && t ? await getAccount(key) : null;
    if (!a || !(a.tokens || []).some(x => x.t === tokenHash(t))) return ack({ ok: false, code: 'invalid', msg: 'Session expirée : reconnectez-vous.' });
    const ban = Admin.banInfo(a);
    if (ban) return ack({ ok: false, code: 'banned', msg: Admin.banMessage(ban) });
    const session = bindAccount(socket, a);
    ack(publicAccount(a, t, session));
  });

  // Seuls les réglages d'apparence sont lus (thème, titre porté, gemme, mode rapide), et seulement s'ils sont possédés
  socket.on('account_save', (data, ack) => {
    ack = reply(ack);
    const a = socket.data.account && accounts.get(socket.data.account);
    if (!a) return ack({ ok: false, code: 'auth' });
    if (!socket.data.active) return ack({ ok: false, code: 'replaced' });
    if (!ensureState(a)) return ack({ ok: false, msg: 'Le serveur démarre.' });
    const sent = data && data.state;
    if (sent && season && Number(sent.season) && Number(sent.season) !== season.num) return ack({ ok: false, code: 'season' });
    const before = JSON.stringify([a.state.theme, a.state.equippedBadge, a.state.coinSkin, a.state.fast]);
    Eco.applyCosmetics(a.state, sent, a.heritage);
    if (JSON.stringify([a.state.theme, a.state.equippedBadge, a.state.coinSkin, a.state.fast]) !== before) broadcastList();
    persist(a);
    ack({ ok: true, savedAt: Date.now() });
  });

  socket.on('account_logout', (data, ack) => {
    ack = reply(ack);
    const a = socket.data.account && accounts.get(socket.data.account), t = String((data && data.token) || '');
    if (a && t) { a.tokens = (a.tokens || []).filter(x => x.t !== tokenHash(t)); persist(a); }
    if (a) closeSession(socket, a);
    socket.data.account = null; socket.data.active = false;
    ack({ ok: true });
  });

  socket.on('account_password', async (data, ack) => {
    ack = reply(ack);
    const a = socket.data.account && accounts.get(socket.data.account);
    if (!a || !socket.data.active) return ack({ ok: false, msg: 'Connectez-vous d’abord.' });
    if (!allow(socket, 'auth', 1000)) return ack({ ok: false, msg: 'Doucement : réessayez dans une seconde.' });
    if (await scryptHash(String((data && data.old) || ''), a.salt) !== a.hash) return ack({ ok: false, msg: 'Mot de passe actuel incorrect.' });
    const pw = String((data && data.password) || '');
    if (pw.length < 6 || pw.length > 200) return ack({ ok: false, msg: 'Nouveau mot de passe : 6 caractères minimum.' });
    a.salt = crypto.randomBytes(16).toString('hex');
    a.hash = await scryptHash(pw, a.salt);
    const token = newToken(a); a.tokens = a.tokens.slice(-1); // les autres appareils devront se reconnecter
    persist(a);
    ack({ ok: true, token });
  });

  /* ----- Invités : comptes temporaires sur le serveur, transformables en vrais comptes ----- */
  socket.on('account_guest', async (data, ack) => {
    ack = reply(ack);
    if (!allow(socket, 'register', 1000)) return ack({ ok: false, msg: 'Doucement : réessayez dans une seconde.' });
    if (!season) return ack({ ok: false, msg: 'Le serveur démarre : réessayez dans quelques secondes.' });
    if (!ipAllowed(socket, 'guest', 5)) return ack({ ok: false, msg: 'Trop de parties invité créées depuis cette connexion : réessayez dans une heure.' });
    let username = '', key = '';
    for (let i = 0; i < 20; i++) {
      username = 'Invité_' + crypto.randomInt(100000, 1000000);
      key = lower(username);
      if (!(await getAccount(key))) break;
    }
    const a = { _id: key, username, guest: true, salt: '', hash: '', state: null, savedAt: Date.now(), created: Date.now(), tokens: [], heritage: [], season: season.num };
    const token = newToken(a);
    persist(a);
    const session = bindAccount(socket, a);
    ack(publicAccount(a, token, session));
  });

  socket.on('account_claim', async (data, ack) => { // un invité choisit un pseudo et un mot de passe : sa partie est conservée
    ack = reply(ack);
    const g = socket.data.account && accounts.get(socket.data.account);
    if (!g || !g.guest || !socket.data.active) return ack({ ok: false, msg: 'Aucune partie invité à transférer.' });
    if (!allow(socket, 'register', 1000)) return ack({ ok: false, msg: 'Doucement : réessayez dans une seconde.' });
    const username = String((data && data.username) || '').replace(/\s+/g, ' ').trim(), pw = String((data && data.password) || '');
    if (!NAME_RE.test(username)) return ack({ ok: false, msg: 'Pseudo invalide : 3 à 16 lettres, chiffres, point, tiret ou tiret bas.' });
    if (/^invit/i.test(username)) return ack({ ok: false, msg: 'Les pseudos commençant par « Invité » sont réservés.' });
    if (pw.length < 6 || pw.length > 200) return ack({ ok: false, msg: 'Mot de passe : 6 caractères minimum.' });
    const key = lower(username);
    if (await getAccount(key)) return ack({ ok: false, code: 'taken', msg: 'Ce pseudo est déjà pris.' });
    if (round.bets.has(g._id) || race.bets.has(g._id) || [...duels.values()].some(d => d.fromKey === g._id)) return ack({ ok: false, msg: 'Attendez la fin de vos mises en cours (Aviateur, Course, Duels) avant de créer votre compte.' });
    const salt = crypto.randomBytes(16).toString('hex');
    const a = { _id: key, username, salt, hash: await scryptHash(pw, salt), state: g.state, priv: g.priv, eco: g.eco, stats: g.stats, savedAt: Date.now(), created: g.created || Date.now(), tokens: [], heritage: g.heritage || [], season: g.season };
    const token = newToken(a);
    persist(a);
    if (loto.tickets[g._id]) { loto.tickets[key] = { ...loto.tickets[g._id], username }; delete loto.tickets[g._id]; saveLoto(); }
    removeAccount(g._id);
    socket.leave('u:' + g._id);
    const session = bindAccount(socket, a);
    ack(publicAccount(a, token, session));
  });

  /* ----- Duels ----- */
  socket.on('duel_create', (data, ack) => {
    ack = reply(ack);
    const a = acct();
    if (!a) return ack({ ok: false, msg: 'Connectez-vous avant de lancer un duel.' });
    if (!allow(socket, 'duel', 1500)) return ack({ ok: false, msg: 'Attendez un instant entre deux défis.' });
    const amount = round2(data && data.amount), key = a._id;
    if (!Number.isFinite(amount) || amount < DUEL_MIN) return ack({ ok: false, msg: `Mise minimum : ${DUEL_MIN} $.` });
    if (amount > a.state.balance + 0.001) return ack({ ok: false, msg: 'Solde insuffisant.' });
    if ([...duels.values()].filter(d => d.fromKey === key).length >= DUEL_MAX_OPEN) return ack({ ok: false, msg: `${DUEL_MAX_OPEN} défis ouverts au maximum.` });
    let toKey = null, toName = null;
    const target = clean(data && data.target, 24);
    if (target) {
      const ids = socketIdsOf(target);
      if (!ids.length) return ack({ ok: false, msg: `${target} n’est pas connecté.` });
      if (lower(target) === key) return ack({ ok: false, msg: 'Vous ne pouvez pas vous défier vous-même.' });
      toKey = users[ids[0]].key; toName = users[ids[0]].username;
    }
    Eco.debit(a.state, amount);
    const d = { id: crypto.randomBytes(6).toString('hex'), from: a.username, fromKey: key, toKey, toName, amount, season: a.state.season, at: Date.now() };
    duels.set(d.id, d);
    changed(a, []);
    broadcastDuels();
    if (toKey) io.to('u:' + toKey).emit('duel_invite', { id: d.id, from: d.from, amount });
    ack({ ok: true, id: d.id, amount, st: Eco.snapshot(a.state) });
  });

  socket.on('duel_cancel', (data, ack) => {
    ack = reply(ack);
    const a = acct(), d = duels.get(clean(data && data.id, 20));
    if (!a || !d || d.fromKey !== a._id) return ack({ ok: false, msg: 'Ce défi n’est plus ouvert.' });
    closeDuel(d.id, 'cancelled');
    ack({ ok: true, amount: d.amount });
  });

  socket.on('duel_accept', (data, ack) => {
    ack = reply(ack);
    const a = acct();
    if (!a) return ack({ ok: false, msg: 'Connectez-vous avant d’accepter un duel.' });
    const d = duels.get(clean(data && data.id, 20)), key = a._id;
    if (!d) return ack({ ok: false, msg: 'Ce duel n’est plus disponible.' });
    if (d.fromKey === key) return ack({ ok: false, msg: 'Vous ne pouvez pas accepter votre propre défi.' });
    if (d.toKey && d.toKey !== key) return ack({ ok: false, msg: `Ce duel est réservé à ${d.toName}.` });
    if (d.amount > a.state.balance + 0.001) return ack({ ok: false, msg: 'Solde insuffisant pour relever ce défi.' });
    const c = accounts.get(d.fromKey);
    if (!socketIdsOf(d.from).length || !c || !c.state || c.state.season !== d.season) { closeDuel(d.id, 'cancelled'); return ack({ ok: false, msg: `${d.from} n’est plus connecté : duel annulé.` }); }
    duels.delete(d.id); // retiré tout de suite : personne d'autre ne peut l'accepter
    Eco.debit(a.state, d.amount);
    const creatorWins = crypto.randomInt(0, 2) === 0;
    const r = { id: d.id, status: 'done', a: d.from, b: a.username, winner: creatorWins ? d.from : a.username, loser: creatorWins ? a.username : d.from, amount: d.amount, pot: round2(d.amount * 2 * (1 - DUEL_RAKE)), at: Date.now() };
    duelResults.set(d.id, r); keepResults();
    for (const [acc, won] of [[c, creatorWins], [a, !creatorWins]]) {
      const ev = [];
      if (won) acc.state.c.duelWins++;
      Eco.settle(acc.state, ev, 'Duel', d.amount, won ? round2(d.amount * 2 * (1 - DUEL_RAKE)) : 0, won ? 2 * (1 - DUEL_RAKE) : 0, { raw: true }); // ni boost ni handicap ; 5 % pour le casino
      changed(acc, ev);
    }
    ack({ ok: true, ...r, st: Eco.snapshot(a.state) });
    io.to('u:' + d.fromKey).emit('duel_result', { ...r, st: Eco.snapshot(c.state) });
    io.emit('chat_message', { system: true, text: `Duel : ${r.winner} bat ${r.loser} et remporte ${money2(r.amount * 2 * (1 - DUEL_RAKE))}.` });
    broadcastDuels();
  });

  socket.on('duel_status', (data, ack) => {
    ack = reply(ack);
    const ids = Array.isArray(data && data.ids) ? data.ids.slice(0, 20).map(x => clean(x, 20)) : [];
    ack({ ok: true, list: ids.map(id => duels.has(id) ? { id, status: 'open' } : duelResults.get(id) || { id, status: 'unknown' }) });
  });

  /* ----- Loto quotidien ----- */
  socket.on('loto_buy', (data, ack) => {
    ack = reply(ack);
    const a = acct();
    if (!a) return ack({ ok: false, msg: 'Connectez-vous avant d’acheter des tickets.' });
    if (!allow(socket, 'loto', 800)) return ack({ ok: false, msg: 'Doucement : un achat à la fois.' });
    const count = Math.floor(Number(data && data.count));
    if (!(count >= 1 && count <= LOTO_MAX_TICKETS)) return ack({ ok: false, msg: 'Nombre de tickets invalide.' });
    const key = a._id, cur = loto.tickets[key] ? loto.tickets[key].n : 0;
    if (cur + count > LOTO_MAX_TICKETS) return ack({ ok: false, msg: `${LOTO_MAX_TICKETS} tickets au maximum par tirage (vous en avez ${cur}).` });
    const cost = count * LOTO_PRICE;
    try { Eco.debit(a.state, cost); } catch (e) { return failMsg(ack, e); }
    loto.tickets[key] = { username: a.username, n: cur + count };
    const st = a.state, t = st.loto[loto.id] || { n: 0, paid: 0 };
    st.loto[loto.id] = { n: cur + count, paid: round2(t.paid + cost) };
    st.c.lotoTickets += count;
    Eco.xpAdd(st, Eco.XP_TICKET * count);
    changed(a, []);
    saveLoto();
    broadcastLoto();
    ack({ ok: true, drawId: loto.id, count, total: cur + count, cost, st: Eco.snapshot(st) });
  });

  // Les gains du loto sont versés au moment du tirage : ceci ne sert plus qu'à afficher le résultat
  socket.on('loto_result', (data, ack) => {
    ack = reply(ack);
    const a = acct();
    if (!a) return ack({ ok: false });
    const id = clean(data && data.drawId, 24);
    if (id === loto.id) return ack({ status: 'open' });
    const r = lotoClaims[id] && lotoClaims[id][a._id];
    ack(r ? { status: 'drawn', win: r.win, tickets: r.tickets, paid: true } : { status: 'unknown' });
  });

  /* ----- Course de chevaux ----- */
  socket.on('race_bet', (data, ack) => {
    ack = reply(ack);
    const a = acct();
    if (!a) return ack({ ok: false, msg: 'Connectez-vous avant de parier.' });
    if (race.phase !== 'betting') return ack({ ok: false, msg: 'Les paris sont fermés pour cette course.' });
    const key = a._id;
    if (race.bets.has(key)) return ack({ ok: false, msg: 'Vous avez déjà parié sur cette course.' });
    const horse = Number(data && data.horse);
    if (!Number.isInteger(horse) || horse < 0 || horse >= RACE_HORSES) return ack({ ok: false, msg: 'Cheval inconnu.' });
    const amount = round2(data && data.amount);
    if (!Number.isFinite(amount) || amount < RACE_MIN_BET) return ack({ ok: false, msg: `Mise minimum : ${RACE_MIN_BET} $.` });
    try { Eco.debit(a.state, amount); } catch (e) { return failMsg(ack, e); }
    race.bets.set(key, { username: a.username, key, season: a.state.season, horse, amount });
    changed(a, [{ type: 'bet', game: 'Course', amount }]);
    broadcastRaceBets();
    ack({ ok: true, raceId: race.id, horse, amount, odds: race.odds[horse], st: Eco.snapshot(a.state) });
  });

  socket.on('race_cancel', (_, ack) => {
    ack = reply(ack);
    const a = acct();
    if (!a) return ack({ ok: false, msg: 'Non connecté.' });
    if (race.phase !== 'betting') return ack({ ok: false, msg: 'Trop tard : la course est partie.' });
    const b = race.bets.get(a._id);
    if (!b) return ack({ ok: false, msg: 'Aucun pari à annuler.' });
    race.bets.delete(a._id);
    Eco.credit(a.state, b.amount);
    changed(a, []);
    broadcastRaceBets();
    ack({ ok: true, amount: b.amount, st: Eco.snapshot(a.state) });
  });

  socket.on('race_result', (data, ack) => {
    ack = reply(ack);
    const a = acct();
    if (!a) return ack({ status: 'unknown' });
    const raceId = clean(data && data.raceId, 20), key = a._id;
    if (race.id === raceId && race.bets.has(key) && race.phase !== 'finished') {
      const b = race.bets.get(key);
      return ack({ status: 'active', horse: b.horse, amount: b.amount, odds: race.odds[b.horse] });
    }
    ack(raceResults.get(`${raceId}:${key}`) || { status: 'unknown' });
  });

  socket.on('disconnect', () => {
    const gone = users[socket.id];
    delete users[socket.id];
    const a = socket.data.active && socket.data.account && accounts.get(socket.data.account);
    if (a) closeSession(socket, a);
    if (gone && !socketIdsOf(gone.username).length) {
      for (const d of [...duels.values()]) if (d.fromKey === gone.key) closeDuel(d.id, 'cancelled');
    }
    broadcastList();
    // Les mises de l'Aviateur et de la Course restent actives : elles sont réglées même hors ligne.
  });
});

/* Fin de session (déconnexion, fermeture du site) : parties en cours réglées, revenus arrêtés */
function closeSession(socket, a) {
  if (!a.state) return;
  for (const [id, s] of io.of('/').sockets) if (id !== socket.id && s.data.account === a._id && s.data.active) return; // un autre onglet reste ouvert
  const ev = [];
  Eco.accrue(a.state, a.priv || (a.priv = {}));
  Eco.resolveActive(a.state, a.priv, ev);
  a.state.lastSeen = Date.now();
  changed(a, ev);
}

/* Revenus automatiques des joueurs connectés, chaque seconde */
const quietDirty = new Set();
let incomeTicks = 0;
setInterval(() => {
  const now = Date.now(), done = new Set();
  let any = false;
  for (const s of io.of('/').sockets.values()) {
    const a = s.data.active && s.data.account && accounts.get(s.data.account);
    if (!a || done.has(a._id) || !a.state || !season || a.state.season !== season.num) continue;
    done.add(a._id);
    Stats.tick(a, s, (users[s.id] || {}).view, 1000); // temps de jeu
    a.priv = a.priv || {};
    const got = Eco.accrue(a.state, a.priv, now);
    a.state.lastSeen = now;
    quietDirty.add(a._id);
    if (got > 0) {
      Eco.touch(a.state); any = true;
      const st = a.state;
      s.emit('eco_patch', { rev: st.rev, balance: st.balance, clicker: st.clicker });
    }
  }
  if (any && ++incomeTicks % 3 === 0) broadcastList(); // classement mis à jour toutes les 3 s
}, 1000);
setInterval(() => { quietDirty.forEach(id => { const a = accounts.get(id); if (a) persist(a); }); quietDirty.clear(); }, 15000);

startBetting();
startRaceBetting();
initAccounts().then(initSeasons).then(() => Factions.load());

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Serveur en écoute sur le port ${PORT}`))
