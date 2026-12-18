'use strict';
/* 夜市牌摊 · 联机服务器（零依赖 Node >=18）
   服务器权威：牌堆和双方手牌只存在服务器内存里，
   下发给每个玩家的快照只含他自己的手牌；对方只给张数。
   客户端只能发「打第几张 / 盲抽 / 收灯」，分数和结算全在服务器算。
   规则数值原样沿用单人完整版（rackInfo / 风剪油月结算），联机用标准牌组：
   40 盏灯 + 风5 + 月亮3 + 灯油3 + 剪刀3，6 个夜晚，先到 100 glow 赢，打平加赛。 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = +(process.env.PORT || 8787);
const ROOT = __dirname;
const DISCONNECT_GRACE_MS = +(process.env.DISCONNECT_GRACE_MS || 90000); // 掉线 90 秒判负
const NIGHT_PAUSE_MS = +(process.env.NIGHT_PAUSE_MS || 4500);            // 夜末结算停留
const ROOM_TTL_MS = 2 * 60 * 60 * 1000;
const TARGET = 100, BASE_NIGHTS = 6;

const COLORS = [
  { id:'crimson', name:'红灯' }, { id:'gold', name:'金灯' },
  { id:'jade', name:'青灯' }, { id:'violet', name:'紫灯' },
];
const SPECIAL_CN = { wind:'风', moon:'月亮', oil:'灯油', scissors:'剪刀' };
const describe = c => c.type === 'lantern'
  ? `${COLORS.find(x => x.id === c.color).name} ${c.value}` : SPECIAL_CN[c.type];

/* ---- 计分：与单人版 rackInfo 一字不差 ---- */
function rackInfo(rack){
  const lamps = rack.filter(c => c.type === 'lantern');
  const moons = rack.filter(c => c.type === 'moon').length;
  const oils  = rack.filter(c => c.type === 'oil').length;
  let sum = 0; const byVal = {}, byCol = {};
  for (const c of lamps){ sum += c.value; byVal[c.value] = (byVal[c.value]||0)+1; byCol[c.color] = (byCol[c.color]||0)+1; }
  let bonus = 0; const notes = [];
  for (const v in byVal) if (byVal[v] >= 2){ const b = (byVal[v]-1)*3; bonus += b; notes.push(`${v} 的对子 +${b}`); }
  for (const c of COLORS){ const n = byCol[c.id]||0; if (n >= 3){ const b = (n-2)*4; bonus += b; notes.push(`${n} 盏${c.name} +${b}`); } }
  const vals = [...new Set(lamps.map(c => c.value))].sort((a,b)=>a-b);
  let run = vals.length ? 1 : 0, best = run;
  for (let i = 1; i < vals.length; i++){ run = vals[i] === vals[i-1]+1 ? run+1 : 1; best = Math.max(best, run); }
  if (best >= 3){ const b = (best-2)*5; bonus += b; notes.push(`${best} 连顺 +${b}`); }
  const mult = 1 + Math.max(0, lamps.length - 3) * 0.25 + moons * 0.5;
  const points = Math.round((sum + bonus) * mult);
  return { lamps:lamps.length, moons, oils, sum, bonus, mult, points, notes };
}

let uid = 1;
function buildDeck(){
  const d = [];
  for (const c of COLORS) for (let v = 1; v <= 5; v++) for (let k = 0; k < 2; k++)
    d.push({ id: uid++, type:'lantern', color:c.id, value:v });
  const add = (type, n) => { for (let i = 0; i < n; i++) d.push({ id: uid++, type, color:null, value:0 }); };
  add('wind', 5); add('moon', 3); add('oil', 3); add('scissors', 3);
  for (let i = d.length - 1; i > 0; i--){ const j = crypto.randomInt(i + 1); [d[i], d[j]] = [d[j], d[i]]; }
  return d;
}
const newSide = () => ({ score:0, hand:[], rack:[], done:false, busted:false, banked:0 });

/* ================= 房间 ================= */
const rooms = new Map();
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   // 去掉易混字符
function newCode(){
  for (let t = 0; t < 200; t++){
    let c = ''; for (let i = 0; i < 5; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (!rooms.has(c)) return c;
  }
  throw new Error('房间满了');
}
function makeRoom(){
  const room = {
    code: newCode(), createdAt: Date.now(), touchedAt: Date.now(),
    phase: 'waiting',              // waiting | playing | nightEnd | final
    players: [null, null],         // {token,name,side,clients:Set<res>,lastSeen,disconnectedAt}
    deck: [], discard: [], night: 1, nights: BASE_NIGHTS, turn: 0,
    seq: 0, lastEvent: null, winner: null, forfeit: false,
    rematch: [false, false], nightTimer: null, stats: null,
  };
  rooms.set(room.code, room);
  return room;
}
const nameOf = (room, seat) => (room.players[seat] && room.players[seat].name) || (seat ? '客人' : '摊主');

function emit(room, ev){
  room.seq++; room.touchedAt = Date.now();
  room.lastEvent = Object.assign({ seq: room.seq, at: Date.now() }, ev);
  broadcast(room);
}
function snapshot(room, seat){
  const me = room.players[seat], foe = room.players[1 - seat];
  const pub = p => p ? {
    name: p.name, connected: p.clients.size > 0,
    score: p.side.score, handCount: p.side.hand.length,
    rack: p.side.rack, done: p.side.done, busted: p.side.busted, banked: p.side.banked,
    disconnectedAt: p.clients.size ? null : p.disconnectedAt,
  } : null;
  return {
    code: room.code, phase: room.phase, seat, seq: room.seq,
    night: room.night, nights: room.nights, target: TARGET, turn: room.turn,
    deckCount: room.deck.length,
    windRisk: room.deck.length ? room.deck.filter(c => c.type === 'wind').length / room.deck.length : 0,
    me: pub(me), foe: pub(foe),
    hand: me ? me.side.hand : [],          // 只下发本人的手牌
    lastEvent: room.lastEvent, winner: room.winner, forfeit: room.forfeit,
    rematch: room.rematch, graceMs: DISCONNECT_GRACE_MS, serverNow: Date.now(),
  };
}
function sendTo(room, seat){
  const p = room.players[seat]; if (!p) return;
  const data = `data: ${JSON.stringify(snapshot(room, seat))}\n\n`;
  for (const res of p.clients) { try { res.write(data); } catch(e){} }
}
function broadcast(room){ sendTo(room, 0); sendTo(room, 1); }

/* ================= 流程 ================= */
function startNight(room){
  room.deck = buildDeck(); room.discard = [];
  for (const p of room.players){
    const s = p.side; s.hand = []; s.rack = []; s.done = false; s.busted = false; s.banked = 0;
    while (s.hand.length < 4 && room.deck.length) s.hand.push(room.deck.pop());
  }
  room.turn = room.night % 2 === 1 ? 0 : 1;    // 单数夜房主先，轮着来
  room.phase = 'playing';
  emit(room, { kind:'night', night: room.night,
    msg:`🏮 第 ${room.night} 夜开摊，${nameOf(room, room.turn)}先点灯。` });
}
function startGame(room){
  room.night = 1; room.nights = BASE_NIGHTS; room.winner = null; room.forfeit = false;
  room.rematch = [false, false];
  room.stats = [{ draws:0, busts:0, bestBank:0 }, { draws:0, busts:0, bestBank:0 }];
  for (const p of room.players) p.side = newSide();
  startNight(room);
}
function finish(room, winner, forfeit, msg){
  room.phase = 'final'; room.winner = winner; room.forfeit = !!forfeit;
  clearTimeout(room.nightTimer);
  emit(room, { kind:'final', winner, msg });
}
function endNight(room){
  const [a, b] = room.players.map(p => p.side);
  const lead = a.score - b.score;
  const finished = room.night >= room.nights || (Math.max(a.score, b.score) >= TARGET && lead !== 0);
  if (finished && lead !== 0)
    return finish(room, lead > 0 ? 0 : 1, false, `🏮 ${nameOf(room, lead > 0 ? 0 : 1)}的灯最亮，赢下这一局！`);
  const tie = finished && lead === 0;
  if (tie) room.nights++;
  room.phase = 'nightEnd';
  emit(room, { kind:'nightEnd', tie,
    msg: tie ? '🤝 两盏大灯一样亮 — 陈默说夜市没平局，加赛一夜！'
             : `🌙 第 ${room.night} 夜打烊，${nameOf(room,0)} ${a.score} : ${b.score} ${nameOf(room,1)}。` });
  clearTimeout(room.nightTimer);
  room.nightTimer = setTimeout(() => {
    if (room.phase !== 'nightEnd') return;
    room.night++; startNight(room);
  }, NIGHT_PAUSE_MS);
}
function afterAction(room, seat, ev){
  // 没牌可打的人自动收工，免得牌堆抽空时卡死
  for (const p of room.players)
    if (!p.side.done && !room.deck.length && !p.side.hand.length && !p.side.rack.length) p.side.done = true;
  const both = room.players.every(p => p.side.done);
  if (!both){
    const next = 1 - seat;
    room.turn = room.players[next].side.done ? seat : next;
  }
  emit(room, ev);
  if (both) setTimeout(() => { if (room.phase === 'playing') endNight(room); }, 900);
}

/* ================= 三个动作（结算原样沿用单人版） ================= */
function actPlay(room, seat, idx){
  const side = room.players[seat].side, foe = room.players[1 - seat].side;
  if (!Number.isInteger(idx) || idx < 0 || idx >= side.hand.length) return '这张牌不在你手里';
  const [card] = side.hand.splice(idx, 1);
  const ev = { kind:'play', actor: seat, card };
  if (card.type === 'wind'){
    room.discard.push(card);
    const oilIdx = foe.rack.findIndex(c => c.type === 'oil');
    if (oilIdx >= 0){
      const oil = foe.rack.splice(oilIdx, 1)[0]; room.discard.push(oil);
      ev.sub = 'windOil'; ev.removed = [oil.id];
      ev.msg = `🌬 ${nameOf(room,seat)}打出风 — 可灯油护住了整架灯！`;
    } else {
      const lamps = foe.rack.filter(c => c.type === 'lantern').sort((a,b) => b.value - a.value);
      const blown = lamps.slice(0, Math.ceil(lamps.length / 2));
      foe.rack = foe.rack.filter(c => !blown.includes(c)); room.discard.push(...blown);
      ev.sub = 'wind'; ev.removed = blown.map(c => c.id); ev.blown = blown.length;
      ev.msg = blown.length ? `🌬 ${nameOf(room,seat)}打出风 — ${blown.length} 盏大灯被吹下了架！`
                            : `🌬 ${nameOf(room,seat)}把风打进了空夜里。`;
    }
  } else if (card.type === 'scissors'){
    room.discard.push(card);
    const lamps = foe.rack.filter(c => c.type === 'lantern').sort((a,b) => a.value - b.value);
    if (lamps.length){
      const stolen = lamps[0];
      foe.rack = foe.rack.filter(c => c !== stolen); side.rack.push(stolen);
      ev.sub = 'snip'; ev.stolen = stolen;
      ev.msg = `✂️ ${nameOf(room,seat)}剪走了「${describe(stolen)}」！`;
    } else {
      side.score += 4; ev.sub = 'snipStar';
      ev.msg = `✂️ ${nameOf(room,seat)}剪出一颗纸星：+4 glow。`;
    }
  } else {
    side.rack.push(card); ev.sub = 'rack';
    ev.msg = `${card.type === 'moon' ? '🌙' : card.type === 'oil' ? '🪔' : '🏮'} ${nameOf(room,seat)}从手里点上「${describe(card)}」。`;
  }
  afterAction(room, seat, ev);
}
function actDraw(room, seat){
  const side = room.players[seat].side;
  if (!room.deck.length) return '牌堆空了';
  const card = room.deck.pop();
  room.stats[seat].draws++;
  const ev = { kind:'draw', actor: seat, card };
  if (card.type === 'wind'){
    room.discard.push(card);
    const oilIdx = side.rack.findIndex(c => c.type === 'oil');
    if (oilIdx >= 0){
      const oil = side.rack.splice(oilIdx, 1)[0]; room.discard.push(oil);
      ev.sub = 'windOil'; ev.removed = [oil.id];
      ev.msg = `🌬 是风！${nameOf(room,seat)}的灯油烧得正旺，整架灯保住了。`;
    } else {
      const lost = rackInfo(side.rack).points, gone = [...side.rack];
      room.discard.push(...side.rack); side.rack = []; side.done = true; side.busted = true;
      room.stats[seat].busts++;
      ev.sub = 'bust'; ev.removed = gone.map(c => c.id); ev.lost = lost;
      ev.msg = `💨 风！${nameOf(room,seat)}盲抽到了风 — ${lost} glow 一盏没剩下。`;
    }
  } else if (card.type === 'scissors'){
    side.hand.push(card); ev.sub = 'toHand';
    ev.msg = `✂️ ${nameOf(room,seat)}盲抽到剪刀 — 收进手里了。`;
  } else {
    side.rack.push(card); ev.sub = 'rack';
    ev.msg = `🎴 ${nameOf(room,seat)}盲抽到「${describe(card)}」— 灯架现在 ${rackInfo(side.rack).points} glow。`;
  }
  afterAction(room, seat, ev);
}
function actBank(room, seat){
  const side = room.players[seat].side;
  if (!side.rack.length) return '灯架是空的';
  const pts = rackInfo(side.rack).points, cards = [...side.rack];
  side.score += pts; side.banked = pts; side.done = true;
  room.discard.push(...side.rack); side.rack = [];
  room.stats[seat].bestBank = Math.max(room.stats[seat].bestBank, pts);
  afterAction(room, seat, { kind:'bank', actor: seat, pts, removed: cards.map(c => c.id),
    msg:`✨ ${nameOf(room,seat)}收灯 ${pts} glow。陈默把铜钱推了过去，总分 ${side.score}。` });
}

/* 掉线超时：局中一方断线超过宽限、另一方还在线，判在线方赢 */
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms){
    if (now - room.touchedAt > ROOM_TTL_MS && room.players.every(p => !p || !p.clients.size)){
      clearTimeout(room.nightTimer); rooms.delete(code); continue;
    }
    if (room.phase !== 'playing' && room.phase !== 'nightEnd') continue;
    room.players.forEach((p, seat) => {
      if (p && !p.clients.size && p.disconnectedAt && now - p.disconnectedAt > DISCONNECT_GRACE_MS
          && room.players[1 - seat] && room.players[1 - seat].clients.size)
        finish(room, 1 - seat, true, `🌙 ${nameOf(room,seat)}掉线太久没回来，陈默把这一局判给了${nameOf(room,1-seat)}。`);
    });
  }
}, 1000).unref();

/* ================= HTTP ================= */
const MIME = { '.html':'text/html; charset=utf-8', '.js':'text/javascript', '.css':'text/css',
               '.png':'image/png', '.jpg':'image/jpeg', '.svg':'image/svg+xml', '.ico':'image/x-icon' };
function json(res, code, obj){
  const b = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store' });
  res.end(b);
}
function readBody(req){
  return new Promise(resolve => {
    let b = ''; req.on('data', c => { b += c; if (b.length > 16384) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch(e){ resolve({}); } });
    req.on('error', () => resolve({}));
  });
}
const cleanName = (s, dflt) => String(s || '').replace(/[<>&"']/g, '').trim().slice(0, 10) || dflt;
function seatByToken(room, token){
  return room.players.findIndex(p => p && token && p.token === token);
}
function addPlayer(room, seat, name){
  room.players[seat] = { token: crypto.randomBytes(18).toString('base64url'),
    name, side: newSide(), clients: new Set(), disconnectedAt: Date.now() };
  return room.players[seat];
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  try {
    if (p === '/api/health') return json(res, 200, { ok:true, rooms: rooms.size });

    if (p === '/api/rooms' && req.method === 'POST'){
      const body = await readBody(req);
      const room = makeRoom();
      const player = addPlayer(room, 0, cleanName(body.name, '摊主'));
      return json(res, 200, { code: room.code, seat: 0, token: player.token, state: snapshot(room, 0) });
    }
    if (p === '/api/join' && req.method === 'POST'){
      const body = await readBody(req);
      const room = rooms.get(String(body.code || '').trim().toUpperCase());
      if (!room) return json(res, 404, { error:'没这个房间码，看看是不是打错了，或者房间已经散了。' });
      const back = seatByToken(room, body.token);
      if (back >= 0)                       // 刷新/断线重连：凭令牌回原座位
        return json(res, 200, { code: room.code, seat: back, token: body.token, state: snapshot(room, back) });
      if (room.players[1]) return json(res, 409, { error:'这桌已经坐满两个人了。' });
      const player = addPlayer(room, 1, cleanName(body.name, '客人'));
      json(res, 200, { code: room.code, seat: 1, token: player.token, state: snapshot(room, 1) });
      emit(room, { kind:'joined', msg:`🏮 ${player.name}入座了，陈默开始洗牌。` });
      setTimeout(() => { if (room.phase === 'waiting') startGame(room); }, 1200);
      return;
    }
    if (p === '/api/state'){
      const room = rooms.get(String(u.searchParams.get('code') || '').toUpperCase());
      if (!room) return json(res, 404, { error:'房间不在了' });
      const seat = seatByToken(room, u.searchParams.get('token'));
      if (seat < 0) return json(res, 403, { error:'令牌不对' });
      return json(res, 200, snapshot(room, seat));
    }
    if (p === '/api/events'){              // SSE 长连接
      const room = rooms.get(String(u.searchParams.get('code') || '').toUpperCase());
      if (!room) return json(res, 404, { error:'房间不在了' });
      const seat = seatByToken(room, u.searchParams.get('token'));
      if (seat < 0) return json(res, 403, { error:'令牌不对' });
      res.writeHead(200, { 'Content-Type':'text/event-stream', 'Cache-Control':'no-store',
                           'Connection':'keep-alive', 'X-Accel-Buffering':'no' });
      const player = room.players[seat];
      const wasGone = !player.clients.size;
      player.clients.add(res); player.disconnectedAt = null;
      res.write(`data: ${JSON.stringify(snapshot(room, seat))}\n\n`);
      if (wasGone && room.players[1 - seat]) broadcast(room);   // 让对方看到他回来了
      const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch(e){} }, 20000);
      req.on('close', () => {
        clearInterval(ping); player.clients.delete(res);
        if (!player.clients.size){ player.disconnectedAt = Date.now(); broadcast(room); }
      });
      return;
    }
    if (p === '/api/action' && req.method === 'POST'){
      const body = await readBody(req);
      const room = rooms.get(String(body.code || '').toUpperCase());
      if (!room) return json(res, 404, { error:'房间不在了' });
      const seat = seatByToken(room, body.token);
      if (seat < 0) return json(res, 403, { error:'令牌不对' });
      if (body.type === 'rematch'){
        if (room.phase !== 'final') return json(res, 409, { error:'这局还没打完' });
        room.rematch[seat] = true;
        if (room.rematch.every(Boolean)) startGame(room);
        else emit(room, { kind:'rematch', actor: seat, msg:`🏮 ${nameOf(room,seat)}想再来一局。` });
        return json(res, 200, { ok:true, state: snapshot(room, seat) });
      }
      if (body.type === 'leave'){
        if (room.phase === 'playing' || room.phase === 'nightEnd')
          finish(room, 1 - seat, true, `🌙 ${nameOf(room,seat)}起身离席了，这一局归${nameOf(room,1-seat)}。`);
        return json(res, 200, { ok:true });
      }
      if (room.phase !== 'playing') return json(res, 409, { error:'现在还不能出牌' });
      if (room.turn !== seat) return json(res, 409, { error:'还没轮到你' });
      if (room.players[seat].side.done) return json(res, 409, { error:'你今晚已经收工了' });
      const err = body.type === 'play' ? actPlay(room, seat, body.idx)
                : body.type === 'draw' ? actDraw(room, seat)
                : body.type === 'bank' ? actBank(room, seat) : '不认识这个动作';
      if (err) return json(res, 409, { error: err });
      return json(res, 200, { ok:true, state: snapshot(room, seat) });
    }

    /* 静态文件（游戏本体） */
    let rel = decodeURIComponent(p === '/' ? '/index.html' : p);
    const file = path.normalize(path.join(ROOT, rel));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()){
      res.writeHead(404, { 'Content-Type':'text/plain; charset=utf-8' }); return res.end('没这页');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
                         'Cache-Control': rel.includes('vendor/') ? 'public, max-age=86400' : 'no-cache' });
    fs.createReadStream(file).pipe(res);
  } catch(e){
    console.error(e);
    if (!res.headersSent) json(res, 500, { error:'服务器打了个盹，再试一次' });
  }
});
server.listen(PORT, () => console.log(`夜市牌摊联机服务器 http://localhost:${PORT}`));
