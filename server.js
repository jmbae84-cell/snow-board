'use strict';
/*
 * Snow Board - 실시간 멀티플레이 서버
 * Express(정적 파일) + ws(WebSocket) 단일 서버. Render 무료 플랜에서 그대로 실행됩니다.
 * 서버가 32x32 격자(눈/흙 상태)의 기준(권위)을 갖고, 클라이언트는 자기 움직임만 보고합니다.
 */
const path = require('path');
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');

let compression = null;
try { compression = require('compression'); } catch (e) { /* 선택 의존성 */ }

const PORT = process.env.PORT || 3000;

// ---- 월드 상수 (클라이언트와 동일) ----
const N = 32;               // 격자 한 변 칸 수
const CELLS = N * N;
const CELL = 2;             // 한 칸 = 2 월드 단위
const HALF = (N * CELL) / 2; // 월드 범위 -32 ~ 32
const TICK_HZ = 15;
const TEAM_ROUND_MS = 150000;  // 팀전 라운드 2분 30초
const CEREMONY_MS = 6500;      // 세리머니 후 리셋까지
const MAX_BOTS = 3;
const MAX_PLAYERS = 24;

// ---- HTTP ----
const app = express();
if (compression) app.use(compression());
app.use('/vendor/three', express.static(path.join(__dirname, 'node_modules', 'three', 'build'), { maxAge: '7d', immutable: true }));
app.use(express.static(path.join(__dirname, 'public'), { maxAge: 0 }));
app.get('/health', (req, res) => res.send('ok'));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', perMessageDeflate: false, maxPayload: 16 * 1024 });

// ---- 게임 상태 ----
const grid = new Uint8Array(CELLS); // 0=흙, 1=눈(협동) 또는 A팀 눈, 2=B팀 눈
let mode = 'coop';                  // 'coop' | 'team'
let phase = 'play';                 // 'play' | 'ceremony'
let roundEnd = 0;
let aiOn = true;
let lastModeChange = 0;
let ceremonyTimer = null;
let emptySince = Date.now();
let themeIdx = 0;                   // 라운드마다 도는 슬로프 분위기
let deltas = [];
let nextId = 1;
const players = new Map();

const BOT_NAMES = ['AI 눈송이', 'AI 펭귄', 'AI 설표', 'AI 북극곰', 'AI 흰여우', 'AI 순록'];

// ---- 유틸 ----
const clampInt = (v, a, b) => { v = Math.round(Number(v)); if (!Number.isFinite(v)) v = a; return Math.max(a, Math.min(b, v)); };
const clampNum = (v, a, b) => { v = Number(v); if (!Number.isFinite(v)) v = 0; return Math.max(a, Math.min(b, v)); };
const r2 = (v) => Math.round(v * 100) / 100;
const cellCenter = (idx) => [(idx % N) * CELL - HALF + CELL / 2, Math.floor(idx / N) * CELL - HALF + CELL / 2];

function sanOutfit(o) {
  o = o && typeof o === 'object' ? o : {};
  return {
    e: o.e === 'ski' ? 'ski' : 'board',
    c: clampInt(o.c, 0, 3),   // 마스코트: 0 펭귄 · 1 북극곰 · 2 흰여우 · 3 고양이
    d: clampInt(o.d, 0, 4),   // 4 = 골드 크롬 데크(스페셜)
    s: clampInt(o.s, 0, 6),   // 6 = 사이버 네온 슈트(스페셜)
    g: clampInt(o.g, 0, 3),
    h: clampInt(o.h, 0, 2),
    f: clampInt(o.f, 0, 3),
    t: clampInt(o.t, 0, 1),   // 1 = 무지개 눈 트랙(스페셜)
  };
}
function sanNick(n) {
  n = String(n || '').replace(/[<>&"'`\\\n\r\t]/g, '').trim().slice(0, 12);
  return n || ('라이더' + Math.floor(100 + Math.random() * 900));
}
function publicInfo(p) {
  return { id: p.id, nick: p.nick, outfit: p.outfit, team: p.team, bot: !!p.bot };
}
function humans() { let n = 0; for (const p of players.values()) if (!p.bot) n++; return n; }
function send(ws, obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function broadcast(obj, except) {
  const s = JSON.stringify(obj);
  for (const c of wss.clients) if (c.readyState === 1 && c !== except && c.joined) c.send(s);
}
function smallerTeam() {
  let a = 0, b = 0;
  for (const p of players.values()) { if (p.team === 0) a++; else b++; }
  return a <= b ? 0 : 1;
}
function rebalanceTeams() {
  const list = [...players.values()].sort((x, y) => (x.bot - y.bot) || (x.id - y.id));
  list.forEach((p, i) => { p.team = mode === 'team' ? i % 2 : 0; });
}
function paintValue(p) { return mode === 'team' ? p.team + 1 : 1; }

function applyPaint(p, list) {
  if (phase !== 'play' || !Array.isArray(list)) return 0;
  const val = paintValue(p);
  let n = 0;
  const max = Math.min(list.length, 160);
  for (let i = 0; i < max; i++) {
    const idx = list[i];
    if (!Number.isInteger(idx) || idx < 0 || idx >= CELLS) continue;
    if (grid[idx] === val) continue;
    const [cx, cz] = cellCenter(idx);
    const dx = cx - p.x, dz = cz - p.z;
    if (dx * dx + dz * dz > 15 * 15) continue; // 위치에서 너무 먼 칸은 무시
    grid[idx] = val;
    deltas.push(idx, val);
    n++;
  }
  p.cells += n;
  return n;
}

function brushCells(x, z, r) {
  const out = [];
  const c0 = Math.max(0, Math.floor((x - r + HALF) / CELL)), c1 = Math.min(N - 1, Math.floor((x + r + HALF) / CELL));
  const r0 = Math.max(0, Math.floor((z - r + HALF) / CELL)), r1 = Math.min(N - 1, Math.floor((z + r + HALF) / CELL));
  for (let cz = r0; cz <= r1; cz++) for (let cx = c0; cx <= c1; cx++) {
    const px = cx * CELL - HALF + 1, pz = cz * CELL - HALF + 1;
    if ((px - x) ** 2 + (pz - z) ** 2 <= r * r) out.push(cz * N + cx);
  }
  return out;
}

// ---- 라운드 ----
function counts() {
  let dirt = 0, a = 0, b = 0;
  for (let i = 0; i < CELLS; i++) { const v = grid[i]; if (v === 0) dirt++; else if (v === 1) a++; else b++; }
  return { dirt, a, b };
}

function newRound(reason) {
  if (ceremonyTimer) { clearTimeout(ceremonyTimer); ceremonyTimer = null; }
  grid.fill(0);
  deltas = [];
  phase = 'play';
  // 판이 새로 깔릴 때만 슬로프 분위기를 다음 테마로 넘긴다 (0 일반 · 1 야간 네온 · 2 황금 노을)
  if (reason === 'reset') themeIdx = (themeIdx + 1) % 3;
  roundEnd = mode === 'team' ? Date.now() + TEAM_ROUND_MS : 0;
  for (const p of players.values()) { p.cells = 0; p.combo = 0; p.curCombo = 0; }
  broadcast({ t: 'round', mode, rem: roundEnd ? roundEnd - Date.now() : 0, teams: [...players.values()].map(p => [p.id, p.team]), reason: reason || '', theme: themeIdx });
}

function startCeremony() {
  if (phase !== 'play') return;
  phase = 'ceremony';
  const list = [...players.values()];
  const byCells = [...list].sort((a, b) => b.cells - a.cells);
  const byCombo = [...list].sort((a, b) => b.combo - a.combo);
  const c = counts();
  const msg = {
    t: 'complete',
    mode,
    best: byCells[0] ? { nick: byCells[0].nick, n: byCells[0].cells, bot: !!byCells[0].bot } : null,
    combo: byCombo[0] ? { nick: byCombo[0].nick, n: byCombo[0].combo, bot: !!byCombo[0].bot } : null,
    top: byCells.slice(0, 5).map(p => ({ nick: p.nick, cells: p.cells, combo: p.combo, team: p.team, bot: !!p.bot })),
    a: c.a, b: c.b,
    winner: mode === 'team' ? (c.a === c.b ? -1 : (c.a > c.b ? 0 : 1)) : null,
  };
  broadcast(msg);
  ceremonyTimer = setTimeout(() => newRound('reset'), CEREMONY_MS);
}

// ---- AI 라이더 ----
function randomOutfit() {
  return sanOutfit({ e: Math.random() < 0.5 ? 'board' : 'ski', c: Math.random() * 4, d: Math.random() * 4, s: Math.random() * 6, g: Math.random() * 4, h: Math.random() * 3, f: Math.random() * 4 });
}
function addBot() {
  const used = new Set([...players.values()].map(p => p.nick));
  const nick = BOT_NAMES.find(n => !used.has(n)) || ('AI ' + nextId);
  const p = {
    id: nextId++, bot: true, ws: null, nick, outfit: randomOutfit(), team: mode === 'team' ? smallerTeam() : 0,
    x: (Math.random() - 0.5) * 30, z: (Math.random() - 0.5) * 30, h: 0, yaw: Math.random() * 6.28, lean: 0, spd: 0, fl: 0, spin: 0,
    cells: 0, combo: 0, curCombo: 0, lastPaint: 0, target: -1, retarget: 0,
  };
  players.set(p.id, p);
  broadcast({ t: 'join', p: publicInfo(p) });
}
function removeBot() {
  const bots = [...players.values()].filter(p => p.bot);
  const b = bots[bots.length - 1];
  if (!b) return;
  players.delete(b.id);
  broadcast({ t: 'leave', id: b.id });
}
function manageBots() {
  const h = humans();
  const want = aiOn && h > 0 ? Math.max(0, Math.min(MAX_BOTS, 4 - h)) : 0;
  let have = [...players.values()].filter(p => p.bot).length;
  while (have < want) { addBot(); have++; }
  while (have > want) { removeBot(); have--; }
}
function pickTarget(b) {
  const val = paintValue(b);
  let best = -1, bestCost = 1e9;
  const fx = Math.sin(b.yaw), fz = Math.cos(b.yaw);
  for (let k = 0; k < 70; k++) {
    const idx = (Math.random() * CELLS) | 0;
    if (grid[idx] === val) continue;
    const [cx, cz] = cellCenter(idx);
    const dx = cx - b.x, dz = cz - b.z;
    const d = Math.hypot(dx, dz) + 0.001;
    const ahead = (dx * fx + dz * fz) / d;
    const cost = d - ahead * 6 + Math.random() * 4;
    if (cost < bestCost) { bestCost = cost; best = idx; }
  }
  if (best < 0) for (let i = 0; i < CELLS; i++) if (grid[i] !== val) { best = i; break; }
  b.target = best;
  b.retarget = 4 + Math.random() * 3;
}
function botStep(b, dt, now) {
  const val = paintValue(b);
  b.retarget -= dt;
  if (b.target < 0 || grid[b.target] === val || b.retarget <= 0) pickTarget(b);
  let diff = 0;
  if (b.target >= 0) {
    const [tx, tz] = cellCenter(b.target);
    const want = Math.atan2(tx - b.x, tz - b.z);
    diff = want - b.yaw;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
  }
  const ski = b.outfit.e === 'ski';
  const turnMax = (ski ? 2.9 : 2.3) * dt;
  b.yaw += Math.max(-turnMax, Math.min(turnMax, diff));
  const carving = Math.abs(diff) > 0.7;
  const target = (ski ? 13 : 11.5) * (carving ? 0.85 : 1);
  b.spd += (target - b.spd) * Math.min(1, dt * 1.5);
  b.lean += (Math.max(-0.65, Math.min(0.65, -diff * 1.3)) - b.lean) * Math.min(1, dt * 6);
  b.x += Math.sin(b.yaw) * b.spd * dt;
  b.z += Math.cos(b.yaw) * b.spd * dt;
  const B = 30.5;
  if (Math.abs(b.x) > B) { b.x = Math.sign(b.x) * B; b.yaw = -b.yaw; }
  if (Math.abs(b.z) > B) { b.z = Math.sign(b.z) * B; b.yaw = Math.PI - b.yaw; }
  b.fl = carving ? 2 : 0;
  const r = (ski ? 1.3 : 1.7) * (carving ? 1.45 : 1);
  const n = applyPaint(b, brushCells(b.x, b.z, r));
  if (n > 0) { b.curCombo += n; b.lastPaint = now; if (b.curCombo > b.combo) b.combo = b.curCombo; }
  else if (now - b.lastPaint > 1500) b.curCombo = 0;
}

// ---- 접속 처리 ----
wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.joined = false;
  ws.player = null;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    const p = ws.player;

    if (m.t === 'join') {
      if (p) return;
      if (humans() >= MAX_PLAYERS) { send(ws, { t: 'full' }); return; }
      const np = {
        id: nextId++, bot: false, ws, nick: sanNick(m.nick), outfit: sanOutfit(m.outfit),
        team: mode === 'team' ? smallerTeam() : 0,
        x: 0, z: 0, h: 0, yaw: 0, lean: 0, spd: 0, fl: 0, spin: 0, cells: 0, combo: 0,
      };
      players.set(np.id, np);
      ws.player = np;
      ws.joined = true;
      send(ws, {
        t: 'welcome', id: np.id, mode, phase, ai: aiOn, theme: themeIdx,
        rem: roundEnd ? Math.max(0, roundEnd - Date.now()) : 0,
        grid: Array.from(grid).join(''),
        players: [...players.values()].map(publicInfo),
      });
      broadcast({ t: 'join', p: publicInfo(np) }, ws);
      manageBots();
      return;
    }
    if (!p) return;

    switch (m.t) {
      case 'st': {
        const a = m.p;
        if (!Array.isArray(a) || a.length < 8) return;
        p.x = clampNum(a[0], -40, 40); p.h = clampNum(a[1], 0, 30); p.z = clampNum(a[2], -40, 40);
        p.yaw = clampNum(a[3], -1e4, 1e4); p.lean = clampNum(a[4], -1.2, 1.2); p.spd = clampNum(a[5], 0, 60);
        p.fl = clampInt(a[6], 0, 31); p.spin = clampNum(a[7], -100, 100);
        if (Number.isFinite(m.cb)) p.combo = Math.max(p.combo, clampInt(m.cb, 0, 9999));
        break;
      }
      case 'paint':
        applyPaint(p, m.c);
        if (Number.isFinite(m.cb)) p.combo = Math.max(p.combo, clampInt(m.cb, 0, 9999));
        break;
      case 'outfit':
        p.outfit = sanOutfit(m.o);
        broadcast({ t: 'outfit', id: p.id, o: p.outfit });
        break;
      case 'mode': {
        const nm = m.m === 'team' ? 'team' : 'coop';
        if (nm === mode) return;
        if (Date.now() - lastModeChange < 4000) { send(ws, { t: 'toast', msg: '모드는 잠시 후 다시 바꿀 수 있어요' }); return; }
        lastModeChange = Date.now();
        mode = nm;
        rebalanceTeams();
        broadcast({ t: 'mode', mode, by: p.nick });
        newRound('mode');
        break;
      }
      case 'ai':
        aiOn = !!m.on;
        manageBots();
        broadcast({ t: 'ai', on: aiOn, by: p.nick });
        break;
      case 'fx':
        if (m.k === 'shock') broadcast({ t: 'fx', k: 'shock', id: p.id, x: r2(clampNum(m.x, -40, 40)), z: r2(clampNum(m.z, -40, 40)), big: !!m.big }, ws);
        break;
    }
  });

  ws.on('close', () => {
    const p = ws.player;
    if (p) {
      players.delete(p.id);
      broadcast({ t: 'leave', id: p.id });
      if (mode === 'team') { /* 팀 인원은 다음 입장자가 보충 */ }
      manageBots();
    }
  });
});

// ---- 게임 틱 (15Hz) ----
let lastTick = Date.now();
setInterval(() => {
  const now = Date.now();
  const dt = Math.min(0.2, (now - lastTick) / 1000);
  lastTick = now;
  const h = humans();

  if (h === 0) {
    // 아무도 없으면 1분 뒤 새 비 온 땅으로 초기화 (다음 입장자가 처음부터 즐기도록)
    if (now - emptySince > 60000 && grid.some(v => v !== 0)) { grid.fill(0); deltas = []; phase = 'play'; mode = 'coop'; roundEnd = 0; }
    return;
  }
  emptySince = now;

  if (phase === 'play') {
    for (const p of players.values()) if (p.bot) botStep(p, dt, now);
    if (mode === 'coop') { if (counts().dirt === 0) startCeremony(); }
    else if (roundEnd && now >= roundEnd) startCeremony();
  }

  const ps = [];
  for (const p of players.values()) ps.push([p.id, r2(p.x), r2(p.h), r2(p.z), Math.round(p.yaw * 1000) / 1000, r2(p.lean), r2(p.spd), p.fl, r2(p.spin)]);
  const msg = { t: 'tick', ps };
  if (deltas.length) { msg.d = deltas; deltas = []; }
  broadcast(msg);
}, 1000 / TICK_HZ);

// 연결 유지 (Render 프록시 유휴 끊김 방지 + 죽은 연결 정리)
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (e) { /* noop */ }
  }
}, 20000);

server.listen(PORT, () => {
  console.log(`❄  Snow Board 서버 실행 중 → http://localhost:${PORT}`);
});
