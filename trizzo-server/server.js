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
// CLASSIFICA ONLINE dei tornei in singolo (GET /classifica?skin=..., POST /classifica).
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
  room.players.push({ ws, nick: cleanNick(msg.nick), skin: cleanSkin(msg.skin), mitts: !!msg.mitts, cpu: false, here: true });
  ws.room = room.code;
  tBroadcast(room);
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
    case 'tback':
      if (room.waiting) { room.waiting.delete(i); tMaybeNext(room); }
      return;
  }
  // tutto il resto (input, controlli di sincronia) va a tutti gli altri della stanza
  tSendAll(room, msg, ws);
}

// ---------------------------------------------------------------------------------------
// CLASSIFICA ONLINE dei tornei in singolo
// ---------------------------------------------------------------------------------------
const UP_URL = process.env.UPSTASH_REDIS_REST_URL;
const UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const memBoard = new Map();   // senza database: "skin|nick" -> voce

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

// Salva un torneo: per ogni nome e personaggio resta il tempo migliore
async function boardAdd(e) {
  const entry = { nick: cleanNick(e.nick), skin: cleanSkin(e.skin), frames: Math.max(1, Math.floor(Number(e.frames) || 0)),
    perfects: Math.max(0, Math.floor(Number(e.perfects) || 0)), coach: !!e.coach };
  if (entry.frames < 60 * 30) return;    // meno di 30 secondi: impossibile
  const key = entry.skin + '|' + entry.nick;
  if (!UP_URL) {
    const old = memBoard.get(key);
    if (!old || entry.frames < old.frames) memBoard.set(key, entry);
    else if (entry.coach && !old.coach) old.coach = true;
    return;
  }
  console.log('classifica: nuovo torneo', key, entry.frames);
  const [old] = await redis([['HGET', 'trizzo:lb', key]]);
  const prev = old ? JSON.parse(old) : null;
  if (prev && prev.frames <= entry.frames) {
    if (entry.coach && !prev.coach) { prev.coach = true; await redis([['HSET', 'trizzo:lb', key, JSON.stringify(prev)]]); }
    return;
  }
  if (prev && prev.coach) entry.coach = true;
  await redis([['HSET', 'trizzo:lb', key, JSON.stringify(entry)], ['ZADD', 'trizzo:lbz', entry.frames, key]]);
}

async function boardTop(skin) {
  let list;
  if (!UP_URL) list = [...memBoard.values()];
  else {
    // tutte le voci salvate (anche quelle dei tornei inviati prima della correzione)
    const [vals] = await redis([['HVALS', 'trizzo:lb']]);
    list = (vals || []).map(v => { try { return JSON.parse(v); } catch { return null; } }).filter(Boolean);
  }
  if (skin) list = list.filter(e => e.skin === skin);
  list.sort((a, b) => a.frames - b.frames);
  return list.slice(0, 50);
}

// pagina semplice: serve anche a "svegliare" il server gratuito di Render; e la classifica
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/classifica' && req.method === 'GET') {
      const list = await boardTop(cleanSkinOrAll(url.searchParams.get('skin')));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(list));
      return;
    }
    if (url.pathname === '/classifica' && req.method === 'POST') {
      let body = '';
      req.on('data', c => { body += c; if (body.length > 2000) req.destroy(); });
      req.on('end', async () => {
        try { await boardAdd(JSON.parse(body)); res.writeHead(200); res.end('ok'); }
        catch (err) { console.error('classifica (salvataggio):', err.message); res.writeHead(500); res.end('no'); }
      });
      return;
    }
  } catch (err) {
    console.error('classifica (lettura):', err.message);
    res.writeHead(500); res.end('errore'); return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end(`TRizzo server ok - stanze aperte: ${rooms.size} - classifica: ${UP_URL ? 'database' : 'in memoria'}\n`);
});
function cleanSkinOrAll(s) { return SKINS.includes(s) ? s : ''; }

const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  ws.room = null;
  ws.alive = true;
  ws.on('pong', () => { ws.alive = true; });

  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (msg.t === 'ping') { send(ws, { t: 'pong' }); return; }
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
