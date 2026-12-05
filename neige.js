/* ===================================================================
   BATAILLE DE BOULES DE NEIGE : programme des cibles
   Le même code tourne sur le site (pour jouer) et sur le serveur (pour
   vérifier) : la graine vient du serveur, le site n'envoie que ses tirs
   (instant, abri visé), et le serveur rejoue la partie.
   Uniquement des entiers et des opérations simples : résultat identique
   partout.
   =================================================================== */
const Neige = (() => {
  const DUR = 45000;      // durée d'une partie (ms)
  const HOLES = 7;        // abris d'où surgissent les cibles
  const LIVES = 3;        // bonshommes de neige touchés avant de tout perdre
  const COOL = 220;       // délai minimal entre deux boules (ms)
  const MAX_MULT = 5, MAX_BET = 5000;

  function rng(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  // multiplicateur selon le score : il faut 34 points pour rentrer dans sa mise
  const multAt = score => Math.min(MAX_MULT, Math.floor(Math.max(0, score - 14) * 5) / 100);

  function schedule(seed) {
    const r = rng(seed), ev = [], busyUntil = Array(HOLES).fill(0);
    let t = 1100;
    while (t < DUR - 900) {
      const k = t / DUR;                                        // de 0 à 1 : la partie s'accélère
      const roll = r(), type = roll < 0.17 ? 'bonhomme' : roll < 0.28 ? 'or' : 'cible';
      const up = Math.floor((1500 - 650 * k) * (type === 'or' ? 0.7 : type === 'bonhomme' ? 1.15 : 1));
      let hole = Math.floor(r() * HOLES), tries = 0;
      while (busyUntil[hole] > t && tries < HOLES) { hole = (hole + 1) % HOLES; tries++; }
      if (busyUntil[hole] <= t) { ev.push({ id: ev.length, t, end: t + up, hole, type }); busyUntil[hole] = t + up + 180; }
      t += Math.floor(860 - 470 * k + r() * 220);
    }
    return ev;
  }

  /* Rejoue les tirs : shots = [[ms, abri], ...] triés par instant ; until = fin de la partie */
  function replay(seed, shots, until) {
    const ev = schedule(seed), hit = new Set();
    let score = 0, lives = LIVES, busted = false, last = -COOL, n = 0, golds = 0, bonh = 0;
    const list = (Array.isArray(shots) ? shots : []).slice(0, 600);
    for (const s of list) {
      if (!Array.isArray(s)) continue;
      const ts = Math.floor(Number(s[0])), h = Math.floor(Number(s[1]));
      if (!(ts >= 0) || ts > until || ts > DUR || !(h >= 0 && h < HOLES)) continue;
      if (ts < last + COOL) continue;
      last = ts; n++;
      const e = ev.find(x => x.hole === h && x.t <= ts && ts < x.end && !hit.has(x.id));
      if (!e) continue;
      hit.add(e.id);
      if (e.type === 'bonhomme') { lives--; bonh++; if (lives <= 0) { busted = true; break; } }
      else { score += e.type === 'or' ? 3 : 1; if (e.type === 'or') golds++; }
    }
    return { score, lives, busted, shots: n, hits: hit.size, golds, bonh, mult: busted ? 0 : multAt(score) };
  }

  return { DUR, HOLES, LIVES, COOL, MAX_MULT, MAX_BET, multAt, schedule, replay };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = Neige;
