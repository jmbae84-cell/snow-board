'use strict';
/*
 * Snow Board v3 - 실시간 멀티플레이 서버
 * Express(정적 파일 + /api/resorts) + ws(WebSocket) 단일 서버. Render 무료 플랜에서 그대로 실행됩니다.
 *
 * 세계관: 비가 와서 스키장에 못 간 한국 스키어들이 모여, 내리막을 타며 지나간 길을 하얀 눈으로 바꾸는 판타지 설원.
 * 서버는 "슬로프 위 눈 격자"의 기준(권위)을 갖고, 클라이언트는 자기 움직임과 칠한 칸만 보고합니다.
 */
const path = require('path');
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');

let compression = null;
try { compression = require('compression'); } catch (e) { /* 선택 의존성 */ }

const PORT = process.env.PORT || 3000;

/* =========================================================
   월드 정의 — public/index.html 의 WORLD · COURSES 와 반드시 동일해야 합니다
   ========================================================= */
const WORLD = { VER: 3, CELL: 2, GX0: -56, GZ0: -140, NX: 56, NZ: 120, Z_TOP: -136, Z_BOT: 100, Y_TOP: 72, HW: 8.5 };
const { CELL, GX0, GZ0, NX, NZ, Z_TOP, Z_BOT, HW } = WORLD;
const CELLS = NX * NZ;
// 코스 중심선: x + amp·sin(πt)·sin(πt·freq + ph)  (t = 정상 0 → 베이스 1)
const COURSES = [
  { id: 'silkroad', n: '무주 실크로드', x: -42, amp: 5.5, freq: 3.0, ph: 0.4, spd: 15 },
  { id: 'rainbow', n: '용평 레인보우', x: -14, amp: 2.2, freq: 1.6, ph: 1.1, spd: 18 },
  { id: 'challenge', n: '지산 챌린지', x: 14, amp: 1.6, freq: 1.2, ph: 2.0, spd: 22 },
  { id: 'athena', n: '하이원 아테나', x: 42, amp: 3.0, freq: 2.2, ph: 0.7, spd: 19 },
];
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
function laneT(z) { return clamp((z - Z_TOP) / (Z_BOT - Z_TOP), 0, 1); }
function laneCX(i, z) {
  const c = COURSES[i], t = laneT(z);
  return c.x + c.amp * Math.sin(Math.PI * t) * Math.sin(t * Math.PI * c.freq + c.ph);
}
const cellXZ = (i) => [GX0 + (i % NX) * CELL + 1, GZ0 + Math.floor(i / NX) * CELL + 1];
// 탈 수 있는 칸(슬로프 위)만 개장률에 포함
const RIDE = new Uint8Array(CELLS);
const CLANE = new Int8Array(CELLS).fill(-1);
let RIDE_TOTAL = 0;
for (let i = 0; i < CELLS; i++) {
  const [x, z] = cellXZ(i);
  if (z < Z_TOP - 3 || z > Z_BOT) continue;
  for (let l = 0; l < 4; l++) {
    if (Math.abs(x - laneCX(l, z)) <= HW) { RIDE[i] = 1; CLANE[i] = l; RIDE_TOTAL++; break; }
  }
}

const TICK_HZ = 15;
const TEAM_ROUND_MS = 180000;  // 팀전 라운드 3분
const CEREMONY_MS = 7000;      // 100% 개장 축포 후 새 비 온 땅까지
const OPEN_BONUS = 50;         // 100% 개장 순간 접속자 전원에게 주는 보너스 눈결정
const MAX_BOTS = 3;
const MAX_PLAYERS = 24;

/* =========================================================
   한국 스키장 개장·휴장 현황 (구조화 데이터 + 캐시)
   - 기본값은 아래 RESORTS_DEFAULT (기준일 표시).
   - 환경변수 RESORTS_URL 에 같은 형식의 JSON 주소를 넣으면 30분마다 받아와 교체합니다(실패 시 기존 값 유지).
   ========================================================= */
const RESORTS_DEFAULT = {
  asOf: '2026-12-09',
  note: '언론 보도·공식 공지 기준 요약입니다. 실시간 오픈 슬로프와 설질은 각 공식 사이트에서 꼭 확인하세요.',
  resorts: [
    { id: 'yongpyong', name: '모나용평', region: '강원 평창', status: 'open', opened: '2026-11-22',
      detail: '11월 22일 26/27 시즌 개장 (당초 계획보다 약 1주 앞당김)', snow: '인공설 위주 · 슬로프 순차 확대', url: 'https://www.yongpyong.co.kr', course: '레인보우' },
    { id: 'high1', name: '하이원리조트', region: '강원 정선', status: 'open', opened: '2026-11-24',
      detail: '11월 24일 개장 · 초급 제우스3-1부터 시작, 총 15면 순차 오픈 계획', snow: '시즌 초반 · 오픈 슬로프 공지 확인', url: 'https://www.high1.com', course: '아테나' },
    { id: 'jisan', name: '지산 포레스트 리조트', region: '경기 이천', status: 'pending', opened: '',
      detail: '26/27 시즌 개장일 공식 발표 확인 안 됨 (지난 시즌은 12월 12일 개장)', snow: '개장 전', url: 'https://www.jisanresort.co.kr', course: '챌린지' },
    { id: 'muju', name: '무주덕유산리조트', region: '전북 무주', status: 'open', opened: '2026-11-27',
      detail: '11월 27일 개장 · 이번 시즌 25면 운영 계획, 최상급 안단테 19년 만에 재개장', snow: '오픈 슬로프 순차 확대', url: 'https://www.mdysresort.com', course: '실크로드' },
  ],
};
let resortsCache = { data: RESORTS_DEFAULT, fetchedAt: Date.now(), source: 'built-in' };
function validResorts(d) {
  return d && typeof d === 'object' && Array.isArray(d.resorts) && d.resorts.length > 0 &&
    d.resorts.every(r => r && typeof r.name === 'string' && typeof r.status === 'string');
}
async function refreshResorts() {
  const url = process.env.RESORTS_URL;
  if (!url || typeof fetch !== 'function') return;
  const ac = new AbortController();
  const to = setTimeout(() => ac.abort(), 6000);
  try {
    const r = await fetch(url, { signal: ac.signal });
    const d = await r.json();
    if (validResorts(d)) resortsCache = { data: d, fetchedAt: Date.now(), source: 'remote' };
  } catch (e) { /* 실패하면 기존 캐시 유지 */ }
  clearTimeout(to);
}
refreshResorts();
setInterval(refreshResorts, 30 * 60 * 1000);

/* =========================================================
   HTTP
   ========================================================= */
const app = express();
if (compression) app.use(compression());
app.use('/vendor/three', express.static(path.join(__dirname, 'node_modules', 'three', 'build'), { maxAge: '7d', immutable: true }));
app.use(express.static(path.join(__dirname, 'public'), { maxAge: 0 }));
app.get('/health', (req, res) => res.send('ok'));
app.get('/api/resorts', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.json(Object.assign({}, resortsCache.data, { fetchedAt: new Date(resortsCache.fetchedAt).toISOString(), source: resortsCache.source }));
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', perMessageDeflate: false, maxPayload: 16 * 1024 });

/* =========================================================
   게임 상태
   ========================================================= */
const grid = new Uint8Array(CELLS); // 0=흙, 1=눈(협동) 또는 A팀 눈, 2=B팀 눈
let mode = 'coop';                  // 'coop' | 'team'
let phase = 'play';                 // 'play' | 'ceremony'
let roundEnd = 0;
let aiOn = true;
let lastModeChange = 0;
let ceremonyTimer = null;
let emptySince = Date.now();
let themeIdx = 0;                   // 라운드마다 도는 설원 분위기
let deltas = [];
let nextId = 1;
const players = new Map();
const chatLog = [];

const BOT_NAMES = ['AI 눈송이', 'AI 펭귄', 'AI 설표', 'AI 북극곰', 'AI 흰여우', 'AI 순록'];
const BOT_LINES = [
  '비 와도 여기선 눈이다! ❄', '레인보우 정상 뷰 최고', '오뎅 국물 한 컵 하고 갈게요', '츄러스 설탕 듬뿍 🥨',
  '챌린지 급경사 무섭다…', '아테나 롤러에서 붕 떴어요', '실크로드는 숲길이 예뻐요', '다 같이 100% 개장 가자!',
];

/* ---- 유틸 ---- */
const clampInt = (v, a, b) => { v = Math.round(Number(v)); if (!Number.isFinite(v)) v = a; return Math.max(a, Math.min(b, v)); };
const clampNum = (v, a, b) => { v = Number(v); if (!Number.isFinite(v)) v = 0; return Math.max(a, Math.min(b, v)); };
const r2 = (v) => Math.round(v * 100) / 100;

/* 옷 동기화: 키는 v2와 동일, 스페셜 아이템만큼 범위 확장 (구버전 값도 그대로 유효) */
function sanOutfit(o) {
  o = o && typeof o === 'object' ? o : {};
  return {
    e: o.e === 'ski' ? 'ski' : 'board',
    c: clampInt(o.c, 0, 3),   // 마스코트: 0 펭귄 · 1 북극곰 · 2 흰여우 · 3 고양이
    d: clampInt(o.d, 0, 5),   // 4 골드 크롬 · 5 오로라 홀로 데크
    s: clampInt(o.s, 0, 7),   // 6 사이버 네온 · 7 색동 한복 패딩
    g: clampInt(o.g, 0, 4),   // 4 오로라 홀로 고글
    h: clampInt(o.h, 0, 3),   // 3 개장 기념 왕관
    f: clampInt(o.f, 0, 4),   // 4 오로라 목도리
    t: clampInt(o.t, 0, 3),   // 1 무지개 · 2 벚꽃 · 3 별빛 눈 트랙
  };
}
function sanNick(n) {
  n = String(n || '').replace(/[<>&"'`\\\n\r\t]/g, '').trim().slice(0, 12);
  return n || ('라이더' + Math.floor(100 + Math.random() * 900));
}
function sanChat(s) {
  return String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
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
  const max = Math.min(list.length, 200);
  for (let i = 0; i < max; i++) {
    const idx = list[i];
    if (!Number.isInteger(idx) || idx < 0 || idx >= CELLS || !RIDE[idx]) continue;
    if (grid[idx] === val) continue;
    const [cx, cz] = cellXZ(idx);
    const dx = cx - p.x, dz = cz - p.z;
    if (dx * dx + dz * dz > 16 * 16) continue; // 보고 위치에서 너무 먼 칸은 무시
    grid[idx] = val;
    deltas.push(idx, val);
    n++;
  }
  p.cells += n;
  return n;
}
function brushCells(x, z, r) {
  const out = [];
  const c0 = Math.max(0, Math.floor((x - r - GX0) / CELL)), c1 = Math.min(NX - 1, Math.floor((x + r - GX0) / CELL));
  const r0 = Math.max(0, Math.floor((z - r - GZ0) / CELL)), r1 = Math.min(NZ - 1, Math.floor((z + r - GZ0) / CELL));
  for (let cz = r0; cz <= r1; cz++) for (let cx = c0; cx <= c1; cx++) {
    const i = cz * NX + cx; if (!RIDE[i]) continue;
    const px = GX0 + cx * CELL + 1, pz = GZ0 + cz * CELL + 1;
    if ((px - x) ** 2 + (pz - z) ** 2 <= r * r) out.push(i);
  }
  return out;
}

/* ---- 라운드 ---- */
function counts() {
  let dirt = 0, a = 0, b = 0;
  for (let i = 0; i < CELLS; i++) {
    if (!RIDE[i]) continue;
    const v = grid[i]; if (v === 0) dirt++; else if (v === 1) a++; else b++;
  }
  return { dirt, a, b };
}
function laneDirt() {
  const d = [0, 0, 0, 0];
  for (let i = 0; i < CELLS; i++) if (RIDE[i] && grid[i] === 0) d[CLANE[i]]++;
  return d;
}
function newRound(reason) {
  if (ceremonyTimer) { clearTimeout(ceremonyTimer); ceremonyTimer = null; }
  grid.fill(0);
  deltas = [];
  phase = 'play';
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
  broadcast({
    t: 'complete',
    mode,
    bonus: OPEN_BONUS,
    best: byCells[0] ? { nick: byCells[0].nick, n: byCells[0].cells, bot: !!byCells[0].bot } : null,
    combo: byCombo[0] ? { nick: byCombo[0].nick, n: byCombo[0].combo, bot: !!byCombo[0].bot } : null,
    top: byCells.slice(0, 5).map(p => ({ nick: p.nick, cells: p.cells, combo: p.combo, team: p.team, bot: !!p.bot })),
    a: c.a, b: c.b,
    winner: mode === 'team' ? (c.a === c.b ? -1 : (c.a > c.b ? 0 : 1)) : null,
  });
  ceremonyTimer = setTimeout(() => newRound('reset'), CEREMONY_MS);
}

/* ---- AI 라이더: 코스를 따라 내려오고, 베이스에 닿으면 리프트로 정상 복귀 ---- */
function randomOutfit() {
  return sanOutfit({ e: Math.random() < 0.5 ? 'board' : 'ski', c: Math.random() * 4, d: Math.random() * 4, s: Math.random() * 6, g: Math.random() * 4, h: Math.random() * 3, f: Math.random() * 4, t: 0 });
}
function pickLane() {
  // 흙이 가장 많이 남은 코스를 우선 (약간의 무작위)
  const d = laneDirt();
  let best = 0, bs = -1;
  for (let l = 0; l < 4; l++) { const s = d[l] * (0.7 + Math.random() * 0.6); if (s > bs) { bs = s; best = l; } }
  return best;
}
function botToTop(b) {
  b.lane = pickLane();
  b.z = Z_TOP - 3 - Math.random() * 3;
  b.x = laneCX(b.lane, b.z) + (Math.random() - 0.5) * 6;
  b.yaw = 0; b.spd = 4; b.off = (Math.random() - 0.5) * 8; b.retarget = 0;
  b.tp = true;
}
function addBot() {
  const used = new Set([...players.values()].map(p => p.nick));
  const nick = BOT_NAMES.find(n => !used.has(n)) || ('AI ' + nextId);
  const lane = Math.floor(Math.random() * 4);
  const z = Z_TOP + Math.random() * (Z_BOT - Z_TOP) * 0.8;
  const p = {
    id: nextId++, bot: true, ws: null, nick, outfit: randomOutfit(), team: mode === 'team' ? smallerTeam() : 0,
    lane, x: laneCX(lane, z), z, h: 0, yaw: 0, lean: 0, spd: 10, fl: 0, spin: 0, off: 0,
    cells: 0, combo: 0, curCombo: 0, lastPaint: 0, retarget: 0, tp: true, nextChat: Date.now() + 20000 + Math.random() * 40000,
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
function botStep(b, dt, now) {
  if (b.z > Z_BOT + 10) { botToTop(b); return; }
  const val = paintValue(b);
  const L = b.lane;
  b.retarget -= dt;
  if (b.retarget <= 0) {
    // 앞쪽 줄에서 흙이 많은 가로 위치를 골라 그쪽으로 카빙
    let best = b.off, bs = -1;
    for (let off = -HW + 1.5; off <= HW - 1.5; off += 1.5) {
      let s = 0;
      for (let k = 4; k <= 16; k += 3) {
        const z = b.z + k, x = laneCX(L, z) + off;
        const cx = Math.floor((x - GX0) / CELL), cz = Math.floor((z - GZ0) / CELL);
        if (cx < 0 || cz < 0 || cx >= NX || cz >= NZ) continue;
        const i = cz * NX + cx;
        if (RIDE[i] && grid[i] !== val) s++;
      }
      const score = s * 10 - Math.abs(off - b.off) * 0.6 + Math.random() * 3;
      if (score > bs) { bs = score; best = off; }
    }
    b.off = best;
    b.retarget = 0.7 + Math.random() * 0.8;
  }
  const look = 7;
  const aimX = (b.z > Z_BOT ? b.x : laneCX(L, b.z + look) + b.off);
  const want = Math.atan2(aimX - b.x, look);
  let diff = want - b.yaw;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  const ski = b.outfit.e === 'ski';
  const turnMax = (ski ? 2.6 : 2.1) * dt;
  b.yaw += Math.max(-turnMax, Math.min(turnMax, diff));
  const carving = Math.abs(diff) > 0.35;
  const target = (b.z > Z_BOT ? 6 : COURSES[L].spd * (ski ? 1.08 : 1)) * (carving ? 0.9 : 1);
  b.spd += (target - b.spd) * Math.min(1, dt * 1.2);
  b.lean += (Math.max(-0.7, Math.min(0.7, -diff * 1.8)) - b.lean) * Math.min(1, dt * 6);
  b.x += Math.sin(b.yaw) * b.spd * dt;
  b.z += Math.cos(b.yaw) * b.spd * dt;
  b.fl = carving ? 2 : 0;
  const r = (ski ? 1.3 : 1.75) * (carving ? 1.4 : 1);
  const n = applyPaint(b, brushCells(b.x, b.z, r));
  if (n > 0) { b.curCombo += n; b.lastPaint = now; if (b.curCombo > b.combo) b.combo = b.curCombo; }
  else if (now - b.lastPaint > 1500) b.curCombo = 0;
  // 가끔 한마디 (말풍선)
  if (now > b.nextChat) {
    b.nextChat = now + 45000 + Math.random() * 60000;
    pushChat({ t: 'chat', id: b.id, nick: b.nick, m: BOT_LINES[(Math.random() * BOT_LINES.length) | 0], ch: 'all', bot: true, ts: now });
  }
}
function pushChat(msg) {
  chatLog.push(msg);
  if (chatLog.length > 30) chatLog.shift();
  broadcast(msg);
}

/* =========================================================
   접속 처리
   ========================================================= */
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
        x: 0, z: Z_TOP, h: 0, yaw: 0, lean: 0, spd: 0, fl: 0, spin: 0, cells: 0, combo: 0, lastChat: 0, chatBurst: 0,
      };
      players.set(np.id, np);
      ws.player = np;
      ws.joined = true;
      send(ws, {
        t: 'welcome', id: np.id, mode, phase, ai: aiOn, theme: themeIdx, wv: WORLD.VER,
        rem: roundEnd ? Math.max(0, roundEnd - Date.now()) : 0,
        grid: Array.from(grid).join(''),
        players: [...players.values()].map(publicInfo),
        chat: chatLog.slice(-20),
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
        p.x = clampNum(a[0], -80, 80); p.h = clampNum(a[1], 0, 40); p.z = clampNum(a[2], -170, 175);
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
      case 'chat': {
        const now = Date.now();
        // 도배 방지: 1.2초 간격, 10초에 5개까지
        if (now - p.lastChat < 1200) { send(ws, { t: 'toast', msg: '💬 조금만 천천히 보내 주세요' }); return; }
        if (now - p.lastChat > 10000) p.chatBurst = 0;
        if (++p.chatBurst > 5) { send(ws, { t: 'toast', msg: '💬 잠시 후 다시 보내 주세요' }); return; }
        const text = sanChat(m.m);
        if (!text) return;
        p.lastChat = now;
        const ch = m.ch === 'base' ? 'base' : 'all';
        const msg = { t: 'chat', id: p.id, nick: p.nick, m: text, ch, ts: now };
        if (ch === 'all') pushChat(msg);
        else {
          // 베이스 채널: 베이스 광장에 있는 사람 + 보낸 사람에게만
          const s = JSON.stringify(msg);
          for (const c of wss.clients) if (c.readyState === 1 && c.joined && c.player && (c === ws || c.player.z > Z_BOT)) c.send(s);
        }
        break;
      }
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
        if (m.k === 'shock') broadcast({ t: 'fx', k: 'shock', id: p.id, x: r2(clampNum(m.x, -80, 80)), z: r2(clampNum(m.z, -170, 175)), big: !!m.big }, ws);
        break;
    }
  });

  ws.on('close', () => {
    const p = ws.player;
    if (p) {
      players.delete(p.id);
      broadcast({ t: 'leave', id: p.id });
      manageBots();
    }
  });
});

/* =========================================================
   게임 틱 (15Hz)
   ========================================================= */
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
  for (const p of players.values()) {
    let fl = p.fl;
    if (p.bot && p.tp) { fl |= 16; p.tp = false; }   // 16 = 순간이동(리프트) → 보간 없이 스냅
    ps.push([p.id, r2(p.x), r2(p.h), r2(p.z), Math.round(p.yaw * 1000) / 1000, r2(p.lean), r2(p.spd), fl, r2(p.spin)]);
  }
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
  console.log(`❄  Snow Board v3 서버 실행 중 → http://localhost:${PORT}  (슬로프 칸 ${RIDE_TOTAL}개)`);
});
