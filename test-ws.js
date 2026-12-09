'use strict';
/* v2 로컬 검증: 2인 접속 · outfit.c/t 동기화 · 페인트 델타 · 라운드 테마 */
const WebSocket = require('ws');

const URL = process.env.WS || 'ws://127.0.0.1:3000/ws';
const log = (...a) => console.log(...a);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function client(name) {
  const ws = new WebSocket(URL);
  const c = { name, ws, msgs: [], byType: {} };
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    c.msgs.push(m);
    (c.byType[m.t] = c.byType[m.t] || []).push(m);
  });
  c.send = (o) => ws.readyState === 1 && ws.send(JSON.stringify(o));
  return c;
}

(async () => {
  const a = client('A'), b = client('B');
  await Promise.all([a, b].map((c) => new Promise((r) => c.ws.on('open', r))));

  a.send({ t: 'join', nick: '테스터A', outfit: { e: 'board', c: 2, d: 4, s: 6, g: 1, h: 0, f: 1, t: 1 } });
  await wait(400);
  b.send({ t: 'join', nick: '테스터B', outfit: { e: 'ski', c: 1, d: 1, s: 2, g: 0, h: 2, f: 3, t: 0 } });
  await wait(500);

  const wa = a.byType.welcome && a.byType.welcome[0];
  const wb = b.byType.welcome && b.byType.welcome[0];
  log('welcome A:', wa && { id: wa.id, mode: wa.mode, theme: wa.theme, gridLen: wa.grid.length, players: wa.players.length });
  log('welcome B theme:', wb && wb.theme);

  // 캐릭터/스페셜 필드가 서버에서 살아남는지 (B의 welcome 명단에 A가 들어 있음)
  const joinB = wb && wb.players ? wb.players.find((p) => p.nick === '테스터A') : null;
  log('B의 welcome 명단에서 본 A outfit:', joinB && joinB.outfit);

  // outfit 변경 브로드캐스트
  a.send({ t: 'outfit', o: { e: 'board', c: 3, d: 0, s: 1, g: 2, h: 1, f: 0, t: 0 } });
  await wait(350);
  const ob = b.byType.outfit && b.byType.outfit.slice(-1)[0];
  log('outfit 브로드캐스트(B 수신):', ob && ob.o);

  // 상태 + 페인트
  a.send({ t: 'st', p: [1, 0, 2, 0.5, 0.2, 9, 0, 0], cb: 7 });
  a.send({ t: 'paint', c: [0, 1, 2, 33, 34] });
  await wait(400);
  const ticks = b.byType.tick || [];
  const last = ticks[ticks.length - 1];
  const myPos = last && last.ps && last.ps.find((p) => p[0] === wa.id);
  log('tick 수:', ticks.length, '| A 위치:', myPos);
  const deltas = ticks.reduce((n, t) => n + (t.d ? t.d.length : 0), 0);
  log('수신한 델타 항목 수:', deltas);

  // 모드 변경 → 라운드(테마 유지)
  b.send({ t: 'mode', m: 'team' });
  await wait(600);
  const rb = b.byType.round && b.byType.round.slice(-1)[0];
  log('round:', rb && { mode: rb.mode, theme: rb.theme, teams: rb.teams, reason: rb.reason });

  // 허용 범위 밖 값이 잘리는지 (c:99, t:9 → 3, 1)
  b.send({ t: 'outfit', o: { c: 99, d: 99, s: 99, t: 9, e: 'ski' } });
  await wait(300);
  const oa = a.byType.outfit && a.byType.outfit.slice(-1)[0];
  log('outfit clamp(A 수신):', oa && oa.o);

  const ok = !!(wa && joinB && joinB.outfit.c === 2 && joinB.outfit.t === 1 && ob && ob.o.c === 3 && deltas >= 4 && rb && rb.theme === 0 && oa && oa.o.c === 3 && oa.o.t === 1 && oa.o.d === 4 && oa.o.s === 6);
  log(ok ? 'RESULT: PASS' : 'RESULT: FAIL');
  a.ws.close(); b.ws.close();
  setTimeout(() => process.exit(ok ? 0 : 1), 200);
})();
