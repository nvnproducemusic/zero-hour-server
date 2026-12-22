// ZERO HOUR — servidor online beta (Render gratis) — Node sin dependencias.
// Modos: 'br'  = Battle Royale GREYHAVEN (hasta BR_MAX reales; el cliente rellena con bots)
//        'tdm' = 6 vs 6 (FROSTLINE / ISLANDZERO / IRONWORK), primero a 30 o 6:00
// Quickplay: {t:'quickplay',mode,map,name,op} mete al jugador en la sala pública
// más llena de ese modo+mapa (no empezada, no llena) o crea una sola; las salas
// públicas arrancan solas en startsAt (BR +20 s, 6vs6 +15 s), sin crear sala a mano.
// Las salas por código son privadas salvo que create traiga public:true.
// Uso local: node server.js   (PORT=8080)  ->  GET /health
// Protocolo completo para el cliente: ver PROTOCOL.md
const http = require('http'), crypto = require('crypto');

const PORT = process.env.PORT || 8080;
const BR_MAX = Math.min(100, Math.max(2, +process.env.BR_MAX || 40)); // reales por sala BR
const TDM_MAX = 12, TDM_TARGET = 30, TDM_MS = 6 * 60 * 1000;
const MAPS = { br: ['GREYHAVEN'], tdm: ['FROSTLINE', 'ISLANDZERO', 'IRONWORK'] };
// Espera de lobby público antes del arranque automático (env solo para pruebas).
const QUICKPLAY_WAIT_MS = { br: +process.env.QP_WAIT_BR_MS || 20000, tdm: +process.env.QP_WAIT_TDM_MS || 15000 };
const MAX_PAYLOAD = 8192;

const rooms = new Map(); let nextId = 1;

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (url === '/health' || url === '/') {
    let players = 0; for (const r of rooms.values()) players += r.players.size;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, game: 'ZERO HOUR', version: '2.0-beta', rooms: rooms.size, players, brMax: BR_MAX }));
  }
  res.writeHead(404); res.end('not found');
});

// ---------- WebSocket (RFC6455 mínimo, frames de texto) ----------
function send(ws, obj) {
  if (ws.readyState !== 1) return;
  const data = Buffer.from(JSON.stringify(obj)); let head;
  if (data.length < 126) head = Buffer.from([0x81, data.length]);
  else if (data.length < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(data.length, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(data.length), 2); }
  try { ws.socket.write(Buffer.concat([head, data])); } catch (_) {}
}
function broadcast(room, obj, except) { for (const p of room.players.values()) if (p.id !== except) send(p.ws, obj); }
function code() { const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; let c = ''; for (let i = 0; i < 4; i++) c += A[Math.floor(Math.random() * A.length)]; return rooms.has(c) ? code() : c; }
function roster(room) {
  return [...room.players.values()].map(p => ({ id: p.id, name: p.name, op: p.op, team: p.team, ready: p.ready, alive: p.alive, kills: p.kills, host: p.id === room.host }));
}
function aliveCount(room) { let n = 0; for (const p of room.players.values()) if (p.alive) n++; return n; }
function scoreMsg(room) { return { t: 'score', blue: room.score.blue, red: room.score.red, target: TDM_TARGET, endsAt: room.endsAt }; }
function roomMax(room) { return room.mode === 'br' ? BR_MAX : TDM_MAX; }
function rosterMsg(room) {
  return { t: 'roster', room: room.code, mode: room.mode, map: room.map, public: !!room.public, startsAt: room.startsAt || null, started: room.started, players: roster(room) };
}
// Sala pública: cuenta atrás y arranque automático en startsAt, entre quien entre.
function scheduleAutoStart(room) {
  clearTimeout(room.startTimer); room.startTimer = null;
  if (!room.public || room.started || !room.startsAt) return;
  room.startTimer = setTimeout(() => {
    room.startTimer = null;
    if (rooms.get(room.code) === room && !room.started && room.players.size) startMatch(room);
  }, Math.max(0, room.startsAt - Date.now()));
}
function makeRoom(hostId, mode, map, isPublic) {
  const room = {
    code: code(), host: hostId, mode, map, public: !!isPublic,
    startsAt: isPublic ? Date.now() + QUICKPLAY_WAIT_MS[mode] : null, startTimer: null,
    players: new Map(), started: false, score: { blue: 0, red: 0 }, endsAt: null, timer: null,
  };
  rooms.set(room.code, room);
  scheduleAutoStart(room);
  return room;
}

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key']; if (!key) return socket.destroy();
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.setNoDelay(true);
  const ws = { socket, readyState: 1 };
  const me = { id: nextId++, ws, name: 'Jugador', op: 'RAVEN', team: null, ready: false, alive: true, hp: 100, kills: 0, room: null, msgs: 0, msgWindow: Date.now() };
  let buf = Buffer.alloc(0), frags = [];
  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const fin = buf[0] & 0x80, op = buf[0] & 0x0f; let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (len > MAX_PAYLOAD) return socket.destroy();
      const masked = buf[1] & 0x80; if (masked) off += 4;
      if (buf.length < off + len) return;
      let payload = buf.subarray(off, off + len);
      if (masked) { const mask = buf.subarray(off - 4, off); payload = Buffer.from(payload.map((b, i) => b ^ mask[i % 4])); }
      buf = buf.subarray(off + len);
      if (op === 8) { socket.end(); return; }
      if (op === 9) { try { socket.write(Buffer.from([0x8a, 0])); } catch (_) {} continue; }
      if (op === 0 || op === 1) {
        frags.push(payload);
        if (!fin) continue;
        const full = Buffer.concat(frags); frags = [];
        // límite simple anti-spam: 120 mensajes/seg por jugador (state va ~15-20/s)
        const now = Date.now();
        if (now - me.msgWindow > 1000) { me.msgWindow = now; me.msgs = 0; }
        if (++me.msgs > 120) continue;
        let m; try { m = JSON.parse(full.toString()); } catch (_) { continue; }
        try { handle(me, m); } catch (e) { console.error('handle', e); }
      }
    }
  });
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return; cleaned = true; ws.readyState = 3;
    const room = me.room && rooms.get(me.room); if (!room) return;
    const wasAlive = me.alive && room.started;
    room.players.delete(me.id);
    if (!room.players.size) { clearTimeout(room.timer); clearTimeout(room.startTimer); rooms.delete(me.room); return; }
    if (room.host === me.id) room.host = [...room.players.keys()][0];
    broadcast(room, { t: 'left', id: me.id, name: me.name });
    broadcast(room, rosterMsg(room));
    if (wasAlive && room.mode === 'br') checkBrEnd(room);
  };
  socket.on('close', cleanup); socket.on('error', cleanup);
});

// ---------- Lógica de salas ----------
function joinRoom(me, room) {
  me.room = room.code; me.alive = true; me.hp = 100; me.kills = 0; me.ready = false;
  if (room.mode === 'tdm') { // balancear equipos
    let blue = 0, red = 0;
    for (const p of room.players.values()) (p.team === 'blue' ? blue++ : red++);
    me.team = blue <= red ? 'blue' : 'red';
  } else me.team = null;
  // Sala pública sin cuenta atrás (p. ej. creada antes de este cambio): se la pone ahora.
  if (room.public && !room.started && !room.startsAt) { room.startsAt = Date.now() + QUICKPLAY_WAIT_MS[room.mode]; scheduleAutoStart(room); }
  room.players.set(me.id, me);
  send(me.ws, { t: 'joined', id: me.id, room: room.code, mode: room.mode, map: room.map, team: me.team, host: room.host === me.id, started: room.started, public: !!room.public, startsAt: room.startsAt || null, max: roomMax(room), players: roster(room) });
  broadcast(room, rosterMsg(room), me.id);
}
function startMatch(room) {
  if (room.started || !room.players.size) return;
  clearTimeout(room.startTimer); room.startTimer = null; room.startsAt = null;
  room.started = true; room.score = { blue: 0, red: 0 };
  for (const p of room.players.values()) { p.alive = true; p.hp = 100; p.kills = 0; }
  room.endsAt = room.mode === 'tdm' ? Date.now() + TDM_MS : null;
  clearTimeout(room.timer);
  if (room.mode === 'tdm') room.timer = setTimeout(() => endMatch(room, room.score.blue === room.score.red ? 'draw' : (room.score.blue > room.score.red ? 'blue' : 'red')), TDM_MS);
  broadcast(room, { ...(room.mode === 'tdm' ? scoreMsg(room) : {}), t: 'start', mode: room.mode, map: room.map, public: !!room.public, startsAt: null, seed: Math.floor(Math.random() * 2000000000) + 1, players: roster(room), alive: aliveCount(room) });
}
function endMatch(room, winner) {
  if (!room.started) return;
  room.started = false; clearTimeout(room.timer);
  // Sala pública con gente dentro: próxima partida sola tras la misma espera.
  if (room.public && room.players.size) { room.startsAt = Date.now() + QUICKPLAY_WAIT_MS[room.mode]; scheduleAutoStart(room); }
  broadcast(room, { t: 'end', mode: room.mode, winner, score: room.score, public: !!room.public, startsAt: room.startsAt || null, players: roster(room) });
  if (room.public && room.players.size) broadcast(room, rosterMsg(room));
}
function checkBrEnd(room) {
  if (room.mode !== 'br' || !room.started) return;
  const alive = [...room.players.values()].filter(p => p.alive);
  broadcast(room, { t: 'alive', alive: alive.length });
  if (alive.length <= 1 && room.players.size > 1) endMatch(room, alive.length ? alive[0].id : null);
}
function kill(room, victim, killer) {
  if (!victim.alive) return;
  victim.alive = false; victim.hp = 0;
  if (killer && killer.id !== victim.id) killer.kills++;
  broadcast(room, { t: 'death', id: victim.id, name: victim.name, by: killer ? killer.id : null, byName: killer ? killer.name : null, alive: aliveCount(room) });
  if (room.mode === 'tdm') {
    if (killer && killer.team && killer.team !== victim.team) room.score[killer.team]++;
    broadcast(room, scoreMsg(room));
    if (room.score.blue >= TDM_TARGET || room.score.red >= TDM_TARGET) return endMatch(room, room.score.blue > room.score.red ? 'blue' : 'red');
    setTimeout(() => { // respawn en base a los 3 s
      if (!rooms.has(room.code) || !room.players.has(victim.id) || !room.started) return;
      victim.alive = true; victim.hp = 100;
      broadcast(room, { t: 'respawn', id: victim.id, team: victim.team });
    }, 3000);
  } else checkBrEnd(room);
}

function handle(me, m) {
  if (!m || typeof m.t !== 'string') return;
  if (m.t === 'ping') return send(me.ws, { t: 'pong', ts: m.ts });
  if (m.t === 'create' || m.t === 'join' || m.t === 'quickplay') {
    if (me.room) return send(me.ws, { t: 'error', msg: 'Ya estás en una sala.' });
    me.name = String(m.name || 'Jugador').slice(0, 18);
    me.op = String(m.op || 'RAVEN').slice(0, 12);
    const mode = m.mode === 'tdm' ? 'tdm' : 'br';
    const map = MAPS[mode].includes(String(m.map || '').toUpperCase()) ? String(m.map).toUpperCase() : MAPS[mode][0];
    let room;
    if (m.t === 'create') {
      // Por código = privada, salvo que el cliente pida public:true (entonces
      // entra en quickplay y arranca sola en startsAt como las demás públicas).
      room = makeRoom(me.id, mode, map, m.public === true);
    } else if (m.t === 'quickplay') {
      // La sala pública más llena del mismo modo+mapa, sin empezar y con hueco;
      // si no hay ninguna, el servidor crea una sola con su cuenta atrás.
      for (const r of rooms.values()) {
        if (!r.public || r.mode !== mode || r.map !== map || r.started || r.players.size >= roomMax(r)) continue;
        if (!room || r.players.size > room.players.size) room = r;
      }
      if (!room) room = makeRoom(me.id, mode, map, true);
    } else {
      room = rooms.get(String(m.room || '').toUpperCase().trim());
      if (!room) return send(me.ws, { t: 'error', msg: 'Sala no encontrada. Revisa el código.' });
      const max = roomMax(room);
      if (room.players.size >= max) return send(me.ws, { t: 'error', msg: 'Sala llena (' + max + ').' });
      if (room.started && room.mode === 'br') return send(me.ws, { t: 'error', msg: 'La partida ya empezó.' });
    }
    return joinRoom(me, room);
  }
  const room = me.room && rooms.get(me.room); if (!room) return;
  switch (m.t) {
    case 'ready':
      me.ready = !!m.ready; broadcast(room, rosterMsg(room)); break;
    case 'start':
      if (room.host === me.id && !room.started) startMatch(room); break;
    case 'state': // posición/rotación/vida — relay a los demás (el cliente manda ~15-20/s)
      if (!room.started) break;
      broadcast(room, { t: 'state', id: me.id, name: me.name, op: me.op, team: me.team, x: +m.x || 0, z: +m.z || 0, y: +m.y || 0, yaw: +m.yaw || 0, pitch: +m.pitch || 0, hp: me.hp, alive: me.alive, phase: String(m.phase || '').slice(0, 12), firing: !!m.firing, weapon: String(m.weapon || '').slice(0, 16) }, me.id);
      break;
    case 'shoot':
      broadcast(room, { t: 'shoot', id: me.id, weapon: String(m.weapon || '').slice(0, 16) }, me.id); break;
    case 'hit': { // el servidor lleva la vida: nadie se inventa estar vivo
      if (!room.started || !me.alive) break;
      const target = room.players.get(m.target);
      if (!target || !target.alive || target.id === me.id) break;
      if (room.mode === 'tdm' && target.team === me.team) break; // sin fuego amigo
      const dmg = Math.min(120, Math.max(0, +m.dmg || 0));
      target.hp = Math.max(0, target.hp - dmg);
      send(target.ws, { t: 'hit', from: me.id, name: me.name, dmg, hp: target.hp });
      if (target.hp <= 0) kill(room, target, me);
      break;
    }
    case 'heal': // placa/botiquín: el cliente avisa, el servidor pone el tope
      if (me.alive) me.hp = Math.min(100, Math.max(me.hp, +m.hp || me.hp));
      break;
    case 'zone': // solo el host mueve la zona del BR; se reenvía a todos
      if (room.mode === 'br' && room.host === me.id)
        broadcast(room, { t: 'zone', x: +m.x || 0, z: +m.z || 0, r: +m.r || 0, phase: +m.phase || 0 }, me.id);
      break;
    case 'chat':
      broadcast(room, { t: 'chat', id: me.id, name: me.name, text: String(m.text || '').slice(0, 120) }); break;
  }
}

server.listen(PORT, () => console.log('ZERO HOUR online v2.0-beta en puerto ' + PORT + ' · BR GREYHAVEN hasta ' + BR_MAX + ' reales · 6 vs 6'));
