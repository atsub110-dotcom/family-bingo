import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, signInAnonymously, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getDatabase, ref, set, update, get, remove, onValue, off, serverTimestamp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";
import { firebaseConfig } from "./firebase-config.js";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);

const $ = (id) => document.getElementById(id);
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

let uid = null;
let roomCode = null;
let role = null; // 'host' | 'player' | 'display'
let roomRef = null;
let roomData = null;
let lastCurrent = undefined;
let qrMade = false;
let soundOn = localStorage.getItem("fb-sound") !== "off";
let audioCtx = null;
let prevMyBingo = false;
let prevMyReach = false;
let myStateSeen = false;

function ensureAuth() {
  return new Promise((resolve, reject) => {
    const unsub = onAuthStateChanged(auth, (user) => {
      if (user) { uid = user.uid; unsub(); resolve(user); }
    });
    signInAnonymously(auth).catch(reject);
  });
}

function msg(text, kind) {
  const el = $("homeMsg");
  el.textContent = text || "";
  el.className = "msg" + (kind ? " " + kind : "");
}

function genCode() {
  let s = "";
  for (let i = 0; i < 6; i++) s += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  return s;
}

function genCard() {
  const card = new Array(25).fill(0);
  for (let col = 0; col < 5; col++) {
    const pool = [];
    for (let n = col * 15 + 1; n <= col * 15 + 15; n++) pool.push(n);
    for (let row = 0; row < 5; row++) {
      const idx = Math.floor(Math.random() * pool.length);
      card[row * 5 + col] = pool.splice(idx, 1)[0];
    }
  }
  card[12] = 0; // center FREE
  return card;
}

function asArray(v, len) {
  if (!v) return [];
  if (Array.isArray(v)) return v.slice(0, len);
  const out = [];
  for (let i = 0; i < len; i++) if (v[i] !== undefined && v[i] !== null) out.push(v[i]);
  return out;
}

function drawnSet(data) {
  const s = new Set();
  if (data && data.drawn) Object.keys(data.drawn).forEach((k) => { if (data.drawn[k]) s.add(parseInt(k, 10)); });
  return s;
}

const LINES = [];
for (let r = 0; r < 5; r++) LINES.push([0, 1, 2, 3, 4].map((c) => r * 5 + c));
for (let c = 0; c < 5; c++) LINES.push([0, 1, 2, 3, 4].map((r) => r * 5 + c));
LINES.push([0, 6, 12, 18, 24]);
LINES.push([4, 8, 12, 16, 20]);

function cardState(card, drawn) {
  const marked = card.map((n) => n === 0 || drawn.has(n));
  const bingoLines = [];
  let reach = false;
  for (const line of LINES) {
    const cnt = line.filter((i) => marked[i]).length;
    if (cnt === 5) bingoLines.push(line);
    else if (cnt === 4) reach = true;
  }
  return { marked, bingoLines, reach, bingo: bingoLines.length > 0 };
}

/* ---------- sound ---------- */

function ensureAudio() {
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) audioCtx = new AC();
  }
  if (audioCtx && audioCtx.state === "suspended") audioCtx.resume();
  return audioCtx;
}

function tone(freq, start, dur, type, vol) {
  const ctx = ensureAudio(); if (!ctx) return;
  const t = ctx.currentTime + start;
  const o = ctx.createOscillator(); const g = ctx.createGain();
  o.type = type || "sine"; o.frequency.value = freq;
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(vol || 0.15, t + 0.02);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g); g.connect(ctx.destination);
  o.start(t); o.stop(t + dur + 0.05);
}

function playDrawSound() {
  if (!soundOn) return;
  tone(660, 0, 0.12, "triangle", 0.18);
  tone(880, 0.09, 0.16, "triangle", 0.18);
}

function playReachSound() {
  if (!soundOn) return;
  tone(1046, 0, 0.14, "sine", 0.16);
  tone(1318, 0.12, 0.22, "sine", 0.16);
}

function playBingoSound() {
  if (!soundOn) return;
  [523, 659, 784, 1046, 784, 1046].forEach((f, i) => tone(f, i * 0.13, 0.24, "triangle", 0.2));
}

function speak(text) {
  if (!soundOn || !("speechSynthesis" in window)) return;
  try {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "ja-JP"; u.rate = 1.0; u.pitch = 1.05;
    const v = speechSynthesis.getVoices().find((x) => x.lang && x.lang.indexOf("ja") === 0);
    if (v) u.voice = v;
    speechSynthesis.speak(u);
  } catch (e) { /* no-op */ }
}

function unlockAudio() {
  ensureAudio();
  if ("speechSynthesis" in window) {
    try { const u = new SpeechSynthesisUtterance(""); u.volume = 0; speechSynthesis.speak(u); } catch (e) { /* no-op */ }
  }
}
document.addEventListener("pointerdown", unlockAudio, { once: true });

/* ---------- room entry ---------- */

async function createRoom() {
  const name = $("hostName").value.trim();
  if (!name) { msg("司会者の名前を入れてね", "err"); return; }
  msg("大会を作っています…");
  await ensureAuth();
  let code = genCode();
  for (let tries = 0; tries < 5; tries++) {
    const snap = await get(ref(db, "rooms/" + code));
    if (!snap.exists()) break;
    code = genCode();
  }
  const rRef = ref(db, "rooms/" + code);
  await set(rRef, { hostUid: uid, createdAt: serverTimestamp() });
  await set(ref(db, "rooms/" + code + "/players/" + uid), {
    name, card: genCard(), joinedAt: serverTimestamp(),
  });
  enterRoom(code, "host");
}

async function joinRoom() {
  const code = $("joinCode").value.trim().toUpperCase();
  const name = $("joinName").value.trim();
  if (code.length !== 6) { msg("大会コードは6文字だよ", "err"); return; }
  if (!name) { msg("あなたの名前を入れてね", "err"); return; }
  msg("参加しています…");
  await ensureAuth();
  const snap = await get(ref(db, "rooms/" + code));
  if (!snap.exists()) { msg("そのコードの大会が見つからないよ。コードを確認してね", "err"); return; }
  const existing = await get(ref(db, "rooms/" + code + "/players/" + uid));
  if (!existing.exists()) {
    await set(ref(db, "rooms/" + code + "/players/" + uid), {
      name, card: genCard(), joinedAt: serverTimestamp(),
    });
  }
  enterRoom(code, snap.val().hostUid === uid ? "host" : "player");
}

async function enterDisplay() {
  const code = $("dispCode").value.trim().toUpperCase();
  if (code.length !== 6) { msg("大会コードは6文字だよ", "err"); return; }
  msg("表示を準備しています…");
  await ensureAuth();
  const snap = await get(ref(db, "rooms/" + code));
  if (!snap.exists()) { msg("そのコードの大会が見つからないよ", "err"); return; }
  enterRoom(code, "display");
}

function enterRoom(code, r) {
  roomCode = code; role = r;
  roomRef = ref(db, "rooms/" + code);
  localStorage.setItem("fb-session", JSON.stringify({ code, role: r }));
  $("screen-home").classList.add("hidden");
  $("screen-game").classList.remove("hidden");
  document.body.classList.toggle("display", r === "display");
  $("boardPanel").classList.toggle("hidden", r !== "display");
  $("myCardPanel").classList.toggle("hidden", r === "display");
  $("hostControls").classList.toggle("hidden", r !== "host");
  $("rolePill").textContent = r === "host" ? "司会者" : r === "display" ? "TV表示" : "参加者";
  $("roomCodeLabel").textContent = code;
  lastCurrent = undefined;
  prevMyBingo = false; prevMyReach = false; myStateSeen = false;
  $("btnSound").textContent = soundOn ? "🔊 音ON" : "🔇 音OFF";
  qrMade = false;
  $("qrBox").classList.add("hidden");
  onValue(roomRef, (snap) => {
    if (!snap.exists()) {
      leaveRoom();
      msg("大会が終了しました", "ok");
      return;
    }
    roomData = snap.val();
    render();
  });
  window.scrollTo(0, 0);
}

function leaveRoom() {
  if (roomRef) off(roomRef);
  roomRef = null; roomData = null; roomCode = null; role = null;
  localStorage.removeItem("fb-session");
  document.body.classList.remove("display");
  $("screen-game").classList.add("hidden");
  $("screen-home").classList.remove("hidden");
}

/* ---------- rendering ---------- */

function render() {
  const data = roomData;
  if (!data) return;
  const drawn = drawnSet(data);
  const draws = asArray(data.draws, 75).map((n) => parseInt(n, 10));
  const players = data.players || {};
  const hostUid = data.hostUid;

  // current ball
  const ball = $("currentBall");
  const cur = data.current != null ? parseInt(data.current, 10) : null;
  if (cur == null) { ball.textContent = "まだ"; ball.classList.add("none"); }
  else {
    ball.textContent = cur; ball.classList.remove("none");
    if (lastCurrent !== cur) {
      ball.classList.remove("pop"); void ball.offsetWidth; ball.classList.add("pop");
      if (lastCurrent !== undefined) { playDrawSound(); speak(cur + "番"); }
    }
  }
  lastCurrent = cur;
  $("drawCount").textContent = draws.length + " / 75 個 出ました";
  $("btnDraw").disabled = draws.length >= 75;

  // history
  const hc = $("historyChips");
  if (draws.length === 0) hc.innerHTML = '<span class="empty-note">まだ出ていません</span>';
  else hc.innerHTML = draws.map((n, i) =>
    '<span class="chip' + (i === draws.length - 1 ? " latest" : "") + '">' + n + "</span>").join("");

  // players
  const ids = Object.keys(players);
  $("playerCount").textContent = ids.length ? "（" + ids.length + "人）" : "";
  const pl = $("playerList");
  if (ids.length === 0) pl.innerHTML = '<span class="empty-note">まだいません</span>';
  else {
    pl.innerHTML = ids.map((id) => {
      const p = players[id];
      const card = asArray(p.card, 25).map((n) => parseInt(n, 10));
      const st = card.length === 25 ? cardState(card, drawn) : { bingo: false };
      return '<span class="player' + (st.bingo ? " bingoed" : "") + '">' +
        (id === hostUid ? '<span class="crown">👑</span> ' : "") +
        escapeHtml(p.name || "ななし") + (st.bingo ? " 🎉ビンゴ！" : "") + "</span>";
    }).join("");
  }

  // my card
  if (role !== "display" && players[uid]) {
    const me = players[uid];
    const card = asArray(me.card, 25).map((n) => parseInt(n, 10));
    if (card.length === 25) {
      const st = cardState(card, drawn);
      const lineCells = new Set();
      st.bingoLines.forEach((line) => line.forEach((i) => lineCells.add(i)));
      $("myGrid").innerHTML = card.map((n, i) => {
        if (i === 12) return '<div class="cell free' + (lineCells.has(i) ? " line" : "") + '">☠<br>FREE</div>';
        const cls = "cell" + (st.marked[i] ? " hit" : "") + (lineCells.has(i) ? " line" : "");
        return '<div class="' + cls + '">' + n + "</div>";
      }).join("");
      const status = $("myStatus");
      if (st.bingo) { status.textContent = "🎉 ビンゴ！！ 🎉"; status.className = "status-banner bingo"; }
      else if (st.reach) { status.textContent = "✨ リーチ！ ✨"; status.className = "status-banner reach"; }
      else { status.textContent = ""; status.className = "status-banner"; }
      if (!myStateSeen) {
        prevMyBingo = st.bingo; prevMyReach = st.reach; myStateSeen = true;
      } else {
        if (st.bingo && !prevMyBingo) { playBingoSound(); speak("ビンゴ！"); }
        else if (st.reach && !prevMyReach && !st.bingo) { playReachSound(); }
        prevMyBingo = st.bingo; prevMyReach = st.reach;
      }
      $("myNameLabel").innerHTML = "名前：<b>" + escapeHtml(me.name || "") + "</b>";
      $("btnNewCard").classList.toggle("hidden", draws.length > 0);
    }
  }

  // display board
  if (role === "display") {
    const rows = ["B", "I", "N", "G", "O"].map((letter, c) => {
      let cells = "";
      for (let n = c * 15 + 1; n <= c * 15 + 15; n++) {
        cells += '<div class="bcell' + (drawn.has(n) ? " on" : "") + '">' + n + "</div>";
      }
      return '<div class="brow-label">' + letter + ' の列</div><div class="board">' + cells + "</div>";
    }).join("");
    $("boardRows").innerHTML = rows;
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* ---------- host actions ---------- */

async function drawNumber() {
  if (role !== "host" || !roomData) return;
  const drawn = drawnSet(roomData);
  if (drawn.size >= 75) return;
  const remaining = [];
  for (let n = 1; n <= 75; n++) if (!drawn.has(n)) remaining.push(n);
  const pick = remaining[Math.floor(Math.random() * remaining.length)];
  const draws = asArray(roomData.draws, 75);
  const patch = { current: pick };
  patch["drawn/" + pick] = true;
  patch["draws/" + draws.length] = pick;
  await update(roomRef, patch);
}

async function resetDraws() {
  if (role !== "host") return;
  if (!confirm("出た数字を全部リセットしますか？（カードはそのままです）")) return;
  await update(roomRef, { current: null, drawn: null, draws: null });
}

async function deleteRoom() {
  if (role !== "host") return;
  if (!confirm("大会を終了して、部屋を削除しますか？")) return;
  const r = roomRef;
  leaveRoom();
  await remove(r);
  msg("大会を終了しました", "ok");
}

async function newCard() {
  if (!roomData || asArray(roomData.draws, 75).length > 0) return;
  await set(ref(db, "rooms/" + roomCode + "/players/" + uid + "/card"), genCard());
}

/* ---------- QR ---------- */

function toggleQr() {
  const box = $("qrBox");
  const show = box.classList.contains("hidden");
  if (show && !qrMade) {
    const url = location.origin + location.pathname + "?room=" + roomCode;
    $("joinUrlLabel").textContent = url;
    new window.QRCode($("qrTarget"), { text: url, width: 180, height: 180 });
    qrMade = true;
  }
  box.classList.toggle("hidden", !show);
}

/* ---------- wiring ---------- */

$("btnCreate").addEventListener("click", () => createRoom().catch((e) => msg("エラー：" + e.message, "err")));
$("btnJoin").addEventListener("click", () => joinRoom().catch((e) => msg("エラー：" + e.message, "err")));
$("btnDisplay").addEventListener("click", () => enterDisplay().catch((e) => msg("エラー：" + e.message, "err")));
$("btnDraw").addEventListener("click", () => drawNumber().catch(() => {}));
$("btnReset").addEventListener("click", () => resetDraws().catch(() => {}));
$("btnDeleteRoom").addEventListener("click", () => deleteRoom().catch(() => {}));
$("btnLeave").addEventListener("click", leaveRoom);
$("btnSound").addEventListener("click", () => {
  soundOn = !soundOn;
  localStorage.setItem("fb-sound", soundOn ? "on" : "off");
  $("btnSound").textContent = soundOn ? "🔊 音ON" : "🔇 音OFF";
  if (soundOn) { unlockAudio(); playDrawSound(); }
});
$("btnQrToggle").addEventListener("click", toggleQr);
$("btnNewCard").addEventListener("click", () => newCard().catch(() => {}));

/* ---------- startup ---------- */

(async function init() {
  const params = new URLSearchParams(location.search);
  const pre = (params.get("room") || "").toUpperCase();
  if (pre) { $("joinCode").value = pre; $("dispCode").value = pre; }
  try {
    await ensureAuth();
    const saved = JSON.parse(localStorage.getItem("fb-session") || "null");
    if (saved && saved.code) {
      const snap = await get(ref(db, "rooms/" + saved.code));
      if (snap.exists()) {
        const data = snap.val();
        if (saved.role === "display") enterRoom(saved.code, "display");
        else if (data.players && data.players[uid]) {
          enterRoom(saved.code, data.hostUid === uid ? "host" : "player");
        } else if (!pre) {
          $("joinCode").value = saved.code;
        }
      }
    }
  } catch (e) { /* stay on home screen */ }
})();
