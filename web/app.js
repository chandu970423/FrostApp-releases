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
let phoneOffset = 0;       // phone clock − this computer's clock (for typing / timers sent in phone time)
const phoneNow = () => Date.now() + phoneOffset;
let pres = null;           // the open chat's online / last seen / typing / dot
let sdTimer = 0;           // the open chat's self-destruct timer (seconds), sdOpts its choices
let sdOpts = [0, 5, 10, 30, 60, 300, 3600];
let stories = [];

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
  send({ k: 'hello', ua: navigator.userAgent, label: browserLabel(), doodle: localStorage.getItem(DOODLE) ? 1 : 0 });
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
      if (current) { send({ k: 'open', chat: current }); setTimeout(() => { hereOn = false; hereNow(); }, 300); }
      send({ k: 'stories' });
      offerNotifications();
      break;
    }
    case 'pic': pics.set(m.uid, `data:image/jpeg;base64,${m.d}`); renderMe(); renderChats(); if (current) renderHeader(); break;
    case 'chats': chats = m.chats || []; if (m.pnow) phoneOffset = m.pnow - Date.now(); renderChats(); notifyNew(); if (current) renderHeader(); break;
    case 'doodle': try { localStorage.setItem(DOODLE, m.d); } catch {} applyDoodle(); break;
    case 'pres': if (m.chat === current) { pres = m; renderHeader(); } break;
    case 'timer': if (m.chat === current) { sdTimer = m.sec || 0; renderSd(); } break;
    case 'stories': stories = m.list || []; renderUpdates(); break;
    case 'ring': incomingRing(m); break;
    case 'ringEnd': ringEnded(m.id); break;
    case 'cgo': callGo(m); break;
    case 'csig': callSignal(m); break;
    case 'cend': callEnded(m); break;
    case 'cmoving': callMoving(m.id); break;
    case 'pcall': pcallInfo = m.id ? m : null; renderPcall(); break;
    case 'cerr': callErr(m.msg); break;
    case 'msgs': if (m.chat !== current) break;
      msgs.clear(); chatMasked = !!m.masked; more = !!m.more;
      sdTimer = m.timer || 0; if (m.timerOpts) sdOpts = m.timerOpts; renderSd();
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

// ---------------- theme: the phone's by default; this browser can pick its own (kept here, never sent to the phone) ----------------
const THEME = 'frostapp-web-theme', DOODLE = 'frostapp-web-doodle';
const media = window.matchMedia('(prefers-color-scheme: dark)');
media.addEventListener('change', applyTheme);
const myTheme = () => { try { return JSON.parse(localStorage.getItem(THEME) || '{}'); } catch { return {}; } };
function applyTheme() {
  if (!themeData) return;
  const pick = myTheme();
  const style = pick.style && themeData.styles?.[pick.style] ? pick.style : themeData.style;
  const mode = pick.mode || themeData.mode;
  const dark = mode === 'DARK' || (mode === 'SYSTEM' && media.matches);
  const set0 = themeData.styles?.[style] || themeData;
  const c = dark ? set0.dark : set0.light;
  if (!c) return;
  const hex = (h) => (h || '').slice(0, 7);
  const set = (k, v) => v && document.documentElement.style.setProperty(k, v);
  const lum = (h) => { const x = parseInt(h.slice(1, 7), 16); const r = x >> 16 & 255, g = x >> 8 & 255, b = x & 255; return (0.299 * r + 0.587 * g + 0.114 * b) / 255; };
  const on = (h) => (lum(h) > 0.6 ? '#111B21' : '#FFFFFF');
  const text = hex(c.TEXT), bg = hex(c.BACKGROUND), chatbg = hex(c.CHAT_BACKGROUND);
  set('--primary', hex(c.PRIMARY)); set('--topbar', hex(c.TOP_BAR)); set('--bg', bg); set('--chatbg', chatbg);
  set('--out', hex(c.BUBBLE_OUT)); set('--in', hex(c.BUBBLE_IN)); set('--text', text); set('--tick', hex(c.READ_TICK));
  set('--on-out', on(hex(c.BUBBLE_OUT))); set('--on-in', on(hex(c.BUBBLE_IN))); set('--on-primary', on(hex(c.PRIMARY)));
  set('--muted', `color-mix(in srgb, ${text} 60%, transparent)`);
  set('--line', `color-mix(in srgb, ${text} 10%, transparent)`);
  set('--hover', `color-mix(in srgb, ${text} 6%, transparent)`);
  set('--panel', `color-mix(in srgb, ${bg} 92%, ${text})`);
  set('--ink', doodleInk(chatbg, dark));
  document.body.classList.toggle('glassy', style === 'GLASSY');
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
}
// The doodles' ink: the chat colour a little darker (light) or lighter (dark), same hue — as on the phone.
function doodleInk(hex, dark) {
  const x = parseInt(hex.slice(1, 7), 16);
  let r = (x >> 16 & 255) / 255, g = (x >> 8 & 255) / 255, b = (x & 255) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  let h = 0, sa = 0, l = (mx + mn) / 2;
  if (mx !== mn) {
    const d = mx - mn;
    sa = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
    h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h /= 6;
  }
  l = dark ? Math.min(1, l + 0.075) : Math.max(0, l - 0.085);
  sa = Math.min(1, sa * (dark ? 0.8 : 1.15));
  return `hsl(${(h * 360).toFixed(1)} ${(sa * 100).toFixed(1)}% ${(l * 100).toFixed(1)}%)`;
}
function applyDoodle() {
  const d = localStorage.getItem(DOODLE);
  if (d) document.documentElement.style.setProperty('--doodle', `url(data:image/png;base64,${d})`);
}
applyDoodle();
$('devbtn').onclick = () => devicesDialog();
// Invite a friend (as the phone's): the Android download page, shared from this computer
const INVITE_URL = 'https://chandu970423.github.io/FrostApp-releases/';
const INVITE_TEXT = "I'm using FrostApp for private chats: messages scramble themselves on screen and leave the server once they're delivered. Get it for Android here: " + INVITE_URL;
// Copies [t]: the clipboard API, else the old way (a hidden text box), which also works where the API is refused.
async function copyText(t, what, quiet) {
  let ok = false;
  try { await navigator.clipboard.writeText(t); ok = true; } catch {}
  if (!ok) {
    const ta = document.createElement('textarea');
    ta.value = t; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
    document.body.appendChild(ta); ta.select();
    try { ok = document.execCommand('copy'); } catch {}
    ta.remove();
  }
  if (!quiet) toast(ok ? `${what} copied` : 'Couldn’t copy: select the link and copy it yourself');
  return ok;
}
$('invitebtn').onclick = async () => {
  // the link goes to the clipboard at once, so it can be pasted anywhere even if no share sheet opens
  const copied = await copyText(INVITE_URL, 'Link', true);
  const d = document.createElement('div'); d.className = 'dlg';
  d.innerHTML = `<div class="card"><h3>Invite a friend</h3>
    <div style="font-size:14px;color:var(--muted)">Share FrostApp’s download page for Android: it has the download button and the install steps.</div>
    <input class="link" readonly value="${esc(INVITE_URL)}">
    <div class="copied" style="font-size:13px;color:var(--primary);min-height:18px">${copied ? '✓ Link copied: paste it anywhere' : ''}</div>
    <div class="btns">${navigator.share ? '<button data-a="share">Share…</button>' : ''}<button data-a="msg">Copy message</button><button data-a="link">Copy link</button><button data-a="close">Close</button></div></div>`;
  const inp = d.querySelector('input'); inp.onclick = () => inp.select();
  const note = d.querySelector('.copied');
  d.querySelector('.btns').onclick = async (e) => {
    const a = e.target.closest('button')?.dataset.a;
    if (a === 'share') {
      // copied first too, in case the share sheet doesn't open (some systems have none) or is closed
      const ok = await copyText(INVITE_URL, 'Link', true);
      if (ok) note.textContent = '✓ Link copied: paste it anywhere';
      try { await navigator.share({ title: 'FrostApp', text: INVITE_TEXT }); }
      catch (err) { if (err?.name !== 'AbortError') toast(ok ? 'Sharing didn’t open here: the link is copied, paste it anywhere' : 'Sharing didn’t open here: copy the link instead'); }
    } else if (a === 'msg') { if (await copyText(INVITE_TEXT, 'Message')) note.textContent = '✓ Message with the link copied: paste it anywhere'; }
    else if (a === 'link') { if (await copyText(INVITE_URL, 'Link')) note.textContent = '✓ Link copied: paste it anywhere'; }
    else if (a === 'close') d.remove();
  };
  d.onclick = (e) => { if (e.target === d) d.remove(); };
  document.body.appendChild(d);
  if (!copied) inp.select();
};
$('themebtn').onclick = () => {
  if (!themeData) return;
  const pick = myTheme();
  const styles = Object.entries(themeData.styles || {});
  const label = { WHATSAPP: 'Green', BLUE: 'Blue', GLASSY: 'Glassy' };
  const phoneStyle = themeData.styles?.[themeData.style]?.label || label[themeData.style] || '';
  const modeName = { LIGHT: 'Light', DARK: 'Dark', SYSTEM: 'System' };
  const d = document.createElement('div'); d.className = 'dlg';
  d.innerHTML = `<div class="card"><h3>Theme</h3>
    <div class="h">Colours</div>
    <label><input type="radio" name="st" value=""${!pick.style ? ' checked' : ''}> Same as my phone (${esc(phoneStyle)})</label>
    ${styles.map(([k, v]) => `<label><input type="radio" name="st" value="${k}"${pick.style === k ? ' checked' : ''}><span class="sw" style="background:${(v.light?.PRIMARY || '').slice(0, 7)}"></span>${esc(v.label || label[k] || k)}</label>`).join('')}
    <div class="h">Mode</div>
    <label><input type="radio" name="md" value=""${!pick.mode ? ' checked' : ''}> Same as my phone (${modeName[themeData.mode] || ''})</label>
    <label><input type="radio" name="md" value="LIGHT"${pick.mode === 'LIGHT' ? ' checked' : ''}> Light</label>
    <label><input type="radio" name="md" value="DARK"${pick.mode === 'DARK' ? ' checked' : ''}> Dark</label>
    <label><input type="radio" name="md" value="SYSTEM"${pick.mode === 'SYSTEM' ? ' checked' : ''}> Follow this computer</label>
    <div class="h">Only this browser changes; your phone keeps its own theme.</div>
    <button class="ok">Done</button></div>`;
  const save = () => {
    const st = d.querySelector('input[name=st]:checked')?.value || '', md = d.querySelector('input[name=md]:checked')?.value || '';
    const v = {}; if (st) v.style = st; if (md) v.mode = md;
    localStorage.setItem(THEME, JSON.stringify(v)); applyTheme();
  };
  d.addEventListener('change', save);
  d.querySelector('.ok').onclick = () => d.remove();
  d.onclick = (e) => { if (e.target === d) d.remove(); };
  document.body.appendChild(d);
};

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
  // My own chat stays at the top, as on the phone.
  const list = chats.filter((c) => !q || c.name.toLowerCase().includes(q) || (c.self && 'you'.includes(q)))
    .sort((a, b) => (b.self ? 1 : 0) - (a.self ? 1 : 0));
  const el = $('chats');
  if (!gotState && !chats.length) return;
  if (!list.length) { el.innerHTML = `<div class="empty" style="background:none;padding:40px 20px">${q ? 'No chats found' : 'No chats yet'}</div>`; return; }
  el.innerHTML = list.map((c) => {
    const l = c.last;
    const prev = l ? (l.deleted ? '<i>This message was deleted</i>' : esc(l.text)) : '';
    const typing = c.ty && phoneNow() - c.ty < 6000;
    const cipher = l && !l.deleted && mask.on && !typing;
    return `<div class="chat ${c.id === current ? 'active' : ''}" data-id="${esc(c.id)}">
      <div class="avatar">${avatar(c.uid)}</div>
      <div class="mid">
        <div class="row1"><div class="name">${esc(c.name)}${c.self ? '' : ''}</div><div class="time" style="${c.unread ? 'color:var(--primary)' : ''}">${timeLabel(c.at)}</div></div>
        <div class="row2">${l?.mine && l.tick ? ticksSvg(l.tick) : ''}<div class="prev ${typing ? 'typing' : cipher ? 'cipher' : ''}">${typing ? 'typing…' : prev}</div>
          ${c.temp ? `<span class="tag">${c.ended ? 'Ended' : 'Temporary'}</span>` : ''}${c.unread ? `<span class="badge">${c.unread}</span>` : ''}</div>
      </div></div>`;
  }).join('');
  el.querySelectorAll('.chat').forEach((d) => { d.onclick = () => openChat(d.dataset.id); });
}
$('search').addEventListener('input', renderChats);

// ---------------- an open chat ----------------
function openChat(id) {
  if (current === id) return;
  if (current) typingOff();
  current = id; msgs.clear(); shownAt.clear(); revealed.clear(); replyTo = null; renderReply();
  pres = null; sdTimer = 0; renderSd(); $('sdmenu').classList.add('hidden');
  $('empty').classList.add('hidden'); $('chatview').classList.remove('hidden');
  $('app').classList.add('open');
  $('msgs').innerHTML = '';
  renderHeader(); renderChats();
  send({ k: 'open', chat: id });
  setTimeout(hereNow, 300);
  $('input').focus();
}
function closeChat() {
  if (current) { typingOff(); send({ k: 'close' }); }
  current = null; pres = null; $('emojipanel').classList.add('hidden'); msgs.clear(); shownAt.clear(); revealed.clear();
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
  // As the phone: typing / online / temporary chat / last seen; the in-chat dot after it (alone instead of last seen).
  const p = pres || {};
  const typing = p.typing;
  let sub = '';
  if (c.self) sub = 'Message yourself';
  else if (c.blocked) sub = '';
  else if (typing) sub = 'typing…';
  else if (p.online) sub = 'online';
  else if (c.temp) sub = c.ended ? 'Temporary chat · ended' : `Temporary chat${c.tempEnds ? ` · ${leftLabel(c.tempEnds - phoneNow())}` : ''}`;
  else if (p.ls && !p.dot) sub = `last seen ${lastSeen(p.ls - phoneOffset)}`;
  $('chatsub').innerHTML = `<span class="${typing ? 'typing' : ''}">${esc(sub)}</span>${p.dot && !c.self ? '<span class="dot" title="In this chat now"></span>' : ''}`;
  const ended = c.temp && c.ended;
  $('composer').classList.toggle('hidden', ended);
  $('acallbtn').classList.toggle('hidden', !c.call?.a || ended);
  $('vcallbtn').classList.toggle('hidden', !c.call?.v || ended);
  $('scrbtn')?.classList.toggle('hidden', !canShareTo(c) || ended || !navigator.mediaDevices?.getDisplayMedia);
  renderSd();
}
function leftLabel(ms) {
  const h = Math.max(0, Math.floor(ms / 3600000));
  return h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h left` : h >= 1 ? `${h}h left` : `${Math.max(1, Math.floor(ms / 60000))}m left`;
}
function lastSeen(at) {
  const d = new Date(at), now = new Date();
  const hm = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return `today at ${hm}`;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `yesterday at ${hm}`;
  return `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })} at ${hm}`;
}
// typing goes out while typing (at most every 3 s), stops on send / leaving; the dot while this chat is in front
let typingAt = 0;
function typingNow() {
  if (!current || Date.now() - typingAt < 3000) return;
  typingAt = Date.now(); send({ k: 'typing', chat: current });
}
function typingOff() { if (typingAt && current) send({ k: 'typing', chat: current, off: true }); typingAt = 0; }
let hereOn = false;
function hereNow() {
  const on = !!current && document.visibilityState === 'visible' && document.hasFocus();
  if (on === hereOn && !on) return;
  hereOn = on;
  if (current) send({ k: 'here', chat: current, on });
}
window.addEventListener('focus', hereNow); window.addEventListener('blur', hereNow);
document.addEventListener('visibilitychange', hereNow);
setInterval(() => {
  if (chats.some((c) => c.ty && phoneNow() - c.ty < 8000)) renderChats();
  if (current) document.querySelectorAll('.sdleft[data-id]').forEach((el) => { const m = msgs.get(el.dataset.id); if (m) el.textContent = sdLabel(m); });
}, 1000);

// ---------------- self-destruct: the round timer button and its menu (as in the app) ----------------
const fmtDurS = (s) => (s <= 0 ? 'Off' : s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`);
function sdLabel(m) {
  if (m.exp && m.readAt) return fmtDurS(Math.max(1, Math.floor((m.exp - phoneNow()) / 1000)));
  return fmtDurS(m.sd);
}
function renderSd() {
  const c = chats.find((x) => x.id === current);
  const show = !!c && !(c.temp && c.ended) && !c.blocked;
  const btn = $('sdbtn');
  btn.classList.toggle('hidden', !show);
  btn.classList.toggle('on', sdTimer > 0);
  btn.title = sdTimer > 0 ? `Self-destruct: ${fmtDurS(sdTimer)} after read` : 'Self-destruct timer';
  btn.querySelector('use').setAttribute('href', sdTimer > 0 ? '#i-timer' : '#i-timeroff');
  $('sdmenu').innerHTML = '<div class="h">Self-destruct after read</div>' + sdOpts.map((o) => `<button data-sd="${o}">${fmtDurS(o)}${o === sdTimer ? '  ✓' : ''}</button>`).join('');
  $('sdmenu').querySelectorAll('button').forEach((b) => { b.onclick = (e) => { e.stopPropagation(); const v = +b.dataset.sd; sdTimer = v; renderSd(); $('sdmenu').classList.add('hidden'); send({ k: 'timer', chat: current, sec: v }); }; });
}
$('sdbtn').onclick = (e) => { e.stopPropagation(); $('sdmenu').classList.toggle('hidden'); };
document.addEventListener('click', (e) => { if (!$('sdmenu').contains(e.target)) $('sdmenu').classList.add('hidden'); });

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
  const meta = (over) => `<span class="meta ${over ? 'over' : ''}">${eye}${m.sd && !m.deleted ? `<svg class="eye" style="cursor:default;width:12px;height:12px"><use href="#i-timer"/></svg><span class="sdleft" data-id="${esc(m.id)}">${sdLabel(m)}</span> ` : m.timer ? '<svg class="eye" style="cursor:default;width:12px;height:12px"><use href="#i-timer"/></svg>' : ''}${m.star ? '★' : ''}${m.edited ? 'Edited ' : ''}${time}${m.mine && m.tick ? ticksSvg(m.tick) : ''}</span>`;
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
      body += `<a class="loc" href="${url}" target="_blank" rel="noopener"><div class="map">${mapTiles(m.loc.lat, m.loc.lng)}<span class="pin">📍</span>${live ? '<span class="live">LIVE</span>' : ''}</div><div class="lt">${esc(live ? 'Live location' : m.loc.name || 'Location')}</div>${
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
// A square map (OpenStreetMap tiles around the spot), like the app's map bubbles.
function mapTiles(lat, lng) {
  const z = 15, size = 240, n = 2 ** z;
  const x = (lng + 180) / 360 * n;
  const r = lat * Math.PI / 180;
  const y = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n;
  const tx = Math.floor(x), ty = Math.floor(y);
  const ox = size / 2 - (x - tx) * 256, oy = size / 2 - (y - ty) * 256;
  let h = '';
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
    const l = ox + dx * 256, t = oy + dy * 256;
    if (l > size || t > size || l + 256 < 0 || t + 256 < 0) continue;
    h += `<img src="https://tile.openstreetmap.org/${z}/${(tx + dx + n) % n}/${ty + dy}.png" alt="" loading="lazy" style="position:absolute;left:${l}px;top:${t}px;width:256px;height:256px;max-width:none" referrerpolicy="strict-origin-when-cross-origin">`;
  }
  return h;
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
  typingOff();
  $('input').value = ''; autosize();
  replyTo = null; renderReply();
}
$('sendbtn').onclick = sendText;
$('input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendText(); } });
const autosize = () => { const i = $('input'); i.style.height = 'auto'; i.style.height = `${Math.min(140, i.scrollHeight)}px`; };
$('input').addEventListener('input', () => { autosize(); if ($('input').value.trim()) typingNow(); });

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
  if (fresh && 'Notification' in window && Notification.permission === 'granted' && (document.hidden || !document.hasFocus())) {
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

// ---------------- emoji (the app's list: groups, names and keywords; drawn with this computer's emoji font) ----------------
let emojiData = null, emojiTab = -1;
const RECENT = 'frostapp-web-emoji';
const recentEmoji = () => { try { return JSON.parse(localStorage.getItem(RECENT) || '[]'); } catch { return []; } };
$('emojibtn').onclick = async (e) => {
  e.stopPropagation();
  const p = $('emojipanel');
  if (!p.classList.contains('hidden')) { p.classList.add('hidden'); $('input').focus(); return; }
  p.classList.remove('hidden');
  if (!emojiData) {
    p.innerHTML = '<div style="padding:20px;color:var(--muted)">Loading emoji…</div>';
    try { emojiData = await (await fetch('vendor/emoji.json')).json(); } catch { p.innerHTML = '<div style="padding:20px">Couldn’t load emoji</div>'; return; }
    p.innerHTML = `<div class="tabs"><button data-t="-1" title="Recent">🕘</button>${emojiData.groups.map((g, i) => `<button data-t="${i}" title="${esc(g.name)}">${g.e[0][0]}</button>`).join('')}</div>
      <input id="emojisearch" placeholder="Search emoji" autocomplete="off"><div class="grid" id="emojigrid"></div>`;
    p.querySelectorAll('.tabs button').forEach((b) => { b.onclick = () => { $('emojisearch').value = ''; emojiTab = +b.dataset.t; renderEmoji(); }; });
    $('emojisearch').addEventListener('input', renderEmoji);
    if (!recentEmoji().length) emojiTab = 0;
  }
  renderEmoji();
};
function renderEmoji() {
  const q = $('emojisearch').value.trim().toLowerCase();
  document.querySelectorAll('#emojipanel .tabs button').forEach((b) => b.classList.toggle('on', !q && +b.dataset.t === emojiTab));
  let html = '';
  const btns = (list) => list.map((e) => `<button title="${esc(e[1].split(' ').slice(0, 4).join(' '))}">${e[0]}</button>`).join('');
  if (q) {
    const words = q.split(/\s+/);
    const hits = emojiData.groups.flatMap((g) => g.e).filter((e) => words.every((w) => e[1].includes(w))).slice(0, 240);
    html = hits.length ? btns(hits) : '<div class="gh">No emoji found</div>';
  } else if (emojiTab === -1) {
    html = `<div class="gh">Recent</div>${btns(recentEmoji().map((c) => [c, '']))}`;
  } else {
    const g = emojiData.groups[emojiTab];
    html = `<div class="gh">${esc(g.name)}</div>${btns(g.e)}`;
  }
  const grid = $('emojigrid');
  grid.innerHTML = html; grid.scrollTop = 0;
  grid.querySelectorAll('button').forEach((b) => { b.onclick = () => insertEmoji(b.textContent); });
}
function insertEmoji(ch) {
  const i = $('input');
  const a = i.selectionStart ?? i.value.length, b = i.selectionEnd ?? i.value.length;
  i.value = i.value.slice(0, a) + ch + i.value.slice(b);
  i.selectionStart = i.selectionEnd = a + ch.length;
  autosize(); typingNow();
  const r = [ch, ...recentEmoji().filter((x) => x !== ch)].slice(0, 40);
  localStorage.setItem(RECENT, JSON.stringify(r));
}

// ---------------- Updates (stories): the list and a viewer, like the app's ----------------
let sideTab = 'chats';
function setSideTab(t) {
  sideTab = t;
  $('tabchats').classList.toggle('on', t === 'chats'); $('tabupd').classList.toggle('on', t === 'upd');
  $('chats').classList.toggle('hidden', t !== 'chats'); $('updates').classList.toggle('hidden', t !== 'upd');
  $('search').placeholder = t === 'chats' ? 'Search chats' : 'Search updates';
  if (t === 'upd') { send({ k: 'stories' }); renderUpdates(); } else renderChats();
}
$('tabchats').onclick = () => setSideTab('chats');
$('tabupd').onclick = () => setSideTab('upd');
$('search').addEventListener('input', () => { if (sideTab === 'upd') renderUpdates(); });

function storyGroups() {
  const by = new Map();
  stories.forEach((st) => { if (!by.has(st.uid)) by.set(st.uid, []); by.get(st.uid).push(st); });
  return [...by.values()].map((list) => ({ uid: list[0].uid, name: list[0].name, own: list[0].own, muted: list[0].muted, list,
    last: list[list.length - 1].at, unseen: list.some((x) => !x.seen) }));
}
function ringStyle(g) {
  // one segment per update: green (purple for close friends) until seen, grey once seen (mine keep their colour)
  const n = g.list.length, gap = n > 1 ? 3 : 0;
  const parts = g.list.map((st, i) => {
    const col = (!st.seen || g.own) ? (st.cf ? '#A855F7' : 'var(--primary)') : 'color-mix(in srgb, var(--text) 30%, transparent)';
    const a = i * 360 / n, b = (i + 1) * 360 / n - gap;
    return `${col} ${a}deg ${b}deg, transparent ${b}deg ${(i + 1) * 360 / n}deg`;
  });
  return `background: conic-gradient(${parts.join(', ')})`;
}
function renderUpdates() {
  const groups = storyGroups();
  const unseen = groups.filter((g) => !g.own && !g.muted && g.unseen).length;
  $('updbadge').textContent = unseen; $('updbadge').classList.toggle('hidden', !unseen);
  if (sideTab !== 'upd') return;
  const q = $('search').value.trim().toLowerCase();
  const f = groups.filter((g) => !q || g.name.toLowerCase().includes(q));
  const row = (g) => `<div class="upd ${g.muted ? 'muted' : ''}" data-uid="${esc(g.uid)}"><div class="ring" style="${ringStyle(g)}"><div class="avatar">${avatar(g.uid)}</div></div>
    <div><div class="nm">${esc(g.name)}</div><div class="tm">${timeLabel(g.last)}</div></div></div>`;
  const mine = f.filter((g) => g.own), others = f.filter((g) => !g.own);
  const recent = others.filter((g) => !g.muted && g.unseen).sort((a, b) => b.last - a.last);
  const viewed = others.filter((g) => !g.muted && !g.unseen).sort((a, b) => b.last - a.last);
  const muted = others.filter((g) => g.muted);
  let h = '';
  if (mine.length) h += `<div class="sec">Status</div>${mine.map(row).join('')}`;
  if (recent.length) h += `<div class="sec">Recent updates</div>${recent.map(row).join('')}`;
  if (viewed.length) h += `<div class="sec">Viewed updates</div>${viewed.map(row).join('')}`;
  if (muted.length) h += `<div class="sec">Muted updates</div>${muted.map(row).join('')}`;
  if (!h) h = `<div class="empty" style="background:none;padding:40px 20px">${q ? 'No updates found' : 'No updates yet'}<div style="font-size:13px;margin-top:8px">Post updates from your phone.</div></div>`;
  $('updates').innerHTML = h;
  $('updates').querySelectorAll('.upd').forEach((d) => { d.onclick = () => openStories(d.dataset.uid); });
}

function getRemote(id, cmd) {
  const f = files.get(id);
  if (f?.url) return Promise.resolve(f);
  return new Promise((resolve) => {
    if (f) { f.waiting.push(resolve); return; }
    files.set(id, { parts: [], got: 0, waiting: [resolve] });
    send(cmd);
  });
}
let sv = null; // the story viewer
function openStories(uid) {
  const groups = storyGroups();
  const order = [...groups.filter((g) => g.own), ...groups.filter((g) => !g.own && !g.muted && g.unseen), ...groups.filter((g) => !g.own && !g.muted && !g.unseen), ...groups.filter((g) => !g.own && g.muted)];
  const gi = order.findIndex((g) => g.uid === uid);
  if (gi < 0) return;
  const g = order[gi];
  const start = g.own ? 0 : Math.max(0, g.list.findIndex((x) => !x.seen));
  closeStory();
  const el = document.createElement('div'); el.className = 'story';
  el.innerHTML = `<div class="stage"><div class="bars"></div><div class="head"></div><div class="loading">Getting it from your phone…</div>
    <div class="media"></div><div class="cap hidden"></div><div class="nav l"></div><div class="nav r"></div></div>
    <button class="iconbtn x" title="Close"><svg><use href="#i-close"/></svg></button>`;
  document.body.appendChild(el);
  sv = { el, order, gi, i: start, timer: 0, audio: null, paused: false };
  el.querySelector('.x').onclick = closeStory;
  el.querySelector('.nav.l').onclick = () => storyStep(-1);
  el.querySelector('.nav.r').onclick = () => storyStep(1);
  el.onclick = (e) => { if (e.target === el) closeStory(); };
  showStory();
}
function closeStory() {
  if (!sv) return;
  clearInterval(sv.timer); sv.audio?.pause(); sv.el.remove(); sv = null;
}
document.addEventListener('keydown', (e) => {
  if (!sv) return;
  if (e.key === 'ArrowRight') storyStep(1); else if (e.key === 'ArrowLeft') storyStep(-1); else if (e.key === 'Escape') closeStory();
});
function storyStep(d) {
  if (!sv) return;
  const g = sv.order[sv.gi];
  sv.i += d;
  if (sv.i < 0) { if (sv.gi > 0) { sv.gi--; sv.i = sv.order[sv.gi].list.length - 1; } else sv.i = 0; }
  else if (sv.i >= g.list.length) { sv.gi++; sv.i = 0; if (sv.gi >= sv.order.length) { closeStory(); return; } }
  showStory();
}
async function showStory() {
  const s0 = sv; if (!s0) return;
  clearInterval(s0.timer); s0.audio?.pause(); s0.audio = null;
  const g = s0.order[s0.gi], st = g.list[s0.i];
  const el = s0.el;
  el.querySelector('.bars').innerHTML = g.list.map((_, k) => `<div><i style="width:${k < s0.i ? 100 : 0}%"></i></div>`).join('');
  const song = st.song ? `♪ ${esc(st.song.title)}${st.song.artist ? ` · ${esc(st.song.artist)}` : ''}` : '';
  el.querySelector('.head').innerHTML = `<div class="avatar">${avatar(st.uid)}</div><div><div class="nm">${esc(st.own ? 'My status' : st.name)}</div>
    <div class="sub">${timeLabel(st.at)}${song ? ` · ${song}` : ''}${st.reshared ? ' · Reshared story' : ''}</div></div>${st.cf ? `<span class="cf">${esc(st.cf.e)} ›</span>` : ''}`;
  const cap = el.querySelector('.cap');
  cap.textContent = st.caption || ''; cap.classList.toggle('hidden', !st.caption || !st.video);
  const box = el.querySelector('.media'); box.innerHTML = '';
  el.querySelector('.loading').classList.remove('hidden');
  const f = await getRemote(`story:${st.id}`, { k: 'story', id: st.id });
  if (sv !== s0 || s0.order[s0.gi].list[s0.i] !== st) return;
  el.querySelector('.loading').classList.add('hidden');
  if (!f) { el.querySelector('.loading').textContent = 'Couldn’t get this update'; el.querySelector('.loading').classList.remove('hidden'); return; }
  let dur = 5000;
  if (st.video) {
    const v = document.createElement('video'); v.src = f.url; v.autoplay = true; v.playsInline = true; box.appendChild(v);
    v.onloadedmetadata = () => { dur = Math.min(60000, (v.duration || 5) * 1000); };
    v.onended = () => storyStep(1);
  } else {
    const im = document.createElement('img'); im.src = f.url; box.appendChild(im);
  }
  if (!st.own && !st.seen) { st.seen = true; send({ k: 'storySeen', id: st.id }); renderUpdates(); }
  // the song: its online preview, or the clip the poster picked on their phone
  if (st.song) {
    let src = st.song.url;
    if (st.song.local) { const a = await getRemote(`song:${st.id}`, { k: 'storySong', id: st.id }); src = a?.url || ''; }
    if (src && sv === s0) { s0.audio = new Audio(src); s0.audio.play().catch(() => {}); }
  }
  const t0 = Date.now();
  const bar = el.querySelectorAll('.bars i')[s0.i];
  s0.timer = setInterval(() => {
    const p = Math.min(1, (Date.now() - t0) / dur);
    if (bar) bar.style.width = `${p * 100}%`;
    if (p >= 1 && !st.video) storyStep(1);
  }, 50);
}

// ---------------- calls: this browser does the call (microphone, camera, WebRTC); the phone places it ----------------
// Same as the app: free STUN only; one fresh attempt if not connected 2.5 s after answering, then a few quiet retries.
let call = null;
let ring = null; // { id, chat, name, uid, video, tone }
const iconUse = (id) => `<svg><use href="#${id}"/></svg>`;

$('acallbtn').onclick = () => startCall(false);
$('vcallbtn').onclick = () => startCall(true);
function startCall(video) {
  if (!current || call) return;
  const c = chats.find((x) => x.id === current);
  if (!c) return;
  if (!confirm(`Start a ${video ? 'video' : 'voice'} call with ${c.name}?`)) return;
  call = { id: null, chat: c.id, uid: c.uid, name: c.name, video, outgoing: true, pc: null, local: null, pending: [], gen: 0, retries: 0, connected: false, cancelled: false, camOn: video, micOn: true };
  callScreen('Calling…');
  send({ k: 'call', chat: c.id, video });
}
// may I share my screen with them? (temporary chats: only when they allow it; an older phone app doesn't say: as video)
const canShareTo = (c) => !!(c?.call && (c.call.s ?? c.call.v));
// share my screen without a voice / video call: the screen picker first (it's the confirmation), then the request
// (the other person sees "Wants to share their screen"; both microphones start off)
// (an older cached page has no screen button: the rest still works)
if ($('scrbtn')) $('scrbtn').onclick = () => startScreenOnly();
async function startScreenOnly() {
  if (!current || call || !navigator.mediaDevices?.getDisplayMedia) return;
  const c = chats.find((x) => x.id === current);
  if (!c) return;
  let st;
  try { st = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 15 }, audio: false }); } catch { return; }
  if (call) { st.getTracks().forEach((t) => t.stop()); return; }
  const t = st.getVideoTracks()[0];
  try { t.contentHint = 'detail'; } catch {}
  call = { id: null, chat: c.id, uid: c.uid, name: c.name, video: false, screenOnly: true, outgoing: true, pc: null, local: null, pending: [], gen: 0, retries: 0,
    connected: false, cancelled: false, camOn: false, micOn: false, sharing: true, screenTrack: t, screenStream: st, screenSurface: t.getSettings?.().displaySurface || '' };
  t.onended = stopShare;
  callScreen('Calling…');
  send({ k: 'call', chat: c.id, video: false, screen: true });
}

function callScreen(status) {
  let el = document.querySelector('.callscr');
  if (!el) {
    el = document.createElement('div'); el.className = 'callscr';
    el.innerHTML = `<video class="remote hidden" autoplay playsinline></video><video class="local hidden" autoplay playsinline muted></video>
      <div class="who"><div class="avatar"></div><div class="nm"></div><div class="st"></div></div><div class="ptip"></div><div class="ctl"></div>`;
    document.body.appendChild(el);
  }
  const c = call || ring;
  el.querySelector('.avatar').innerHTML = avatar(c.uid);
  el.querySelector('.nm').textContent = c.name;
  el.querySelector('.st').innerHTML = esc(status ?? el.querySelector('.st').textContent) + (call?.theirSig != null ? bars(call.theirSig) : '');
  const ctl = el.querySelector('.ctl');
  if (ring && !call) {
    ctl.innerHTML = `<button class="end" data-a="dec" title="Decline">${iconUse('i-end')}</button><button class="ans" data-a="ans" title="Answer">${iconUse(ring.screen ? 'i-screen' : ring.video ? 'i-video' : 'i-call')}</button>`;
  } else if (call.guiding && call.theirScreen) {
    // pointing: only the pointer button (stops it), End call and the pointer colours stay; their screen sits above them
    ctl.innerHTML = `<button data-a="guide" class="off" title="Stop pointing">${iconUse('i-point')}</button>
      <button data-a="fs" title="Full screen">${iconUse('i-full')}</button>
      <button class="end" data-a="end" title="End call">${iconUse('i-end')}</button>
      <div class="pcolors">${PT_COLORS.map((c) => `<i data-c="${c}" class="${c === ptColor() ? 'on' : ''}" style="background:${c}" title="Pointer colour"></i>`).join('')}</div>`;
    ctl.querySelectorAll('.pcolors i').forEach((i) => { i.onclick = () => { localStorage.setItem(PT_KEY, i.dataset.c); callScreen(); }; });
  } else {
    const canShare = !!navigator.mediaDevices?.getDisplayMedia && call.pc && (call.sharing || canShareTo(chats.find((x) => x.id === call.chat)));
    ctl.innerHTML = `<button data-a="mic" class="${call.micOn ? '' : 'off'}" title="Microphone">${iconUse(call.micOn ? 'i-mic' : 'i-micoff')}</button>
      <button data-a="cam" class="${call.camOn ? '' : 'off'}" title="Camera">${iconUse(call.camOn ? 'i-video' : 'i-videooff')}</button>
      ${canShare ? `<button data-a="share" class="${call.sharing ? 'off' : ''}" title="${call.sharing ? 'Stop sharing your screen' : 'Share your screen'}">${iconUse('i-screen')}</button>` : ''}
      ${call.theirScreen ? `<button data-a="guide" class="${call.guiding ? 'off' : ''}" title="${call.guiding ? 'Stop pointing' : 'Point at their screen (asks them first)'}">${iconUse('i-point')}</button>
        <button data-a="fs" title="Full screen">${iconUse('i-full')}</button>` : ''}
      <button data-a="dev" title="Microphone and speaker">${iconUse('i-gear')}</button>
      <button class="end" data-a="end" title="End call">${iconUse('i-end')}</button>`;
  }
  ctl.querySelectorAll('button').forEach((b) => { b.onclick = () => callAction(b.dataset.a); });
  el.querySelector('.ptip').textContent = call?.guiding && call?.theirScreen ? `Click to show ${call.name} where to click` : '';
  const theirVideo = call?.theirVideo;
  el.classList.toggle('vid', !!theirVideo);
  el.querySelector('.remote').classList.toggle('hidden', !theirVideo);
  el.querySelector('.local').classList.toggle('hidden', !(call?.camOn || call?.sharing));
  if (el.classList.contains('guiding') !== !!call?.guiding) requestAnimationFrame(() => refreshRemote());
  el.classList.toggle('guiding', !!call?.guiding);
  el.classList.toggle('guided', !!(call?.guidedBy && call?.sharing));
  el.classList.toggle('theirscreen', !!call?.theirScreen);
  el.querySelector('.remote').onclick = (e) => { if (call?.guiding) pointAt(e); };
}
// Firefox can stop drawing a call's video after its size changes (the pointing layout, full screen) while frames still
// arrive: hand the stream to the player again (Chrome / Edge don't need it)
function refreshRemote() {
  const v = document.querySelector('.callscr .remote');
  if (!IS_FIREFOX || !v || !call?.remote) return;
  call.refreshedAt = Date.now();
  v.srcObject = null; v.srcObject = call.remote;
  v.play().catch(() => {});
}
// …and if it stops anyway: frames decoded but none drawn for 2 s → the same
async function watchRemote(c0) {
  const v = document.querySelector('.callscr .remote');
  if (!IS_FIREFOX || !v || !c0.theirVideo || v.classList.contains('hidden') || !c0.pc) return;
  let dec = null;
  try { (await c0.pc.getStats()).forEach((r) => { if (r.type === 'inbound-rtp' && r.kind === 'video') dec = r.framesDecoded; }); } catch {}
  const painted = v.mozPaintedFrames ?? v.getVideoPlaybackQuality?.().totalVideoFrames;
  if (dec == null || painted == null) return;
  const w = c0.watch2 || (c0.watch2 = { dec, painted, at: Date.now() });
  if (painted !== w.painted || dec < w.dec) { c0.watch2 = { dec, painted, at: Date.now() }; return; }
  if (dec - w.dec >= 3 && Date.now() - w.at >= 2000 && Date.now() - (c0.refreshedAt || 0) > 5000) { refreshRemote(); c0.watch2 = null; }
}
// only when a debug build of the app asks (dgOn): what this browser receives and draws, for its log
async function sendDiag(c0) {
  try {
    const v = document.querySelector('.callscr .remote');
    const st = await c0.pc.getStats();
    let i = null, cp = null;
    st.forEach((r) => { if (r.type === 'inbound-rtp' && r.kind === 'video') i = r; if (r.type === 'candidate-pair' && r.nominated) cp = r; });
    const pick = (o, ks) => Object.fromEntries(ks.filter((k) => o && o[k] !== undefined).map((k) => [k, o[k]]));
    const r = v?.getBoundingClientRect();
    ctlSend({ dg: {
      ua: navigator.userAgent.replace(/^.*\) /, ''), codec: i && st.get(i.codecId)?.mimeType,
      ...pick(i, ['framesReceived', 'framesDecoded', 'framesDropped', 'keyFramesDecoded', 'frameWidth', 'frameHeight', 'framesPerSecond', 'packetsReceived',
        'packetsLost', 'bytesReceived', 'nackCount', 'pliCount', 'firCount', 'freezeCount', 'totalFreezesDuration', 'jitter', 'decoderImplementation']),
      rtt: cp?.currentRoundTripTime, painted: v?.mozPaintedFrames ?? v?.getVideoPlaybackQuality?.().totalVideoFrames,
      vw: v?.videoWidth, vh: v?.videoHeight, box: r ? `${Math.round(r.width)}x${Math.round(r.height)}` : null, ready: v?.readyState, paused: v?.paused,
      hidden: v?.classList.contains('hidden'), guiding: !!c0.guiding, docHidden: document.hidden, refreshed: c0.refreshedAt || 0,
    } });
  } catch {}
}
function bars(n) {
  const col = n <= 1 ? '#E53935' : n === 2 ? '#F9A825' : '#43A047';
  return `<span class="bars4">${[1, 2, 3, 4].map((k) => `<i style="height:${k * 25}%;${k <= n ? `background:${col}` : ''}"></i>`).join('')}</span>`;
}
function closeCallScreen(text) {
  const el = document.querySelector('.callscr');
  if (!el) return;
  if (text) { el.querySelector('.st').textContent = text; el.querySelector('.ctl').innerHTML = ''; setTimeout(() => el.remove(), 2200); } else el.remove();
}

async function callAction(a) {
  if (a === 'ans') return answerRing();
  if (a === 'dec') { send({ k: 'cdec', id: ring.id }); stopRing(); closeCallScreen(); ring = null; return; }
  if (!call) return;
  if (a === 'end') {
    if (call.id) send({ k: 'cend', id: call.id }); else call.cancelled = true;
    teardown(); closeCallScreen('Call ended'); return;
  }
  if (a === 'share') return call.sharing ? stopShare() : startShare();
  if (a === 'dev') return devicesDialog();
  if (a === 'fs') {
    // their shared screen as big as the computer allows (Esc or the button again leaves it)
    const el = document.querySelector('.callscr');
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else el?.requestFullscreen?.().catch(() => {});
    return;
  }
  if (a === 'guide') {
    if (call.guiding) { call.guiding = false; ctlSend({ gd: 'off' }); callScreen(); return; }
    ctlSend({ gd: 'ask' }); toast(`Asking ${call.name} to let you point at their screen…`); return;
  }
  if (a === 'mic') { call.micOn = !call.micOn; call.local?.getAudioTracks().forEach((t) => { t.enabled = call.micOn; }); callScreen(); }
  if (a === 'cam') {
    call.camOn = !call.camOn;
    if (call.camOn && !call.local?.getVideoTracks().length) {
      try {
        const v = await navigator.mediaDevices.getUserMedia({ video: true });
        const t = v.getVideoTracks()[0];
        call.local.addTrack(t);
        const tr = call.pc?.getTransceivers().find((x) => x.receiver.track?.kind === 'video');
        if (tr) { tr.direction = 'sendrecv'; await tr.sender.replaceTrack(t); }
      } catch { call.camOn = false; toast('Couldn’t turn the camera on'); }
    }
    call.local?.getVideoTracks().forEach((t) => { t.enabled = call.camOn; });
    document.querySelector('.callscr .local').srcObject = call.local;
    sendCtl(); callScreen();
  }
}

// microphone / speaker / camera chosen in this browser (Menu › Call devices, or the gear during a call)
const DEV = 'frostapp-web-devices';
const devPick = () => { try { return JSON.parse(localStorage.getItem(DEV) || '{}'); } catch { return {}; } };
const audioC = () => (devPick().mic ? { deviceId: { ideal: devPick().mic } } : true);
const videoC = () => (devPick().cam ? { deviceId: { ideal: devPick().cam } } : true);
async function getMedia(video) {
  try { return await navigator.mediaDevices.getUserMedia({ audio: audioC(), video: video ? videoC() : false }); } catch (e) {
    if (video) { try { return await navigator.mediaDevices.getUserMedia({ audio: audioC() }); } catch {} }
    throw e;
  }
}
function applySpeaker() {
  const id = devPick().spk;
  const v = document.querySelector('.callscr .remote');
  if (v?.setSinkId && id !== undefined) v.setSinkId(id || '').catch(() => {});
}
async function devicesDialog() {
  let list = await navigator.mediaDevices.enumerateDevices();
  if (!list.some((d) => d.label)) {
    // labels show only once the browser may use the microphone
    try { const t = await navigator.mediaDevices.getUserMedia({ audio: true }); t.getTracks().forEach((x) => x.stop()); list = await navigator.mediaDevices.enumerateDevices(); } catch {}
  }
  const pick = devPick();
  const opts = (kind, cur, def) => `<option value="">${def}</option>` + list.filter((d) => d.kind === kind && d.deviceId && d.deviceId !== 'default')
    .map((d, i) => `<option value="${esc(d.deviceId)}"${d.deviceId === cur ? ' selected' : ''}>${esc(d.label || `${kind} ${i + 1}`)}</option>`).join('');
  const canSpk = 'setSinkId' in HTMLMediaElement.prototype;
  const d = document.createElement('div'); d.className = 'dlg';
  d.innerHTML = `<div class="card"><h3>Call devices</h3>
    <div class="h">Microphone</div><select data-k="mic">${opts('audioinput', pick.mic, 'Computer default')}</select>
    <div class="h">Speaker</div>${canSpk ? `<select data-k="spk">${opts('audiooutput', pick.spk, 'Computer default')}</select>` : '<div style="font-size:13px">This browser plays calls on the computer’s default speaker.</div>'}
    <div class="h">Camera</div><select data-k="cam">${opts('videoinput', pick.cam, 'Computer default')}</select>
    <div class="h">Kept in this browser; changes take effect right away, also during a call.</div>
    <button class="ok">Done</button></div>`;
  d.querySelectorAll('select').forEach((sel) => { sel.onchange = () => { const v = devPick(); v[sel.dataset.k] = sel.value; localStorage.setItem(DEV, JSON.stringify(v)); applyDevice(sel.dataset.k); }; });
  d.querySelector('.ok').onclick = () => d.remove();
  d.onclick = (e) => { if (e.target === d) d.remove(); };
  document.body.appendChild(d);
}
async function applyDevice(k) {
  if (k === 'spk') return applySpeaker();
  if (!call?.pc || !call.local) return;
  try {
    if (k === 'mic') {
      const t = (await navigator.mediaDevices.getUserMedia({ audio: audioC() })).getAudioTracks()[0];
      t.enabled = call.micOn;
      const snd = call.pc.getSenders().find((x) => x.track?.kind === 'audio') || call.pc.getTransceivers().find((x) => x.receiver.track?.kind === 'audio')?.sender;
      await snd?.replaceTrack(t);
      call.local.getAudioTracks().forEach((x) => { call.local.removeTrack(x); x.stop(); }); call.local.addTrack(t);
    } else if (k === 'cam' && call.camOn && !call.sharing) {
      const t = (await navigator.mediaDevices.getUserMedia({ video: videoC() })).getVideoTracks()[0];
      await videoSender()?.replaceTrack(t);
      call.local.getVideoTracks().forEach((x) => { call.local.removeTrack(x); x.stop(); }); call.local.addTrack(t);
      document.querySelector('.callscr .local').srcObject = call.local;
    }
  } catch { toast('Couldn’t switch to that device'); }
}
const videoSender = () => call?.pc?.getTransceivers().find((x) => x.receiver.track?.kind === 'video')?.sender;

// ---------------- screen sharing: the screen replaces the camera on the call's video (as in the app) ----------------
async function startShare() {
  let st;
  try { st = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 15 }, audio: false }); } catch { return; }
  if (!call?.pc) { st.getTracks().forEach((t) => t.stop()); return; }
  const t = st.getVideoTracks()[0];
  // a shared screen stays sharp (text readable) and drops frames when the network is short
  try { t.contentHint = 'detail'; } catch {}
  const tr = call.pc.getTransceivers().find((x) => x.receiver.track?.kind === 'video');
  if (!tr) { st.getTracks().forEach((x) => x.stop()); toast('Couldn’t share your screen'); return; }
  tr.direction = 'sendrecv';
  await tr.sender.replaceTrack(t);
  call.sharing = true; call.screenTrack = t; call.screenSurface = t.getSettings?.().displaySurface || '';
  t.onended = stopShare;
  document.querySelector('.callscr .local').srcObject = st;
  document.querySelector('.callscr .local').style.transform = 'none';
  sendCtl(); callScreen();
}
async function stopShare() {
  if (!call?.sharing) return;
  call.sharing = false; call.guidedBy = false; call.askDlg?.remove(); call.askDlg = null;
  closePointerPip();
  call.screenTrack?.stop(); call.screenTrack = null;
  const cam = call.camOn ? call.local?.getVideoTracks()[0] : null;
  await videoSender()?.replaceTrack(cam || null).catch(() => {});
  const lv = document.querySelector('.callscr .local');
  if (lv) { lv.srcObject = call.local; lv.style.transform = ''; }
  sendCtl(); callScreen();
}

// ---------------- pointing at a shared screen: the viewer asks, the sharer allows; each click shows a breathing dot ----------------
function pointAt(e) {
  const v = e.currentTarget;
  const vw = v.videoWidth, vh = v.videoHeight;
  if (!vw || !vh) return;
  const r = v.getBoundingClientRect();
  const sc = Math.min(r.width / vw, r.height / vh);
  const dw = vw * sc, dh = vh * sc, ox = (r.width - dw) / 2, oy = (r.height - dh) / 2;
  const x = (e.clientX - r.left - ox) / dw, y = (e.clientY - r.top - oy) / dh;
  if (x < 0 || x > 1 || y < 0 || y > 1) return;
  ctlSend({ pt: [Math.round(x * 10000) / 10000, Math.round(y * 10000) / 10000, ptColor()] });
  // their dot comes back in their shared screen when they draw it over it (a phone): then mine isn't drawn too
  if (!call.guideEcho) breathe(e.clientX, e.clientY, ptColor());
}
const PT_KEY = 'frostapp-web-pointer';
const PT_COLORS = ['#FF3B30', '#FFCC00', '#34C759', '#0A84FF', '#AF52DE', '#FFFFFF'];
function ptColor() { const c = localStorage.getItem(PT_KEY); return PT_COLORS.includes(c) ? c : PT_COLORS[0]; }
function breathe(px, py, color, doc = document) {
  const c = /^#[0-9a-f]{6}$/i.test(color || '') ? color : PT_COLORS[0];
  const d = doc.createElement('div'); d.className = 'guidedot';
  d.style.left = `${px}px`; d.style.top = `${py}px`;
  d.style.background = c + '8C'; d.style.boxShadow = `0 0 0 2px ${c}73`;
  if (c.toUpperCase() === '#FFFFFF') d.style.borderColor = '#444';
  (doc.fullscreenElement || doc.body).appendChild(d); // in full screen only that part shows
  setTimeout(() => d.remove(), 1000);
}
// A browser can't draw over other windows, so while they point at my shared screen a small always-on-top window
// (Document Picture-in-Picture: Chrome, Edge) shows my shared screen with their dots, over whatever app I'm in.
// Opened from the Allow click (it needs one); closed when pointing or sharing stops.
const PIP_CSS = `body{margin:0;background:#000;overflow:hidden}video{position:fixed;inset:0;width:100%;height:100%;object-fit:contain}
  .guidedot{position:fixed;width:17px;height:17px;margin:-8.5px 0 0 -8.5px;border-radius:50%;border:1.5px solid #fff;pointer-events:none;
  animation:breathe .5s ease-in-out infinite alternate}@keyframes breathe{from{transform:scale(.75);opacity:.65}to{transform:scale(1.25);opacity:1}}
  .tip{position:fixed;left:0;right:0;top:0;padding:4px 8px;font:12px system-ui,sans-serif;color:#fff;background:rgba(0,0,0,.55);text-align:center}`;
async function openPointerPip() {
  if (!window.documentPictureInPicture || !call?.screenTrack || call.ptPip) return;
  const c0 = call;
  try {
    const st = c0.screenTrack.getSettings?.() || {};
    const ar = st.width && st.height ? st.width / st.height : 16 / 9;
    const w = ar >= 1 ? 440 : 260;
    const pip = await documentPictureInPicture.requestWindow({ width: w, height: Math.round(w / ar) });
    if (call !== c0 || !c0.guidedBy || !c0.screenTrack) { pip.close(); return; }
    c0.ptPip = pip;
    const d = pip.document;
    d.title = 'FrostApp pointer';
    const css = d.createElement('style'); css.textContent = PIP_CSS; d.head.appendChild(css);
    const v = d.createElement('video'); v.autoplay = true; v.muted = true; v.playsInline = true;
    v.srcObject = new MediaStream([c0.screenTrack]);
    d.body.appendChild(v);
    const tip = d.createElement('div'); tip.className = 'tip'; tip.textContent = `${c0.name} points here`; d.body.appendChild(tip);
    setTimeout(() => tip.remove(), 4000);
    pip.addEventListener('pagehide', () => { if (c0.ptPip === pip) c0.ptPip = null; });
  } catch {}
}
function closePointerPip() {
  const p = call?.ptPip;
  if (call) call.ptPip = null;
  try { p?.close(); } catch {}
}
// a dot at (x, y) (0..1 of the picture) on a video, in that video's own window
function dotOn(v, x, y, color) {
  const r = v.getBoundingClientRect();
  const sc = Math.min(r.width / v.videoWidth, r.height / v.videoHeight);
  const dw = v.videoWidth * sc, dh = v.videoHeight * sc;
  breathe(r.left + (r.width - dw) / 2 + x * dw, r.top + (r.height - dh) / 2 + y * dh, color, v.ownerDocument);
}
// a point on my shared screen: shown where it falls on my preview and in the pointer window
function pointed(x, y, color) {
  const pv = call?.ptPip?.document.querySelector('video');
  if (pv?.videoWidth) dotOn(pv, x, y, color);
  const lv = document.querySelector('.callscr .local');
  if (!lv || lv.classList.contains('hidden') || !lv.videoWidth) { if (!pv?.videoWidth) toast(`${call.name} pointed at your screen`); return; }
  dotOn(lv, x, y, color);
}
// a question in the middle of the screen (over the call too)
function ask(text, yes, no, onAnswer) {
  const d = document.createElement('div'); d.className = 'dlg ask';
  d.innerHTML = `<div class="card"><div style="font-size:15px;line-height:1.4">${esc(text)}</div>
    <div class="btns"><button class="no">${esc(no)}</button><button class="yes">${esc(yes)}</button></div></div>`;
  const done = (v) => { d.remove(); onAnswer(v); };
  d.querySelector('.no').onclick = () => done(false);
  d.querySelector('.yes').onclick = () => done(true);
  (document.fullscreenElement || document.body).appendChild(d);
  return d;
}
function ctlSend(o) { if (call?.dc?.readyState === 'open') call.dc.send(JSON.stringify(o)); }

function newPc() {
  const pc = new RTCPeerConnection({ iceServers: [{ urls: call.ice || ['stun:stun.l.google.com:19302'] }] });
  pc.onicecandidate = (e) => { if (e.candidate && call?.id) send({ k: 'csig', id: call.id, t: 'ice', mid: e.candidate.sdpMid || '', idx: e.candidate.sdpMLineIndex || 0, c: e.candidate.candidate }); };
  pc.ontrack = (e) => {
    const v = document.querySelector('.callscr .remote');
    if (!v) return;
    if (!call.remote) { call.remote = new MediaStream(); v.srcObject = call.remote; }
    call.remote.addTrack(e.track);
    applySpeaker();
    v.play().catch(() => {});
  };
  pc.ondatachannel = (e) => attachCtl(e.channel);
  pc.onconnectionstatechange = () => onLink(pc.connectionState);
  return pc;
}
function attachCtl(dc) {
  call.dc = dc;
  dc.onopen = () => { sendCtl(); infoToPhone(); };
  dc.onmessage = (e) => {
    try {
      const o = JSON.parse(e.data);
      if ('sig' in o) call.theirSig = o.sig;
      if ('hold' in o) call.theirHold = o.hold === 1;
      if ('video' in o || 'screen' in o) {
        call.theirVideo = !!(o.video || o.screen);
        const was = call.theirScreen; call.theirScreen = !!o.screen;
        if (was && !call.theirScreen) call.guiding = false;
      }
      if (o.mv === 1 && !call.theirMv) { call.theirMv = true; infoToPhone(); }
      if (o.dgOn === 1) call.diag = true; // a debug build of the app asks for video stats (see sendDiag)
      if (o.hi === 1) sendCtl(); // their call moved to another device of theirs: it needs my state
      // pointing at a shared screen
      if (o.gd === 'ask') {
        if (!call.sharing) ctlSend({ gd: 'no' });
        else {
          const c0 = call;
          c0.askDlg?.remove();
          c0.askDlg = ask(`${c0.name} wants to point at your shared screen to show you where to click. Allow?`, 'Allow', 'Don’t allow', (ok) => {
            c0.askDlg = null;
            if (call !== c0) return;
            if (ok && call.sharing) { call.guidedBy = true; ctlSend({ gd: 'ok' }); openPointerPip(); } else ctlSend({ gd: 'no' });
            callScreen();
          });
        }
      }
      if (o.gd === 'ok') { call.guiding = true; call.guideEcho = !!o.echo; toast('Click on their screen to show them where: they see a dot there'); }
      if (o.gd === 'no') toast(`${call.name} didn’t allow pointing`);
      if (o.gd === 'off') { call.guiding = false; call.guidedBy = false; call.askDlg?.remove(); call.askDlg = null; closePointerPip(); }
      if (Array.isArray(o.pt) && call.guidedBy && call.sharing) pointed(o.pt[0], o.pt[1], o.pt[2]);
      callScreen();
    } catch {}
  };
}
function sendCtl() {
  if (call?.dc?.readyState === 'open') call.dc.send(JSON.stringify({ video: !!call.camOn, screen: !!call.sharing, mv: 1, ...(call.sayHi ? { hi: 1 } : {}), ...(call.mySig != null ? { sig: call.mySig } : {}) }));
  if (call?.dc?.readyState === 'open') call.sayHi = false;
}
// the phone needs to know whether this call can move to it (their app follows moves; the control channel's number)
function infoToPhone() {
  if (call?.id && call.dc) send({ k: 'cstate', id: call.id, s: 'info', mv: !!call.theirMv, ctl: call.dc.id, ...(myRole() ? { setup: myRole() } : {}) });
}
// my encryption (DTLS) role on the call: a device taking the call over keeps it (the other side can't switch roles mid-call)
function myRole() {
  const pc = call?.pc; if (!pc) return null;
  const l = (pc.localDescription?.sdp.match(/a=setup:(\w+)/) || [])[1], r = (pc.remoteDescription?.sdp.match(/a=setup:(\w+)/) || [])[1];
  if (l === 'active' || l === 'passive') return l;
  return r === 'active' ? 'passive' : r === 'passive' ? 'active' : null;
}

async function callGo(m) {
  if (m.move) return moveIn(m);
  if (m.outgoing) {
    if (!call || call.id) return;
    call.id = m.id; call.ice = m.ice;
    if (call.cancelled) { send({ k: 'cend', id: m.id }); teardown(); return; }
  } else {
    if (!ring || ring.id !== m.id) return;
    stopRing();
    call = { id: m.id, chat: m.chat, uid: m.uid, name: m.name, video: m.video, screenOnly: !!m.screen, outgoing: false, pending: [], gen: 0, retries: 0, connected: false,
      camOn: m.video, micOn: !m.screen, ice: m.ice };
    ring = null;
  }
  callScreen(m.outgoing ? 'Calling…' : 'Connecting…');
  try {
    call.local = await getMedia(call.video);
  } catch {
    // a screen share goes on without a microphone
    if (!call?.screenOnly) {
      callErr('FrostApp Web needs your microphone for calls. Allow it in the browser and try again.');
      if (call?.id) send({ k: 'cend', id: call.id });
      teardown(); return;
    }
    call.local = new MediaStream();
  }
  if (!call) return;
  if (call.screenOnly) call.local.getAudioTracks().forEach((t) => { t.enabled = false; });
  call.camOn = call.local.getVideoTracks().length > 0;
  const lv = document.querySelector('.callscr .local');
  lv.srcObject = call.sharing ? call.screenStream : call.local;
  if (call.sharing) lv.style.transform = 'none';
  const pc = call.pc = newPc();
  if (call.outgoing) {
    // as the app: audio, plus a video slot from the start (so the camera can come on later), and the "ctl" channel
    const a0 = call.local.getAudioTracks()[0];
    if (a0) pc.addTrack(a0, call.local); else pc.addTransceiver('audio', { direction: 'sendrecv' });
    const vt = call.sharing ? call.screenTrack : call.local.getVideoTracks()[0];
    if (vt) pc.addTrack(vt, call.sharing ? call.screenStream : call.local); else pc.addTransceiver('video', { direction: 'sendrecv' });
    attachCtl(pc.createDataChannel('ctl'));
    preferVp8(pc);
    const offer = await pc.createOffer();
    await pc.setLocalDescription({ type: 'offer', sdp: noTcc(offer.sdp) });
    send({ k: 'csig', id: call.id, t: 'offer', sdp: pc.localDescription.sdp });
  } else {
    await pc.setRemoteDescription({ type: 'offer', sdp: noTcc(m.offer) });
    const trs = pc.getTransceivers();
    const at = trs.find((t) => t.receiver.track?.kind === 'audio'), vtr = trs.find((t) => t.receiver.track?.kind === 'video');
    const a0 = call.local.getAudioTracks()[0];
    if (at) { at.direction = 'sendrecv'; if (a0) await at.sender.replaceTrack(a0); }
    const vt = call.local.getVideoTracks()[0];
    if (vtr) { vtr.direction = 'sendrecv'; if (vt) await vtr.sender.replaceTrack(vt); }
    preferVp8(pc);
    const ans = await pc.createAnswer();
    await pc.setLocalDescription(ans);
    send({ k: 'csig', id: call.id, t: 'answer', sdp: pc.localDescription.sdp });
    flushIce();
    startConnecting();
  }
  callScreen();
}
// "Switch to this computer": a fresh connection that the other person's side switches to (the phone lets go once it's up)
async function moveIn(m) {
  if (call) return;
  pcallInfo = null; renderPcall();
  call = { id: m.id, chat: m.chat, uid: m.uid, name: m.name, video: m.video, outgoing: m.outgoing, pending: [], gen: 0, retries: 0, connected: false,
    camOn: m.video, micOn: true, ice: m.ice, moving: m.move.gen, theirMv: true, sayHi: true, moveSetup: m.move.setup, connectedAt: m.since ? m.since - phoneOffset : Date.now() };
  callScreen('Switching the call to this computer…');
  try { call.local = await getMedia(call.video); } catch {
    callErr('FrostApp Web needs your microphone for calls. Allow it in the browser and try again.');
    send({ k: 'cstate', id: m.id, s: 'failed' }); teardown(); return;
  }
  if (!call) return;
  call.camOn = call.local.getVideoTracks().length > 0;
  document.querySelector('.callscr .local').srcObject = call.local;
  call.pc = newPc();
  attachCtl(call.pc.createDataChannel('ctl', { negotiated: true, id: m.move.ctl }));
  send({ k: 'csig', id: call.id, t: 'mvask', gen: call.moving });
  callScreen();
}
// the other side's fresh offer for this device (a switch here, or taking the call back after the phone couldn't)
async function takeMoveOffer(m) {
  const pc = call.pc;
  call.moving = 0;
  await pc.setRemoteDescription({ type: 'offer', sdp: noTcc(m.sdp) });
  const trs = pc.getTransceivers();
  const at = trs.find((t) => t.receiver.track?.kind === 'audio'), vtr = trs.find((t) => t.receiver.track?.kind === 'video');
  if (at && !at.sender.track) { at.direction = 'sendrecv'; await at.sender.replaceTrack(call.local.getAudioTracks()[0]); }
  const vt = call.sharing ? call.screenTrack : call.local.getVideoTracks()[0];
  if (vtr) { vtr.direction = 'sendrecv'; if (vt && !vtr.sender.track) await vtr.sender.replaceTrack(vt); }
  preferVp8(pc);
  const a = await pc.createAnswer();
  // the same encryption role my phone had on this call
  const su = call.moveSetup; call.moveSetup = null;
  await pc.setLocalDescription(su === 'active' || su === 'passive' ? { type: 'answer', sdp: a.sdp.replace(/a=setup:(active|passive)/g, 'a=setup:' + su) } : a);
  send({ k: 'csig', id: call.id, t: 'mvanswer', sdp: pc.localDescription.sdp, gen: m.gen });
  flushIce();
  applySpeaker();
}

// Firefox decodes phones' hardware H.264 badly (the picture freezes after a while): ask for VP8, which it decodes natively
// and every phone can send. Chrome / Edge keep the phone's own choice.
const IS_FIREFOX = /firefox/i.test(navigator.userAgent);
// Firefox's transport-cc feedback makes the phone's bandwidth estimate sink whenever the picture is still (a shared
// screen) until the phone's video pauses and the picture freezes: leave transport-cc out for Firefox, so the phone
// goes by Firefox's REMB reports, which stay steady. Used on every offer made or taken here.
function noTcc(sdp) { return IS_FIREFOX ? sdp.split('\r\n').filter((l) => !/transport-cc|transport-wide-cc/.test(l)).join('\r\n') : sdp; }
function preferVp8(pc) {
  if (!IS_FIREFOX || !window.RTCRtpReceiver?.getCapabilities) return;
  try {
    const all = RTCRtpReceiver.getCapabilities('video')?.codecs || [];
    const vp8 = all.filter((c) => /vp8/i.test(c.mimeType));
    if (!vp8.length) return;
    const order = [...vp8, ...all.filter((c) => !/vp8/i.test(c.mimeType))];
    pc.getTransceivers().forEach((t) => {
      const k = t.receiver.track?.kind;
      if (k === 'video' && t.setCodecPreferences && t.currentDirection !== 'stopped') t.setCodecPreferences(order);
    });
  } catch {}
}
function flushIce() { const p = call.pending; call.pending = []; p.forEach((c) => call.pc.addIceCandidate(c).catch(() => {})); }

async function callSignal(m) {
  if (!call || m.id !== call.id || !call.pc) return;
  const pc = call.pc;
  switch (m.t) {
    case 'ringing': callScreen('Ringing…'); break;
    case 'answer':
      await pc.setRemoteDescription({ type: 'answer', sdp: m.sdp }).catch(() => {});
      callScreen('Connecting…'); flushIce(); startConnecting(); break;
    case 'ice': {
      const c = { candidate: m.c, sdpMid: m.mid || null, sdpMLineIndex: m.idx };
      // after a fresh offer of mine, their candidates wait for the answer that goes with them
      if (pc.remoteDescription && pc.signalingState !== 'have-local-offer') pc.addIceCandidate(c).catch(() => {}); else call.pending.push(c);
      break;
    }
    case 'restart': if (call.outgoing && m.gen > call.gen) freshAttempt(true); break;
    case 'reoffer':
      if (!call.outgoing && m.gen > call.gen) {
        call.gen = m.gen;
        await pc.setRemoteDescription({ type: 'offer', sdp: noTcc(m.sdp) });
        const a = await pc.createAnswer(); await pc.setLocalDescription(a);
        send({ k: 'csig', id: call.id, t: 'reanswer', sdp: pc.localDescription.sdp, gen: m.gen });
      }
      break;
    case 'reanswer': if (call.outgoing && m.gen === call.gen) { await pc.setRemoteDescription({ type: 'answer', sdp: m.sdp }).catch(() => {}); flushIce(); } break;
    // moving calls: mine to/from the phone (mvoffer, mvback), or the other person's to their other device (mvask, mvanswer)
    case 'mvoffer': if (m.gen === call.moving) takeMoveOffer(m).catch(() => send({ k: 'cstate', id: call.id, s: 'failed' })); break;
    case 'mvback': call.moving = m.gen; callScreen('Reconnecting…'); send({ k: 'csig', id: call.id, t: 'mvask', gen: m.gen }); break;
    case 'mvask':
      if (m.gen > (call.theirMove || 0)) {
        call.theirMove = m.gen;
        try {
          const o = await pc.createOffer({ iceRestart: true }); await pc.setLocalDescription({ type: 'offer', sdp: noTcc(o.sdp) });
          send({ k: 'csig', id: call.id, t: 'mvoffer', sdp: pc.localDescription.sdp, gen: m.gen });
        } catch {}
      }
      break;
    case 'mvanswer': if (m.gen === call.theirMove && pc.signalingState === 'have-local-offer') { await pc.setRemoteDescription({ type: 'answer', sdp: m.sdp }).catch(() => {}); flushIce(); } break;
  }
}
// only the calling side makes a fresh attempt; the answering side asks for one
// (while connected only to bring back a dropped connection, or when the other side asks: force)
async function freshAttempt(force) {
  if (!call || (call.connected && !call.lostAt && !force)) return;
  if (!call.outgoing) { send({ k: 'csig', id: call.id, t: 'restart', gen: call.gen + 1 }); return; }
  if (Date.now() - (call.restartAt || 0) < 1000) return;
  call.restartAt = Date.now();
  const gen = call.gen + 1;
  try {
    const o = await call.pc.createOffer({ iceRestart: true });
    await call.pc.setLocalDescription({ type: 'offer', sdp: noTcc(o.sdp) });
    call.gen = gen;
    send({ k: 'csig', id: call.id, t: 'reoffer', sdp: call.pc.localDescription.sdp, gen });
  } catch {}
}
function startConnecting() {
  const c0 = call;
  setTimeout(() => { if (call === c0 && !c0.connected) freshAttempt(); }, 2500);
  watchAttempt(15000);
}
function watchAttempt(ms) {
  const c0 = call;
  clearTimeout(c0.watch);
  c0.watch = setTimeout(() => {
    if (call !== c0 || c0.connected) return;
    if (c0.retries < 3) { c0.retries++; freshAttempt(); watchAttempt(10000); return; }
    const blocked = c0.pc?.iceConnectionState === 'failed';
    send({ k: 'cstate', id: c0.id, s: 'failed', blocked });
  }, ms);
}
function onLink(state) {
  if (!call) return;
  if (state === 'connected') {
    if (!call.connected) { call.connected = true; call.connectedAt = call.connectedAt || Date.now(); send({ k: 'cstate', id: call.id, s: 'connected' }); infoToPhone(); }
    call.moving = 0;
    call.lostAt = 0; (call.lost || []).forEach(clearTimeout); call.lost = [];
    callScreen('');
    tickCall();
  } else if (state === 'failed' && call.moving) {
    send({ k: 'cstate', id: call.id, s: 'failed' });
  } else if ((state === 'disconnected' || state === 'failed') && call.connected && !call.moving) {
    // a connected call that drops: fresh attempts (a new path); it ends only when none got through in time
    if (call.lostAt) return;
    callScreen('Reconnecting…');
    const c0 = call, at = Date.now();
    c0.lostAt = at;
    const still = () => call === c0 && c0.lostAt === at;
    c0.lost = [2000, 8000, 14000].map((ms) => setTimeout(() => { if (still()) freshAttempt(); }, ms));
    c0.lost.push(setTimeout(() => { if (still()) { send({ k: 'cend', id: c0.id }); teardown(); closeCallScreen('Call ended'); } }, 20000));
  } else if (state === 'failed' && !call.connected && call.retries < 3) { call.retries++; freshAttempt(); watchAttempt(10000); }
}
let beepCtx = null;
function holdBeep() {
  try {
    beepCtx ||= new AudioContext();
    [0, 0.35].forEach((at) => {
      const o = beepCtx.createOscillator(), g = beepCtx.createGain();
      o.frequency.value = 800; g.gain.value = 0.06;
      o.connect(g).connect(beepCtx.destination);
      o.start(beepCtx.currentTime + at); o.stop(beepCtx.currentTime + at + 0.12);
    });
  } catch {}
}
function tickCall() {
  const c0 = call;
  clearInterval(c0.tick);
  c0.tick = setInterval(async () => {
    if (call !== c0) { clearInterval(c0.tick); return; }
    const s = Math.floor((Date.now() - c0.connectedAt) / 1000);
    const st = document.querySelector('.callscr .st');
    if (st && c0.pc.connectionState === 'connected') st.innerHTML = c0.theirHold
      ? `On hold · ${esc(c0.name)} is on another call`
      : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}${c0.theirSig != null ? bars(c0.theirSig) : ''}`;
    watchRemote(c0);
    if (c0.diag && s % 2 === 0) sendDiag(c0);
    // they're on another call: a soft double beep every few seconds
    if (c0.theirHold && s % 4 === 0) holdBeep();
    // my signal bars, from the connection's round trip (sent to them over "ctl", as the app does)
    if (s % 5 === 0) {
      try {
        const stats = await c0.pc.getStats();
        let rtt = null;
        stats.forEach((r) => { if (r.type === 'candidate-pair' && r.nominated && r.currentRoundTripTime != null) rtt = r.currentRoundTripTime; });
        if (rtt != null) { const b = rtt < 0.15 ? 4 : rtt < 0.3 ? 3 : rtt < 0.6 ? 2 : 1; if (b !== c0.mySig) { c0.mySig = b; sendCtl(); } }
      } catch {}
    }
  }, 1000);
}
function teardown() {
  if (!call) return;
  call.askDlg?.remove();
  closePointerPip();
  call.screenTrack?.stop();
  clearTimeout(call.watch); (call.lost || []).forEach(clearTimeout); clearInterval(call.tick);
  try { call.pc?.close(); } catch {}
  call.local?.getTracks().forEach((t) => t.stop());
  call = null;
  renderPcall();
}
function callEnded(m) {
  if (!call || (m.id && call.id !== m.id)) return;
  teardown(); closeCallScreen(m.text || 'Call ended');
}
// the phone is taking this call over
function callMoving(id) { if (call?.id === id) { call.movingOut = true; callScreen('Switching the call to your phone…'); } }

// ---------------- the phone's own call: "On a call on your phone · Switch to this computer" ----------------
let pcallInfo = null;
function renderPcall() {
  const el = $('pcall');
  const p = pcallInfo;
  el.classList.toggle('hidden', !p || !!call);
  if (!p || call) return;
  const t = p.since ? Math.max(0, Math.floor((phoneNow() - p.since) / 1000)) : null;
  el.innerHTML = `<svg><use href="#i-call"/></svg><span>${p.since ? `On a call with ${esc(p.name)} on your phone · ${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}` : `Calling ${esc(p.name)} on your phone`}</span>${
    p.can ? '<button id="pcalltake">Switch to this computer</button>' : ''}`;
  $('pcalltake')?.addEventListener('click', () => { $('pcalltake').disabled = true; $('pcalltake').textContent = 'Switching…'; send({ k: 'ctake', id: p.id }); });
}
setInterval(() => { if (pcallInfo && !$('pcalltake')?.disabled) renderPcall(); }, 1000);
function callErr(msg) {
  toast(msg || 'Couldn’t make the call');
  if (ring?.answered && !call) { ring = null; closeCallScreen(); }
  if (call && !call.connected) { teardown(); closeCallScreen(); }
}

// a call ringing on the phone rings here too: answer here, or decline
function incomingRing(m) {
  if (call || (ring && ring.id === m.id)) return;
  ring = { id: m.id, chat: m.chat, uid: m.uid, name: m.name, video: m.video, screen: !!m.screen };
  callScreen(m.screen ? 'Wants to share their screen' : `Incoming ${m.video ? 'video' : 'voice'} call`);
  startRing();
  // a pop-up on the computer whenever this page isn't in front (another window, minimised, another tab); it stays until
  // the ringing stops, and clicking it brings FrostApp Web forward to answer
  if ((document.hidden || !document.hasFocus()) && 'Notification' in window && Notification.permission === 'granted') {
    try {
      const n = new Notification('FrostApp', { body: m.screen ? 'Wants to share their screen' : `Incoming ${m.video ? 'video' : 'voice'} call`,
        icon: '../icon.svg', tag: 'frostapp-call', requireInteraction: true });
      n.onclick = () => { window.focus(); n.close(); };
      ring.note = n;
    } catch {}
  }
}
// once, after linking: offer the pop-ups for incoming calls (the browser asks only after a click)
function offerNotifications() {
  if (!('Notification' in window) || Notification.permission !== 'default' || localStorage.getItem('frostapp-notif-asked')) return;
  localStorage.setItem('frostapp-notif-asked', '1');
  ask('Show a pop-up on this computer for incoming calls (and new messages) when FrostApp Web isn’t in front? It never shows what a message says.',
    'Allow', 'Not now', async (ok) => {
      if (!ok) return;
      const p = await Notification.requestPermission();
      toast(p === 'granted' ? 'Pop-ups are on' : 'Pop-ups are off: turn them on in the browser’s site settings');
    });
}
function ringEnded(id) {
  if (!ring || ring.id !== id || ring.answered) return; // answered here: the phone stopped ringing for us
  stopRing(); ring = null;
  if (!call) closeCallScreen();
}
function answerRing() {
  if (!ring) return;
  stopRing();
  ring.answered = true;
  callScreen('Connecting…');
  document.querySelector('.callscr .ctl').innerHTML = '';
  send({ k: 'cans', id: ring.id });
  const r0 = ring;
  setTimeout(() => { if (ring === r0 && !call) { ring = null; closeCallScreen('That call has ended'); } }, 20000);
}
let ringCtx = null;
function startRing() {
  stopRing();
  try {
    ringCtx = new AudioContext();
    const beep = () => {
      if (!ringCtx) return;
      [0, 0.4].forEach((d) => {
        const o = ringCtx.createOscillator(), g = ringCtx.createGain();
        o.frequency.value = 440; o.connect(g); g.connect(ringCtx.destination);
        g.gain.setValueAtTime(0.15, ringCtx.currentTime + d); g.gain.setValueAtTime(0, ringCtx.currentTime + d + 0.3);
        o.start(ringCtx.currentTime + d); o.stop(ringCtx.currentTime + d + 0.32);
      });
    };
    beep(); ringCtx.iv = setInterval(beep, 2500);
  } catch {}
}
function stopRing() { try { ring?.note?.close(); } catch {} if (ringCtx) { clearInterval(ringCtx.iv); ringCtx.close().catch(() => {}); ringCtx = null; } }
window.addEventListener('beforeunload', () => { if (call?.id) send({ k: 'cend', id: call.id }); });
// full screen in or out resizes their video too
document.addEventListener('fullscreenchange', () => { if (call) requestAnimationFrame(() => refreshRemote()); });
