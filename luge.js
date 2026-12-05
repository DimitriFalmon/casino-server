/* ===================================================================
   LA DESCENTE : simulation de la piste de luge
   Le même code tourne sur le site (pour jouer) et sur le serveur (pour
   vérifier la partie) : la piste vient d'une graine tirée par le serveur
   et le site n'envoie que les coups de volant. Le serveur rejoue la
   descente et décide seul s'il y a eu un choc.
   Uniquement des opérations simples (+ - * /) : le résultat est
   identique au bit près sur tous les navigateurs et sur Node.
   =================================================================== */
const Luge = (() => {
  const HZ = 60;                       // pas de simulation : 60 par seconde
  const EDGE = 0.9;                    // bords de la piste (de -0,9 à 0,9)
  const TURN = 0.12, CENTER = 0.88;    // direction : vitesse de braquage, retour au centre quand on lâche
  const LAT = 0.03, GRIP = 0.35;        // glisse : vitesse latérale maximale et adhérence des patins
  const HIT = 0.13;                    // distance de choc entre la luge et un sapin
  const AHEAD = 110;                   // la piste est préparée 110 m devant la luge
  const MAX_MULT = 50;                 // arrivée : ×50
  const MAX_BET = 10000;
  const GIFT = 0.03, GIFT_R = 0.12;      // cadeau ramassé : +0,03 au multiplicateur

  function rng(seed) { // mulberry32 : entiers uniquement
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const speed = tick => Math.min(16 + 0.6 * (tick / HZ), 48);              // mètres par seconde
  const multAt = tick => { const t = tick / HZ; return Math.min(MAX_MULT, Math.floor((0.4 + 0.035 * t + 0.0012 * t * t) * 100) / 100); };
  const total = (tick, gifts) => Math.min(MAX_MULT, Math.round((multAt(tick) + (gifts || 0) * GIFT) * 100) / 100);
  let FINISH = 0; while (multAt(FINISH) < MAX_MULT) FINISH += HZ / 4;      // tick de l'arrivée (environ 3 min 10)
  while (FINISH > 0 && multAt(FINISH - 1) >= MAX_MULT) FINISH--;

  function create(seed) {
    const r = rng(seed), g = rng((seed ^ 0x5bd1e995) >>> 0); // deux tirages séparés : sapins et cadeaux
    const s = { tick: 0, x: 0, vx: 0, h: 0, z: 0, near: 0, gifts: 0, crashed: false, hitTree: null, rows: [], nextZ: 28, k: 0, c: 0 };
    function spawn() {
      while (s.nextZ < s.z + AHEAD) {
        const d = Math.min(1, s.k / 80);                                  // difficulté de 0 à 1
        const w = 0.62 - 0.34 * d;                                         // couloir toujours libre
        const gap = 10 - 3.5 * d;                                            // mètres jusqu'à la rangée suivante
        const secs = gap / speed(s.tick + (s.nextZ - s.z) / speed(s.tick) * HZ);
        const shift = Math.min(0.55, 1.1 * secs);
        s.c += (r() * 2 - 1) * shift;
        const lo = -EDGE + w / 2, hi = EDGE - w / 2;
        if (s.c < lo) s.c = lo; if (s.c > hi) s.c = hi;
        const n = 3 + Math.floor(d * 4) + (r() < 0.4 ? 1 : 0), trees = [];
        for (let i = 0; i < n; i++) {
          for (let tries = 0; tries < 8; tries++) {
            const x = (r() * 2 - 1) * 1.02;
            const tz = s.nextZ + (r() * 2 - 1) * 1.5;
            if (x > s.c - w / 2 - HIT && x < s.c + w / 2 + HIT) continue;  // jamais dans le couloir
            trees.push({ x, z: tz, h: 0.8 + r() * 0.5 });
            break;
          }
        }
        // un cadeau entre deux rangées, parfois loin du couloir sûr : à vous de juger s'il vaut le détour
        const gift = g() < 0.3 ? { x: (g() * 2 - 1) * 0.82, z: s.nextZ + gap * 0.5, taken: false } : null;
        s.rows.push({ z: s.nextZ, c: s.c, w, trees, gift });
        s.nextZ += gap; s.k++;
      }
    }
    function step(input) { // input : -1 gauche, 0 tout droit, 1 droite
      if (s.crashed) return;
      // braquage progressif : on contre-braque deux fois plus vite, et la luge se redresse seule
      if (input) { s.h += input * (input * s.h < 0 ? TURN * 2 : TURN); if (s.h > 1) s.h = 1; if (s.h < -1) s.h = -1; }
      else s.h = s.h * CENTER;
      // les patins ne suivent pas tout de suite : la luge glisse avant de mordre la neige
      s.vx = s.vx * (1 - GRIP) + s.h * LAT * GRIP;
      s.x += s.vx;
      // rebord de neige : on rebondit un peu au lieu de s'arrêter net
      if (s.x > EDGE) { s.x = EDGE; s.vx = -s.vx * 0.35; s.h = s.h * 0.3; }
      if (s.x < -EDGE) { s.x = -EDGE; s.vx = -s.vx * 0.35; s.h = s.h * 0.3; }
      const z0 = s.z;
      s.z += speed(s.tick) / HZ;
      s.tick++;
      spawn();
      for (const row of s.rows) {
        if (row.z - 3 > s.z && !(row.gift && row.gift.z - 3 <= s.z)) break;
        for (const t of row.trees) {
          if (t.z > z0 && t.z <= s.z) {
            const dx = s.x - t.x;
            if (dx < HIT && dx > -HIT) { s.crashed = true; s.hitTree = t; return; }
            if (dx < HIT + 0.07 && dx > -HIT - 0.07) s.near++; // frôlé (pour l'affichage seulement)
          }
        }
        const gf = row.gift;
        if (gf && !gf.taken && gf.z > z0 && gf.z <= s.z) { const dx = s.x - gf.x; if (dx < GIFT_R && dx > -GIFT_R) { gf.taken = true; s.gifts++; } }
      }
      while (s.rows.length && s.rows[0].z < s.z - 12) s.rows.shift();
    }
    spawn();
    s.step = step;
    return s;
  }

  /* Rejoue une descente : inputs = [[tick, -1|0|1], ...] triés par tick */
  function replay(seed, inputs, ticks) {
    const s = create(seed);
    let i = 0, cur = 0;
    const list = Array.isArray(inputs) ? inputs : [];
    while (s.tick < ticks && !s.crashed) {
      while (i < list.length && Array.isArray(list[i]) && Number(list[i][0]) <= s.tick) { const v = Number(list[i][1]); cur = v > 0 ? 1 : v < 0 ? -1 : 0; i++; }
      s.step(cur);
    }
    return { crashed: s.crashed, tick: s.tick, gifts: s.gifts };
  }

  return { HZ, EDGE, HIT, MAX_MULT, MAX_BET, FINISH, GIFT, speed, multAt, total, create, replay };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = Luge;
