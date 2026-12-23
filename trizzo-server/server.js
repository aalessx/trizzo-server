// Server delle stanze di TRizzo.
// - "create": crea una stanza e risponde con il codice (6 caratteri)
// - "join":   entra nella stanza con quel codice; appena ci sono due giocatori parte l'incontro
// - tutto il resto viene passato così com'è all'altro giocatore della stanza
// Non conosce le regole del gioco: fa solo da "postino" tra i due.
//
// TORNEO ONLINE (4 o 8 giocatori):
// - "tcreate": crea una stanza torneo; "join" con il codice entra anche nei tornei
// - "tprofile": nome, skin e colpitori di chi è nella stanza
// - "tstart": l'host fa partire il torneo (i posti vuoti vanno alla CPU)
// - il server tiene il tabellone, decide il prossimo incontro ("tfight") e lo manda a tutti:
//   i due che combattono giocano, gli altri guardano. Gli input passano a tutta la stanza.
// - "tresult": chi ha combattuto dice chi ha vinto; "tback": sono tornato al tabellone
//
// STATISTICHE dei giocatori: POST /registra, POST /profilo, GET /classifica?cat=..., GET /giocatore?pid=...
// Le statistiche online valgono solo se due giochi della stessa stanza raccontano lo stesso incontro.
// Se ci sono UPSTASH_REDIS_REST_URL e UPSTASH_REDIS_REST_TOKEN la salva lì (resta per sempre),
// altrimenti la tiene in memoria (si azzera quando il server si riavvia).
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // niente 0/O e 1/I
const CODE_LEN = 6;
const ROOM_TTL_MS = 30 * 60 * 1000;                   // stanza vuota/in attesa: chiusa dopo 30 minuti

const rooms = new Map(); // codice -> { players: [ws, ws?], created }  oppure un torneo (kind: 'tourney')
const SKINS = ['stan', 'odoacre', 'luxac', 'faso', 'cacaturo', 'ice', 'gdinia', 'marco'];
const BRACKET_PAUSE_MS = 4500;   // tabellone in vista prima del prossimo incontro
const BACK_TIMEOUT_MS = 30000;   // aspettando che tutti tornino al tabellone (replay, schermata finale)

function newCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < CODE_LEN; i++) c += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
    if (!rooms.has(c)) return c;
  }
}

function send(ws, obj) {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

function leave(ws) {
  const code = ws.room;
  if (!code || !rooms.has(code)) return;
  const room = rooms.get(code);
  if (room.kind === 'tourney') { tLeave(room, ws); return; }
  for (const p of room.players) if (p !== ws) send(p, { t: 'left' });
  rooms.delete(code);
  for (const p of room.players) p.room = null;
}

// ---------------------------------------------------------------------------------------
// TORNEO ONLINE
// ---------------------------------------------------------------------------------------
function cleanNick(n) {
  const s = String(n || '').toUpperCase().replace(/[^A-Z0-9 ]/g, '').trim().slice(0, 12);
  return s || 'GIOCATORE';
}
function cleanSkin(s) { return SKINS.includes(s) ? s : 'stan'; }

function tPublic(room, me) {
  return {
    t: 'tstate', me, code: room.code, size: room.size, host: room.host, phase: room.phase,
    players: room.players.map(p => ({ nick: p.nick, skin: p.skin, mitts: p.mitts, cpu: p.cpu, here: p.here })),
    rounds: room.rounds, cur: room.cur, fid: room.fid,
  };
}
function tBroadcast(room) {
  room.players.forEach((p, i) => { if (p.ws) send(p.ws, tPublic(room, i)); });
}
function tSendAll(room, obj, except) {
  for (const p of room.players) if (p.ws && p.ws !== except) send(p.ws, obj);
}
function tAdd(room, ws, msg) {
  const pl = { ws, nick: cleanNick(msg.nick), skin: cleanSkin(msg.skin), mitts: !!msg.mitts, cpu: false, here: true, pid: null };
  room.players.push(pl);
  ws.room = room.code;
  tBroadcast(room);
  pidOf(msg.secret).then(pid => { pl.pid = pid; }).catch(() => {});
}
function tHumans(room) { return room.players.filter(p => p.ws && !p.cpu); }

function tLeave(room, ws) {
  const i = room.players.findIndex(p => p.ws === ws);
  ws.room = null;
  if (i < 0) return;
  if (room.phase === 'lobby') {
    room.players.splice(i, 1);
    if (room.players.length === 0) { tClose(room); return; }
    if (room.host === i) room.host = 0;
    else if (room.host > i) room.host -= 1;
    tBroadcast(room);
    return;
  }
  // a torneo iniziato il posto passa alla CPU
  const p = room.players[i];
  p.ws = null; p.cpu = true; p.here = false;
  if (tHumans(room).length === 0) { tClose(room); return; }
  if (room.host === i) room.host = room.players.findIndex(q => q.ws);
  // stava combattendo: vince l'altro a tavolino
  if (room.cur) {
    const m = room.rounds[room.cur[0]][room.cur[1]];
    if (m[0] === i || m[1] === i) {
      const w = m[0] === i ? m[1] : m[0];
      tSendAll(room, { t: 'tabort', fid: room.fid, winner: w, reason: 'left' });
      tSetWinner(room, w);
      return;
    }
  }
  if (room.waiting) { room.waiting.delete(i); tMaybeNext(room); }
  tBroadcast(room);
}
function tClose(room) {
  clearTimeout(room.timer);
  for (const p of room.players) if (p.ws) { send(p.ws, { t: 'left' }); p.ws.room = null; }
  rooms.delete(room.code);
}

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

function tStart(room) {
  room.humansAtStart = room.players.length;
  // posti vuoti: CPU con i personaggi che nessuno usa (prima quelli liberi)
  const used = new Set(room.players.map(p => p.skin));
  const free = shuffle(SKINS.filter(s => !used.has(s)));
  while (room.players.length < room.size) {
    const skin = free.length ? free.pop() : SKINS[Math.floor(Math.random() * SKINS.length)];
    room.players.push({ ws: null, nick: 'CPU', skin, mitts: false, cpu: true, here: true });
  }
  const order = shuffle(room.players.map((_, i) => i));
  const nr = room.size === 8 ? 3 : 2;
  room.rounds = [];
  for (let r = 0; r < nr; r++) {
    const n = room.size >> (r + 1);
    const row = [];
    for (let m = 0; m < n; m++) row.push(r === 0 ? [order[m * 2], order[m * 2 + 1], -1] : [-1, -1, -1]);
    room.rounds.push(row);
  }
  room.phase = 'bracket';
  tBroadcast(room);
  room.timer = setTimeout(() => tNext(room), BRACKET_PAUSE_MS);
}

// Il prossimo incontro da giocare (CPU contro CPU si decide subito a sorte)
function tNext(room) {
  room.waiting = null;
  for (;;) {
    let found = null;
    for (let r = 0; r < room.rounds.length && !found; r++) {
      for (let m = 0; m < room.rounds[r].length; m++) {
        const mt = room.rounds[r][m];
        if (mt[2] < 0 && mt[0] >= 0 && mt[1] >= 0) { found = [r, m]; break; }
      }
    }
    if (!found) return;
    const mt = room.rounds[found[0]][found[1]];
    const a = room.players[mt[0]], b = room.players[mt[1]];
    room.cur = found;
    if (a.cpu && b.cpu) {
      tSetWinner(room, mt[Math.random() < 0.5 ? 0 : 1], true);
      if (room.phase === 'champion') return;
      continue;
    }
    room.fid += 1;
    room.fights = room.fights || {};
    room.fights[room.fid] = [a.cpu ? null : a.pid, b.cpu ? null : b.pid];
    tBroadcast(room);
    const side = (p) => ({ nick: p.nick, skin: p.skin, mitts: p.mitts, cpu: p.cpu });
    tSendAll(room, { t: 'tfight', fid: room.fid, a: mt[0], b: mt[1], sides: [side(a), side(b)],
      seed: Math.floor(Math.random() * 1e9) });
    return;
  }
}

function tSetWinner(room, w, silent) {
  const [r, m] = room.cur;
  const mt = room.rounds[r][m];
  mt[2] = w;
  room.cur = null;
  if (r + 1 < room.rounds.length) {
    room.rounds[r + 1][m >> 1][m & 1] = w;
  } else {
    room.phase = 'champion';
    tBroadcast(room);
    // la cintura: conta solo se nel torneo c'erano almeno due giocatori veri
    const champ = room.players[w];
    if (champ && champ.pid && !champ.cpu && (room.humansAtStart || 0) >= 2) {
      loadPlayer(champ.pid).then(p => { if (p) { p.belts += 1; return savePlayer(p); } }).catch(e => console.error('cintura:', e.message));
    }
    return;
  }
  if (silent) return;
  tBroadcast(room);
  // si aspetta che tutti tornino al tabellone (replay e schermata finale), poi il prossimo
  room.waiting = new Set(room.players.map((p, i) => (p.ws ? i : -1)).filter(i => i >= 0));
  clearTimeout(room.timer);
  room.timer = setTimeout(() => { room.waiting = null; room.timer = setTimeout(() => tNext(room), BRACKET_PAUSE_MS); }, BACK_TIMEOUT_MS);
}
function tMaybeNext(room) {
  if (room.waiting && room.waiting.size === 0) {
    room.waiting = null;
    clearTimeout(room.timer);
    room.timer = setTimeout(() => tNext(room), BRACKET_PAUSE_MS);
  }
}

function tMessage(room, ws, msg) {
  const i = room.players.findIndex(p => p.ws === ws);
  if (i < 0) return;
  switch (msg.t) {
    case 'tprofile':
      if (msg.secret) pidOf(msg.secret).then(pid => { room.players[i].pid = pid; }).catch(() => {});
      room.players[i].nick = cleanNick(msg.nick);
      room.players[i].skin = cleanSkin(msg.skin);
      room.players[i].mitts = !!msg.mitts;
      tBroadcast(room);
      return;
    case 'tstart':
      if (i === room.host && room.phase === 'lobby') tStart(room);
      return;
    case 'tresult': {
      if (!room.cur || msg.fid !== room.fid) return;
      const mt = room.rounds[room.cur[0]][room.cur[1]];
      if (i !== mt[0] && i !== mt[1]) return;
      const w = msg.winner === 1 ? mt[1] : mt[0];
      tSetWinner(room, w);
      if (room.waiting) { room.waiting.delete(i); }
      return;
    }
    case 'stat': {
      // statistiche dell'incontro raccontate da chi l'ha giocato o guardato
      const seats = room.fights && room.fights[Number(msg.g)];
      const me = room.players[i];
      if (seats && me.pid) report(room.code + '|f' + Number(msg.g), seats, me.pid, msg.sides).catch(e => console.error('statistiche:', e.message));
      return;
    }
    case 'tback':
      if (room.waiting) { room.waiting.delete(i); tMaybeNext(room); }
      return;
  }
  // tutto il resto (input, controlli di sincronia) va a tutti gli altri della stanza
  tSendAll(room, msg, ws);
}

// ---------------------------------------------------------------------------------------
// DATABASE (Upstash) e CLASSIFICA
// ---------------------------------------------------------------------------------------
const UP_URL = process.env.UPSTASH_REDIS_REST_URL;
const UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;

// Comandi a Upstash (tutti gli argomenti come testo); se qualcosa va storto lo scrive nel log di Render
async function redis(cmds) {
  const body = JSON.stringify(cmds.map(c => c.map(String)));
  const r = await fetch(UP_URL.replace(/\/+$/, '') + '/pipeline', {
    method: 'POST', headers: { Authorization: 'Bearer ' + UP_TOKEN, 'Content-Type': 'application/json' }, body,
  });
  const data = await r.json();
  if (!Array.isArray(data)) { console.error('Upstash:', JSON.stringify(data)); throw new Error('upstash'); }
  for (const x of data) if (x && x.error) { console.error('Upstash:', x.error); throw new Error('upstash'); }
  return data.map(x => x.result);
}

// ---------------------------------------------------------------------------------------
// GIOCATORI E STATISTICHE
// Ogni gioco ha una chiave segreta (creata al primo avvio, mai mostrata): il server le associa
// un codice pubblico (pid) e il nickname. Le statistiche online le conta il server: un incontro
// vale solo se almeno due giochi diversi, collegati alla stessa stanza, lo raccontano uguale.
// ---------------------------------------------------------------------------------------
const crypto = require('crypto');
const mem = { p: new Map(), s: new Map(), n: new Map() };  // senza database
const PAIR_LIMIT = 10;                                     // incontri al giorno che contano tra gli stessi due
const pairCount = new Map();                               // "giorno|pidA|pidB" -> quanti

function hashSecret(sec) { return crypto.createHash('sha256').update('trizzo|' + sec).digest('hex'); }
function cleanSecret(sec) { const s = String(sec || ''); return /^[a-f0-9]{32,64}$/.test(s) ? s : ''; }

async function dbGet(map, key) {
  if (!UP_URL) return mem[map].get(key) || null;
  const [v] = await redis([['HGET', 'trizzo:' + map, key]]);
  return v || null;
}
async function dbSet(map, key, val) {
  if (!UP_URL) { mem[map].set(key, val); return; }
  await redis([['HSET', 'trizzo:' + map, key, val]]);
}
async function dbDel(map, key) {
  if (!UP_URL) { mem[map].delete(key); return; }
  await redis([['HDEL', 'trizzo:' + map, key]]);
}
async function dbAll(map) {
  if (!UP_URL) return [...mem[map].values()];
  const [vals] = await redis([['HVALS', 'trizzo:' + map]]);
  return vals || [];
}

function newPlayer(pid, nick) {
  return { pid, nick, matches: 0, wins: 0, kos: 0, perfects: 0, supers: 0, breaks: 0, thrown: 0,
    landed: [0, 0, 0, 0], skins: {}, streak: 0, best_streak: 0, belts: 0, self: {} };
}
async function loadPlayer(pid) { const v = await dbGet('p', pid); return v ? JSON.parse(v) : null; }
async function savePlayer(p) { await dbSet('p', p.pid, JSON.stringify(p)); }

// Registra (o ritrova) il giocatore con la sua chiave segreta; prova a tenere il nickname
async function register(secret, nick) {
  const h = hashSecret(secret);
  let pid = await dbGet('s', h);
  let p = pid ? await loadPlayer(pid) : null;
  if (!p) {
    pid = crypto.randomBytes(6).toString('hex');
    p = newPlayer(pid, '');
    await dbSet('s', h, pid);
  }
  let nickOk = true;
  const want = cleanNick(nick);
  if (want && want !== p.nick) {
    const owner = await dbGet('n', want);
    if (owner && owner !== pid) nickOk = false;          // nome di un altro giocatore
    else {
      if (p.nick) await dbDel('n', p.nick);
      await dbSet('n', want, pid);
      p.nick = want;
    }
  }
  if (!p.nick) p.nick = 'GIOCATORE ' + pid.slice(0, 4).toUpperCase();
  await savePlayer(p);
  return { pid, nick: p.nick, nick_ok: nickOk };
}
async function pidOf(secret) {
  const s = cleanSecret(secret);
  return s ? await dbGet('s', hashSecret(s)) : null;
}

// Un incontro verificato: si aggiornano le statistiche dei giocatori veri (le CPU non contano)
const N = (v, max) => Math.max(0, Math.min(max, Math.floor(Number(v) || 0)));
function validSide(d) {
  return d && typeof d === 'object' && N(d.ko, 1) <= 1 && N(d.thrown, 5000) >= N(d.landed_total, 5000);
}
async function commitMatch(pids, sides) {
  const day = new Date().toISOString().slice(0, 10);
  if (pids[0] && pids[1]) {
    const k = day + '|' + [pids[0], pids[1]].sort().join('|');
    const n = (pairCount.get(k) || 0) + 1;
    pairCount.set(k, n);
    if (n > PAIR_LIMIT) { console.log('statistiche: limite giornaliero per', k); return; }
  }
  for (let i = 0; i < 2; i++) {
    if (!pids[i]) continue;
    const p = await loadPlayer(pids[i]);
    if (!p) continue;
    const d = sides[i];
    const win = !!d.win;
    p.matches += 1;
    if (win) { p.wins += 1; p.streak += 1; p.best_streak = Math.max(p.best_streak, p.streak); } else p.streak = 0;
    p.kos += N(d.ko, 1);
    p.perfects += N(d.perfects, 200);
    p.supers += N(d.supers, 50);
    p.breaks += N(d.breaks, 30);
    p.thrown += N(d.thrown, 3000);
    for (let k = 1; k <= 3; k++) p.landed[k] += N((d.landed || [])[k], 3000);
    const sk = cleanSkin(d.skin);
    p.skins[sk] = (p.skins[sk] || 0) + 1;
    await savePlayer(p);
  }
}

// Racconti in attesa: chiave dell'incontro -> { pids, reports: Map(pidReporter -> testo) }
const pending = new Map();
async function report(key, pids, reporter, sides) {
  if (!Array.isArray(sides) || sides.length !== 2 || !validSide(sides[0]) || !validSide(sides[1])) return;
  if (sides[0].win && sides[1].win) return;
  const text = JSON.stringify(sides.map(d => [!!d.win, N(d.ko, 1), N(d.perfects, 200), N(d.supers, 50), N(d.breaks, 30),
    N(d.thrown, 3000), [0, 1, 2, 3].map(k => N((d.landed || [])[k], 3000)), cleanSkin(d.skin)]));
  let e = pending.get(key);
  if (!e) { e = { pids, reports: new Map(), done: false, at: Date.now() }; pending.set(key, e); }
  if (e.done) return;
  e.reports.set(reporter, text);
  // due giochi diversi che raccontano lo stesso incontro: vale
  const counts = new Map();
  for (const t of e.reports.values()) counts.set(t, (counts.get(t) || 0) + 1);
  for (const [t, c] of counts) {
    if (c >= 2) {
      e.done = true;
      const parsed = JSON.parse(t).map(a => ({ win: a[0], ko: a[1], perfects: a[2], supers: a[3], breaks: a[4], thrown: a[5], landed: a[6], skin: a[7] }));
      await commitMatch(e.pids, parsed);
      console.log('statistiche: incontro verificato', key);
      return;
    }
  }
}
setInterval(() => { const now = Date.now(); for (const [k, e] of pending) if (now - e.at > 3600000) pending.delete(k); }, 600000);

// Statistiche dichiarate dal gioco (non vanno in classifica): tornei in singolo, boss, Coach, tempo di gioco
async function updateSelf(secret, d) {
  const pid = await pidOf(secret);
  if (!pid) return;
  const p = await loadPlayer(pid);
  if (!p) return;
  p.self = { tourneys: N(d.tourneys, 100000), bosses: N(d.bosses, 8), coach: !!d.coach, best: N(d.best, 1e9),
    playtime: N(d.playtime, 1e9) };
  await savePlayer(p);
}

function fav(p) {
  let best = 'stan', n = -1;
  for (const k in p.skins) if (p.skins[k] > n) { n = p.skins[k]; best = k; }
  return best;
}
function cardOf(p) {
  const landedTot = p.landed[1] + p.landed[2] + p.landed[3];
  let fp = 0;
  for (let k = 1; k <= 3; k++) if (p.landed[k] > (p.landed[fp] || 0)) fp = k;
  return { pid: p.pid, nick: p.nick, skin: fav(p), matches: p.matches, wins: p.wins,
    winrate: p.matches ? Math.round(p.wins * 100 / p.matches) : 0, belts: p.belts, streak: p.best_streak,
    kos: p.kos, perfects: p.perfects, supers: p.supers, breaks: p.breaks,
    accuracy: p.thrown ? Math.round(landedTot * 100 / p.thrown) : 0, fav_punch: fp,
    tourneys: p.self.tourneys || 0, bosses: p.self.bosses || 0, coach: !!p.self.coach, best: p.self.best || 0,
    playtime: p.self.playtime || 0 };
}
const CATS = ['belts', 'wins', 'winrate', 'streak', 'kos', 'perfects', 'supers', 'breaks', 'accuracy'];
async function boardTop(cat) {
  if (!CATS.includes(cat)) cat = 'belts';
  const list = (await dbAll('p')).map(v => { try { return cardOf(JSON.parse(v)); } catch { return null; } })
    .filter(c => c && (c.matches > 0 || c.belts > 0))
    .filter(c => cat !== 'winrate' || c.matches >= 5)          // percentuali solo con abbastanza incontri
    .filter(c => cat !== 'accuracy' || c.matches >= 5);
  list.sort((a, b) => b[cat] - a[cat] || b.matches - a.matches);
  return list.slice(0, 50).map(c => ({ pid: c.pid, nick: c.nick, skin: c.skin, value: c[cat] }));
}

function readBody(req, max = 4000) {
  return new Promise((ok, ko) => {
    let body = '';
    req.on('data', c => { body += c; if (body.length > max) { req.destroy(); ko(new Error('troppo')); } });
    req.on('end', () => { try { ok(JSON.parse(body)); } catch (e) { ko(e); } });
  });
}
function sendJson(res, obj, code = 200) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

// pagina semplice: serve anche a "svegliare" il server gratuito di Render; e la classifica
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/classifica' && req.method === 'GET') {
      sendJson(res, await boardTop(String(url.searchParams.get('cat') || 'belts')));
      return;
    }
    if (url.pathname === '/giocatore' && req.method === 'GET') {
      const p = await loadPlayer(String(url.searchParams.get('pid') || ''));
      if (!p) { sendJson(res, { error: 'nessuno' }, 404); return; }
      sendJson(res, cardOf(p));
      return;
    }
    if (url.pathname === '/registra' && req.method === 'POST') {
      const d = await readBody(req);
      const sec = cleanSecret(d.secret);
      if (!sec) { sendJson(res, { error: 'chiave' }, 400); return; }
      sendJson(res, await register(sec, d.nick));
      return;
    }
    if (url.pathname === '/profilo' && req.method === 'POST') {
      const d = await readBody(req);
      await updateSelf(d.secret, d);
      sendJson(res, { ok: true });
      return;
    }
  } catch (err) {
    console.error('richiesta:', url.pathname, err.message);
    res.writeHead(500); res.end('errore'); return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end(`TRizzo server ok - stanze aperte: ${rooms.size} - classifica: ${UP_URL ? 'database' : 'in memoria'}\n`);
});

const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  ws.room = null;
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });

  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (msg.t === 'ping') { send(ws, { t: 'pong' }); return; }
    if (msg.secret && !ws.pidAsked) {
      ws.pidAsked = true;
      pidOf(msg.secret).then(pid => { ws.pid = pid; }).catch(() => {});
    }
    if (msg.t === 'create') {
      leave(ws);
      const code = newCode();
      rooms.set(code, { players: [ws], created: Date.now() });
      ws.room = code;
      send(ws, { t: 'created', code });
      return;
    }
    if (msg.t === 'tcreate') {
      leave(ws);
      const code = newCode();
      const room = { kind: 'tourney', code, size: msg.size === 4 ? 4 : 8, host: 0, players: [], phase: 'lobby',
        rounds: [], cur: null, fid: 0, created: Date.now(), timer: null, waiting: null };
      rooms.set(code, room);
      tAdd(room, ws, msg);
      return;
    }
    if (msg.t === 'join') {
      leave(ws);
      const code = String(msg.code || '').toUpperCase();
      const room = rooms.get(code);
      if (!room) { send(ws, { t: 'error', reason: 'notfound' }); return; }
      if (room.kind === 'tourney') {
        if (room.phase !== 'lobby') { send(ws, { t: 'error', reason: 'started' }); return; }
        if (room.players.length >= room.size) { send(ws, { t: 'error', reason: 'full' }); return; }
        tAdd(room, ws, msg);
        return;
      }
      if (room.players.length >= 2) { send(ws, { t: 'error', reason: 'full' }); return; }
      room.players.push(ws);
      ws.room = code;
      send(room.players[0], { t: 'start', index: 0 });
      send(room.players[1], { t: 'start', index: 1 });
      return;
    }
    if (msg.t === 'leave') { leave(ws); return; }
    const room = ws.room && rooms.get(ws.room);
    if (!room) return;
    if (room.kind === 'tourney') { tMessage(room, ws, msg); return; }
    if (msg.t === 'stat') {
      // incontro 1 contro 1 finito: i due giochi raccontano le statistiche, il server le confronta
      if (room.players.length === 2 && ws.pid) {
        const pids = room.players.map(p => p.pid || null);
        if (pids[0] && pids[1] && pids[0] !== pids[1]) {
          if (!room.id) room.id = crypto.randomBytes(4).toString('hex');
          report(room.id + '|' + Number(msg.g), pids, ws.pid, msg.sides).catch(e => console.error('statistiche:', e.message));
        }
      }
      return;
    }
    // messaggi di gioco: all'altro giocatore della stanza
    for (const p of room.players) if (p !== ws) send(p, msg);
  });

  ws.on('close', () => leave(ws));
});

// controlla che le connessioni siano vive e chiude le stanze dimenticate
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (room.kind === 'tourney') {
      if (tHumans(room).length === 0 || now - room.created > 6 * ROOM_TTL_MS) tClose(room);
      continue;
    }
    if (room.players.length < 2 && now - room.created > ROOM_TTL_MS) {
      for (const p of room.players) { send(p, { t: 'left' }); p.room = null; }
      rooms.delete(code);
    }
  }
}, 20000);

server.listen(PORT, () => console.log(`TRizzo server in ascolto sulla porta ${PORT}`));
