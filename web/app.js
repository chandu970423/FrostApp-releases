// FrostApp Web: the browser side. The phone keeps the chats; this page is a window onto them.
// Phone and browser meet at web/{sid} in FrostApp's Realtime Database. Everything they send each other is sealed
// with AES-256-GCM under a key from ECDH (P-256) + HKDF-SHA256 that only the two of them know (see WebCrypto.kt).
import { initializeApp } from 'https://www.gstatic.com/firebasejs/12.6.0/firebase-app.js';
import {
  getDatabase, ref, onValue, onChildAdded, push, remove, serverTimestamp, off,
} from 'https://www.gstatic.com/firebasejs/12.6.0/firebase-database.js';

const DB_URL = 'https://stealth-a7469-default-rtdb.asia-southeast1.firebasedatabase.app';
// Testing on this computer only (localhost): ?db= points it at the database emulator.
const local = ['localhost', '127.0.0.1'].includes(location.hostname);
const testDb = local ? new URLSearchParams(location.search).get('db') : null;
const db = getDatabase(initializeApp({ databaseURL: testDb || DB_URL }));

const $ = (id) => document.getElementById(id);
const te = new TextEncoder(), td = new TextDecoder();
const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const b64 = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const STORE = 'frostapp-web-1';

// ---------------- crypto ----------------
async function deriveKey(myPrivate, theirRaw, sid) {
  const theirs = await crypto.subtle.importKey('raw', theirRaw, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: theirs }, myPrivate, 256);
  const hk = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: te.encode(sid), info: te.encode('frostapp-web-1') },
    hk, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}
async function seal(key, aad, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(aad) }, key, te.encode(JSON.stringify(obj))));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
  return b64u(out);
}
async function open(key, aad, sealed) {
  try {
    const all = unb64u(sealed);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.subarray(0, 12), additionalData: te.encode(aad) }, key, all.subarray(12));
    return JSON.parse(td.decode(pt));
  } catch { return null; }
}

// ---------------- state ----------------
let session = null;        // { sid, key: CryptoKey }
let n = 0;                 // command counter (the phone refuses replays)
let me = { uid: '', name: '' };
let mask = { on: false, min: 10, reveal: 'UNTIL_TAPPED' };
let chats = [];
const pics = new Map();    // uid → data URL
let current = null;        // open chat id
const msgs = new Map();    // id → message (open chat)
let more = false, chatMasked = false;
const shownAt = new Map(); // message id → when it was first shown plain (masking timer)
const revealed = new Map(); // message id → when revealed with the eye
const files = new Map();   // message id → { parts: [], n, mime, name, url, waiting: [] }
let replyTo = null;
let lastHeard = Date.now(), gotState = false;
let listeners = [];
const unreadSeen = new Map();
let themeData = null;

// ---------------- link (QR) ----------------
async function startLink() {
  show('link');
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const sid = b64u(crypto.getRandomValues(new Uint8Array(18)));
  const text = `frostapp-web:1:${sid}:${b64u(pub)}`;
  drawQr(text);
  if (testDb) window.frostLinkText = text; // the emulator test's stand-in phone reads it
  $('linkstatus').textContent = '';
  const metaRef = ref(db, `web/${sid}/meta`);
  const expire = setTimeout(() => { off(metaRef); qrExpired(); }, 5 * 60_000);
  onValue(metaRef, async (snap) => {
    const meta = snap.val();
    if (!meta || !meta.pk) return;
    off(metaRef); clearTimeout(expire);
    $('linkstatus').textContent = 'Linking…';
    try {
      const key = await deriveKey(pair.privateKey, unb64u(meta.pk), sid);
      const raw = new Uint8Array(await crypto.subtle.exportKey('raw', key));
      localStorage.setItem(STORE, JSON.stringify({ sid, k: b64u(raw), n: 0 }));
      start({ sid, key });
    } catch (e) { $('linkstatus').textContent = 'Couldn’t link. Reload the page and try again.'; }
  }, () => { $('linkstatus').textContent = 'Can’t reach FrostApp. Check your internet connection.'; });
}

function drawQr(text) {
  const qr = qrcode(0, 'M');
  qr.addData(text); qr.make();
  const count = qr.getModuleCount(), cell = Math.max(3, Math.floor(264 / (count + 4)));
  const c = document.createElement('canvas');
  c.width = c.height = (count + 4) * cell;
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.fillStyle = '#111';
  for (let r = 0; r < count; r++) for (let col = 0; col < count; col++) if (qr.isDark(r, col)) g.fillRect((col + 2) * cell, (r + 2) * cell, cell, cell);
  const box = $('qrbox'); box.innerHTML = '';
  box.appendChild(c);
  const logo = document.createElement('div'); logo.className = 'logo';
  logo.innerHTML = '<svg viewBox="0 1 108 108"><use href="#shield"/></svg>';
  box.appendChild(logo);
}
function qrExpired() {
  const d = document.createElement('div'); d.className = 'qr-expired';
  d.innerHTML = '<div>The code expired</div><button>Get a new code</button>';
  d.querySelector('button').onclick = () => startLink();
  $('qrbox').appendChild(d);
}

// ---------------- connection ----------------
async function resume() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE) || 'null');
    if (!s?.sid || !s?.k) return startLink();
    const key = await crypto.subtle.importKey('raw', unb64u(s.k), 'AES-GCM', false, ['encrypt', 'decrypt']);
    n = s.n || 0;
    if (s.end && Date.now() >= s.end) { localStorage.removeItem(STORE); return startLink(); } // its time ran out
    start({ sid: s.sid, key });
    showEnd();
  } catch { startLink(); }
}

function start(s) {
  session = s;
  show('app');
  $('chats').innerHTML = '<div class="empty" style="background:none;padding:40px 20px">Loading chats from your phone…</div>';
  const base = `web/${s.sid}`;
  const metaRef = ref(db, `${base}/meta`), phoneRef = ref(db, `${base}/phone`), inRef = ref(db, `${base}/p2w`);
  let metaSeen = false;
  onValue(metaRef, (snap) => {
    if (snap.exists()) { metaSeen = true; return; }
    if (metaSeen || !gotState) loggedOut(); // the phone logged this browser out (or the session is gone)
  });
  onValue(phoneRef, () => { lastHeard = Date.now(); updateBanner(); });
  onChildAdded(inRef, async (snap) => {
    const v = snap.val();
    remove(snap.ref).catch(() => {});
    if (!v?.c) return;
    const msg = await open(s.key, `p2w|${s.sid}`, v.c);
    if (msg) { lastHeard = Date.now(); handle(msg); }
  });
  listeners = [metaRef, phoneRef, inRef];
  send({ k: 'hello', ua: navigator.userAgent, label: browserLabel() });
  setInterval(() => send({ k: 'ping' }), 25_000);
  setInterval(updateBanner, 5_000);
  setInterval(tickMasks, 1_000);
}

async function send(cmd) {
  if (!session) return;
  n = Math.max(n + 1, Date.now());
  const st = JSON.parse(localStorage.getItem(STORE) || '{}'); st.n = n; localStorage.setItem(STORE, JSON.stringify(st));
  const c = await seal(session.key, `w2p|${session.sid}`, { ...cmd, n });
  return push(ref(db, `web/${session.sid}/w2p`), { c, t: serverTimestamp() });
}

function loggedOut() {
  listeners.forEach((r) => off(r));
  localStorage.removeItem(STORE);
  location.reload();
}

function browserLabel() {
  const ua = navigator.userAgent;
  const b = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'Mac' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${b} (${os})` : b;
}

function updateBanner() {
  const away = Date.now() - lastHeard > 70_000 || (!gotState && Date.now() - lastHeard > 12_000);
  $('phonebanner').classList.toggle('hidden', !away);
}

// ---------------- messages from the phone ----------------
function handle(m) {
  switch (m.k) {
    case 'state': {
      gotState = true;
      me = m.me; mask = m.mask || mask; themeData = m.theme; applyTheme();
      setEnd(m.endsAt || 0);
      renderMe();
      if (current) send({ k: 'open', chat: current });
      break;
    }
    case 'pic': pics.set(m.uid, `data:image/jpeg;base64,${m.d}`); renderMe(); renderChats(); if (current) renderHeader(); break;
    case 'chats': chats = m.chats || []; renderChats(); notifyNew(); if (current) renderHeader(); break;
    case 'msgs': if (m.chat !== current) break;
      msgs.clear(); chatMasked = !!m.masked; more = !!m.more;
      (m.list || []).forEach((x) => msgs.set(x.id, x));
      renderMsgs(true); markRead(); break;
    case 'upd': if (m.chat !== current) break;
      (m.list || []).forEach((x) => msgs.set(x.id, x));
      (m.gone || []).forEach((id) => msgs.delete(id));
      renderMsgs(false); if ((m.list || []).some((x) => !x.mine)) markRead(); break;
    case 'older': if (m.chat !== current) break;
      more = !!m.more;
      (m.list || []).forEach((x) => msgs.set(x.id, x));
      renderMsgs(false, true); break;
    case 'file': gotFilePart(m); break;
    case 'fileErr': { const f = files.get(m.id); files.delete(m.id); toast(m.msg || 'Couldn’t get it from the phone'); f?.waiting.forEach((w) => w(null)); break; }
    case 'upOk': uploadDone(m.u, null); break;
    case 'upErr': uploadDone(m.u, m.msg || 'Couldn’t send'); break;
    case 'err': toast(m.msg); break;
    case 'bye': loggedOut(); break;
  }
}

// ---------------- the end time picked on the phone: this computer logs itself out then ----------------
function setEnd(at) {
  const st = JSON.parse(localStorage.getItem(STORE) || '{}');
  if (at) st.end = at; else delete st.end;
  localStorage.setItem(STORE, JSON.stringify(st));
  showEnd();
}
function showEnd() {
  const end = JSON.parse(localStorage.getItem(STORE) || '{}').end;
  const el = $('endinfo');
  el.classList.toggle('hidden', !end);
  if (end) el.textContent = `Logs out by itself ${new Date(end).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}`;
}
setInterval(() => {
  const end = JSON.parse(localStorage.getItem(STORE) || '{}').end;
  if (session && end && Date.now() >= end) { send({ k: 'logout' }).catch(() => {}); setTimeout(loggedOut, 600); }
}, 10_000);

// ---------------- theme ----------------
const media = window.matchMedia('(prefers-color-scheme: dark)');
media.addEventListener('change', applyTheme);
function applyTheme() {
  if (!themeData) return;
  const dark = themeData.mode === 'DARK' || (themeData.mode === 'SYSTEM' && media.matches);
  const c = dark ? themeData.dark : themeData.light;
  if (!c) return;
  const hex = (h) => (h || '').slice(0, 7);
  const set = (k, v) => v && document.documentElement.style.setProperty(k, v);
  const lum = (h) => { const x = parseInt(h.slice(1, 7), 16); const r = x >> 16 & 255, g = x >> 8 & 255, b = x & 255; return (0.299 * r + 0.587 * g + 0.114 * b) / 255; };
  const on = (h) => (lum(h) > 0.6 ? '#111B21' : '#FFFFFF');
  const text = hex(c.TEXT), bg = hex(c.BACKGROUND);
  set('--primary', hex(c.PRIMARY)); set('--topbar', hex(c.TOP_BAR)); set('--bg', bg); set('--chatbg', hex(c.CHAT_BACKGROUND));
  set('--out', hex(c.BUBBLE_OUT)); set('--in', hex(c.BUBBLE_IN)); set('--text', text); set('--tick', hex(c.READ_TICK));
  set('--on-out', on(hex(c.BUBBLE_OUT))); set('--on-in', on(hex(c.BUBBLE_IN))); set('--on-primary', on(hex(c.PRIMARY)));
  set('--muted', `color-mix(in srgb, ${text} 60%, transparent)`);
  set('--line', `color-mix(in srgb, ${text} 10%, transparent)`);
  set('--hover', `color-mix(in srgb, ${text} 6%, transparent)`);
  set('--panel', `color-mix(in srgb, ${bg} 92%, ${text})`);
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
}

// ---------------- chat list ----------------
function avatar(uid) {
  const p = pics.get(uid);
  return p ? `<img src="${p}" alt="">` : '<svg><use href="#i-person"/></svg>';
}
function renderMe() { $('meav').innerHTML = avatar(me.uid); }

function timeLabel(at) {
  if (!at) return '';
  const d = new Date(at), now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  if (now - d < 6 * 864e5) return d.toLocaleDateString([], { weekday: 'long' });
  return d.toLocaleDateString();
}
function ticksSvg(t) {
  if (t === 'p') return '<svg class="ticks" viewBox="0 0 24 24" style="fill:currentColor;width:13px;height:13px"><use href="#i-timer"/></svg>';
  if (t === 'f') return '<span style="color:#e53935;font-weight:700">!</span>';
  if (t === 's') return '<svg class="ticks"><use href="#ticks1"/></svg>';
  return `<svg class="ticks" style="${t === 'r' ? 'color:var(--tick)' : ''}"><use href="#ticks2"/></svg>`;
}

function renderChats() {
  const q = $('search').value.trim().toLowerCase();
  const list = chats.filter((c) => !q || c.name.toLowerCase().includes(q));
  const el = $('chats');
  if (!gotState && !chats.length) return;
  if (!list.length) { el.innerHTML = `<div class="empty" style="background:none;padding:40px 20px">${q ? 'No chats found' : 'No chats yet'}</div>`; return; }
  el.innerHTML = list.map((c) => {
    const l = c.last;
    const prev = l ? (l.deleted ? '<i>This message was deleted</i>' : esc(l.text)) : '';
    const cipher = l && !l.deleted && mask.on;
    return `<div class="chat ${c.id === current ? 'active' : ''}" data-id="${esc(c.id)}">
      <div class="avatar">${avatar(c.uid)}</div>
      <div class="mid">
        <div class="row1"><div class="name">${esc(c.name)}${c.self ? '' : ''}</div><div class="time" style="${c.unread ? 'color:var(--primary)' : ''}">${timeLabel(c.at)}</div></div>
        <div class="row2">${l?.mine && l.tick ? ticksSvg(l.tick) : ''}<div class="prev ${cipher ? 'cipher' : ''}">${prev}</div>
          ${c.temp ? `<span class="tag">${c.ended ? 'Ended' : 'Temporary'}</span>` : ''}${c.unread ? `<span class="badge">${c.unread}</span>` : ''}</div>
      </div></div>`;
  }).join('');
  el.querySelectorAll('.chat').forEach((d) => { d.onclick = () => openChat(d.dataset.id); });
}
$('search').addEventListener('input', renderChats);

// ---------------- an open chat ----------------
function openChat(id) {
  if (current === id) return;
  current = id; msgs.clear(); shownAt.clear(); revealed.clear(); replyTo = null; renderReply();
  $('empty').classList.add('hidden'); $('chatview').classList.remove('hidden');
  $('app').classList.add('open');
  $('msgs').innerHTML = '';
  renderHeader(); renderChats();
  send({ k: 'open', chat: id });
  $('input').focus();
}
function closeChat() {
  if (current) send({ k: 'close' });
  current = null; msgs.clear(); shownAt.clear(); revealed.clear();
  $('chatview').classList.add('hidden'); $('empty').classList.remove('hidden');
  $('app').classList.remove('open');
  renderChats();
}
$('backbtn').onclick = closeChat;
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { if (document.querySelector('.viewer')) closeViewer(); else if (replyTo) { replyTo = null; renderReply(); } else closeChat(); } });

function renderHeader() {
  const c = chats.find((x) => x.id === current);
  if (!c) return;
  $('chatav').innerHTML = avatar(c.uid);
  $('chatname').textContent = c.name;
  $('chatsub').textContent = c.temp ? (c.ended ? 'Temporary chat · ended' : 'Temporary chat') : c.self ? 'Message yourself' : '';
  const ended = c.temp && c.ended;
  $('composer').classList.toggle('hidden', ended);
}

function markRead() {
  if (current && document.visibilityState === 'visible' && document.hasFocus()) send({ k: 'read', chat: current });
}
window.addEventListener('focus', () => { const c = chats.find((x) => x.id === current); if (c?.unread) markRead(); });

// masking: plain for min + 5 s per 50 characters (30 s at most), then the cipher text; the eye toggles it
const plainMs = (t) => Math.min(30, (mask.min || 0) + 5 * Math.floor((t || '').length / 50)) * 1000;
function isPlain(m) {
  if (!chatMasked || m.deleted || m.type === 'SYSTEM') return true;
  const now = Date.now();
  const r = revealed.get(m.id);
  if (r !== undefined) {
    if (r === -1) return false;
    if (mask.reveal === 'AUTO_REMASK' && now - r > plainMs(m.text)) { revealed.delete(m.id); shownAt.set(m.id, 0); return false; }
    return true;
  }
  if (!shownAt.has(m.id)) shownAt.set(m.id, now);
  return now - shownAt.get(m.id) < plainMs(m.text);
}
function tickMasks() {
  if (!current || !chatMasked) return;
  document.querySelectorAll('.m[data-id]').forEach((el) => {
    const m = msgs.get(el.dataset.id);
    if (!m) return;
    const plain = isPlain(m);
    if (el.dataset.plain !== String(plain)) el.replaceWith(msgEl(m));
  });
}
function toggleEye(id) {
  const m = msgs.get(id);
  if (!m) return;
  if (isPlain(m)) revealed.set(id, -1); else revealed.set(id, Date.now());
  document.querySelector(`.m[data-id="${CSS.escape(id)}"]`)?.replaceWith(msgEl(m));
}

function dayLabel(at) {
  const d = new Date(at), now = new Date();
  if (d.toDateString() === now.toDateString()) return 'Today';
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { day: 'numeric', month: 'long', year: 'numeric' });
}
const fmtSize = (b) => (b > 1048576 ? `${(b / 1048576).toFixed(1)} MB` : b > 1024 ? `${Math.round(b / 1024)} KB` : `${b || 0} B`);
const fmtDur = (ms) => { const s = Math.round((ms || 0) / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

function msgEl(m) {
  const row = document.createElement('div');
  if (m.type === 'SYSTEM') { row.className = 'sys'; row.textContent = m.text || ''; row.dataset.id = m.id; return row; }
  row.className = `m ${m.mine ? 'mine' : ''} ${m.react?.length ? 'hasreact' : ''}`;
  row.dataset.id = m.id;
  const plain = isPlain(m);
  row.dataset.plain = String(plain);
  const time = new Date(m.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const eye = chatMasked && !m.deleted ? `<svg class="eye" data-eye="1"><use href="#${plain ? 'i-eye' : 'i-eyeoff'}"/></svg>` : '';
  const meta = (over) => `<span class="meta ${over ? 'over' : ''}">${eye}${m.timer ? '<svg class="eye" style="cursor:default"><use href="#i-timer"/></svg>' : ''}${m.star ? '★' : ''}${m.edited ? 'Edited ' : ''}${time}${m.mine && m.tick ? ticksSvg(m.tick) : ''}</span>`;
  let body = '', isMedia = false, over = false;
  if (m.deleted) {
    body = `<div class="txt" style="font-style:italic;opacity:.7">${m.mine ? 'You deleted this message' : 'This message was deleted'}</div>`;
  } else {
    const mime = m.media?.mime || '';
    if (m.fwd) body += '<div class="fwd">↪ Forwarded</div>';
    if (m.reply) {
      const rp = !chatMasked || !m.reply.x || plain;
      body += `<div class="quote" data-jump="${esc(m.reply.id)}"><div class="qn">${esc(m.reply.who === 'You' ? 'You' : (chats.find((c) => c.id === current)?.name || ''))}</div><div class="qt ${rp ? '' : 'cipher'}">${esc(rp ? m.reply.text : m.reply.x)}</div></div>`;
    }
    if (m.vo) {
      body += `<div class="txt">◯ ${mime.startsWith('video') ? 'Video' : m.type === 'VOICE' ? 'Voice message' : 'Photo'} · view once: open it on your phone</div>`;
    } else if (m.sticker) {
      if (m.sticker.glyph) body += `<div class="sticker">${esc(m.sticker.glyph)}</div>`;
      else body += `<img class="pic" style="width:150px;background:none" data-auto="${esc(m.id)}" alt="Sticker">`;
      isMedia = true; over = true;
    } else if (m.type === 'IMAGE' && m.media) {
      isMedia = true; over = !m.text;
      const src = m.media.thumb ? `data:image/jpeg;base64,${m.media.thumb}` : '';
      const blur = chatMasked && !plain;
      const vid = mime.startsWith('video');
      body += `<div class="vidwrap"><img class="pic ${blur ? 'blur' : ''}" data-open="${esc(m.id)}" src="${src}" alt="" style="${m.media.w && m.media.h ? `aspect-ratio:${m.media.w}/${m.media.h}` : 'min-height:160px'}">${vid ? '<div class="play"><svg><use href="#i-play"/></svg></div>' : ''}</div>`;
      if (m.media.gone) body += '<div class="txt" style="font-size:12px;opacity:.7;padding:2px 5px">No longer available</div>';
    } else if (m.type === 'VOICE' && m.media) {
      body += `<div class="file" data-voice="${esc(m.id)}"><svg><use href="#i-mic"/></svg><div><div class="fn">Voice message</div><div class="fs">${fmtDur(m.media.dur)} · click to play</div></div></div>`;
    } else if (m.type === 'FILE' && m.media) {
      body += `<div class="file" data-dl="${esc(m.id)}"><svg><use href="#i-doc"/></svg><div><div class="fn">${esc(m.media.name || 'File')}</div><div class="fs">${fmtSize(m.media.size)} · click to download</div></div></div>`;
    } else if (m.type === 'LOCATION' && m.loc) {
      const live = m.loc.liveUntil;
      const url = `https://www.google.com/maps/search/?api=1&query=${m.loc.lat},${m.loc.lng}`;
      body += `<a class="loc" href="${url}" target="_blank" rel="noopener"><div class="map">📍</div><div class="lt">${esc(live ? 'Live location' : m.loc.name || 'Location')}</div>${
        live ? `<div class="ls">${live > Date.now() ? `Until ${new Date(live).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : 'Ended'}</div>` : m.loc.addr ? `<div class="ls">${esc(m.loc.addr)}</div>` : ''}</a>`;
    }
    if (m.text && !m.vo) {
      const t = plain ? m.text : m.x;
      body += `<div class="txt ${plain ? '' : 'cipher'}" style="${isMedia ? 'padding:4px 5px 0' : ''}">${linkify(esc(t))}</div>`;
      over = false;
    }
  }
  const b = document.createElement('div');
  b.className = `b ${isMedia ? 'media' : ''} ${m.sticker && !m.deleted ? 'stk' : ''} ${!plain ? 'masked' : ''}`;
  b.innerHTML = body + meta(over) + (m.react?.length ? `<span class="react">${esc([...new Set(m.react)].join(''))}${m.react.length > 1 ? ` ${m.react.length}` : ''}</span>` : '')
    + (m.deleted ? '' : '<span class="actions"><button title="Reply" data-reply="1"><svg><use href="#i-reply"/></svg></button></span>');
  row.appendChild(b);
  b.querySelector('[data-eye]')?.addEventListener('click', () => toggleEye(m.id));
  b.querySelector('[data-reply]')?.addEventListener('click', () => { replyTo = m; renderReply(); $('input').focus(); });
  b.querySelector('[data-jump]')?.addEventListener('click', (e) => jumpTo(e.currentTarget.dataset.jump));
  b.querySelector('[data-open]')?.addEventListener('click', () => openMedia(m));
  b.querySelector('[data-dl]')?.addEventListener('click', () => download(m));
  b.querySelector('[data-voice]')?.addEventListener('click', (e) => playVoice(m, e.currentTarget));
  const auto = b.querySelector('[data-auto]');
  if (auto) getFile(m.id).then((f) => { if (f) auto.src = f.url; });
  return row;
}
function linkify(s) {
  return s.replace(/\bhttps?:\/\/[^\s<]+/g, (u) => `<a href="${u}" target="_blank" rel="noopener noreferrer" style="color:inherit">${u}</a>`);
}

function renderMsgs(first, keepTop) {
  const el = $('msgs');
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  const prevH = el.scrollHeight, prevTop = el.scrollTop;
  const list = [...msgs.values()].sort((a, b) => a.at - b.at);
  el.innerHTML = '';
  if (more) {
    const b = document.createElement('button'); b.className = 'more'; b.textContent = 'Load older messages';
    b.onclick = () => { b.disabled = true; send({ k: 'more', chat: current, before: list[0]?.at || Date.now() }); };
    el.appendChild(b);
  }
  let day = '';
  for (const m of list) {
    const d = dayLabel(m.at);
    if (d !== day) { day = d; const s = document.createElement('div'); s.className = 'day'; s.textContent = d; el.appendChild(s); }
    el.appendChild(msgEl(m));
  }
  if (first || atBottom) el.scrollTop = el.scrollHeight;
  else if (keepTop) el.scrollTop = el.scrollHeight - prevH + prevTop;
}
function jumpTo(id) {
  const el = document.querySelector(`.m[data-id="${CSS.escape(id)}"]`);
  if (!el) { toast('That message is further up. Load older messages to see it.'); return; }
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1600);
}

// ---------------- media from the phone ----------------
function getFile(id) {
  const f = files.get(id);
  if (f?.url) return Promise.resolve(f);
  return new Promise((resolve) => {
    if (f) { f.waiting.push(resolve); return; }
    files.set(id, { parts: [], got: 0, waiting: [resolve] });
    send({ k: 'media', id });
  });
}
function gotFilePart(m) {
  const f = files.get(m.id);
  if (!f) return;
  f.parts[m.i] = unb64(m.d); f.got++;
  f.n = m.n; f.mime = m.mime; f.name = m.name;
  if (f.got < m.n) { progress(m.id, f.got / m.n); return; }
  f.url = URL.createObjectURL(new Blob(f.parts, { type: m.mime }));
  f.parts = [];
  progress(m.id, null);
  f.waiting.forEach((w) => w(f)); f.waiting = [];
}
function progress(id, p) {
  const el = document.querySelector(`.m[data-id="${CSS.escape(id)}"] .fs`);
  if (el) el.textContent = p == null ? 'Done' : `Getting it from your phone… ${Math.round(p * 100)}%`;
}
async function openMedia(m) {
  if (m.media?.gone) { toast('No longer available'); return; }
  const v = viewer('<div style="color:#fff">Getting it from your phone…</div>');
  const f = await getFile(m.id);
  if (!f || !document.body.contains(v)) return;
  const isVid = (f.mime || '').startsWith('video');
  v.querySelector('.content').innerHTML = isVid ? `<video src="${f.url}" controls autoplay></video>` : `<img src="${f.url}" alt="">`;
  v.querySelector('.dl').onclick = () => save(f);
}
function viewer(inner) {
  closeViewer();
  const v = document.createElement('div'); v.className = 'viewer';
  v.innerHTML = `<div class="content">${inner}</div><button class="iconbtn dl" title="Download"><svg><use href="#i-dl"/></svg></button><button class="iconbtn close" title="Close"><svg><use href="#i-close"/></svg></button>`;
  v.querySelector('.close').onclick = closeViewer;
  v.onclick = (e) => { if (e.target === v) closeViewer(); };
  document.body.appendChild(v);
  return v;
}
function closeViewer() { document.querySelector('.viewer')?.remove(); }
async function download(m) { const f = await getFile(m.id); if (f) save(f); }
function save(f) { const a = document.createElement('a'); a.href = f.url; a.download = f.name || 'FrostApp file'; a.click(); }
async function playVoice(m, el) {
  const f = await getFile(m.id);
  if (!f) return;
  const a = document.createElement('audio'); a.src = f.url; a.controls = true; a.autoplay = true; a.style.width = '260px';
  el.replaceWith(a);
}

// ---------------- sending ----------------
function renderReply() {
  $('replybar').classList.toggle('hidden', !replyTo);
  if (!replyTo) return;
  const r = replyTo;
  const label = r.text ? (isPlain(r) ? r.text : r.x) : r.type === 'IMAGE' ? 'Photo' : r.type === 'FILE' ? (r.media?.name || 'File') : r.type === 'VOICE' ? 'Voice message' : r.type === 'LOCATION' ? 'Location' : 'Message';
  $('replyq').innerHTML = `<div class="qn">${r.mine ? 'You' : esc(chats.find((c) => c.id === current)?.name || '')}</div><div class="qt">${esc(label)}</div>`;
}
$('replyx').onclick = () => { replyTo = null; renderReply(); };

function sendText() {
  const t = $('input').value.trim();
  if (!t || !current) return;
  send({ k: 'send', chat: current, text: t, reply: replyTo?.id || '' });
  $('input').value = ''; autosize();
  replyTo = null; renderReply();
}
$('sendbtn').onclick = sendText;
$('input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendText(); } });
const autosize = () => { const i = $('input'); i.style.height = 'auto'; i.style.height = `${Math.min(140, i.scrollHeight)}px`; };
$('input').addEventListener('input', autosize);

// photos, videos and files: in 192 KB pieces; the phone sends them the usual way (made smaller, size limits)
const uploads = new Map();
const CHUNK = 192 * 1024, MAX = 16 * 1024 * 1024;
$('attach').onclick = () => $('file').click();
$('file').onchange = (e) => { [...e.target.files].forEach(upload); e.target.value = ''; };
async function upload(file) {
  if (!current) return;
  if (file.size > MAX) { toast(`${file.name} is too big for FrostApp Web (16 MB at most). Send it from your phone.`); return; }
  const id = b64u(crypto.getRandomValues(new Uint8Array(9)));
  const chat = current, reply = replyTo?.id || '', caption = '';
  replyTo = null; renderReply();
  uploads.set(id, { name: file.name, p: 0 }); renderUploads();
  const bytes = new Uint8Array(await file.arrayBuffer());
  const total = Math.max(1, Math.ceil(bytes.length / CHUNK));
  for (let i = 0; i < total; i++) {
    await send({ k: 'up', u: id, chat, i, cnt: total, name: file.name, mime: file.type || 'application/octet-stream', d: b64(bytes.subarray(i * CHUNK, (i + 1) * CHUNK)), caption, reply });
    const u = uploads.get(id); if (u) { u.p = (i + 1) / total; renderUploads(); }
  }
}
function uploadDone(id, err) {
  const u = uploads.get(id); uploads.delete(id); renderUploads();
  if (err) toast(`${u?.name || 'File'}: ${err}`);
}
function renderUploads() {
  const el = $('uploads');
  el.classList.toggle('hidden', !uploads.size);
  el.innerHTML = [...uploads.values()].map((u) => `Sending ${esc(u.name)}… ${u.p < 1 ? `${Math.round(u.p * 100)}%` : 'on your phone'}`).join('<br>');
}
const main = $('main');
let dz = null;
main.addEventListener('dragover', (e) => { if (!current) return; e.preventDefault(); if (!dz) { dz = document.createElement('div'); dz.className = 'dropzone'; dz.textContent = 'Drop to send'; main.appendChild(dz); } });
main.addEventListener('dragleave', (e) => { if (e.target === main || !main.contains(e.relatedTarget)) { dz?.remove(); dz = null; } });
main.addEventListener('drop', (e) => { e.preventDefault(); dz?.remove(); dz = null; [...(e.dataTransfer?.files || [])].forEach(upload); });
$('input').addEventListener('paste', (e) => { const fs = [...(e.clipboardData?.files || [])]; if (fs.length) { e.preventDefault(); fs.forEach(upload); } });

// ---------------- notifications (no content: just that something came) ----------------
function notifyNew() {
  let fresh = 0;
  chats.forEach((c) => { const was = unreadSeen.get(c.id) ?? c.unread; if (c.unread > was && (c.id !== current || document.hidden)) fresh += c.unread - was; unreadSeen.set(c.id, c.unread); });
  const total = chats.reduce((a, c) => a + (c.unread || 0), 0);
  document.title = total ? `(${total}) FrostApp Web` : 'FrostApp Web';
  if (fresh && 'Notification' in window && Notification.permission === 'granted' && document.hidden) {
    new Notification('FrostApp', { body: fresh === 1 ? 'New message' : `${fresh} new messages`, icon: '../icon.svg', tag: 'frostapp' });
  }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && current) markRead(); });

// ---------------- menu ----------------
$('menubtn').onclick = (e) => { e.stopPropagation(); $('menu').classList.toggle('hidden'); };
document.addEventListener('click', () => $('menu').classList.add('hidden'));
$('notifbtn').onclick = async () => {
  if (!('Notification' in window)) { toast('This browser can’t show notifications'); return; }
  const p = await Notification.requestPermission();
  toast(p === 'granted' ? 'Notifications are on (they never show what the message says)' : 'Notifications are off');
};
$('logoutbtn').onclick = async () => {
  if (!confirm('Log out of FrostApp Web on this computer?')) return;
  try { await send({ k: 'logout' }); } catch {}
  setTimeout(loggedOut, 600);
};

// ---------------- helpers ----------------
function show(which) { $('link').classList.toggle('hidden', which !== 'link'); $('app').classList.toggle('hidden', which !== 'app'); }
let toastTimer = 0;
function toast(text) {
  document.querySelector('.notice')?.remove();
  const t = document.createElement('div'); t.className = 'notice'; t.textContent = text;
  document.body.appendChild(t);
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.remove(), 4000);
}

if (!window.isSecureContext || !crypto?.subtle) {
  document.body.innerHTML = '<p style="padding:40px;font:16px system-ui">FrostApp Web needs a secure (https) page and a recent browser.</p>';
} else resume();
