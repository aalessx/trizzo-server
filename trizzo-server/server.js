// Server delle stanze di TRizzo.
// - "create": crea una stanza e risponde con il codice (6 caratteri)
// - "join":   entra nella stanza con quel codice; appena ci sono due giocatori parte l'incontro
// - tutto il resto viene passato così com'è all'altro giocatore della stanza
// Non conosce le regole del gioco: fa solo da "postino" tra i due.
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // niente 0/O e 1/I
const CODE_LEN = 6;
const ROOM_TTL_MS = 30 * 60 * 1000;                   // stanza vuota/in attesa: chiusa dopo 30 minuti

const rooms = new Map(); // codice -> { players: [ws, ws?], created }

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
  for (const p of room.players) if (p !== ws) send(p, { t: 'left' });
  rooms.delete(code);
  for (const p of room.players) p.room = null;
}

// pagina semplice: serve anche a "svegliare" il server gratuito di Render
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end(`TRizzo server ok - stanze aperte: ${rooms.size}\n`);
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
    if (msg.t === 'create') {
      leave(ws);
      const code = newCode();
      rooms.set(code, { players: [ws], created: Date.now() });
      ws.room = code;
      send(ws, { t: 'created', code });
      return;
    }
    if (msg.t === 'join') {
      leave(ws);
      const code = String(msg.code || '').toUpperCase();
      const room = rooms.get(code);
      if (!room) { send(ws, { t: 'error', reason: 'notfound' }); return; }
      if (room.players.length >= 2) { send(ws, { t: 'error', reason: 'full' }); return; }
      room.players.push(ws);
      ws.room = code;
      send(room.players[0], { t: 'start', index: 0 });
      send(room.players[1], { t: 'start', index: 1 });
      return;
    }
    if (msg.t === 'leave') { leave(ws); return; }
    // messaggi di gioco: all'altro giocatore della stanza
    const room = ws.room && rooms.get(ws.room);
    if (!room) return;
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
    if (room.players.length < 2 && now - room.created > ROOM_TTL_MS) {
      for (const p of room.players) { send(p, { t: 'left' }); p.room = null; }
      rooms.delete(code);
    }
  }
}, 20000);

server.listen(PORT, () => console.log(`TRizzo server in ascolto sulla porta ${PORT}`));
