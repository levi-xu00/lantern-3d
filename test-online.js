'use strict';
/* 联机实测：两个独立客户端（各自 SSE 长连接）真打完一整局，
   中途模拟刷新重连，并验服务器权威（看不到对方手牌、乱出牌被拒）。 */
const BASE = process.env.BASE || 'http://localhost:8791';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let fails = 0;
const ok = (cond, msg) => { console.log((cond ? '  ✅ ' : '  ❌ ') + msg); if (!cond) fails++; };

async function api(pathName, body){
  const r = await fetch(BASE + pathName, { method: body ? 'POST' : 'GET',
    headers: { 'Content-Type':'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j };
}
class Client {
  constructor(label){ this.label = label; this.state = null; this.events = []; }
  async connect(){
    this.ctl = new AbortController();
    const r = await fetch(`${BASE}/api/events?code=${this.code}&token=${this.token}`,
      { signal: this.ctl.signal });
    if (!r.ok) throw new Error(this.label + ' SSE ' + r.status);
    (async () => {
      const dec = new TextDecoder(); let buf = '';
      try {
        for await (const chunk of r.body){
          buf += dec.decode(chunk, { stream:true });
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0){
            const block = buf.slice(0, i); buf = buf.slice(i + 2);
            if (block.startsWith('data: ')){
              this.state = JSON.parse(block.slice(6));
              if (this.state.lastEvent) this.events.push(this.state.lastEvent);
            }
          }
        }
      } catch(e){ /* 主动断开 */ }
    })();
  }
  disconnect(){ this.ctl.abort(); }
  async act(type, idx){
    const { status, j } = await api('/api/action', { code:this.code, token:this.token, type, idx });
    if (j.state) this.state = j.state;
    return { status, j };
  }
  async waitFor(fn, what, ms = 8000){
    const t0 = Date.now();
    while (Date.now() - t0 < ms){ if (this.state && fn(this.state)) return this.state; await sleep(40); }
    throw new Error(`${this.label} 等「${what}」超时，当前 ${JSON.stringify(this.state && {phase:this.state.phase, night:this.state.night, turn:this.state.turn, seq:this.state.seq})}`);
  }
}
/* 简单策略：有灯架且（≥3 盏或风险高）就收；手里有风且对方架子大就吹；否则轮流出手牌/盲抽 */
function choose(s, n){
  const me = s.me, foe = s.foe;
  const wind = s.hand.findIndex(c => c.type === 'wind');
  if (wind >= 0 && foe.rack.filter(c => c.type === 'lantern').length >= 3
      && !foe.rack.some(c => c.type === 'oil')) return ['play', wind];
  const snip = s.hand.findIndex(c => c.type === 'scissors');
  if (snip >= 0 && foe.rack.filter(c => c.type === 'lantern').length >= 2) return ['play', snip];
  const lamps = me.rack.filter(c => c.type === 'lantern').length;
  if (me.rack.length && (lamps >= 3 || (s.windRisk > 0.16 && lamps >= 2) || !s.deckCount)) return ['bank'];
  const safe = s.hand.findIndex(c => c.type === 'lantern' || c.type === 'moon' || c.type === 'oil');
  if (safe >= 0 && (n % 2 === 0 || !s.deckCount)) return ['play', safe];
  if (s.deckCount) return ['draw'];
  if (s.hand.length) return ['play', 0];
  return ['bank'];
}

(async () => {
  console.log('== 开房 / 加入 ==');
  const A = new Client('A(房主)'), B = new Client('B(朋友)');
  let r = await api('/api/rooms', { name:'Levi' });
  A.code = r.j.code; A.token = r.j.token;
  ok(/^[A-Z2-9]{5}$/.test(A.code), `房间码 ${A.code}`);
  await A.connect();
  await A.waitFor(s => s.phase === 'waiting', '等待页');
  r = await api('/api/join', { code:'ZZZZZ', name:'x' });
  ok(r.status === 404, '错房间码被拒');
  r = await api('/api/join', { code:A.code, name:'朋友阿强' });
  B.code = r.j.code; B.token = r.j.token;
  ok(r.j.seat === 1, '朋友入座 seat=1');
  await B.connect();
  r = await api('/api/join', { code:A.code, name:'第三个人' });
  ok(r.status === 409, '第三个人进不来（桌子满了）');
  await A.waitFor(s => s.phase === 'playing', '自动开局');
  await B.waitFor(s => s.phase === 'playing', '自动开局');
  ok(A.state.hand.length === 4 && B.state.hand.length === 4, '双方各 4 张手牌');
  ok(A.state.deckCount === 46, `牌堆 46（标准组 54 - 8），风风险 ${(A.state.windRisk*100).toFixed(1)}%`);

  console.log('== 服务器权威 / 防作弊 ==');
  const aRaw = JSON.stringify(A.state), bHandIds = B.state.hand.map(c => c.id);
  ok(!('hand' in A.state.foe) && A.state.foe.handCount === 4, 'A 的快照里对方只有张数、没有手牌字段');
  ok(bHandIds.every(id => !aRaw.includes(`"id":${id},`) && !aRaw.includes(`"id":${id}}`)),
     'B 的 4 张手牌 id 一张都没出现在 A 的数据里');
  const notTurn = A.state.turn === 0 ? B : A;
  r = await notTurn.act('draw');
  ok(r.status === 409, `没轮到的人出牌被拒（${r.j.error}）`);
  const turner = A.state.turn === 0 ? A : B;
  r = await turner.act('play', 99);
  ok(r.status === 409, `打不存在的手牌被拒（${r.j.error}）`);
  r = await api('/api/action', { code:A.code, token:'假令牌', type:'bank' });
  ok(r.status === 403, '假令牌被拒');
  r = await turner.act('bank');
  ok(r.status === 409, `空灯架收灯被拒（${r.j.error}）`);

  console.log('== 真打一整局（中途 B 刷新重连）==');
  const seen = { play:0, draw:0, bank:0, bust:0, wind:0, snip:0 };
  let n = 0, reconnected = false, reconnectInfo = '';
  const t0 = Date.now();
  while (Date.now() - t0 < 120000){
    const s = A.state;
    if (s.phase === 'final') break;
    if (s.phase !== 'playing'){ await sleep(80); continue; }
    if (!reconnected && s.night >= 2){
      const before = JSON.parse(JSON.stringify({ hand:B.state.hand.map(c=>c.id),
        score:B.state.me.score, night:B.state.night, seq:B.state.seq }));
      B.disconnect();
      await A.waitFor(x => x.foe && !x.foe.connected, 'A 看到 B 掉线');
      ok(!!A.state.foe.disconnectedAt, 'B 断开后 A 立刻收到掉线提示（带倒计时起点）');
      await sleep(600);
      r = await api('/api/join', { code:B.code, token:B.token });   // 刷新页面走的路
      ok(r.j.seat === 1, 'B 凭令牌回原座位，没变成新客人');
      await B.connect();
      await B.waitFor(x => x.seq >= before.seq, 'B 拿回局面');
      ok(JSON.stringify(B.state.hand.map(c=>c.id)) === JSON.stringify(before.hand)
         && B.state.me.score === before.score && B.state.night === before.night,
         `重连后手牌/分数/夜晚全对上（第 ${before.night} 夜，${before.score} 分，手牌 ${before.hand.length} 张）`);
      await A.waitFor(x => x.foe.connected, 'A 看到 B 回来');
      reconnected = true; reconnectInfo = `第 ${before.night} 夜`;
      continue;
    }
    const cur = s.turn === 0 ? A : B;
    // 等当前行动方的快照追平，避免拿旧局面出牌
    await cur.waitFor(x => x.seq >= s.seq && x.phase === 'playing', '同步', 3000).catch(() => {});
    if (!cur.state || cur.state.phase !== 'playing' || cur.state.turn !== cur.state.seat){ await sleep(60); continue; }
    const [type, idx] = choose(cur.state, n++);
    const { status, j } = await cur.act(type, idx);
    if (status !== 200){ await sleep(60); continue; }
    const ev = j.state.lastEvent;
    if (ev){ seen[ev.kind] = (seen[ev.kind] || 0) + 1;
      if (ev.sub === 'bust') seen.bust++;
      if (ev.sub === 'wind' || ev.sub === 'windOil') seen.wind++;
      if (ev.sub === 'snip' || ev.sub === 'snipStar') seen.snip++; }
    await sleep(30);
  }
  const f = A.state;
  ok(f.phase === 'final', `整局打完：第 ${f.night} 夜收官，Levi ${f.me.score} : ${f.foe.score} 朋友阿强，赢家 ${f.winner === 0 ? 'Levi' : '朋友阿强'}`);
  ok(seen.play > 0 && seen.draw > 0 && seen.bank > 0,
     `动作都真发生过：出牌 ${seen.play} / 盲抽 ${seen.draw} / 收灯 ${seen.bank} / 被风吹灭 ${seen.bust} / 风结算 ${seen.wind} / 剪刀 ${seen.snip}`);
  ok(reconnected, `中途刷新重连测过（${reconnectInfo}）`);
  await B.waitFor(s => s.phase === 'final', 'B 也看到终局');
  ok(B.state.me.score === f.foe.score && B.state.foe.score === f.me.score, '两边看到的比分互为镜像、一致');

  console.log('== 再来一局 ==');
  await A.act('rematch');
  await B.waitFor(s => s.rematch[0] === true, 'B 看到 A 想再来');
  ok(B.state.phase === 'final', '一个人点头不开局');
  await B.act('rematch');
  await A.waitFor(s => s.phase === 'playing' && s.night === 1, '重开');
  ok(A.state.me.score === 0 && A.state.hand.length === 4, '两边都点头后新局开打，分数清零');

  console.log('== 掉线超时判负 ==');
  B.disconnect();
  await A.waitFor(s => s.foe && !s.foe.connected, '掉线');
  const grace = A.state.graceMs;
  await A.waitFor(s => s.phase === 'final' && s.forfeit, '超时判负', grace + 6000);
  ok(A.state.winner === 0, `B 掉线超过宽限（测试档 ${grace}ms），A 自动获胜`);

  A.disconnect();
  console.log(fails ? `\n❌ ${fails} 项没过` : '\n✅ 全部通过');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('❌', e.message); process.exit(1); });
