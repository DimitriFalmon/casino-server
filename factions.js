/* ===================================================================
   FACTIONS DE CARAT
   Des équipes de joueurs qui remplissent ensemble une cagnotte. La
   faction la plus riche de la saison gagne ; les trois premières
   reçoivent un titre d'Héritage pour tous leurs membres.
   - créer une faction coûte 500 000 $ ;
   - le chef et les officiers invitent des joueurs ;
   - l'argent versé dans la cagnotte ne peut plus en sortir ;
   - la cagnotte débloque des paliers (plus de places, bonus de banque) ;
   - les factions restent d'une saison à l'autre, la cagnotte repart de zéro.
   =================================================================== */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FILE = path.join(__dirname, 'factions.json');
const CREATE_PRICE = 500000;
const BASE_SEATS = 10;
const INVITE_MS = 7 * 24 * 3600 * 1000;
const TIERS = [ // cagnotte minimale, nom, places, bonus de taux de la banque (en points de %)
  { min: 0, name: 'Fondée', seats: 10, bank: 0 },
  { min: 1e6, name: 'Bronze', seats: 12, bank: 0.25 },
  { min: 1e7, name: 'Argent', seats: 15, bank: 0.5 },
  { min: 1e8, name: 'Or', seats: 20, bank: 0.75 },
  { min: 1e9, name: 'Platine', seats: 25, bank: 1 },
  { min: 1e10, name: 'Diamant', seats: 30, bank: 1.25 },
  { min: 1e11, name: 'Légende', seats: 40, bank: 1.5 }
];
const ROLES = ['chef', 'officier', 'membre'];
const NAME_RE = /^[\p{L}\p{N} '’_.\-]{3,24}$/u;
const TAG_RE = /^[A-Z0-9]{2,4}$/;
const PLACES = ['1RE', '2E', '3E'];

module.exports = function setupFactions(ctx) {
  const { io, getAccount, persist, ensureState, changed, Eco } = ctx;
  const lower = s => String(s || '').toLowerCase();
  const clean = (v, max) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '');
  const r2 = n => Math.round(Number(n) * 100) / 100;
  let list = [];                 // toutes les factions
  const byMember = new Map();    // pseudo en minuscules -> faction
  let loaded = false, saveTimer = null;

  const seasonNum = () => ctx.seasonNum() || 0;
  const treasury = f => (f.treasury && f.treasury.season === seasonNum() ? f.treasury.amount : 0);
  const tierOf = f => { const t = treasury(f); let i = 0; TIERS.forEach((x, k) => { if (t >= x.min) i = k; }); return i; };
  const seats = f => TIERS[tierOf(f)].seats;
  const reindex = () => { byMember.clear(); list.forEach(f => f.members.forEach(m => byMember.set(m.key, f))); };
  const mine = key => byMember.get(key) || null;
  const member = (f, key) => f.members.find(m => m.key === key);
  const fail = msg => { const e = new Error(msg); e.user = true; throw e; };

  async function load() {
    if (loaded) return; loaded = true;
    try {
      const col = ctx.metaCol();
      if (col) { const doc = await col.findOne({ _id: 'factions' }); if (doc && Array.isArray(doc.list)) list = doc.list; }
      else list = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    } catch {}
    reindex();
    console.log(`Factions : ${list.length} chargée${list.length > 1 ? 's' : ''}`);
  }
  function save() {
    if (saveTimer) return;
    saveTimer = setTimeout(async () => {
      saveTimer = null;
      const col = ctx.metaCol();
      try {
        if (col) await col.replaceOne({ _id: 'factions' }, { _id: 'factions', list }, { upsert: true });
        else fs.writeFileSync(FILE, JSON.stringify(list));
      } catch (e) { console.error('Factions : sauvegarde impossible :', e.message); }
    }, 1000);
  }
  function addLog(f, text) { f.log = f.log || []; f.log.unshift({ at: Date.now(), text }); f.log.length = Math.min(f.log.length, 40); }
  function notify(f, extra) { // les membres connectés rechargent la page des factions
    f.members.forEach(m => io.to('u:' + m.key).emit('faction_changed', { id: f.id }));
    (extra || []).forEach(k => io.to('u:' + k).emit('faction_changed', { id: f.id }));
  }
  const pruneInvites = f => { f.invites = (f.invites || []).filter(i => Date.now() - i.at < INVITE_MS && !mine(i.key)); };

  /* ----- Vues envoyées au site ----- */
  function summary(f, rank) {
    const t = tierOf(f);
    return { id: f.id, name: f.name, tag: f.tag, color: f.color, treasury: r2(treasury(f)), tier: t, members: f.members.length, seats: seats(f), rank, chief: (f.members.find(m => m.role === 'chef') || {}).username || '' };
  }
  function ranking() {
    return list.slice().sort((a, b) => treasury(b) - treasury(a) || a.createdAt - b.createdAt).map((f, i) => summary(f, i + 1));
  }
  function detail(f, key) {
    const rank = ranking().findIndex(x => x.id === f.id) + 1, me = member(f, key);
    pruneInvites(f);
    return {
      ...summary(f, rank), createdAt: f.createdAt, motto: f.motto || '',
      list: f.members.map(m => ({ username: m.username, role: m.role, joinedAt: m.joinedAt, given: m.season === seasonNum() ? r2(m.given || 0) : 0, online: !!ctx.isOnline(m.key) }))
        .sort((a, b) => ROLES.indexOf(a.role) - ROLES.indexOf(b.role) || b.given - a.given),
      invites: me && me.role !== 'membre' ? f.invites.map(i => ({ username: i.username, by: i.by, at: i.at })) : [],
      log: me ? (f.log || []).slice(0, 25) : [],
      myRole: me ? me.role : null
    };
  }
  function bankBonus(key) { const f = mine(key); return f ? TIERS[tierOf(f)].bank / 100 : 0; }
  function badge(key) { const f = mine(key); return f ? { tag: f.tag, color: f.color } : null; }

  /* ----- Fin de saison : titres pour les trois premières, cagnottes remises à zéro ----- */
  function closeSeason(num, addHeritage, accountsByKey) {
    const top = ranking().filter(f => f.treasury > 0).slice(0, 3);
    top.forEach((s, i) => {
      const f = list.find(x => x.id === s.id);
      f.members.forEach(m => { const a = accountsByKey.get(m.key); if (a) addHeritage(a, `${PLACES[i]} FACTION S${num}`, `${i + 1}${i ? 'e' : 're'} faction de la saison ${num} (${f.name})`, num, `s${num}-faction`); });
      addLog(f, `Fin de la saison ${num} : ${i + 1}${i ? 'e' : 're'} place avec ${s.treasury.toLocaleString('fr-FR')} $. Chaque membre reçoit un titre.`);
    });
    list.forEach(f => { f.treasury = { season: num + 1, amount: 0 }; f.members.forEach(m => { m.given = 0; m.season = num + 1; }); });
    save();
    return top.map(s => ({ name: s.name, tag: s.tag, treasury: s.treasury, members: s.members }));
  }

  /* ----- Actions des joueurs ----- */
  const OPS = {
    async get(a) {
      const f = mine(a._id);
      const invites = list.filter(x => { pruneInvites(x); return x.invites.some(i => i.key === a._id); })
        .map(x => ({ id: x.id, name: x.name, tag: x.tag, by: x.invites.find(i => i.key === a._id).by, members: x.members.length, treasury: r2(treasury(x)), tier: tierOf(x) }));
      return { mine: f ? detail(f, a._id) : null, invites, ranking: ranking().slice(0, 30), tiers: TIERS, price: CREATE_PRICE, baseSeats: BASE_SEATS };
    },
    async view(a, d) {
      const f = list.find(x => x.id === d.id) || fail('Faction introuvable.');
      const v = detail(f, a._id); v.log = []; v.invites = [];
      return { faction: v };
    },
    async create(a, d) {
      if (a.guest) fail('Créez un compte pour fonder une faction.');
      if (mine(a._id)) fail('Vous faites déjà partie d’une faction.');
      const name = clean(d.name, 24), tag = clean(d.tag, 4).toUpperCase();
      if (!NAME_RE.test(name)) fail('Nom de faction : 3 à 24 caractères (lettres, chiffres, espaces, tirets).');
      if (!TAG_RE.test(tag)) fail('Sigle : 2 à 4 lettres majuscules ou chiffres.');
      if (list.some(f => lower(f.name) === lower(name))) fail('Ce nom de faction est déjà pris.');
      if (list.some(f => f.tag === tag)) fail('Ce sigle est déjà pris.');
      const st = a.state;
      if (st.balance + 1e-9 < CREATE_PRICE) fail(`Il faut ${CREATE_PRICE.toLocaleString('fr-FR')} $ pour fonder une faction.`);
      Eco.debit(st, CREATE_PRICE);
      const color = /^#[0-9a-f]{6}$/i.test(d.color || '') ? d.color : '#E6BE62';
      const f = { id: crypto.randomBytes(6).toString('hex'), name, tag, color, motto: clean(d.motto, 80), createdAt: Date.now(),
        members: [{ key: a._id, username: a.username, role: 'chef', joinedAt: Date.now(), given: 0, season: seasonNum() }],
        invites: [], treasury: { season: seasonNum(), amount: 0 }, log: [] };
      addLog(f, `${a.username} fonde la faction ${name} [${tag}].`);
      list.push(f); reindex(); save(); changed(a, [], true);
      io.emit('chat_message', { system: true, text: `Nouvelle faction : ${name} [${tag}], fondée par ${a.username}.` });
      return { id: f.id };
    },
    async invite(a, d) {
      const f = mine(a._id) || fail('Vous n’avez pas de faction.');
      const me = member(f, a._id);
      if (me.role === 'membre') fail('Seuls le chef et les officiers peuvent inviter.');
      const t = await getAccount(lower(clean(d.username, 24))) || fail('Ce joueur n’existe pas.');
      if (t.guest) fail('Les invités ne peuvent pas rejoindre de faction.');
      if (t._id === a._id) fail('Vous êtes déjà dans la faction.');
      if (mine(t._id)) fail(`${t.username} fait déjà partie d’une faction.`);
      pruneInvites(f);
      if (f.invites.some(i => i.key === t._id)) fail(`${t.username} est déjà invité.`);
      if (f.members.length + f.invites.length >= seats(f)) fail(`Plus de place : ${seats(f)} membres au maximum à ce palier (invitations en attente comprises).`);
      f.invites.push({ key: t._id, username: t.username, by: a.username, at: Date.now() });
      addLog(f, `${a.username} invite ${t.username}.`);
      save(); notify(f, [t._id]);
      io.to('u:' + t._id).emit('faction_invite', { name: f.name, tag: f.tag, by: a.username });
      return {};
    },
    async cancel_invite(a, d) {
      const f = mine(a._id) || fail('Vous n’avez pas de faction.');
      if (member(f, a._id).role === 'membre') fail('Action réservée au chef et aux officiers.');
      const k = lower(clean(d.username, 24));
      f.invites = (f.invites || []).filter(i => i.key !== k);
      save(); notify(f, [k]);
      return {};
    },
    async answer(a, d) {
      const f = list.find(x => x.id === d.id) || fail('Faction introuvable.');
      pruneInvites(f);
      const inv = f.invites.find(i => i.key === a._id) || fail('Cette invitation n’est plus valable.');
      f.invites = f.invites.filter(i => i !== inv);
      if (d.accept) {
        if (mine(a._id)) fail('Quittez d’abord votre faction actuelle.');
        if (f.members.length >= seats(f)) fail('La faction est complète.');
        f.members.push({ key: a._id, username: a.username, role: 'membre', joinedAt: Date.now(), given: 0, season: seasonNum() });
        list.forEach(x => { if (x !== f) x.invites = (x.invites || []).filter(i => i.key !== a._id); });
        addLog(f, `${a.username} rejoint la faction.`);
        reindex();
      } else addLog(f, `${a.username} décline l’invitation.`);
      save(); notify(f);
      return { joined: !!d.accept };
    },
    async leave(a) {
      const f = mine(a._id) || fail('Vous n’avez pas de faction.');
      const me = member(f, a._id);
      if (me.role === 'chef' && f.members.length > 1) fail('Nommez d’abord un autre chef, ou dissolvez la faction.');
      f.members = f.members.filter(m => m !== me);
      if (!f.members.length) { list = list.filter(x => x !== f); reindex(); save(); return { disbanded: true }; }
      addLog(f, `${a.username} quitte la faction.`);
      reindex(); save(); notify(f, [a._id]);
      return {};
    },
    async kick(a, d) {
      const f = mine(a._id) || fail('Vous n’avez pas de faction.');
      const me = member(f, a._id), t = member(f, lower(clean(d.username, 24))) || fail('Ce joueur n’est pas dans la faction.');
      if (t === me) fail('Utilisez « Quitter la faction ».');
      if (me.role === 'membre' || (me.role === 'officier' && t.role !== 'membre')) fail('Vous ne pouvez pas exclure ce joueur.');
      f.members = f.members.filter(m => m !== t);
      addLog(f, `${a.username} exclut ${t.username}.`);
      reindex(); save(); notify(f, [t.key]);
      io.to('u:' + t.key).emit('admin_notice', { text: `Vous avez été exclu de la faction ${f.name}.` });
      return {};
    },
    async role(a, d) {
      const f = mine(a._id) || fail('Vous n’avez pas de faction.');
      const me = member(f, a._id);
      if (me.role !== 'chef') fail('Seul le chef peut changer les rôles.');
      const t = member(f, lower(clean(d.username, 24))) || fail('Ce joueur n’est pas dans la faction.');
      if (t === me) fail('Vous êtes déjà chef.');
      if (!ROLES.includes(d.role)) fail('Rôle inconnu.');
      if (d.role === 'chef') { me.role = 'officier'; t.role = 'chef'; addLog(f, `${a.username} nomme ${t.username} chef de la faction.`); }
      else { t.role = d.role; addLog(f, `${a.username} nomme ${t.username} ${d.role}.`); }
      save(); notify(f);
      return {};
    },
    async deposit(a, d) {
      const f = mine(a._id) || fail('Vous n’avez pas de faction.');
      const amount = r2(d.amount);
      if (!Number.isFinite(amount) || amount < 1) fail('Montant minimum : 1 $.');
      if (amount > 1e15) fail('Montant trop élevé.');
      const st = a.state;
      if (amount > st.balance + 1e-9) fail('Solde insuffisant.');
      const before = tierOf(f);
      Eco.debit(st, amount);
      if (!f.treasury || f.treasury.season !== seasonNum()) f.treasury = { season: seasonNum(), amount: 0 };
      f.treasury.amount = r2(f.treasury.amount + amount);
      const me = member(f, a._id);
      if (me.season !== seasonNum()) { me.season = seasonNum(); me.given = 0; }
      me.given = r2((me.given || 0) + amount);
      addLog(f, `${a.username} verse ${amount.toLocaleString('fr-FR')} $ dans la cagnotte.`);
      const after = tierOf(f);
      if (after > before) {
        addLog(f, `Palier ${TIERS[after].name} atteint !`);
        io.emit('chat_message', { system: true, text: `La faction ${f.name} [${f.tag}] atteint le palier ${TIERS[after].name}.` });
      }
      save(); changed(a, [], true); notify(f);
      return { treasury: f.treasury.amount, tier: after, newTier: after > before };
    },
    async edit(a, d) {
      const f = mine(a._id) || fail('Vous n’avez pas de faction.');
      if (member(f, a._id).role !== 'chef') fail('Seul le chef peut modifier la faction.');
      if (typeof d.motto === 'string') f.motto = clean(d.motto, 80);
      if (/^#[0-9a-f]{6}$/i.test(d.color || '')) f.color = d.color;
      save(); notify(f);
      return {};
    },
    async disband(a, d) {
      const f = mine(a._id) || fail('Vous n’avez pas de faction.');
      if (member(f, a._id).role !== 'chef') fail('Seul le chef peut dissoudre la faction.');
      if (clean(d.confirm, 24).toUpperCase() !== f.tag) fail('Tapez le sigle de la faction pour confirmer.');
      const keys = f.members.map(m => m.key);
      list = list.filter(x => x !== f); reindex(); save();
      keys.forEach(k => io.to('u:' + k).emit('faction_changed', {}));
      io.emit('chat_message', { system: true, text: `La faction ${f.name} [${f.tag}] a été dissoute.` });
      return {};
    }
  };

  function attach(socket, acct) {
    let last = 0;
    socket.on('faction', async (data, ack) => {
      ack = typeof ack === 'function' ? ack : () => {};
      const a = acct();
      if (!a) return ack({ ok: false, code: 'auth', msg: 'Connectez-vous d’abord.' });
      const op = data && data.op;
      if (!OPS[op]) return ack({ ok: false, msg: 'Action inconnue.' });
      if (['create', 'answer', 'deposit'].includes(op) && ctx.isAdmin && ctx.isAdmin(a)) return ack({ ok: false, msg: 'Les administrateurs ne participent pas aux factions : ils restent hors classement.' });
      if (op !== 'get' && op !== 'view' && Date.now() - last < 400) return ack({ ok: false, msg: 'Doucement : une action à la fois.' });
      last = Date.now();
      try {
        await load();
        const res = await OPS[op](a, data || {});
        ack({ ok: true, ...res, st: ['create', 'deposit'].includes(op) ? Eco.snapshot(a.state) : undefined });
      } catch (e) {
        if (!e.user) console.error('Faction :', e);
        ack({ ok: false, msg: e.user ? e.message : 'Erreur du serveur, réessayez.' });
      }
    });
  }

  /* Pour l'administration : dissoudre ou renommer une faction gênante */
  function adminDisband(id) { const f = list.find(x => x.id === id); if (!f) return false; const keys = f.members.map(m => m.key); list = list.filter(x => x !== f); reindex(); save(); keys.forEach(k => io.to('u:' + k).emit('faction_changed', {})); return f.name; }
  function removeMember(key) { const f = mine(key); if (!f) return; f.members = f.members.filter(m => m.key !== key); if (!f.members.length) list = list.filter(x => x !== f); else if (!f.members.some(m => m.role === 'chef')) f.members[0].role = 'chef'; reindex(); save(); }

  return { load, attach, bankBonus, badge, closeSeason, ranking, adminDisband, removeMember, TIERS, CREATE_PRICE };
};
