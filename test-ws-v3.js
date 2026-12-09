'use strict';
/* v3 서버 로직 검증: 접속/채팅/칠하기/베이스 채널/도배방지/코스 밖 칸 거부/100% 축포·리셋 */
const WebSocket = require('ws');

const URL = process.env.URL || 'ws://localhost:3014/ws';
const WORLD = { VER: 3, CELL: 2, GX0: -56, GZ0: -140, NX: 56, NZ: 120, Z_TOP: -136, Z_BOT: 100, HW: 8.5 };
const { CELL, GX0, GZ0, NX, NZ, Z_TOP, Z_BOT, HW } = WORLD;
const CELLS = NX * NZ;
const COURSES = [
  { x: -42, amp: 5.5, freq: 3.0, ph: 0.4 },
  { x: -14, amp: 2.2, freq: 1.6, ph: 1.1 },
  { x: 14, amp: 1.6, freq: 1.2, ph: 2.0 },
  { x: 42, amp: 3.0, freq: 2.2, ph: 0.7 },
];
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const laneT = (z) => clamp((z - Z_TOP) / (Z_BOT - Z_TOP), 0, 1);
const laneCX = (i, z) => { const c = COURSES[i], t = laneT(z); return c.x + c.amp * Math.sin(Math.PI * t) * Math.sin(t * Math.PI * c.freq + c.ph); };
const RIDE = new Uint8Array(CELLS);
let RIDE_TOTAL = 0;
for (let i = 0; i < CELLS; i++) {
  const x = GX0 + (i % NX) * CELL + 1, z = GZ0 + Math.floor(i / NX) * CELL + 1;
  if (z < Z_TOP - 3 || z > Z_BOT) continue;
  for (let l = 0; l < 4; l++) if (Math.abs(x - laneCX(l, z)) <= HW) { RIDE[i] = 1; RIDE_TOTAL++; break; }
}

const results = [];
const ok = (name, cond, extra) => { results.push({ name, pass: !!cond, extra }); console.log((cond ? 'PASS ' : 'FAIL ') + name + (extra ? ' — ' + extra : '')); };

const msgs = [];
let completeMsg = null, resetMsg = null;
const ws = new WebSocket(URL);
ws.on('message', (raw) => {
  let m; try { m = JSON.parse(raw); } catch (e) { return; }
  msgs.push(m);
  if (m.t === 'complete') completeMsg = m;
  if (m.t === 'round' && m.reason === 'reset') resetMsg = m;
});
const send = (o) => ws.send(JSON.stringify(o));
const waitFor = (pred, ms) => new Promise((res) => {
  const t0 = Date.now();
  const iv = setInterval(() => {
    const hit = msgs.find(pred);
    if (hit || Date.now() - t0 > ms) { clearInterval(iv); res(hit || null); }
  }, 30);
});

ws.on('open', async () => {
  send({ t: 'join', nick: '테스터', outfit: { e: 'board', c: 0, d: 0, s: 0, g: 0, h: 0, f: 0, t: 0 } });
  const welcome = await waitFor((m) => m.t === 'welcome', 3000);
  ok('welcome 수신', welcome);
  ok('welcome.grid 길이 = 6720', welcome && welcome.grid.length === CELLS, welcome && String(welcome.grid.length));
  ok('welcome.wv = 3', welcome && welcome.wv === 3);

  // 칠하기: 코스 밖 칸은 거부되어야 함
  send({ t: 'st', p: [laneCX(0, -130), 0, -130, 0, 0, 10, 0, 0] });
  await new Promise((r) => setTimeout(r, 120));
  const outside = [];
  for (let i = 0; i < CELLS && outside.length < 20; i++) if (!RIDE[i] && Math.abs((GX0 + (i % NX) * CELL + 1) - laneCX(0, -130)) < 12 && Math.abs((GZ0 + Math.floor(i / NX) * CELL + 1) + 130) < 12) outside.push(i);
  send({ t: 'paint', c: outside, cb: 20 });
  await new Promise((r) => setTimeout(r, 400));
  const paintedOutside = msgs.filter((m) => m.t === 'tick' && m.d).some((m) => {
    for (let k = 0; k < m.d.length; k += 2) if (outside.includes(m.d[k])) return true;
    return false;
  });
  ok('코스 밖 칸 칠하기 거부', outside.length > 0 && !paintedOutside, 'tested ' + outside.length + ' cells');

  // 채팅(all)
  send({ t: 'chat', m: '테스트 채팅 전체', ch: 'all' });
  const chat = await waitFor((m) => m.t === 'chat' && m.m === '테스트 채팅 전체', 2000);
  ok('채팅 all 브로드캐스트', !!chat);

  // 도배 방지
  send({ t: 'chat', m: '두번째', ch: 'all' });
  const toast = await waitFor((m) => m.t === 'toast', 1500);
  ok('도배 방지 토스트', !!toast, toast && toast.msg);

  // 100% 채우기: z를 훑으며 주변 칸을 칠한다
  let sent = 0;
  for (let z = Z_TOP - 2; z <= Z_BOT + 1; z += 2) {
    for (let l = 0; l < 4; l++) {
      const x = laneCX(l, z);
      send({ t: 'st', p: [x, 0, z, 0, 0, 20, 0, 0] });
      const idx = [];
      for (let i = 0; i < CELLS; i++) {
        if (!RIDE[i]) continue;
        const cx = GX0 + (i % NX) * CELL + 1, cz = GZ0 + Math.floor(i / NX) * CELL + 1;
        if ((cx - x) ** 2 + (cz - z) ** 2 <= 12 * 12) idx.push(i);
      }
      for (let k = 0; k < idx.length; k += 150) { send({ t: 'paint', c: idx.slice(k, k + 150) }); sent++; }
    }
    if (sent % 60 === 0) await new Promise((r) => setTimeout(r, 10));
  }
  await new Promise((r) => setTimeout(r, 500));
  await new Promise((r) => setTimeout(r, 500));
  ok('100% 축포(complete) 수신', !!completeMsg, completeMsg && ('bonus=' + completeMsg.bonus + ' top1=' + (completeMsg.top[0] && completeMsg.top[0].cells)));
  ok('축포 보너스 = 50', completeMsg && completeMsg.bonus === 50);
  const reset = await waitFor((m) => m.t === 'round' && m.reason === 'reset', 9000);
  ok('축포 후 새 라운드 리셋', !!reset);

  // 슬로프(코스) 4개 정보가 서버 WORLD와 일치하는지 칸 수
  ok('탈 수 있는 칸 수 4078', RIDE_TOTAL === 4078, String(RIDE_TOTAL));

  const fails = results.filter((r) => !r.pass);
  console.log('\n' + (results.length - fails.length) + '/' + results.length + ' passed');
  ws.close();
  process.exit(fails.length ? 1 : 0);
});
ws.on('error', (e) => { console.log('WS ERROR', e.message); process.exit(2); });
setTimeout(() => { console.log('TIMEOUT'); process.exit(3); }, 60000);
