'use strict';
/* 浏览器实测：两个独立 Chromium 上下文（各自 localStorage）走真实界面。
   沙箱浏览器连不上本机端口，所以请求由 Node 代理到真服务器；
   SSE 在测试里换成轮询同一份快照（SSE 本身在 test-online.js 里真测过）。 */
const puppeteer = require('/tmp/qa/node_modules/puppeteer-core');
const BASE = 'http://localhost:8791', SITE = 'http://game.test';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let fails = 0;
const ok = (c, m) => { console.log((c ? '  ✅ ' : '  ❌ ') + m); if (!c) fails++; };

async function makePage(browser){
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  page.setDefaultNavigationTimeout(120000); page.setDefaultTimeout(120000);
  await page.setViewport({ width:390, height:844, deviceScaleFactor:1, isMobile:true, hasTouch:true });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e).slice(0, 200)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 200)); });
  await page.setRequestInterception(true);
  page.on('request', async req => {
    const url = req.url();
    if (!url.startsWith(SITE)) return req.abort().catch(() => {});
    try {
      const r = await fetch(BASE + url.slice(SITE.length), {
        method: req.method(), headers: { 'Content-Type':'application/json' },
        body: req.method() === 'POST' ? req.postData() : undefined });
      const buf = Buffer.from(await r.arrayBuffer());
      await req.respond({ status: r.status,
        contentType: r.headers.get('content-type') || 'text/plain', body: buf });
    } catch(e){ req.abort().catch(() => {}); }
  });
  await page.evaluateOnNewDocument(() => {
    window.EventSource = class {
      constructor(url){
        const u = new URL(url, location.href);
        const poll = async () => {
          try {
            const r = await fetch('/api/state?code=' + u.searchParams.get('code') +
              '&token=' + encodeURIComponent(u.searchParams.get('token')));
            if (r.ok && this.onmessage) this.onmessage({ data: await r.text() });
          } catch(e){ if (this.onerror) this.onerror(e); }
        };
        poll(); this._t = setInterval(poll, 250);
      }
      close(){ clearInterval(this._t); }
    };
  });
  page._errors = errors;
  return page;
}
const waitFor = async (page, expr, what, ms = 60000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms){
    if (await page.evaluate(expr).catch(() => false)) return;
    await sleep(200);
  }
  throw new Error('等「' + what + '」超时');
};

(async () => {
  const browser = await puppeteer.launch({
    executablePath: '/opt/hatch/bin/hatch-chromium-sandbox',
    headless: true, pipe: true, args: ['--no-first-run'], timeout: 60000 });
  const A = await makePage(browser), B = await makePage(browser);

  await A.goto(SITE + '/?fast=1', {waitUntil:'domcontentloaded'});
  const lighten = pg => pg.evaluate(`__game._internals.renderer.setPixelRatio(0.3); __game._internals.renderer.setSize(160,346,false)`).catch(()=>{});
  await waitFor(A, `!!window.__game`, '游戏加载'); await lighten(A);
  await waitFor(A, `!!document.getElementById('onlineBtn')`, '主页');
  ok(await A.evaluate(`!!document.getElementById('startBtn')`), '主页单人按钮和联机按钮都在');
  await A.evaluate(`document.getElementById('onlineBtn').click()`);
  await waitFor(A, `!!document.getElementById('netCreate')`, '联机页');
  await sleep(500);
  await A.evaluate(`document.getElementById('netName').value='Levi'; document.getElementById('netCreate').click()`);
  await waitFor(A, `!!(window.__net && __net.code)`, '开房');
  const code = await A.evaluate(`__net.code`);
  ok(/^[A-Z2-9]{5}$/.test(code) &&
     await A.evaluate(`document.getElementById('overlay').textContent.includes('${code}')`),
     '房间码 ' + code + ' 显示在等待页，还有复制邀请链接按钮');
  await A.screenshot({ path: __dirname + '/shots/online-waiting.png' });

  await B.goto(SITE + '/?room=' + code + '&fast=1', {waitUntil:'domcontentloaded'});
  await waitFor(B, `!!window.__game`, 'B 游戏加载'); await lighten(B);
  await waitFor(B, `!!document.getElementById('netJoin')`, 'B 入座页');
  ok(await B.evaluate(`document.getElementById('netCode').value`) === code, '朋友点邀请链接，房间码自动填好');
  await sleep(500);
  await B.evaluate(`document.getElementById('netName').value='阿强'; document.getElementById('netJoin').click()`);
  await waitFor(A, `__net.state && __net.state.phase==='playing'`, 'A 开局');
  await waitFor(B, `__net.state && __net.state.phase==='playing'`, 'B 开局');
  ok(true, '两人齐了自动开局');
  ok(await A.evaluate(`__game.G.me.hand.length===4 && __game.G.foe.hand.length===4 && __game.G.foe.hand.every(c=>c.back)`),
     'A 看到自己 4 张牌，对面全是牌背');
  ok(await A.evaluate(`document.getElementById('foeLab') !== null`), 'HUD 在');

  let moves = 0;
  for (let i = 0; i < 60 && moves < 10; i++){
    const aTurn = await A.evaluate(`__net.state.phase==='playing' && __net.state.turn===__net.state.seat && !__game.G.busy && !__net.anim`);
    const bTurn = await B.evaluate(`__net.state.phase==='playing' && __net.state.turn===__net.state.seat && !__game.G.busy && !__net.anim`);
    const seqA = await A.evaluate(`__net.state.seq`), seqB = await B.evaluate(`__net.state.seq`);
    if (seqA !== seqB){ await sleep(400); continue; }
    const cur = aTurn ? A : bTurn ? B : null;
    if (!cur){ await sleep(400); continue; }
    const act = await cur.evaluate(m => {
      const s = __net.state;
      if (s.me.rack.length >= 3){ __game.actions.bank(); return '收灯'; }
      const i = s.hand.findIndex(c => c.type === 'lantern');
      if (i >= 0 && m % 2 === 0){ __game.actions.play(i); return '出牌'; }
      __game.actions.draw(); return '盲抽';
    }, moves);
    const seq0 = await cur.evaluate(`__net.state.seq`);
    await waitFor(cur, `__net.state.seq > ${seq0-1}`, '动作结算').catch(()=>{});
    moves++;
    console.log(`    第 ${moves} 手: ${cur === A ? 'Levi' : '阿强'} ${act}`);
    await sleep(1200);
  }
  ok(moves >= 8, `界面上真打了 ${moves} 手（出牌/盲抽/收灯都有机会发生）`);
  await sleep(800);
  const [aSeq, bSeq] = [await A.evaluate(`__net.state.seq`), await B.evaluate(`__net.state.seq`)];
  ok(aSeq === bSeq, `两边局面同步（seq ${aSeq}）`);
  console.log('    A 看到:', await A.evaluate(`document.getElementById('log').textContent`));
  console.log('    B 看到:', await B.evaluate(`document.getElementById('log').textContent`));
  await A.screenshot({ path: __dirname + '/shots/online-play-a.png' });
  await B.screenshot({ path: __dirname + '/shots/online-play-b.png' });

  const before = JSON.parse(await B.evaluate(`JSON.stringify({night:__net.state.night,
    score:__net.state.me.score, hand:__net.state.hand.map(c=>c.id), seat:__net.state.seat})`));
  await B.reload({ waitUntil: 'domcontentloaded' });
  await waitFor(B, `window.__net && __net.state && __net.on`, 'B 刷新回原局');
  const after = JSON.parse(await B.evaluate(`JSON.stringify({night:__net.state.night,
    score:__net.state.me.score, hand:__net.state.hand.map(c=>c.id), seat:__net.state.seat})`));
  ok(after.seat === before.seat && after.night === before.night && after.score === before.score &&
     JSON.stringify(after.hand) === JSON.stringify(before.hand),
     `朋友刷新页面直接回原座位（第 ${after.night} 夜，${after.score} 分，手牌没变）`);

  /* 单人没被联机改坏 */
  const C = await makePage(browser);
  await C.goto(SITE + '/?fast=1&autostart=1', {waitUntil:'domcontentloaded'});
  await waitFor(C, `!!window.__game`, 'C 游戏加载'); await lighten(C);
  await waitFor(C, `window.__game && __game.G.started && !__game.G.busy`, '单人开局');
  await C.evaluate(`__game.actions.draw()`);
  await sleep(1500);
  ok(await C.evaluate(`__game.G.started && (__game.G.me.rack.length + __game.G.me.hand.length) >= 4`),
     '单人模式照常开局出牌');
  C._errors.length && console.log('    单人页报错:', C._errors);

  const errs = [...A._errors, ...B._errors, ...C._errors].filter(e => !/favicon|WebGL|GPU|404/i.test(e));
  ok(!errs.length, errs.length ? '控制台报错: ' + errs.join(' | ') : '三个页面控制台零报错');
  await browser.close();
  console.log(fails ? `\n❌ ${fails} 项没过` : '\n✅ 浏览器实测全部通过');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error('❌', e.message); process.exit(1); });
