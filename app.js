const M_store = (() => {
// Stockage de la version téléphone : tout reste dans le téléphone (mémoire du navigateur), rien sur Internet.
const DEFAULTS = {
  clients: [], devis: [], chantiers: [], prospects: [], mailQueue: [], mailLog: [],
  exclusions: [], nuit: [], auth: null, memory: [], tokens: {}, suivi: {}, factures: [],
  settings: { killSwitch: false, dailyTokenCap: 200000, dailyMailCap: 20, cancelDelayMin: 10 }
};
function load(name) {
  const t = localStorage.getItem('jarvis:' + name);
  if (t !== null) return JSON.parse(t);
  return name in DEFAULTS ? JSON.parse(JSON.stringify(DEFAULTS[name])) : undefined;
}
function save(name, value) { localStorage.setItem('jarvis:' + name, JSON.stringify(value)); }
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

return { load, save, uid };
})();

const M_mask = (() => {
// Masque les données de particuliers avant tout envoi à une IA cloud.
const RULES = [
  [/\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){3,7}(?:[ ]?[A-Z0-9]{1,4})?\b/g, '[IBAN]'],
  [/\b(?:\d[ -]?){13,16}\b/g, '[CARTE]'],
  [/(?:\+33|0033|0)[1-9](?:[ .-]?\d{2}){4}/g, '[TEL]'],
  [/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[EMAIL]'],
  [/\b\d{1,3}(?:\s?(?:bis|ter))?,?\s+(?:rue|avenue|av\.|chemin|impasse|allée|route|bd|boulevard|place|cours)\s+[^,\n]{2,40}/gi, '[ADRESSE]'],
];
function mask(text = '') {
  return RULES.reduce((t, [re, rep]) => t.replace(re, rep), String(text));
}

return { mask };
})();

const M_pricing = (() => {
// Calculateur de coût / prix / marge. Franchise TVA art. 293 B : prix HT = prix TTC, mention obligatoire.
// Les taux ci-dessous sont des valeurs de départ À REMPLACER par ceux de la calculatrice de Jordan.
const MACHINES = {
  'pelle 1,6 t': { perHour: 35, owned: false },
  'pelle 6 t': { perHour: 60, owned: false },
  'camion-benne': { perHour: 45, owned: false },
  'dumper': { perHour: 30, owned: false },
  'tronçonneuse': { perHour: 4, owned: true },
  'débroussailleuse': { perHour: 3, owned: true },
  'remorque': { perHour: 2, owned: true },
};
const MENTION_TVA = 'TVA non applicable, art. 293 B du CGI';

function costLine(l) {
  const m = MACHINES[l.machine];
  if (l.machine && !m) throw new Error('machine inconnue : ' + l.machine);
  return (l.hours || 0) * ((l.laborRate ?? 0) + (m?.perHour || 0)) + (l.materials || 0) + (l.disposal || 0) + (l.fuel || 0) + (l.travel || 0);
}
function quote({ lines, margin = 0.3, minMargin = 0.2 }) {
  const cost = lines.reduce((s, l) => s + costLine(l), 0);
  const price = Math.round(cost / (1 - margin));
  const realMargin = price ? (price - cost) / price : 0;
  return {
    cost: Math.round(cost), price, margin: +realMargin.toFixed(3), mention: MENTION_TVA,
    alert: realMargin < minMargin ? `Marge ${(realMargin * 100).toFixed(0)} % sous le minimum ${(minMargin * 100).toFixed(0)} %` : null,
  };
}
// Vérifie un devis déjà chiffré (ex. issu de Renalto) contre ton coût réel.
function checkQuote({ price, lines, minMargin = 0.2 }) {
  const cost = lines.reduce((s, l) => s + costLine(l), 0);
  const margin = price ? (price - cost) / price : 0;
  return { cost: Math.round(cost), margin: +margin.toFixed(3), ok: margin >= minMargin, suggestedMin: Math.ceil(cost / (1 - minMargin)) };
}

return { MACHINES, MENTION_TVA, costLine, quote, checkQuote };
})();

const M_models = (() => {
// Choix automatique du modèle + budget de jetons. Principe : programmes d'abord, IA ensuite, petit modèle d'abord.
const { load, save } = M_store;

const TIERS = {
  none: { name: 'programme', cost: 0 },
  local: { name: 'ollama-local', cost: 0 },
  small: { name: 'haiku', cost: 1 },
  mid: { name: 'sonnet', cost: 5 },
  big: { name: 'opus', cost: 25 },
};
const ECO_AT = 0.7, STOP_AT = 0.9;
const today = () => new Date().toISOString().slice(0, 10);

function usage() {
  const t = load('tokens'); const s = load('settings');
  const used = t[today()] || 0;
  return { used, cap: s.dailyTokenCap, ratio: used / s.dailyTokenCap };
}
function addTokens(n) {
  const t = load('tokens'); t[today()] = (t[today()] || 0) + n; save('tokens', t);
}
// task: {type, sensitive, needsAI, userAskedBig, drafting}
function pickModel(task, u = usage()) {
  if (!task.needsAI) return 'none';
  if (u.ratio >= STOP_AT) return 'none';              // plafond : plus d'IA
  if (task.sensitive) return 'local';                 // données sensibles : jamais le cloud
  if (task.userAskedBig && u.ratio < ECO_AT) return 'big';
  if (u.ratio >= ECO_AT) return 'local';              // mode économie
  return task.drafting ? 'mid' : 'small';
}

return { TIERS, ECO_AT, usage, addTokens, pickModel };
})();

const M_recap = (() => {
// Récap du matin : fonction pure (0 jeton). Entrées = événements agenda + état interne.
const J = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
const fmt = (d) => `${J[d.getUTCDay()]} ${d.getUTCDate()}/${d.getUTCMonth() + 1}`;
const iso = (d) => d.toISOString().slice(0, 10);

function freeDays(events, from, days = 14) {
  const busy = new Set();
  for (const e of events) {
    if (!e.chantier) continue; // seuls les chantiers occupent un jour (les rendez-vous perso non)
    for (let d = new Date(e.start); d < new Date(e.end || e.start); d.setUTCDate(d.getUTCDate() + 1)) busy.add(iso(d));
    busy.add(iso(new Date(e.start)));
  }
  const out = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(from); d.setUTCDate(d.getUTCDate() + i);
    if (d.getUTCDay() !== 0 && !busy.has(iso(d))) out.push(new Date(d));
  }
  return out;
}
function dueFollowUps(mailLog, now, afterDays = 5) {
  return mailLog.filter((m) => m.kind === 'prospection' && !m.replied && !m.followedUp && (now - m.at) / 864e5 >= afterDays);
}
function unsignedQuotes(devis, now, afterDays = 5) {
  return devis.filter((d) => d.status === 'envoye' && (now - d.sentAt) / 864e5 >= afterDays);
}
function buildRecap({ now = new Date(), events = [], mailLog = [], devis = [], replies = [], tokens = { used: 0, cap: 1 } }) {
  const L = [`JARVIS - ${fmt(now)}`, ''];
  L.push('À FAIRE AUJOURD\'HUI');
  const todo = [];
  for (const d of unsignedQuotes(devis, now.getTime())) todo.push(`Relancer le devis « ${d.title} » (envoyé il y a ${Math.floor((now - d.sentAt) / 864e5)} j) - brouillon à valider`);
  for (const r of replies) todo.push(`Répondre à ${r.from} : « ${r.subject} » - brouillon à valider`);
  const due = dueFollowUps(mailLog, now.getTime());
  if (due.length) todo.push(`${due.length} relance(s) de prospection à J+5 prête(s) en brouillon`);
  L.push(...(todo.length ? todo.map((t) => '- ' + t) : ['- Rien d\'urgent.']), '');
  const today = events.filter((e) => iso(new Date(e.start)) === iso(now));
  L.push('AUJOURD\'HUI DANS L\'AGENDA', ...(today.length ? today.map((e) => `- ${e.title}`) : ['- Rien de prévu.']), '');
  const free = freeDays(events, now, 14);
  L.push(`JOURS SANS CHANTIER (14 prochains jours) : ${free.length}`);
  if (free.length >= 3) L.push(`- ${free.slice(0, 6).map(fmt).join(', ')}`, '- Proposition : nouvelle vague de prospection aux pros + relance des devis en attente.');
  L.push('', `JETONS : ${tokens.used} / ${tokens.cap} (${Math.round((100 * tokens.used) / tokens.cap)} %)`);
  return L.join('\n');
}

return { freeDays, dueFollowUps, unsignedQuotes, buildRecap };
})();

const M_guards = (() => {
// Garde-fous des mails autonomes (niveau C) : pros/collectivités seulement.
const { load, save, uid } = M_store;

const ok = (v) => ({ ok: true, ...v }), ko = (reason) => ({ ok: false, reason });
const dayKey = (d = new Date()) => d.toISOString().slice(0, 10);

function checkMail({ to, kind, recipientType }, { cap = true } = {}) {
  const s = load('settings');
  if (s.killSwitch) return ko('kill-switch actif');
  if (load('exclusions').includes(String(to).toLowerCase())) return ko('adresse exclue');
  if (!['pro', 'collectivite'].includes(recipientType)) return ko('particulier : validation obligatoire');
  if (kind !== 'prospection') return ko('seule la prospection est autonome');
  if (!cap) return ok(); // brouillon relu par Jordan : le plafond ne vise que l'envoi autonome
  const sentToday = load('mailLog').filter((m) => m.day === dayKey() && m.status === 'sent').length;
  const queued = load('mailQueue').length;
  if (sentToday + queued >= s.dailyMailCap) return ko(`plafond ${s.dailyMailCap} mails/jour atteint`);
  return ok();
}
function enqueueMail(mail, now = Date.now()) {
  const c = checkMail(mail); if (!c.ok) return c;
  const q = load('mailQueue'); const s = load('settings');
  const item = { id: uid(), ...mail, sendAt: now + s.cancelDelayMin * 60000 };
  q.push(item); save('mailQueue', q); return ok({ id: item.id, sendAt: item.sendAt });
}
function cancelMail(id) {
  const q = load('mailQueue'); const n = q.filter((m) => m.id !== id);
  save('mailQueue', n); return n.length !== q.length;
}
// Retourne les mails dont le délai d'annulation est écoulé. L'envoi réel est fait par l'appelant.
function dueMails(now = Date.now()) {
  const s = load('settings'); if (s.killSwitch) return [];
  return load('mailQueue').filter((m) => m.sendAt <= now);
}
function markSent(id) {
  const q = load('mailQueue'); const m = q.find((x) => x.id === id); if (!m) return;
  save('mailQueue', q.filter((x) => x.id !== id));
  const log = load('mailLog'); log.push({ ...m, day: dayKey(), status: 'sent', at: Date.now() }); save('mailLog', log);
}
// Une réponse reçue = arrêt immédiat des relances vers ce contact + brouillon pour Jordan.
function stopOnReply(email) {
  const e = String(email).toLowerCase();
  save('mailQueue', load('mailQueue').filter((m) => String(m.to).toLowerCase() !== e));
  const ex = load('exclusions'); if (!ex.includes(e)) { ex.push(e); save('exclusions', ex); }
}
function setKillSwitch(on) { const s = load('settings'); s.killSwitch = !!on; save('settings', s); return s.killSwitch; }

return { checkMail, enqueueMail, cancelMail, dueMails, markSent, stopOnReply, setKillSwitch };
})();

const M_drafts = (() => {
// Brouillons de mails (JAMAIS envoyés par ce module). Jordan relit et envoie lui-même.


const { checkMail } = M_guards;
const { DATA_DIR } = M_store;

const SIGNATURE = 'Jordan Paysage TP 33';
const OPT_OUT = 'Si vous ne souhaitez plus recevoir de message de ma part, répondez simplement « stop » et je ne vous écrirai plus.';

function prospectionDraft(p, signature = SIGNATURE) {
  const c = checkMail({ to: p.email, kind: 'prospection', recipientType: p.type }, { cap: false });
  if (!c.ok) return { ok: false, reason: c.reason };
  const body = [
    'Bonjour,', '',
    `Je suis paysagiste-terrassier en Gironde.${p.context ? ' ' + p.context : ''}`,
    'Je propose mes services pour l\'élagage, l\'entretien des espaces verts et les travaux de terrassement, avec mes propres engins.',
    'Je peux vous remettre un devis gratuit après une visite sur place.', '',
    'Cordialement,', '', signature, '', OPT_OUT,
  ].join('\n');
  return { ok: true, to: p.email, subject: p.subject || `Paysagiste-terrassier local${p.city ? ' – ' + p.city : ''}`, body, kind: 'prospection' };
}
function followUpDraft(m, signature = SIGNATURE) {
  const body = ['Bonjour,', '', `Je me permets de revenir vers vous au sujet de mon message du ${new Date(m.at).toISOString().slice(0, 10).split('-').reverse().join('/')} (« ${m.subject} »).`,
    'Si un besoin se présente (élagage, entretien, terrassement), je reste disponible pour une visite et un devis gratuit.', '',
    'Cordialement,', '', signature, '', OPT_OUT].join('\n');
  return { ok: true, to: m.to, subject: 'Re: ' + m.subject, body, kind: 'relance' };
}
// Sur le téléphone, pas de fichiers de brouillons : on refuse AVANT de marquer quoi que ce soit comme relancé.
function saveDrafts() { throw new Error('Les brouillons de relance se préparent sur le PC.'); }

return { SIGNATURE, OPT_OUT, prospectionDraft, followUpDraft, saveDrafts };
})();

const M_nuit = (() => {
// Journal de nuit : data/nuit.json = [{ at, task, status: 'ok'|'echec', detail }]. Les tâches de nuit y écrivent via logNight().
// Rien n'est inventé : sans entrée, on dit que rien n'a tourné.
const { load, save } = M_store;

const NIGHT_HOURS = 24;
function logNight(task, status = 'ok', detail = '', at = Date.now()) {
  const j = load('nuit'); j.push({ at, task: String(task).slice(0, 120), status: status === 'ok' ? 'ok' : 'echec', detail: String(detail).slice(0, 200) });
  save('nuit', j.slice(-200));
}
function nightReport(now = Date.now()) {
  const e = load('nuit').filter((x) => x.at <= now && now - x.at <= NIGHT_HOURS * 36e5).sort((a, b) => a.at - b.at);
  if (!e.length) return 'Cette nuit et hier : rien n\'a tourné (aucune tâche enregistrée).';
  const ko = e.filter((x) => x.status !== 'ok');
  const L = [`Cette nuit et hier : ${e.length} tâche(s), ${e.length - ko.length} réussie(s)${ko.length ? `, ${ko.length} en échec` : ''}.`];
  for (const x of e) L.push(`- ${x.status === 'ok' ? '✓' : '✗'} ${x.task}${x.detail ? ' : ' + x.detail : ''}`);
  return L.join('\n');
}

return { NIGHT_HOURS, logNight, nightReport };
})();

const M_campaign = (() => {
// Suivi de la prospection : import des envois, réponses, vagues de relances. Aucun envoi ici.
const { load, save, uid } = M_store;
const { stopOnReply } = M_guards;
const { dueFollowUps } = M_recap;
const { followUpDraft, saveDrafts } = M_drafts;

const TYPES = ['pro', 'collectivite', 'particulier'];
const WAVE_MAX = 20;

function importSends(rows, now = Date.now()) {
  const log = load('mailLog'); let added = 0; const skipped = [];
  for (const r of rows || []) {
    const to = String(r.to || '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) { skipped.push(r.to || '(vide)'); continue; }
    if (log.some((m) => String(m.to).toLowerCase() === to && m.kind === 'prospection')) { skipped.push(to); continue; }
    const at = Number.isFinite(Date.parse(r.date)) ? Date.parse(r.date) : now;
    log.push({ id: uid(), to, name: String(r.name || '').slice(0, 120), recipientType: TYPES.includes(r.type) ? r.type : 'pro',
      kind: 'prospection', subject: String(r.subject || 'Paysagiste-terrassier local').slice(0, 200), at, day: new Date(at).toISOString().slice(0, 10), status: 'sent', imported: true });
    added++;
  }
  save('mailLog', log); return { added, skipped };
}
function markReply(id, outcome) {
  if (!['refus', 'interesse', 'repondu'].includes(outcome)) return { ok: false, reason: 'issue inconnue' };
  const log = load('mailLog'); const m = log.find((x) => x.id === id);
  if (!m) return { ok: false, reason: 'envoi introuvable' };
  m.replied = true; m.outcome = outcome; m.repliedAt = Date.now(); save('mailLog', log);
  stopOnReply(m.to); // sort l'adresse des relances et de la file
  return { ok: true };
}
// Prochaine vague : mairies d'abord, plus anciens d'abord, 20 maximum, adresses exclues écartées.
function nextWave(now = Date.now(), max = WAVE_MAX) {
  const ex = new Set(load('exclusions').map((e) => String(e).toLowerCase()));
  const rank = (m) => (m.recipientType === 'collectivite' ? 0 : 1);
  return dueFollowUps(load('mailLog'), now).filter((m) => !ex.has(String(m.to).toLowerCase()) && m.recipientType !== 'particulier')
    .sort((a, b) => rank(a) - rank(b) || a.at - b.at).slice(0, max);
}
// Valider la vague = écrire des brouillons .eml à relire. Rien n'est envoyé.
function validateWave(ids, now = Date.now()) {
  const wave = nextWave(now).filter((m) => !ids || ids.includes(m.id));
  const files = saveDrafts(wave.map((m) => followUpDraft(m)));
  const log = load('mailLog');
  for (const m of wave) { const x = log.find((l) => l.id === m.id); if (x) { x.followedUp = true; x.followedUpAt = now; } }
  save('mailLog', log); return { drafts: files.length, folder: files.length ? 'data/drafts' : null };
}
const stats = (now = Date.now()) => {
  const log = load('mailLog').filter((m) => m.kind === 'prospection');
  return { sent: log.length, replies: log.filter((m) => m.replied).length, due: nextWave(now, 9999).length };
};

return { WAVE_MAX, importSends, markReply, nextWave, validateWave, stats };
})();

const M_planning = (() => {
// Planning anti-doublon : deux chantiers ne se chevauchent pas, sauf accord explicite.
const overlaps = (list, start, end) => list.filter((x) => x.start <= end && (x.end || x.start) >= start);
// Contrat d'entretien : passages réguliers à partir d'une première date. Un créneau déjà pris est laissé de côté et signalé.
function recurring(list, { title, start, everyWeeks, count }) {
  const t = String(title || '').trim(); const w = Math.round(Number(everyWeeks)); const n = Math.round(Number(count));
  const first = new Date(start + 'T00:00:00Z');
  if (!t || !/^\d{4}-\d{2}-\d{2}$/.test(start || '') || Number.isNaN(first.getTime()) || !(w >= 1 && w <= 26) || !(n >= 1 && n <= 52)) return null;
  const created = [], skipped = [];
  for (let i = 0; i < n; i++) {
    const d = new Date(first); d.setUTCDate(d.getUTCDate() + i * w * 7); const day = d.toISOString().slice(0, 10);
    if (overlaps(list, day, day).length) skipped.push(day); else created.push({ title: t.slice(0, 120), start: day, end: day, contrat: true });
  }
  return { created, skipped };
}

return { overlaps, recurring };
})();

const M_renalto = (() => {
// Copie MANUELLE de la liste des devis Renalto (lecture seule), en attendant la vraie connexion.
// Aucun prix, aucune marge, aucun envoi, aucune relance : on affiche seulement ce que Jordan a collé.
// Données dans data/renalto.json (hors Git : les noms de clients sont des données personnelles).
const { load, save } = M_store;

const NUMBER = /^D\d{4}-\d{3,5}$/i;
const AMOUNT = /(€|eur)\s*$|^non chiffr/i;
const HEADER = /^(projet|montant ht|actions)(\s|$)/i;
const STATUS_ORDER = ['accepté', 'devis disponible', 'exporté', 'brouillon'];

function parseAmount(s) {
  if (/non chiffr/i.test(s)) return null;
  const n = Number(String(s).replace(/[^\d,.-]/g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}
// Chaque devis se termine par sa ligne de montant. Avant : [numéro], projet, [client...], statut.
function parseRenalto(text) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.replace(/[  ]/g, ' ').trim()).filter((l) => l && !HEADER.test(l));
  const items = []; const skipped = []; let buf = [];
  for (const line of lines) {
    if (!AMOUNT.test(line)) { buf.push(line); continue; }
    const b = [...buf]; buf = [];
    const number = b.length && NUMBER.test(b[0]) ? b.shift().toUpperCase() : null;
    if (b.length < 2) { skipped.push([number, ...b, line].filter(Boolean).join(' | ')); continue; }
    const status = b.pop().toLowerCase(); const title = b.shift(); const client = b.join(' ');
    items.push({ number, title: title.slice(0, 200), client: client.slice(0, 200), status: status.slice(0, 40), amount: parseAmount(line) });
  }
  if (buf.length) skipped.push(buf.join(' | '));
  return { items, skipped };
}
function importRenalto(text, now = Date.now()) {
  const { items, skipped } = parseRenalto(text);
  if (!items.length) return { ok: false, reason: 'aucun devis reconnu dans le texte collé', skipped };
  save('renalto', { ...load('renalto'), copiedAt: now, items }); // remplace la copie précédente : on peut recoller une liste à jour
  return { ok: true, count: items.length, skipped };
}
// « En attente » = devis disponible (ni accepté, ni exporté, ni brouillon), sans les devis de test.
const PENDING = 'devis disponible';
function renaltoSummary() {
  const d = load('renalto') || { copiedAt: null, items: [] };
  const by = {};
  for (const it of d.items) { const s = (by[it.status] || (by[it.status] = { status: it.status, count: 0, total: 0 })); s.count++; s.total += it.amount || 0; }
  const rank = (s) => { const i = STATUS_ORDER.indexOf(s); return i < 0 ? 99 : i; };
  const suivi = load('suivi') || {};
  const open = d.items.filter((it) => it.status === PENDING);
  const isTest = (it) => /\btest\b/i.test(it.title);
  const wait = open.filter((it) => !isTest(it)).map((it) => ({ ...it, suivi: suivi[it.number] || {} }));
  const pending = { count: wait.length, total: Math.round(wait.reduce((a, it) => a + (it.amount || 0), 0) * 100) / 100, items: wait, tests: open.filter(isTest).map((it) => it.number || it.title) };
  return { copiedAt: d.copiedAt, invoices: d.invoices || [], drafts: load('factures') || [], items: d.items, totals: Object.values(by).sort((a, b) => rank(a.status) - rank(b.status)), pending };
}
// Ce que Jordan note sur un devis en attente. Rangé à part : recoller la liste Renalto ne l'efface pas.
function saveSuivi(b = {}) {
  const number = String(b.number || '').toUpperCase();
  if (!NUMBER.test(number)) return { ok: false, reason: 'numéro de devis invalide' };
  const all = load('suivi') || {}; const cur = { ...all[number] };
  for (const k of ['sentAt', 'relanceAt']) if (k in b) { if (b[k] && !/^\d{4}-\d{2}-\d{2}$/.test(b[k])) return { ok: false, reason: 'date invalide' }; cur[k] = b[k] || ''; }
  for (const [k, max] of [['contact', 200], ['note', 500]]) if (k in b) cur[k] = String(b[k] || '').slice(0, max);
  all[number] = cur; save('suivi', all); return { ok: true, suivi: cur };
}

// Mise à jour depuis la lecture du connecteur Renalto (faite par Claude, jamais par JARVIS) : on ajoute tous les devis,
// version la plus récente de chaque numéro. Renalto ne donne pas le statut : celui déjà connu est gardé.
function syncRenalto({ estimates = [], clients = [], invoices } = {}, now = Date.now()) {
  const d = load('renalto') || { items: [] };
  const clean = (s) => String(s || '').trim().slice(0, 200);
  const last = new Map();
  for (const e of [...estimates].sort((a, b) => String(a.date).localeCompare(String(b.date)))) if (e.displayId) last.set(clean(e.displayId), e);
  const items = d.items.map((it) => ({ ...it })); const byNum = new Map(items.filter((i) => i.number).map((i) => [i.number, i]));
  for (const [number, e] of last) {
    let it = byNum.get(number);
    if (!it) { it = { number, title: clean(e.title), client: '', status: 'sans statut' }; items.push(it); }
    it.amount = e.total ?? null; it.date = String(e.date || '').slice(0, 10);
    if (e.client) it.client = clean(e.client);
    const c = clients.find((x) => clean(x.name) === it.client);
    if (c) { if (c.address) it.address = clean(c.address); if (c.email) it.email = clean(c.email); }
  }
  items.sort((a, b) => String(b.number || '').localeCompare(String(a.number || '')));
  save('renalto', { ...d, copiedAt: now, items, ...(invoices ? { invoices } : {}) });
  return { count: items.length };
}
// Brouillon de facture gardé dans JARVIS. Rien n'est créé ni envoyé dans Renalto : c'est Renalto qui numérote la vraie facture.
function invoiceDraft(it, now = new Date()) {
  const eur = it.amount == null ? 'à compléter' : it.amount.toFixed(2).replace('.', ',') + ' €';
  const text = ['BROUILLON DE FACTURE (non créée dans Renalto, non envoyée)', '',
    'Jordan Paysage TP 33', `Date : ${now.toLocaleDateString('fr-FR')}`,
    `Client : ${it.client || 'à compléter'}`, `Adresse : ${it.address || 'à compléter'}`, '',
    `Référence : devis ${it.number || '(sans numéro)'}`, `Prestation : ${it.title}`, `Montant HT : ${eur}`,
    'TVA non applicable, art. 293 B du CGI.', 'Acompte déjà versé : à vérifier.'].join('\n');
  const draft = { number: it.number || it.title, client: it.client || '', amount: it.amount, createdAt: now.getTime(), text };
  save('factures', [draft, ...(load('factures') || []).filter((x) => x.number !== draft.number)]);
  return draft;
}

return { STATUS_ORDER, parseAmount, parseRenalto, importRenalto, PENDING, renaltoSummary, saveSuivi, syncRenalto, invoiceDraft };
})();

const M_privacy = (() => {
// « Ce que JARVIS peut lire » et export des données d'un contact (RGPD). Lecture seule : aucune suppression ici.
const { load } = M_store;

const SOURCES = [
  ['mailLog', 'Envois de prospection et réponses'], ['mailQueue', 'Mails en attente (annulables)'], ['exclusions', 'Adresses à ne plus contacter'],
  ['chantiers', 'Chantiers (planning)'], ['clients', 'Clients saisis dans JARVIS'], ['devis', 'Devis saisis dans JARVIS'],
  ['prospects', 'Prospects saisis dans JARVIS'], ['renalto', 'Copie de tes devis Renalto'], ['factures', 'Brouillons de facture'], ['nuit', 'Journal des tâches de nuit'], ['suivi', 'Tes notes de suivi sur les devis en attente'],
];
const NEVER = ['Ta boîte mail (aucun accès depuis le logiciel)', 'Tes mots de passe, cartes et IBAN (jamais stockés)', 'Ton compte Renalto (JARVIS ne lit qu\'une copie)', 'Les autres fichiers de ton téléphone'];
function exposed() {
  return { never: NEVER, sources: SOURCES.map(([k, label]) => { const v = load(k); return { label, count: Array.isArray(v) ? v.length : k === 'suivi' ? Object.keys(v || {}).length : v?.items?.length || 0 }; }) };
}
// Fichier complet pour passer les données sur le téléphone. Le mot de passe local (auth) n'en fait jamais partie.
const PHONE_KEYS = ['clients', 'devis', 'chantiers', 'prospects', 'mailLog', 'mailQueue', 'nuit', 'exclusions', 'renalto', 'settings', 'suivi', 'factures'];
function exportAll() {
  const data = {};
  for (const k of PHONE_KEYS) { const v = load(k); if (v) data[k] = v; }
  return { jarvis: 1, exportedAt: new Date().toISOString(), data };
}
function exportContact(email) {
  const e = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return null;
  const has = (x) => JSON.stringify(x).toLowerCase().includes('"' + e + '"');
  const data = {};
  for (const k of ['mailLog', 'mailQueue', 'exclusions', 'clients', 'devis', 'prospects']) data[k] = (load(k) || []).filter(has);
  return { contact: e, exportedAt: new Date().toISOString(), data };
}

return { NEVER, exposed, PHONE_KEYS, exportAll, exportContact };
})();

const M_assistant = (() => {
// « Parler à JARVIS » : règles locales d'abord (0 jeton). L'IA n'est appelée que si aucune règle ne convient,
// Sur le PC, server.js passe alors à l'IA locale (ollama.js). Aucun appel à une IA sur Internet.
const { load } = M_store;
const { buildRecap, freeDays } = M_recap;
const { usage, pickModel } = M_models;
const { setKillSwitch } = M_guards;
const { nextWave, stats } = M_campaign;
const { mask } = M_mask;
const { nightReport } = M_nuit;
const { unsignedQuotes } = M_recap;
const { renaltoSummary, invoiceDraft } = M_renalto;

const euros = (n) => n.toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' €';

const norm = (s) => String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const J = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
const fmt = (d) => `${J[d.getUTCDay()]} ${d.getUTCDate()}/${d.getUTCMonth() + 1}`;

// Retrouve un devis dans la copie Renalto : par numéro (« devis 31 », « D2026-0031 ») ou par nom de client / chantier.
const IGNORE = new Set('devis facture factures facturer fais fait faire prepare cree creer etablis redige regarde montre ouvre cherche trouve donne dis moi une les des mes mon pour sur dans avec renalto ronaldo jarvis monsieur madame va vas voir numero celui cette tous toutes attente brouillon combien quel quels est que qui'.split(' '));
function findDevis(text, items) {
  const t = norm(text);
  const num = t.match(/d\s?2026\D{0,3}(\d{1,4})\b/) || t.match(/(?:devis|numero|n°)\s*(?:numero\s*|n°\s*)?(\d{1,4})\b/);
  if (num) return items.filter((i) => Number((/^D\d{4}-(\d+)$/i.exec(i.number || '') || [])[1]) === Number(num[1]));
  const words = t.split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !IGNORE.has(w));
  if (!words.length) return [];
  const score = items.map((i) => { const have = new Set(norm(`${i.client} ${i.title}`).split(/[^a-z0-9]+/)); return [words.filter((w) => have.has(w)).length, i]; });
  const best = Math.max(0, ...score.map((s) => s[0]));
  return best ? score.filter((s) => s[0] === best).map((s) => s[1]) : [];
}
let lastDevis = null; // « fais la facture de ce devis » : le dernier devis montré (un seul utilisateur)
const line = (d) => `- ${d.number || 'sans numéro'} ${d.client || d.title} : ${d.amount == null ? 'non chiffré' : euros(d.amount)} (${d.status})`;
const lateInvoices = (list) => list.filter((f) => f.status === 'late');

function events() { return load('chantiers').map((c) => ({ title: c.title, start: c.start, end: c.end, chantier: true })); }
function recapText(now = new Date()) { return buildRecap({ now, events: events(), mailLog: load('mailLog'), devis: load('devis'), tokens: usage() }); }

// Données du brief du jour (mêmes sources que « salut Jarvis ») : chantiers du jour et de demain, relances, mails en attente, nuit.
function briefData(now = new Date()) {
  const iso = (d) => d.toISOString().slice(0, 10); const ev = events();
  const on = (day) => ev.filter((e) => e.start <= day && (e.end || e.start) >= day).map((e) => e.title);
  const tm = new Date(now); tm.setUTCDate(tm.getUTCDate() + 1);
  const next = ev.filter((e) => e.start > iso(now)).sort((x, y) => x.start.localeCompare(y.start))[0] || null;
  return { today: on(iso(now)), tomorrow: on(iso(tm)), next: next && { title: next.title, start: next.start },
    wave: nextWave(now.getTime()).length, queue: load('mailQueue').length, night: nightReport(now.getTime()) };
}
function morningGreeting(now = new Date()) {
  const hi = now.getHours() < 5 || now.getHours() >= 18 ? 'Bonsoir' : now.getHours() < 12 ? 'Bonjour' : 'Salut';
  const ev = events(); const iso = (d) => d.toISOString().slice(0, 10);
  const today = ev.filter((e) => e.start <= iso(now) && (e.end || e.start) >= iso(now)).map((e) => e.title);
  const free = freeDays(ev, now, 14); const wave = nextWave(now.getTime()); const q = load('mailQueue'); const uq = unsignedQuotes(load('devis'), now.getTime());
  const L = [`${hi} Jordan.`, '', nightReport(now.getTime()), '', 'PROGRAMME DU JOUR',
    today.length ? `- Chantier : ${today.join(', ')}` : "- Aucun chantier aujourd'hui.",
    `- Jours libres (14 prochains) : ${free.length}${free.length >= 3 ? " → c'est le moment de prospecter" : ''}`,
    `- Relances J+5 dues : ${wave.length}`, `- Mails en attente d'envoi : ${q.length}`, `- Devis à relancer : ${uq.length}`];
  const p = renaltoSummary().pending;
  if (p.count) L.push(`- Devis Renalto en attente : ${p.count} (${euros(p.total)}), voir la page Devis`);
  const late = lateInvoices(renaltoSummary().invoices);
  if (late.length) L.push(`- Factures en retard : ${late.length} (${euros(late.reduce((a, x) => a + x.due, 0))}) : ${late.map((x) => x.client).join(', ')}`);
  const todo = wave.length + uq.length;
  L.push('', todo ? `À valider : ${todo} élément(s). Ouvre Prospection.` : "Rien à valider pour l'instant.");
  return L.join(String.fromCharCode(10));
}
function ask(text, now = new Date()) {
  const t = norm(text);
  if (/(arret|stop|coupe|urgence).*(mail|envoi|tout)|(mail|envoi).*(arret|stop)/.test(t)) { setKillSwitch(true); return { via: 'regles', reply: 'Arrêt d\'urgence activé : plus aucun mail ne part. Tu peux le relâcher dans Réglages.', action: 'kill' }; }
  if (/(reprend|relache|reactive|desactive).*(mail|envoi|arret)/.test(t)) { setKillSwitch(false); return { via: 'regles', reply: 'Arrêt d\'urgence relâché. Les garde-fous restent actifs.', action: 'unkill' }; }
  if (/^(salut|bonjour|bonsoir|hello|coucou|hey|yo)(\s|$)/.test(t) && (/jarvis/.test(t) || t.split(/\s+/).length <= 2)) return { via: 'regles', reply: morningGreeting(now) };
  const r = renaltoSummary(); const question = /\b(comment|pourquoi|explique)/.test(t);
  if (!question && (/\b(fais|fait|faire|prepare|cree|creer|etablis|redige)\b.*\bfacture\b/.test(t) || /\bfacturer?\b.*\bdevis\b/.test(t))) {
    let found = findDevis(text, r.items);
    if (!found.length && lastDevis && /\b(ce|le|ca|celui)\b/.test(t)) found = r.items.filter((i) => i.number === lastDevis);
    if (found.length !== 1) return { via: 'regles', reply: found.length ? `Plusieurs devis correspondent, lequel ?\n${found.slice(0, 8).map(line).join('\n')}` : 'De quel devis ? Dis par exemple « fais la facture du devis 31 » ou « fais la facture du devis Dupont ».' };
    const d = found[0]; lastDevis = d.number;
    if (d.status === 'facturé') return { via: 'regles', go: 'devis', reply: `Le devis ${d.number} est déjà facturé : je ne prépare pas de doublon.` };
    return { via: 'regles', go: 'devis', reply: `${invoiceDraft(d, now).text}\n\nBrouillon rangé dans la page Devis. Je ne peux pas créer la facture dans Renalto : ouvre le devis dans Renalto pour la créer, après avoir vérifié qu'il n'est pas déjà facturé.` };
  }
  if (!question && /factur|me doi|impaye|encaiss/.test(t) && !/devis/.test(t)) {
    const open = r.invoices; const total = open.reduce((a, x) => a + x.due, 0);
    return { via: 'regles', go: 'devis', reply: open.length ? `${open.length} facture(s) à encaisser, ${euros(total)} (copie Renalto) :\n${open.map((x) => `- ${x.number} ${x.client} : ${euros(x.due)}${x.status === 'late' ? ', EN RETARD' : ', échéance ' + x.dueDate.split('-').reverse().join('/')}`).join('\n')}` : 'Aucune facture à encaisser dans la copie Renalto.' };
  }
  // Demande de rédaction ou d'explication : c'est pour l'IA, pas pour les réponses toutes faites.
  const redaction = /\b(redige|ecris|ecrire|reformule|corrige|explique|traduis|conseil|idee|comment|pourquoi)/.test(t);
  const prevu = () => { const m = pickModel({ needsAI: true, sensitive: true }); return { via: 'ia', model: m, masked: mask(text), reply: 'Je n\'ai pas de réponse toute faite pour ça. Essaie « récap », « devis », « relances » ou « jours libres ».' }; };
  if (redaction) return prevu();
  const named = /devis|renalto|ronaldo/.test(t) ? findDevis(text, r.items) : [];
  if (named.length) {
    if (named.length === 1) { const d = named[0]; lastDevis = d.number; return { via: 'regles', go: 'devis', reply: `Devis ${d.number || '(sans numéro)'} (copie Renalto)\nClient : ${d.client || 'non renseigné'}\nChantier : ${d.title}\nMontant : ${d.amount == null ? 'non chiffré' : euros(d.amount)}\nStatut : ${d.status}${d.email ? '\nE-mail : ' + d.email : ''}\n\nDis « fais la facture de ce devis » pour préparer un brouillon.` }; }
    return { via: 'regles', go: 'devis', reply: `${named.length} devis correspondent :\n${named.slice(0, 8).map(line).join('\n')}` };
  }
  if (/tous.*devis|combien.*devis/.test(t)) return { via: 'regles', go: 'devis', reply: `${r.items.length} devis dans la copie Renalto, dont ${r.pending.count} en attente (${euros(r.pending.total)}). La liste complète est dans la page Devis.` };
  if (/devis|renalto|ronaldo/.test(t)) {
    const p = r.pending;
    return { via: 'regles', go: 'devis', reply: p.count ? `${p.count} devis en attente pour ${euros(p.total)} (copie Renalto) :\n${p.items.map((d) => `- ${d.number} ${d.client || d.title} : ${euros(d.amount || 0)}`).join('\n')}\n\nLe texte de relance est prêt dans la page Devis. Rien n'est envoyé.` : 'Aucun devis en attente dans la copie Renalto (page Devis).' };
  }
  if (/jours? (libres?|vides?|sans chantier)|planning|dispo/.test(t)) {
    const f = freeDays(events(), now, 14);
    return { via: 'regles', reply: f.length ? `${f.length} jour(s) sans chantier sur 14 : ${f.map(fmt).join(', ')}.` : 'Aucun jour libre sur les 14 prochains jours.' };
  }
  if (/relance/.test(t)) { const w = nextWave(now.getTime()); return { via: 'regles', reply: w.length ? `${w.length} relance(s) J+5 à valider (mairies d'abord), ${w.filter((m) => m.recipientType === 'collectivite').length} mairie(s). Ouvre Prospection pour les passer en brouillon.` : 'Aucune relance due pour le moment.', go: 'prospection' }; }
  if (/reponse|repondu|refus|interess/.test(t)) { const s = stats(now.getTime()); return { via: 'regles', reply: `${s.replies} réponse(s) sur ${s.sent} envoi(s). Marque une réponse dans Prospection : l'adresse sort aussitôt des relances.`, go: 'prospection' }; }
  if (/jeton|budget|conso/.test(t)) { const u = usage(); return { via: 'regles', reply: `Jetons du jour : ${u.used} / ${u.cap} (${Math.round(u.ratio * 100)} %).` }; }
  if (/recap|matin|bonjour|resume|aujourd/.test(t)) return { via: 'regles', reply: recapText(now) };
  return prevu();
}

return { findDevis, events, recapText, briefData, morningGreeting, ask };
})();

const M_routes = (() => {
// Routes de l'API, sans HTTP : servent au serveur local (server.js) et à la version cloud (cloud/).
const { load, save, uid } = M_store;
const { usage, pickModel } = M_models;
const { quote, checkQuote, MACHINES } = M_pricing;
const { enqueueMail, cancelMail, setKillSwitch } = M_guards;
const { mask } = M_mask;
const { freeDays } = M_recap;
const { importSends, markReply, nextWave, validateWave, stats } = M_campaign;
const { ask, events, recapText, briefData } = M_assistant;
const { exposed, exportContact, exportAll } = M_privacy;
const { overlaps, recurring } = M_planning;
const { importRenalto, renaltoSummary, saveSuivi } = M_renalto;

const SETTINGS = { dailyTokenCap: [1000, 5e6], dailyMailCap: [1, 20], cancelDelayMin: [1, 120] }; // plafond de mails jamais au-dessus de 20
const LISTS = ['clients', 'devis', 'chantiers', 'prospects'];
const iso = (d) => d.toISOString().slice(0, 10);
const hm = (d) => String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
const out = (status, data) => ({ status, data });

function handle(method, p, body = {}) {
  if (p === '/api/home') {
    const now = new Date(); const free = new Set(freeDays(events(), now, 14).map(iso)); const days = [];
    for (let i = 0; i < 14; i++) { const d = new Date(now); d.setUTCDate(d.getUTCDate() + i); days.push({ date: iso(d), sunday: d.getUTCDay() === 0, free: free.has(iso(d)) }); }
    const wave = nextWave(now.getTime()); const todo = [];
    if (wave.length) todo.push({ kind: 'relances', text: wave.length + ' relance(s) J+5 à valider', go: 'prospection' });
    for (const m of load('mailQueue')) todo.push({ kind: 'mail', id: m.id, text: 'Mail à ' + m.to + ' part à ' + hm(new Date(m.sendAt)) + ' (annulable)' });
    return out(200, { brief: briefData(now), recap: recapText(now), stats: stats(now.getTime()), freeCount: free.size, days, usage: usage(), settings: load('settings'), todo });
  }
  if (p === '/api/machines') return out(200, Object.keys(MACHINES));
  if (p === '/api/prospection' && method === 'GET') return out(200, load('mailLog').filter((m) => m.kind === 'prospection').sort((a, b) => b.at - a.at));
  if (p === '/api/prospection/import' && method === 'POST') return out(200, importSends(body.rows));
  const r = p.match(/^\/api\/prospection\/(\w+)\/reply$/);
  if (r && method === 'POST') return out(200, markReply(r[1], body.outcome));
  if (p === '/api/exposed' && method === 'GET') return out(200, exposed());
  if (p === '/api/export-all' && method === 'POST') return out(200, exportAll());
  if (p === '/api/export' && method === 'POST') { const r = exportContact(body.email); return r ? out(200, r) : out(400, { error: 'adresse e-mail invalide' }); }
  if (p === '/api/contrats' && method === 'POST') {
    const list = load('chantiers'); const r = recurring(list, body);
    if (!r) return out(400, { error: 'titre, date, rythme (1 à 26 semaines) et nombre (1 à 52) requis' });
    save('chantiers', [...list, ...r.created.map((c) => ({ id: uid(), createdAt: Date.now(), ...c }))]); return out(201, { created: r.created.length, skipped: r.skipped });
  }
  if (p === '/api/renalto' && method === 'GET') return out(200, renaltoSummary());
  if (p === '/api/renalto/import' && method === 'POST') { const r = importRenalto(String(body.text || '').slice(0, 200000)); return out(r.ok ? 200 : 400, r.ok ? r : { error: r.reason }); }
  if (p === '/api/renalto/suivi' && method === 'POST') { const r = saveSuivi(body); return out(r.ok ? 200 : 400, r.ok ? r : { error: r.reason }); }
  if (p === '/api/relances' && method === 'GET') return out(200, nextWave());
  if (p === '/api/relances/validate' && method === 'POST') return out(200, validateWave(body.ids));
  if (p === '/api/settings' && method === 'POST') {
    const b = body; const s = load('settings');
    for (const [k, [lo, hi]] of Object.entries(SETTINGS)) if (k in b) { const n = Number(b[k]); if (!Number.isFinite(n)) return out(400, { error: k + ' invalide' }); s[k] = Math.min(hi, Math.max(lo, Math.round(n))); }
    save('settings', s); return out(200, s);
  }
  if (p === '/api/ask' && method === 'POST') return out(200, ask(String(body.text || '').slice(0, 1000)));
  if (p === '/api/status') return out(200, { usage: usage(), settings: load('settings'), queue: load('mailQueue').length });
  if (p === '/api/recap') return out(200, { text: recapText() });
  const m = p.match(/^\/api\/(clients|devis|chantiers|prospects)(?:\/(\w+))?$/);
  if (m && LISTS.includes(m[1])) {
    const list = load(m[1]);
    if (method === 'GET') return out(200, list);
    if (method === 'POST') { const b = body; if (m[1] === 'chantiers' && (!String(b.title || '').trim() || !/^\d{4}-\d{2}-\d{2}$/.test(b.start || '') || (b.end && b.end < b.start))) return out(400, { error: 'titre et dates (début ≤ fin) requis' }); if (m[1] === 'chantiers' && !b.force) { const c = overlaps(list, b.start, b.end || b.start); if (c.length) return out(409, { error: 'Ce créneau est déjà pris : ' + c.map((x) => x.title).join(', '), conflicts: c.map((x) => x.title) }); } delete b.force; const it = { id: uid(), createdAt: Date.now(), ...b }; list.push(it); save(m[1], list); return out(201, it); }
    if (method === 'DELETE' && m[2]) { save(m[1], list.filter((x) => x.id !== m[2])); return out(200, { ok: true }); }
  }
  if (p === '/api/quote' && method === 'POST') return out(200, quote(body));
  if (p === '/api/check-quote' && method === 'POST') return out(200, checkQuote(body));
  if (p === '/api/mask' && method === 'POST') return out(200, { text: mask(body.text) });
  if (p === '/api/model' && method === 'POST') return out(200, { model: pickModel(body) });
  if (p === '/api/mail' && method === 'POST') return out(200, enqueueMail(body));
  if (p === '/api/mail/cancel' && method === 'POST') return out(200, { cancelled: cancelMail(body.id) });
  if (p === '/api/kill' && method === 'POST') return out(200, { killSwitch: setKillSwitch(body.on) });
  return out(404, { error: 'introuvable' });
}

return { handle };
})();

const M_import = (() => {
// Reprise du fichier préparé sur le PC. Rejouable : on AJOUTE ce qui manque, on garde ce qui a été noté sur le téléphone,
// et la copie Renalto la plus récente gagne.
const { load, save } = M_store;

function importData(bundle) {
  if (!bundle || bundle.jarvis !== 1 || !bundle.data) return { ok: false, reason: "ce n'est pas un fichier JARVIS" };
  const d = bundle.data; const added = {};
  for (const k of ['clients', 'devis', 'chantiers', 'prospects', 'mailLog', 'mailQueue', 'nuit', 'factures']) {
    if (!Array.isArray(d[k]) || !d[k].length) continue;
    const list = load(k); const key = (x) => x.id || x.number || JSON.stringify(x); const here = new Map(list.map((x) => [key(x), x]));
    const fresh = d[k].filter((x) => !here.has(key(x)));
    for (const x of d[k]) if (here.has(key(x))) here.set(key(x), { ...x, ...here.get(key(x)) });
    save(k, [...list.map((x) => here.get(key(x))), ...fresh]); added[k] = fresh.length;
  }
  if (Array.isArray(d.exclusions)) save('exclusions', [...new Set([...load('exclusions'), ...d.exclusions])]);
  if (d.suivi) save('suivi', { ...d.suivi, ...load('suivi') });
  const cur = load('renalto');
  if (d.renalto && (!cur || (d.renalto.copiedAt || 0) >= (cur.copiedAt || 0))) { save('renalto', d.renalto); added.devisRenalto = d.renalto.items.length; }
  return { ok: true, added };
}

return { importData };
})();

// Remplace le serveur du PC : les mêmes routes tournent directement dans le téléphone (chargé avant app.js).
window.JARVIS_PHONE = true;
window.JARVIS_API = async (u, body, method) => {
  const m = method || (body === undefined ? 'GET' : 'POST');
  const b = JSON.parse(JSON.stringify(body || {}));
  if (u === '/api/import') { const r = M_import.importData(b); if (!r.ok) throw new Error(r.reason); return r; }
  const r = M_routes.handle(m, u, b);
  if (r.status >= 400) throw new Error(r.data.error || 'Erreur ' + r.status);
  if (u === '/api/ask' && r.data.via === 'ia') return { via: 'sans-ia', reply: 'Pas d’IA sur le téléphone. Demande-moi « qui me doit de l’argent », « devis », « regarde le devis 31 » ou « jours libres ».' };
  return r.data;
};
navigator.storage && navigator.storage.persist && navigator.storage.persist(); // demande au téléphone de ne jamais vider ces données

// Interface JARVIS : HTML/CSS/JS sans framework. Le texte venant des données passe par textContent (pas d'innerHTML).
'use strict';
const PAGES = [['accueil', 'Accueil', 'home'], ['prospection', 'Prospection', 'send'], ['devis', 'Devis', 'file'], ['chantiers', 'Chantiers', 'calendar'], ['reglages', 'Réglages', 'sliders']];
const $ = (s) => document.querySelector(s);
// La version en ligne (cloud/) remplace l'appel au serveur et la navigation.
const NAV = window.JARVIS_NAV || { get: () => location.hash.slice(1), set: (id) => { location.hash = id; } };
const store = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };
const api = window.JARVIS_API || ((u, body, method) => fetch(u, body === undefined && !method ? {} : { method: method || 'POST', body: JSON.stringify(body || {}) }).catch(() => { throw new Error('JARVIS est arrêté. Rouvre-le avec l’icône « JARVIS sur ce PC » du bureau.'); }).then(async (r) => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || 'Erreur ' + r.status); return j; }));
const SVGNS = 'http://www.w3.org/2000/svg';
function icon(name) { const s = document.createElementNS(SVGNS, 'svg'); s.setAttribute('class', 'ic'); s.setAttribute('aria-hidden', 'true'); const u = document.createElementNS(SVGNS, 'use'); u.setAttribute('href', '#i-' + name); s.append(u); return s; }
function h(tag, attrs, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'class') e.className = v;
    else if (k in e && k !== 'list') e[k] = v; else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) e.append(c.nodeType ? c : document.createTextNode(c));
  return e;
}
// Mode simple (par défaut) : ce que Jordan n'utilise pas est masqué, rien n'est supprimé. Réglages > « Tout afficher ».
const full = () => store.get('jarvis-tout') === '1';
const fold = (title, ...kids) => h('details', { class: 'fold' }, h('summary', {}, title), h('div', { class: 'grid' }, ...kids));
const eur = (n) => new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 }).format(n);
const dfr = (t) => new Date(t).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: '2-digit' });
const JOURS = ['dim.', 'lun.', 'mar.', 'mer.', 'jeu.', 'ven.', 'sam.'];
let toastT;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => (t.hidden = true), 3500); }
const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message); } };
const card = (title, aside, ...body) => h('section', { class: 'card' }, title ? h('div', { class: 'card-head' }, h('h2', {}, title), aside || null) : null, ...body);
const body = (...k) => h('div', { class: 'body' }, ...k);
const head = (title, sub, actions) => h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, title), sub ? h('p', {}, sub) : null), actions || null);
const empty = (ic, title, text) => h('div', { class: 'empty' }, h('span', { class: 'badge-ic' }, icon(ic)), h('b', {}, title), text ? h('p', {}, text) : null);
const note = (kind, ic, text) => h('div', { class: 'note ' + kind }, icon(ic), h('span', {}, text));

// Texte du récap / des réponses : titres en majuscules -> sous-titres, lignes « - » -> liste.
function rich(text) {
  const box = h('div', { class: 'rich' }); let ul = null;
  String(text).split('\n').forEach((raw, i) => {
    const line = raw.trim(); if (!line) { ul = null; return; }
    if (/^JARVIS - /.test(line)) return;
    const m = /^([A-ZÀ-Ý][A-ZÀ-Ý' ]{4,})(.*)$/.exec(line);
    if (m) { ul = null; const t = m[1].trim().toLowerCase(); box.append(h('h3', {}, t[0].toUpperCase() + t.slice(1) + (m[2] ? ' ' + m[2].trim().replace(/^:\s*/, ': ') : ''))); return; }
    if (/^- /.test(line)) { if (!ul) { ul = h('ul'); box.append(ul); } ul.append(h('li', {}, line.slice(2))); return; }
    ul = null; box.append(line.startsWith('(') ? h('small', {}, line.replace(/[()]/g, '')) : h('p', {}, line));
  });
  return box;
}

/* ---------- Thème ---------- */
const systemDark = () => matchMedia('(prefers-color-scheme:dark)').matches;
function curTheme() { return document.documentElement.dataset.theme || (systemDark() ? 'dark' : 'light'); }
function applyTheme(t) { if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme; $('#themelabel').textContent = curTheme() === 'dark' ? 'Thème clair' : 'Thème sombre'; }
const flipTheme = () => { const next = curTheme() === 'dark' ? 'light' : 'dark'; store.set('jarvis-theme', next); applyTheme(next); };
$('#theme').onclick = flipTheme; $('#theme2').onclick = flipTheme;
applyTheme(store.get('jarvis-theme'));

/* ---------- Menu / routage ---------- */
function buildMenus(cur) {
  const cur_ = (id) => (id === cur ? 'page' : null);
  $('#menu').replaceChildren(...PAGES.map(([id, l, i]) => h('a', { href: '#' + id, 'aria-current': cur_(id) }, icon(i), l)));
  $('#tabbar').replaceChildren(...PAGES.map(([id, l, i]) => h('a', { href: '#' + id, 'aria-current': cur_(id) }, icon(i), l)));
}
const VIEWS = { accueil: vAccueil, prospection: vProspection, devis: vDevis, chantiers: vChantiers, reglages: vReglages };
async function route() {
  const id = NAV.get() || 'accueil'; const cur = VIEWS[id] ? id : 'accueil';
  buildMenus(cur);
  const main = $('#view');
  try { const v = await VIEWS[cur](); main.replaceChildren(v); } catch (e) { main.replaceChildren(note('bad', 'alert', 'Erreur : ' + e.message)); }
  main.style.animation = 'none'; void main.offsetWidth; main.style.animation = '';
  main.focus({ preventScroll: true }); window.scrollTo(0, 0);
  refreshKill();
}
addEventListener('hashchange', route);
async function refreshKill() { try { const s = await api('/api/status'); $('#killbadge').hidden = $('#killbadge2').hidden = !s.settings.killSwitch; } catch {} }

// Pages à jour mais serveur pas encore redémarré : on prévient au lieu de planter.
const restartNote = () => note('info', 'alert', 'Nouveauté en attente : ferme la fenêtre noire de JARVIS, puis rouvre-le.');

/* ---------- Accueil ---------- */
function briefCard(b) {
  if (!b) return restartNote();
  const row = (ic, label, text, hot) => h('li', {}, h('span', { class: 'chip' }, icon(ic)), h('div', { class: 'main' }, h('small', {}, label), h('b', {}, text)), hot ? h('span', { class: 'state warn' }, 'À faire') : null);
  const nd = b.next ? new Date(b.next.start + 'T00:00:00Z').toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }) : '';
  return card('Brief du jour', null, body(h('ul', { class: 'list brief' },
    row('calendar', "Aujourd'hui", b.today.length ? b.today.join(', ') : 'Aucun chantier'),
    row('calendar', 'Demain', b.tomorrow.length ? b.tomorrow.join(', ') : b.next ? 'Libre. Prochain chantier : ' + b.next.title + ', ' + nd : 'Libre, aucun chantier prévu'),
    row('clock', 'Relances J+5', b.wave ? b.wave + ' à valider dans Prospection' : 'Aucune due', b.wave > 0),
    row('send', "Mails en attente d'envoi", b.queue ? b.queue + ' (annulables 10 min)' : 'Aucun')),
    h('p', { class: 'hint', style: 'white-space:pre-line;margin-top:12px' }, b.night)));
}
async function vAccueil() {
  const d = await api('/api/home');
  const p = Math.min(100, Math.round(d.usage.ratio * 100)); const mode = p >= 90 ? 'IA à l\'arrêt' : p >= 70 ? 'mode économie' : 'consommation normale';
  const stat = (ic, n, l, hot) => h('div', { class: 'stat' + (hot ? ' hot' : '') }, h('span', { class: 'chip' }, icon(ic)), h('div', {}, h('b', {}, n), h('span', {}, l)));
  const days = h('div', { class: 'days', role: 'list' }, d.days.map((x) => {
    const dt = new Date(x.date + 'T00:00:00Z');
    return h('div', { class: 'day' + (x.free ? ' free' : '') + (x.sunday ? ' sun' : ''), role: 'listitem', title: x.free ? 'Jour libre' : x.sunday ? 'Dimanche' : 'Chantier' }, JOURS[dt.getUTCDay()], h('b', {}, dt.getUTCDate()), x.free ? h('em', {}, 'libre') : x.sunday ? '' : 'occupé');
  }));
  const todo = d.todo.length ? h('ul', { class: 'list' }, d.todo.map((t) => h('li', {}, h('div', { class: 'main' }, h('b', {}, t.text)),
    t.kind === 'relances' ? h('a', { class: 'btn sm primary', href: '#prospection' }, 'Voir') :
      h('button', { class: 'sm', onclick: guard(async () => { await api('/api/mail/cancel', { id: t.id }); toast('Mail annulé'); route(); }) }, 'Annuler')))) : empty('check', 'Rien à valider', 'Tout est à jour.');
  const date = new Date().toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
  const rd = await api('/api/renalto').catch(() => null);
  const invoices = (rd && rd.invoices) || []; const late = invoices.filter((x) => x.status === 'late');
  const sum = (l) => l.reduce((a, x) => a + x.due, 0);
  const pending = (rd && rd.pending) || { count: 0, total: 0 };
  const tile = (cls, ic, big, label, sub, go) => h('a', { class: 'tile ' + cls, href: '#' + go }, h('span', { class: 'chip' }, icon(ic)), h('b', {}, big), h('span', {}, label), h('small', {}, sub));
  const hello = new Date().getHours() >= 18 || new Date().getHours() < 5 ? 'Bonsoir Jordan' : 'Bonjour Jordan';
  const hero = h('section', { class: 'hero' },
    h('div', {}, h('small', {}, date[0].toUpperCase() + date.slice(1)), h('h1', {}, hello),
      h('p', {}, late.length ? `${eur(sum(late))} de factures en retard à récupérer.` : pending.count ? `${pending.count} devis attendent une réponse.` : 'Tout est à jour.')),
    h('button', { class: 'talk', onclick: openChat }, h('span', {}, icon('mic')), 'Parler à JARVIS'));
  const money = invoices.length ? card('Argent à encaisser', h('span', { class: 'state info' }, eur2(sum(invoices))), h('ul', { class: 'list' }, invoices.map((x) => h('li', {}, h('div', { class: 'main' }, h('b', {}, x.client), h('small', {}, `${x.number} · échéance ${dfr(x.dueDate)}`)),
    h('span', { class: 'row' }, h('b', {}, eur2(x.due)), h('span', { class: 'state ' + (x.status === 'late' ? 'danger' : '') }, x.status === 'late' ? 'En retard' : 'À venir')))))) : null;
  return h('div', { class: 'grid' },
    hero,
    window.JARVIS_PHONE && !(rd && rd.items.length) ? h('a', { class: 'btn primary', href: '#reglages' }, 'Importer mes données du PC') : null,
    h('div', { class: 'tiles' },
      tile('red', 'alert', eur(sum(late)), 'En retard', late.length + ' facture(s)', 'devis'),
      tile('orange', 'file', eur(pending.total), 'Devis en attente', pending.count + ' à relancer', 'devis'),
      tile('green', 'send', String(d.stats.due), 'Relances prospection', d.stats.replies + ' réponse(s) reçue(s)', 'prospection'),
      tile('blue', 'calendar', String(d.freeCount), 'Jours libres', 'sur les 14 prochains', 'chantiers')),
    full() ? h('div', { class: 'stats' }, stat('send', d.stats.sent, 'mails envoyés'), stat('reply', d.stats.replies, 'réponses reçues'), stat('clock', d.stats.due, 'relances à faire', d.stats.due > 0), stat('calendar', d.freeCount, 'jours libres sur 14', d.freeCount >= 3)) : null,
    money,
    briefCard(d.brief),
    h('div', { class: full() ? 'grid two' : 'grid' },
      h('div', { class: 'grid' },
        full() || d.todo.length ? card('À valider', d.todo.length ? h('span', { class: 'state warn' }, d.todo.length + ' en attente') : null, todo) : null,
        card('Les 14 prochains jours', null, body(days,
          h('div', { class: 'legend' }, h('span', {}, h('i', { class: 'dot', style: 'background:var(--busy);border:1px solid var(--line-2)' }), 'chantier'), h('span', {}, h('i', { class: 'dot', style: 'background:var(--free);border:1px solid var(--orange)' }), 'jour libre')),
          d.freeCount >= 3 ? h('div', { style: 'margin-top:14px' }, note('info', 'alert', `${d.freeCount} jours sans chantier : bon moment pour une vague de prospection.`)) : null))),
      !full() ? null : h('div', { class: 'grid' },
        card('Récap du matin', null, body(rich(d.recap))),
        card('Jetons du jour', h('small', {}, mode), body(
          h('div', { class: 'gauge-line' }, h('b', {}, p + ' %'), h('small', {}, `${d.usage.used.toLocaleString('fr-FR')} sur ${d.usage.cap.toLocaleString('fr-FR')}`)),
          h('div', { class: 'gauge' + (p >= 90 ? ' stop' : p >= 70 ? ' eco' : ''), role: 'progressbar', 'aria-label': 'Jetons du jour', 'aria-valuenow': p, 'aria-valuemin': 0, 'aria-valuemax': 100 }, h('i', { style: `width:${p}%` })),
          h('p', { class: 'hint' }, 'Économie à 70 %, arrêt de l\'IA à 90 %.'))))));
}

/* ---------- Prospection ---------- */
const TYPE_L = { pro: 'Professionnel', collectivite: 'Collectivité', particulier: 'Particulier' };
const status = (m) => (m.replied ? (m.outcome === 'interesse' ? ['Intéressé', 'ok'] : m.outcome === 'repondu' ? ['A répondu', 'warn'] : ['Refus', 'danger']) : m.followedUp ? ['Relancé', 'warn'] : ['En attente', '']);
async function vProspection() {
  const [rows, wave] = await Promise.all([api('/api/prospection'), api('/api/relances')]);
  let fs = 'tous', ft = 'tous', q = '';
  const tbody = h('tbody'); const count = h('small', {});
  const reply = async (m, outcome) => { await api(`/api/prospection/${m.id}/reply`, { outcome }); toast(`Réponse notée : ${m.name || m.to} sort des relances.`); route(); };
  const draw = () => {
    const f = rows.filter((m) => (ft === 'tous' || m.recipientType === ft) && (q === '' || (m.to + ' ' + (m.name || '')).toLowerCase().includes(q)) &&
      (fs === 'tous' || (fs === 'attente' && !m.replied) || (fs === 'repondu' && m.replied)));
    count.textContent = `${f.length} envoi${f.length > 1 ? 's' : ''}`;
    tbody.replaceChildren(...(f.length ? f.map((m) => {
      const [sl, sc] = status(m);
      return h('tr', {}, h('td', { class: 'who' }, h('b', {}, m.name || m.to), m.name ? h('small', {}, m.to) : null), h('td', {}, TYPE_L[m.recipientType] || m.recipientType), h('td', {}, dfr(m.at)), h('td', {}, h('span', { class: 'state ' + sc }, sl)),
        h('td', {}, m.replied ? null : h('div', { class: 'row' }, h('button', { class: 'sm green', onclick: guard(() => reply(m, 'interesse')) }, 'Intéressé'), h('button', { class: 'sm', onclick: guard(() => reply(m, 'refus')) }, 'Refus'), h('button', { class: 'sm', onclick: guard(() => reply(m, 'repondu')) }, 'A répondu'))));
    }) : [h('tr', {}, h('td', { colSpan: 5 }, empty('inbox', rows.length ? 'Aucun résultat' : 'Aucun envoi pour le moment', rows.length ? 'Change les filtres ou la recherche.' : 'Importe la liste de tes envois plus bas pour suivre les réponses.')))]));
  };
  const sel = (opts, on) => h('select', { onchange: (e) => on(e.target.value) }, opts.map(([v, l]) => h('option', { value: v }, l)));
  const imp = h('textarea', { rows: 4, placeholder: 'Un envoi par ligne : adresse ; nom ; type (pro ou collectivite) ; date AAAA-MM-JJ' });
  const waveBody = wave.length ? h('div', {}, h('ul', { class: 'list' }, wave.map((m) => h('li', {}, h('div', { class: 'main' }, h('b', {}, m.name || m.to), h('small', {}, `${TYPE_L[m.recipientType]} · envoyé le ${dfr(m.at)}`)), h('span', { class: 'state warn' }, 'Relance J+5')))),
    body(h('div', { class: 'row' }, h('button', { class: 'primary', onclick: guard(async () => {
      if (!confirm(`Créer ${wave.length} brouillon(s) de relance à relire ? Rien ne part tout seul.`)) return;
      const r = await api('/api/relances/validate', {}); toast(`${r.drafts} brouillon(s) créé(s) dans ${r.folder || 'data/drafts'}.`); route();
    }) }, icon('check'), `Valider la vague (${wave.length})`), h('small', {}, 'Mairies d\'abord, 20 au maximum. Ce sont des brouillons : tu envoies toi-même.')))) : empty('check', 'Aucune relance due', 'Les relances apparaissent 5 jours après un envoi sans réponse.');
  const page = h('div', { class: 'grid' }, head('Prospection', 'Suivi des envois, des réponses et des relances.'),
    card('Prochaine vague de relances', wave.length ? h('span', { class: 'state warn' }, wave.length + ' à valider') : null, waveBody),
    card('Envois', count,
      h('div', { class: 'toolbar' },
        h('div', {}, h('label', {}, 'Statut'), sel([['tous', 'Tous'], ['attente', 'En attente'], ['repondu', 'Répondus']], (v) => { fs = v; draw(); })),
        h('div', {}, h('label', {}, 'Type'), sel([['tous', 'Tous'], ['collectivite', 'Collectivités'], ['pro', 'Professionnels']], (v) => { ft = v; draw(); })),
        h('div', {}, h('label', {}, 'Recherche'), h('input', { type: 'search', placeholder: 'Nom ou adresse', oninput: (e) => { q = e.target.value.toLowerCase(); draw(); } }))),
      h('div', { class: 'tablewrap' }, h('table', {}, h('thead', {}, h('tr', {}, ['Destinataire', 'Type', 'Envoyé le', 'Statut', 'Réponse'].map((x) => h('th', {}, x)))), tbody))),
    !full() ? null : card('Importer des envois déjà faits', null, body(imp, h('div', { class: 'row', style: 'margin-top:12px' }, h('button', { class: 'green', onclick: guard(async () => {
      const rows2 = imp.value.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { const [to, name, type, date] = l.split(/[;\t]/).map((x) => (x || '').trim()); return { to, name, type, date }; });
      const r = await api('/api/prospection/import', { rows: rows2 }); toast(`${r.added} ajouté(s), ${r.skipped.length} ignoré(s).`); route();
    }) }, icon('plus'), 'Importer')))));
  draw(); return page;
}

/* ---------- Renalto : copie manuelle, lecture seule ---------- */
const eur2 = (n) => new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' }).format(n);
function renaltoCard(d) {
  if (!d) return restartNote();
  let fs = 'tous';
  const tbody = h('tbody'); const chips = h('div', { class: 'chips' });
  const lbl = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  const cls = (s) => (s === 'accepté' ? 'ok' : s === 'exporté' ? '' : s === 'brouillon' ? 'warn' : 'info');
  const draw = () => {
    chips.replaceChildren(...[{ status: 'tous', count: d.items.length, total: d.totals.reduce((a, t) => a + t.total, 0) }, ...d.totals].map((t) =>
      h('button', { class: 'chipbtn' + (fs === t.status ? ' on' : ''), onclick: () => { fs = t.status; draw(); } }, h('b', {}, t.status === 'tous' ? 'Tous' : lbl(t.status)), h('small', {}, `${t.count} · ${eur2(t.total)}`))));
    const f = d.items.filter((it) => fs === 'tous' || it.status === fs);
    tbody.replaceChildren(...f.map((it) => h('tr', {}, h('td', {}, it.number || '—'), h('td', { class: 'who' }, h('b', {}, it.title), it.client ? h('small', {}, it.client) : null),
      h('td', {}, h('span', { class: 'state ' + cls(it.status) }, lbl(it.status))), h('td', { class: 'num' }, it.amount == null ? 'Non chiffré' : eur2(it.amount)))));
  };
  const ta = h('textarea', { rows: 5, placeholder: 'Colle ici la liste des devis copiée depuis Renalto' });
  const paste = h('details', {}, h('summary', {}, d.items.length ? 'Mettre à jour la copie' : 'Coller la liste'), ta,
    h('div', { class: 'row', style: 'margin-top:10px' }, h('button', { class: 'green', onclick: guard(async () => {
      const r = await api('/api/renalto/import', { text: ta.value });
      toast(`${r.count} devis copié(s)${r.skipped.length ? ', ' + r.skipped.length + ' ligne(s) ignorée(s)' : ''}.`); route();
    }) }, icon('plus'), 'Enregistrer la copie'), h('small', {}, 'Remplace la copie précédente. Rien n\'est envoyé à Renalto ni à personne.')));
  if (!d.items.length) return card('Renalto', h('span', { class: 'state' }, 'Aucune copie'), body(h('p', { class: 'muted' }, 'Copie la liste de tes devis dans Renalto et colle-la ici : elle s\'affichera en lecture seule, sans calcul ni envoi.'), paste));
  draw();
  return card('Renalto : devis', h('span', { class: 'state' }, 'Copie du ' + dfr(d.copiedAt)),
    body(chips, h('div', { class: 'tablewrap tall' }, h('table', {}, h('thead', {}, h('tr', {}, ['N°', 'Projet', 'Statut', 'Montant HT'].map((x) => h('th', {}, x)))), tbody)),
      h('small', { class: 'muted' }, 'Lecture seule : copie de Renalto, aucun envoi ni relance, aucun calcul de marge sur ces lignes.'), full() ? paste : null));
}

// Devis en attente : champs de suivi (gardés sur ce PC) et texte de relance à copier. Aucun envoi.
const relanceText = (d) => `Objet : Votre devis ${d.number}

Bonjour${d.client ? ' ' + d.client : ''},

Je reviens vers vous au sujet de mon devis n° ${d.number}${d.amount == null ? '' : ', d’un montant de ' + eur2(d.amount)}.
Avez-vous eu le temps de le regarder ?

Je reste à votre disposition pour répondre à vos questions, ajuster un point si besoin et convenir d’une date d’intervention.

Bien cordialement,
Jordan
Jordan Paysage TP 33`;
function draftsCard(d) {
  if (!d || !d.drafts || !d.drafts.length) return null;
  return card('Brouillons de facture', h('span', { class: 'state warn' }, 'Non créées dans Renalto'), body(...d.drafts.map((f) => {
    const ta = h('textarea', { rows: 12, 'aria-label': 'Brouillon de facture ' + f.number }); ta.value = f.text;
    return h('details', {}, h('summary', {}, `${f.number} · ${f.client || 'client à compléter'}`), ta,
      h('div', { class: 'row', style: 'margin:10px 0' }, h('button', { class: 'green', onclick: guard(async () => { ta.select(); await navigator.clipboard.writeText(ta.value); toast('Texte copié.'); }) }, 'Copier le texte')));
  })));
}
function pendingCard(d) {
  const p = d && d.pending; if (!p || !p.count) return null;
  const row = (it) => {
    const s = it.suivi;
    const field = (key, label, type) => h('div', {}, h('label', {}, label), h('input', { type, value: s[key] || '', 'aria-label': label + ' ' + it.number,
      onchange: guard(async (e) => { await api('/api/renalto/suivi', { number: it.number, [key]: e.target.value }); s[key] = e.target.value; toast('Noté pour ' + it.number + '.'); }) }));
    const ta = h('textarea', { rows: 11, 'aria-label': 'Texte de relance ' + it.number }); ta.value = relanceText(it);
    return h('details', { class: 'item' }, h('summary', {}, h('span', {}, h('b', {}, it.client || it.title), h('small', {}, it.number)), h('b', { class: 'amount' }, it.amount == null ? 'Non chiffré' : eur2(it.amount))),
      h('small', { class: 'muted' }, 'Projet : ' + it.title),
      h('div', { class: 'fields', style: 'margin-top:10px' }, field('sentAt', 'Envoyé le', 'date'), field('relanceAt', 'Relancé le', 'date'), field('contact', 'Téléphone ou e-mail', 'text'), field('note', 'Note', 'text')),
      h('label', {}, 'Texte de relance (relis-le avant de l’envoyer)'), ta,
      h('div', { class: 'row', style: 'margin:10px 0' }, h('button', { class: 'green', onclick: guard(async () => { ta.select(); await navigator.clipboard.writeText(ta.value); toast('Texte copié.'); }) }, 'Copier le texte')));
  };
  return card('Devis en attente', h('span', { class: 'state info' }, `${p.count} · ${eur2(p.total)}`), body(...p.items.map(row),
    p.tests.length ? h('small', { class: 'muted' }, 'Non compté car devis de test : ' + p.tests.join(', ') + '.') : null,
    h('small', { class: 'muted' }, 'D’après la copie du ' + dfr(d.copiedAt) + '. Vérifie dans Renalto avant de relancer. JARVIS n’envoie rien.')));
}

/* ---------- Devis ---------- */
async function vDevis() {
  const machines = await api('/api/machines');
  const lines = [{ hours: 3, laborRate: 25, machine: '', materials: 0, disposal: 0, fuel: 0, travel: 0 }];
  const st = { margin: 30, min: 20, renalto: '' };
  const out = h('div', { class: 'stack' }); const box = h('div', { class: 'stack' }); let t;
  const num = (l, k, label, step) => h('div', {}, h('label', {}, label), h('input', { type: 'number', inputMode: 'decimal', min: 0, step: step || 1, value: l[k], oninput: (e) => { l[k] = Math.max(0, Number(e.target.value) || 0); calc(); } }));
  const drawLines = () => box.replaceChildren(...lines.map((l, i) => h('section', { class: 'card line-card' },
    h('div', { class: 'row sp' }, h('b', {}, `Ligne ${i + 1}`), lines.length > 1 ? h('button', { class: 'sm quiet', onclick: () => { lines.splice(i, 1); drawLines(); calc(); } }, icon('trash'), 'Retirer') : null),
    h('div', { class: 'fields' }, num(l, 'hours', 'Heures', 0.5), num(l, 'laborRate', 'Taux horaire (€/h)'),
      h('div', {}, h('label', {}, 'Machine'), h('select', { onchange: (e) => { l.machine = e.target.value; calc(); } }, h('option', { value: '' }, 'Aucune'), machines.map((m) => h('option', { value: m, selected: m === l.machine }, m)))),
      num(l, 'materials', 'Matériaux (€)'), num(l, 'disposal', 'Évacuation (€)'), num(l, 'fuel', 'Carburant (€)'), num(l, 'travel', 'Déplacement (€)')))));
  const calc = () => { clearTimeout(t); t = setTimeout(guard(async () => {
    const r = await api('/api/quote', { lines, margin: st.margin / 100, minMargin: st.min / 100 });
    const kids = [h('div', { class: 'result' }, h('div', {}, h('small', {}, 'Coût'), h('b', {}, eur(r.cost))), h('div', { class: 'price' }, h('small', {}, 'Prix à proposer'), h('b', {}, eur(r.price))), h('div', {}, h('small', {}, 'Marge'), h('b', {}, Math.round(r.margin * 100) + ' %'))),
      r.alert ? note('bad', 'alert', r.alert) : note('good', 'check', 'La marge est au-dessus du minimum.'), h('small', {}, 'À mentionner sur le devis : ' + r.mention)];
    if (st.renalto !== '' && Number(st.renalto) > 0) {
      const c = await api('/api/check-quote', { price: Number(st.renalto), lines, minMargin: st.min / 100 });
      const gain = Number(st.renalto) - c.cost;
      kids.push(c.ok ? note('good', 'check', `Prix saisi dans Renalto : ${eur(Number(st.renalto))}. Tu gagnes ${eur(gain)} (${Math.round(c.margin * 100)} %).`)
        : note('bad', 'alert', `Prix saisi dans Renalto : ${eur(Number(st.renalto))}. ${gain >= 0 ? 'Tu ne gagnes que ' + eur(gain) : 'Tu perds ' + eur(-gain)} (${Math.round(c.margin * 100)} %). Minimum conseillé : ${eur(c.suggestedMin)}.`));
    }
    kids.push(h('small', {}, 'JARVIS n\'envoie aucun devis : tu relis et tu envoies toi-même.'));
    out.replaceChildren(...kids);
  }), 150); };
  drawLines(); calc();
  const rd = await api('/api/renalto').catch(() => null);
  return h('div', { class: 'grid' }, head('Devis', 'Tes devis Renalto et le calcul de tes prix.'),
    pendingCard(rd), draftsCard(rd), renaltoCard(rd),
    fold('Calculer un prix et ma marge', box,
    h('div', {}, h('button', { class: 'green', onclick: () => { lines.push({ hours: 0, laborRate: 25, machine: '', materials: 0, disposal: 0, fuel: 0, travel: 0 }); drawLines(); } }, icon('plus'), 'Ajouter une ligne')),
    card('Marge', null, body(
      h('label', { id: 'ml' }, 'Marge visée : 30 %'), h('input', { type: 'range', min: 0, max: 60, value: 30, 'aria-labelledby': 'ml', oninput: (e) => { st.margin = Number(e.target.value); $('#ml').textContent = `Marge visée : ${st.margin} %`; calc(); } }),
      h('div', { class: 'fields', style: 'margin-top:12px' }, h('div', {}, h('label', {}, 'Marge minimum (%)'), h('input', { type: 'number', min: 0, max: 90, value: 20, oninput: (e) => { st.min = Number(e.target.value) || 0; calc(); } })),
        h('div', {}, h('label', {}, 'Prix saisi dans Renalto (€)'), h('input', { type: 'number', inputMode: 'decimal', min: 0, placeholder: 'Ex. 450', oninput: (e) => { st.renalto = e.target.value; calc(); } }))))),
    card('Résultat', null, body(out))));
}

/* ---------- Chantiers ---------- */
async function vChantiers() {
  const list = (await api('/api/chantiers')).sort((a, b) => a.start.localeCompare(b.start));
  const f = h('form', { class: 'fields', onsubmit: guard(async (e) => { e.preventDefault(); const d = Object.fromEntries(new FormData(e.target));
    const end = d.end || d.start; const c = list.filter((x) => x.start <= end && (x.end || x.start) >= d.start);
    if (c.length && !confirm('Ce créneau est déjà pris par : ' + c.map((x) => x.title).join(', ') + '. Ajouter quand même ?')) return;
    await api('/api/chantiers', { title: d.title, start: d.start, end, force: c.length > 0 }); toast('Chantier ajouté.'); route(); }) },
    h('div', {}, h('label', {}, 'Titre'), h('input', { name: 'title', required: true, maxLength: 120, placeholder: 'Ex. Élagage à Mérignac' })),
    h('div', {}, h('label', {}, 'Début'), h('input', { name: 'start', type: 'date', required: true })),
    h('div', {}, h('label', {}, 'Fin'), h('input', { name: 'end', type: 'date' })),
    h('div', { style: 'align-self:end' }, h('button', { class: 'primary', type: 'submit' }, icon('plus'), 'Ajouter')));
  return h('div', { class: 'grid' }, head('Chantiers', 'Les chantiers définissent tes jours occupés.'),
    card('Nouveau chantier', null, body(f, h('p', { class: 'hint' }, 'Les jours sans chantier apparaissent « libres » sur l\'accueil. Si le créneau est déjà pris, JARVIS te prévient et demande confirmation.'))),
    fold('Contrat d’entretien (passages réguliers)', contractCard()),
    card('Chantiers prévus', h('small', {}, `${list.length} au total`), list.length ? h('ul', { class: 'list' }, list.map((c) => h('li', {}, h('div', { class: 'main' }, h('b', {}, c.title), h('small', {}, `Du ${dfr(c.start)} au ${dfr(c.end || c.start)}`)),
      h('button', { class: 'sm quiet', 'aria-label': 'Supprimer ' + c.title, onclick: guard(async () => { if (!confirm(`Supprimer « ${c.title} » ?`)) return; await api('/api/chantiers/' + c.id, {}, 'DELETE'); route(); }) }, icon('trash'), 'Supprimer')))) : empty('calendar', 'Aucun chantier', 'Tous les jours sont libres. Ajoute ton prochain chantier ci-dessus.')));
}

/* ---------- Contrats d'entretien ---------- */
function contractCard() {
  const field = (label, attrs) => h('div', {}, h('label', {}, label), h('input', attrs));
  const f = h('form', { class: 'fields', onsubmit: guard(async (e) => { e.preventDefault(); const d = Object.fromEntries(new FormData(e.target));
    const r = await api('/api/contrats', d).catch((x) => { throw new Error(x.message === 'introuvable' ? 'Ferme la fenêtre noire de JARVIS puis rouvre-le pour cette nouveauté.' : x.message); });
    toast(r.created + ' passage(s) ajouté(s).' + (r.skipped.length ? ' Dates déjà prises, non ajoutées : ' + r.skipped.map(dfr).join(', ') + '.' : '')); route(); }) },
    field('Client ou lieu', { name: 'title', required: true, maxLength: 120, placeholder: 'Ex. Entretien jardin Dupont' }),
    field('Premier passage', { name: 'start', type: 'date', required: true }),
    field('Toutes les (semaines)', { name: 'everyWeeks', type: 'number', min: 1, max: 26, value: 2, required: true }),
    field('Nombre de passages', { name: 'count', type: 'number', min: 1, max: 52, value: 6, required: true }),
    h('div', { style: 'align-self:end' }, h('button', { class: 'green', type: 'submit' }, icon('calendar'), 'Placer au planning')));
  return card("Contrat d'entretien", null, body(f, h('p', { class: 'hint' }, "Les passages s'ajoutent au planning. Un jour déjà pris est laissé de côté et signalé.")));
}

/* ---------- Données : ce que JARVIS lit, export d'un contact ---------- */
function privacyCard(x) {
  if (!x) return restartNote();
  const email = h('input', { type: 'email', placeholder: 'adresse du contact' });
  return card('Ce que JARVIS peut lire', null, body(
    h('ul', { class: 'list' }, x.sources.map((s) => h('li', {}, h('div', { class: 'main' }, h('b', {}, s.label)), h('span', { class: 'state' }, String(s.count))))),
    h('p', { class: 'hint' }, 'Jamais lu : ' + x.never.join(' ; ') + '.'),
    h('label', {}, 'Exporter tout ce que JARVIS sait sur un contact'),
    h('div', { class: 'row' }, email, h('button', { class: 'green', onclick: guard(async () => {
      const r = await api('/api/export', { email: email.value });
      const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(r, null, 2)], { type: 'application/json' })), download: 'jarvis-contact.json' });
      document.body.append(a); a.click(); a.remove();
      toast(Object.values(r.data).reduce((n, l) => n + l.length, 0) + ' élément(s) exporté(s).');
    }) }, icon('file'), 'Exporter'))));
}


/* ---------- Version en ligne : reprise des données, une seule fois ---------- */
function migrateCard() {
  const file = h('input', { type: 'file', accept: '.json,application/json' });
  return card('Reprendre les données de l’ancien JARVIS', null, body(file,
    h('div', { class: 'row', style: 'margin-top:10px' }, h('button', { class: 'green', onclick: guard(async () => {
      if (!file.files[0]) return toast('Choisis d’abord le fichier de reprise.');
      const r = await api('/api/migrate', JSON.parse(await file.files[0].text()));
      toast('Données reprises : ' + Object.values(r.added).reduce((a, n) => a + n, 0) + ' élément(s).'); route();
    }) }, icon('plus'), 'Reprendre'), h('small', {}, 'Une seule fois. Ajoute seulement, n’efface rien.'))));
}

/* ---------- Version téléphone : reprise du fichier préparé sur le PC ---------- */
function importCard() {
  const file = h('input', { type: 'file', accept: '.json,application/json' });
  return card('Mes données du PC', null, body(h('p', { style: 'margin-top:0' }, 'Choisis le fichier JARVIS préparé sur le PC. Il reste dans ce téléphone.'), file,
    h('div', { class: 'row', style: 'margin-top:10px' }, h('button', { class: 'green', onclick: guard(async () => {
      if (!file.files[0]) return toast('Choisis d’abord le fichier.');
      const r = await api('/api/import', JSON.parse(await file.files[0].text()));
      toast('Données reprises' + (r.added.devisRenalto ? ' : ' + r.added.devisRenalto + ' devis.' : '.')); route();
    }) }, icon('plus'), 'Importer'))));
}

/* ---------- PC : préparer le fichier pour le téléphone ---------- */
function phoneFileCard() {
  return card('Mettre à jour le téléphone', null, body(h('p', { style: 'margin-top:0' }, 'Crée le fichier « jarvis-telephone.json » dans Téléchargements. Passe-le au téléphone, puis Réglages > Importer.'),
    h('button', { class: 'green', onclick: guard(async () => {
      const r = await api('/api/export-all', {});
      const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(r)], { type: 'application/json' })), download: 'jarvis-telephone.json' });
      document.body.append(a); a.click(); a.remove(); toast('Fichier prêt dans Téléchargements.');
    }) }, icon('file'), 'Préparer le fichier')));
}

/* ---------- Réglages ---------- */
async function vReglages() {
  const s = (await api('/api/status')).settings; const x = await api('/api/exposed').catch(() => null);
  const field = (key, label, min, max, hint) => h('div', {}, h('label', { for: 'f-' + key }, label), h('input', { id: 'f-' + key, type: 'number', min, max, value: s[key] }), h('span', { class: 'hint' }, hint));
  return h('div', { class: 'grid' }, head('Réglages', 'Affichage et sécurité.'),
    card('Affichage', h('span', { class: 'state ok' }, full() ? 'Complet' : 'Simple'), body(h('p', { style: 'margin-top:0' }, full() ? 'Tout est affiché.' : 'Les options rarement utiles sont masquées. Rien n’est supprimé.'),
      h('button', { class: 'green', onclick: () => { store.set('jarvis-tout', full() ? '0' : '1'); route(); } }, full() ? 'Revenir au mode simple' : 'Tout afficher'))),
    full() ? privacyCard(x) : null, window.JARVIS_CLOUD ? migrateCard() : null, window.JARVIS_PHONE ? importCard() : window.JARVIS_CLOUD ? null : phoneFileCard(),
    card('Arrêt d\'urgence des mails', s.killSwitch ? h('span', { class: 'state danger' }, 'Actif') : h('span', { class: 'state ok' }, 'Inactif'), body(
      h('p', { style: 'margin-top:0' }, s.killSwitch ? 'Plus aucun mail ne part tant que l\'arrêt est actif.' : 'Coupe tous les envois automatiques en un clic.'),
      h('button', { class: s.killSwitch ? 'green' : 'danger', onclick: guard(async () => { await api('/api/kill', { on: !s.killSwitch }); toast(s.killSwitch ? 'Envois réactivés.' : 'Arrêt d\'urgence activé.'); route(); }) }, icon('power'), s.killSwitch ? 'Relâcher l\'arrêt' : 'Tout arrêter maintenant'))),
    !full() ? null : card('Plafonds', null, body(
      h('div', { class: 'fields' }, field('dailyTokenCap', 'Jetons par jour', 1000, 5000000, 'Économie à 70 %, arrêt de l\'IA à 90 %.'), field('dailyMailCap', 'Mails par jour', 1, 20, 'Maximum : 20.'), field('cancelDelayMin', 'Délai d\'annulation (min)', 1, 120, 'Avant qu\'un mail automatique parte.')),
      h('div', { class: 'row', style: 'margin-top:14px' }, h('button', { class: 'primary', onclick: guard(async () => {
        await api('/api/settings', { dailyTokenCap: $('#f-dailyTokenCap').value, dailyMailCap: $('#f-dailyMailCap').value, cancelDelayMin: $('#f-cancelDelayMin').value }); toast('Réglages enregistrés.'); route();
      }) }, 'Enregistrer')))),
    !full() ? null : card('Règles fixes', null, h('ul', { class: 'list' }, ['Mails automatiques : professionnels et collectivités seulement.', 'Particuliers, devis, prix, remises et factures : toujours validés par toi.', window.JARVIS_CLOUD ? 'Les données sont dans ton Google Drive, dossier JARVIS-donnees.' : window.JARVIS_PHONE ? 'Les données restent dans ce téléphone.' : 'Les données restent sur cet ordinateur, hors Git.'].map((x) => h('li', {}, h('span', {}, x))))));
}

/* ---------- Parler à JARVIS ---------- */
const chat = $('#chat'), log = $('#log');
const say = (who, txt) => { log.append(h('div', { class: 'msg ' + who }, who === 'jv' ? rich(txt) : txt)); log.scrollTop = log.scrollHeight; };
async function send(text, aloud) {
  text = text.trim(); if (!text) return; say('me', text); $('#askin').value = '';
  let wait; const timer = setTimeout(() => { say('jv', 'L’IA de ton PC réfléchit… (jusqu’à une minute)'); wait = log.lastChild; }, 700);
  const done = () => { clearTimeout(timer); if (wait) wait.remove(); };
  try { const r = await api('/api/ask', { text }); done(); say('jv', r.reply + (full() && r.via === 'regles' && !/0 jeton/.test(r.reply) ? '\n\n(règles locales · 0 jeton)' : r.via === 'ia-locale' ? '\n\n(IA de ton PC · vérifie avant de t’en servir)' : ''));
    if (aloud && window.speechSynthesis) { const u = new SpeechSynthesisUtterance(r.reply.slice(0, 400)); u.lang = 'fr-FR'; speechSynthesis.cancel(); speechSynthesis.speak(u); }
    if (r.action) refreshKill(); if (r.go) NAV.set(r.go); } catch (e) { done(); say('jv', e.message); }
}
function openChat() { if (!log.children.length) say('jv', 'Pose ta question, ou dis « salut Jarvis », « qui me doit de l’argent », « regarde le devis 31 », « jours libres » ou « arrêt des mails ».'); chat.showModal(); $('#askin').focus(); }
$('#talk').onclick = openChat; $('#talk2').onclick = openChat;
$('#askform').onsubmit = (e) => { e.preventDefault(); send($('#askin').value); };
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
if (!SR) { $('#mic').disabled = true; $('#micmsg').textContent = 'Dictée indisponible ici : utilise le champ texte (Chrome ou Edge sur ordinateur).'; }
else {
  const rec = new SR(); rec.lang = 'fr-FR'; rec.interimResults = false; let on = false;
  rec.onresult = (e) => { const t = e.results[0][0].transcript; $('#askin').value = t; send(t, true); };
  rec.onend = () => { on = false; $('#mic').classList.remove('on'); };
  rec.onerror = (e) => { $('#micmsg').textContent = e.error === 'not-allowed' ? 'Micro refusé : autorise-le dans le navigateur.' : e.error === 'network' ? 'Sans Internet : utilise le micro du clavier.' : 'Dictée : ' + e.error; };
  $('#mic').onclick = () => { if (on) return rec.stop(); $('#micmsg').textContent = ''; try { rec.start(); on = true; $('#mic').classList.add('on'); } catch {} };
}
route();
if (window.JARVIS_CLOUD) $('#micmsg').after(h('small', { class: 'muted' }, 'IA locale indisponible dans la version en ligne. Les commandes ci-dessus fonctionnent.'));
// Appli installable : le service worker n'existe que sur une page sécurisée (HTTPS ou localhost).
if (!window.JARVIS_CLOUD && 'serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
