'use strict';
// ============================================================================
// signin.js — signing in to a home app with your home account.
// Shared by the home apps (NetBoot, Arcade, Podcasts, Wiki, Network, Backups,
// Accounts). Each app keeps its own copy of this file, so each can be
// installed and run on its own.
//
// Where a sign-in is checked, in order:
//  1. Accounts (ACCOUNTS_URL set). The Accounts app keeps the list of people
//     and which apps each may use. This app "joins" Accounts once (the
//     administrator allows it on Accounts' Apps page), then:
//       - each sign-in is checked by Accounts (POST /api/auth/check), which
//         also says whether this person may use this app, and as what
//         (user or administrator);
//       - every few minutes the app copies the list of people who may use
//         it, with a scrambled (scrypt) copy of each password, into
//         signin.json. If Accounts is switched off, sign-ins are checked
//         against that copy, so the app keeps working on its own with the
//         same user names and passwords. People removed in Accounts are
//         signed out here at the next copy.
//  2. WebMail (WEBMAIL_URL set): POST WEBMAIL_URL/api/auth/check, as before
//     Accounts existed. "admin" with the WebMail admin password signs in as
//     the administrator; anyone else with their WebMail user name (or
//     address) and password. If WebMail can't be reached, anyone who signed
//     in here in the last 30 days can still sign in (checked against a
//     scrambled copy of their password kept after each good sign-in).
//  3. On its own (neither set): the first visit shows a welcome screen
//     (/welcome) that explains the app and offers two ways to start: an
//     admin password just for this app, or the address of an Accounts app
//     to sign in with home accounts instead (saved in signin.json). After
//     the admin password, a "what next" list (the app's welcome.next).
//
// One-time passwords (made in Accounts) work in every app: Accounts answers
// "choose-password", and the app's sign-in page asks the person to choose
// their own password right there (POST /login/choose), which it sends to
// Accounts (POST /api/auth/choose). WebMail isn't needed for it.
//
// For other apps that want to use Accounts, the API is documented in the
// Accounts API repository: https://github.com/Dalexen/gracechurch-accounts-api
// The password itself only ever goes to this app and on to Accounts or
// WebMail; nothing stores it unscrambled.
//
// Sign-ins are kept in sessions.json, so restarting or updating the app
// doesn't sign anyone out. The file holds only a SHA-256 of each session id,
// so the file alone can't be turned back into a working cookie.
// "Remember this computer" (a box on the sign-in page) keeps a sign-in for
// 30 days on that browser; otherwise it ends after 12 hours without a visit.
//
// Passwords are never stored: only scrypt "verifiers" (a random salt and a
// slow one-way hash), here and in Accounts.
//
// Accounts is found by itself: on the first-use screen, an Accounts app on
// the same server (or the address in ACCOUNTS_URL) is offered with one button.
//
// Updates (lib/updates.js, optional): administrators get an Updates link in
// the header and the /updates page.
// ============================================================================
const crypto = require('crypto'); // random ids, scrypt, constant-time compare
const fs = require('fs');         // the small signin.json file
const path = require('path');     // building its path

const OFFLINE_DAYS = 30;            // how long a remembered sign-in works while WebMail is unreachable
const IDLE_MS = 12 * 3600e3;        // signed out after 12 hours without a visit…
const REMEMBER_MS = 30 * 864e5;     // …or after 30 days with "Remember this computer"
const TRY_LIMIT = 8;                // wrong passwords allowed per address and name…
const TRY_WINDOW_MS = 5 * 60e3;     // …in five minutes
const SYNC_MS = 5 * 60e3;           // how often the list of people is copied from Accounts

// HTML-escape a value for safe use in a page.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Turn the Cookie header ("a=1; b=2") into { a: '1', b: '2' }.
function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* a garbled cookie: skip it */ }
    }
  }
  return out;
}

// Scramble a password with a random salt (scrypt). Returns { salt, hash } in hex.
function scryptHash(pw) {
  const salt = crypto.randomBytes(16);
  return { salt: salt.toString('hex'), hash: crypto.scryptSync(String(pw), salt, 32).toString('hex') };
}
// True if `pw` matches a { salt, hash } made by scryptHash.
function scryptVerify(pw, rec) {
  if (!rec || !rec.salt || !rec.hash) return false;
  const got = crypto.scryptSync(String(pw), Buffer.from(rec.salt, 'hex'), 32);
  const want = Buffer.from(rec.hash, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

// Read a POSTed HTML form (application/x-www-form-urlencoded), at most 16 KB.
function readForm(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 16384) { reject(new Error('Too much data')); req.destroy(); } });
    req.on('end', () => resolve(Object.fromEntries(new URLSearchParams(body))));
    req.on('error', reject);
  });
}

// Only allow going back to a page of this app after signing in (never another site).
const safeNext = (n) => (n && n.startsWith('/') && !n.startsWith('//') && !n.startsWith('/\\') ? n : '/');

// Make the sign-in helper for one app.
//   appName     shown on the sign-in page, e.g. "Arcade"
//   appId       this app's short name for Accounts, e.g. "arcade"
//   cookie      session cookie name, different for each app on the same server, e.g. "ra_session"
//   dataDir     folder for signin.json (remembered sign-ins, local password, the copy from Accounts)
//   accountsUrl e.g. "http://192.168.12.220:8094"; empty = not using Accounts
//   webmailUrl  e.g. "http://192.168.12.147:8085"; empty = not using WebMail
//   adminOnly   true = only administrators may use this app
//   page(title, innerHtml)  wraps a small form in the app's sign-in page design
//   onSignIn(user, password)  optional: called after each good sign-in (Backups uses it)
//   verify(username, password)  optional: check sign-ins with this instead (Accounts itself uses it);
//               returns { ok: true, user } or { ok: false, error }
//   intro       optional: the sign-in page's first line (HTML, or a function returning it), for the "verify" kind of sign-in
//   welcome     optional: the first-use screens when the app runs on its own:
//               { about: 'HTML: what this app does', next: [{ href, label, text }] }
//   updates     optional: { repo: 'Dalexen/…' } to offer over-the-air updates (lib/updates.js)
//   homeUrl     optional: the landing page's address (default: Accounts' /home, when using Accounts)
function create({ appName, appId = '', cookie, dataDir, webmailUrl = '', accountsUrl = '', adminOnly = false, page, onSignIn = null, verify = null, intro: customIntro = '', welcome = {}, updates: updatesOpt = null, homeUrl = '', canRestart }) {
  const file = path.join(dataDir, 'signin.json');
  const sessionFile = path.join(dataDir, 'sessions.json');
  const sessions = new Map();   // SHA-256 of a session id → { username, displayName, email, admin, seen }
  const tries = new Map();      // rate-limit key → [times of wrong passwords]
  const choosing = new Map();   // one-time password sign-ins waiting for a new password: id → { username, password, next, at }
  const csrfCookie = cookie + '_csrf';
  const id = appId || String(appName || 'app').toLowerCase().replace(/[^a-z0-9]+/g, '-');

  // The settings file:
  //   local:       { salt, hash } of this app's own admin password, or null
  //   accountsUrl: an Accounts address chosen on the welcome screen (ACCOUNTS_URL wins)
  //   welcomed:    true once the "what next" list was shown
  //   cache:       { name: { salt, hash, at, user } }  remembered WebMail sign-ins
  //   accounts:    { id, key, status, people: [...], syncedAt, error }  this app's link to Accounts
  let state;
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { state = {}; }
  state = { local: state.local || null, accountsUrl: state.accountsUrl || '', welcomed: Boolean(state.welcomed), cache: state.cache || {}, accounts: state.accounts || {} };
  const clean = (u) => String(u || '').trim().replace(/\/+$/, '');
  const base = clean(webmailUrl);
  let accBase = clean(accountsUrl) || clean(state.accountsUrl);
  let mode = verify ? 'custom' : accBase ? 'accounts' : base ? 'webmail' : 'local';
  function save() {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify(state, null, 2), { mode: 0o600 }); // only this app can read it
    fs.renameSync(file + '.tmp', file);                                               // replace in one step
  }

  // ---- rate limiting ----
  function limited(key) {
    const now = Date.now();
    const list = (tries.get(key) || []).filter((t) => now - t < TRY_WINDOW_MS);
    tries.set(key, list);
    return list.length >= TRY_LIMIT;
  }
  function failed(key) { tries.set(key, [...(tries.get(key) || []), Date.now()]); }

  // ---- CSRF: a random token in a cookie that each form must send back ----
  function csrf(req, res) {
    let t = parseCookies(req.headers.cookie)[csrfCookie];
    if (!t) {
      t = crypto.randomBytes(18).toString('base64url');
      const prev = res.getHeader('Set-Cookie');
      res.setHeader('Set-Cookie', [...(prev ? [].concat(prev) : []), `${csrfCookie}=${t}; Path=/; SameSite=Lax`]);
    }
    return t;
  }
  function csrfOk(req, value) {
    const t = parseCookies(req.headers.cookie)[csrfCookie];
    return Boolean(t && value && t.length === String(value).length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(String(value))));
  }

  // ---- Accounts: joining, copying the list of people, checking sign-ins ----
  const acc = state.accounts;

  // Talk to Accounts with this app's key. Returns { reachable: false } if it
  // can't be asked right now, else { reachable: true, status, ...answer }.
  async function accountsCall(method, p, body) {
    let r;
    try {
      r = await fetch(accBase + p, {
        method,
        headers: { 'Content-Type': 'application/json', ...(acc.key ? { Authorization: `Bearer ${acc.id}.${acc.key}` } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(8000),             // give up after 8 seconds
      });
    } catch { return { reachable: false }; }
    if (r.status >= 500 || r.status === 404) return { reachable: false };
    const j = await r.json().catch(() => ({}));
    return { reachable: true, status: r.status, ...j };
  }

  // Ask to join Accounts (once; the administrator allows it on Accounts' Apps
  // page). The key is made here and never leaves this app: Accounts only
  // gets a SHA-256 of it.
  async function join() {
    if (!acc.key) {
      acc.id = crypto.randomBytes(6).toString('hex');
      acc.key = crypto.randomBytes(32).toString('base64url');
      acc.status = 'new';
      save();
    }
    const r = await accountsCall('POST', '/api/apps/join', { id: acc.id, app: id, name: appName, keyHash: sha256(acc.key) });
    if (!r.reachable) { acc.error = "Accounts can't be reached."; return; }
    if (r.status === 409) {                            // Accounts knows this id with another key: start again
      acc.key = ''; acc.status = 'new'; save();
      return;
    }
    acc.status = r.appStatus || 'pending';
    acc.error = r.status >= 400 ? (r.error || 'Accounts refused.') : '';
    save();
  }

  // Copy the list of people who may use this app (with scrambled passwords).
  async function sync() {
    if (mode !== 'accounts') return;
    if (!acc.key || acc.status === 'new') { await join(); if (!acc.key) await join(); }
    const r = await accountsCall('GET', '/api/directory');
    if (!r.reachable) { acc.error = "Accounts can't be reached."; return; }
    if (r.status === 401) {                            // Accounts doesn't know this app (any more): ask again
      acc.status = 'new'; save();
      await join();
      return;
    }
    if (r.status === 403) { acc.status = r.appStatus || 'pending'; acc.error = ''; save(); return; }
    if (r.status !== 200 || !Array.isArray(r.people)) { acc.error = r.error || 'Accounts gave an unexpected answer.'; return; }
    acc.status = 'approved';
    acc.people = r.people;
    acc.syncedAt = Date.now();
    acc.error = '';
    save();
    refreshSessions();
  }

  // After a fresh copy: sign out anyone who may no longer use this app, and
  // pick up changed names and roles.
  function refreshSessions() {
    if (mode !== 'accounts' || acc.status !== 'approved' || !Array.isArray(acc.people)) return;
    const byName = new Map(acc.people.map((u) => [u.username, u]));
    for (const [k, s] of sessions) {
      if (s.via === 'local') continue;                 // this app's own admin password
      const u = byName.get(s.username);
      if (!u || (adminOnly && u.role !== 'admin')) { sessions.delete(k); sessionsChanged = true; continue; }
      const admin = u.role === 'admin';
      if (s.admin !== admin || s.displayName !== (u.displayName || u.username)) {
        s.admin = admin; s.displayName = u.displayName || u.username; sessionsChanged = true;
      }
    }
  }

  // Someone in the copy from Accounts, by user name, address or alias.
  function inCopy(name) {
    if (!Array.isArray(acc.people)) return null;
    return acc.people.find((u) => u.username === name || (u.names || []).includes(name)) || null;
  }
  const fromAccounts = (u) => ({ username: u.username, displayName: u.displayName || u.username, email: u.email || '', admin: u.role === 'admin' });

  // ---- WebMail ----

  // Ask WebMail. Returns { reachable: false } if it can't be asked right now.
  async function askWebmail(username, password) {
    let r;
    try {
      r = await fetch(base + '/api/auth/check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
        signal: AbortSignal.timeout(8000),             // give up after 8 seconds
      });
    } catch { return { reachable: false }; }
    // 5xx = WebMail or its mail server is having trouble; 404 = an older WebMail without app sign-in.
    if (r.status >= 500 || r.status === 404) return { reachable: false };
    const j = await r.json().catch(() => ({}));
    return { reachable: true, status: r.status, ...j };
  }

  // Remember a good sign-in (scrambled) for when WebMail is unreachable.
  function remember(names, password, user) {
    const rec = { ...scryptHash(password), at: Date.now(), user };
    for (const n of new Set(names)) state.cache[n] = rec;
    save();
  }
  function forget(names) {
    let changed = false;
    for (const n of names) if (state.cache[n]) { delete state.cache[n]; changed = true; }
    if (changed) save();
  }

  // Check with WebMail (or the remembered copy while it's unreachable).
  async function checkWebmail(username, password) {
    const a = await askWebmail(username, password);
    if (a.reachable) {
      if (a.ok && a.user) {
        const user = { username: a.user.username, displayName: a.user.displayName || a.user.username, email: a.user.email || '', admin: Boolean(a.admin) };
        remember([username, user.username], password, user);
        return { ok: true, user };
      }
      if (a.status === 401) forget([username]);         // the password changed: stop trusting the old copy
      return { ok: false, error: a.error || "That user name or password isn't right." };
    }
    // WebMail can't be reached: use the copy from the last good sign-in, if recent.
    const rec = state.cache[username];
    if (rec && Date.now() - rec.at < OFFLINE_DAYS * 864e5 && scryptVerify(password, rec)) return { ok: true, user: rec.user, offline: true };
    return { ok: false, error: rec ? "WebMail can't be reached right now, and that password doesn't match your last sign-in here." : "WebMail can't be reached right now, so this sign-in can't be checked. Try again in a minute." };
  }

  // Check a user name and password. Returns { ok: true, user, offline } or { ok: false, error }.
  async function check(username, password) {
    username = String(username || '').trim().toLowerCase();
    password = String(password || '');
    if (mode === 'custom') return verify(username, password);
    if (mode === 'local') {
      if (!state.local) return { ok: false, error: 'Set the admin password first.' };
      return scryptVerify(password, state.local)
        ? { ok: true, user: { username: 'admin', displayName: 'Administrator', admin: true, via: 'local' } }
        : { ok: false, error: "That password isn't right." };
    }
    if (!username || !password) return { ok: false, error: 'Enter your user name and password.' };
    if (mode === 'accounts' && acc.status === 'approved') {
      const a = await accountsCall('POST', '/api/auth/check', { username, password });
      if (a.reachable && a.code !== 'app-not-allowed') {
        if (a.ok && a.user) return { ok: true, user: fromAccounts(a.user) };
        if (a.code === 'choose-password') return { ok: false, choose: true, error: a.error };
        return { ok: false, error: a.error || "That user name or password isn't right." };
      }
      if (!a.reachable && Array.isArray(acc.people)) {
        // Accounts is off or restarting: check against the copy.
        const u = inCopy(username);
        if (u && u.verifier) {
          return scryptVerify(password, u.verifier)
            ? { ok: true, user: fromAccounts(u), offline: true }
            : { ok: false, error: "That password doesn't match. (Accounts can't be reached right now, so it was checked against this app's copy.)" };
        }
        // Not on the list: turned off, or not allowed to use this app. Don't
        // let them in through WebMail instead. (The administrator, before
        // Accounts has learned their password, still can.)
        if (!u && username !== 'admin') return { ok: false, error: `${appName} can't check this sign-in right now (Accounts is off), and ${username} isn't on its list of people.` };
      }
    }
    if (base) return checkWebmail(username, password);
    if (mode === 'accounts') {
      if (username === 'admin' && state.local && scryptVerify(password, state.local)) return { ok: true, user: { username: 'admin', displayName: 'Administrator', admin: true, via: 'local' } };
      return { ok: false, error: acc.status === 'approved' ? "Accounts can't be reached right now, so this sign-in can't be checked. Try again in a minute." : `${appName} hasn't been allowed in Accounts yet. Open Accounts \u203a Apps and press Allow next to ${appName}.` };
    }
    return { ok: false, error: "That user name or password isn't right." };
  }

  // ---- sessions ----
  // Still signed in? Remembered sign-ins last 30 days; others end after 12 idle hours.
  function alive(s, now) { return s.remember ? now < s.until : now - s.seen < IDLE_MS; }
  // The key a session is stored under: a SHA-256 of the id in the cookie.
  const keyOf = (sid) => crypto.createHash('sha256').update(String(sid)).digest('base64url');
  // Load the sessions saved before the last restart (skipping timed-out ones).
  try {
    const saved = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
    for (const [k, s] of Object.entries(saved)) if (s && alive(s, Date.now())) sessions.set(k, s);
  } catch { /* no file yet */ }
  let sessionsChanged = false;
  function saveSessions() {
    sessionsChanged = false;
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(sessionFile + '.tmp', JSON.stringify(Object.fromEntries(sessions)), { mode: 0o600 });
      fs.renameSync(sessionFile + '.tmp', sessionFile);
    } catch (e) { console.error('could not save sign-ins:', e.message); }
  }
  function start(user, remember = false) {
    const sid = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    sessions.set(keyOf(sid), { ...user, seen: now, ...(remember ? { remember: true, until: now + REMEMBER_MS } : {}) });
    saveSessions();
    // HttpOnly: page scripts can't read it. SameSite=Lax: sent when you follow a
    // link here (e.g. from the dashboard), but not with other sites' form posts.
    // Remembered: the browser keeps the cookie for 30 days (otherwise until it closes).
    return `${cookie}=${sid}; Path=/; HttpOnly; SameSite=Lax${remember ? `; Max-Age=${Math.floor(REMEMBER_MS / 1000)}` : ''}`;
  }
  // The signed-in person for this request, or null (and refreshes the idle timer).
  function current(req) {
    const sid = parseCookies(req.headers.cookie)[cookie];
    const k = sid && keyOf(sid);
    const s = k && sessions.get(k);
    if (!s) return null;
    if (!alive(s, Date.now())) { sessions.delete(k); sessionsChanged = true; return null; }
    s.seen = Date.now();
    sessionsChanged = true;     // saved within a minute (see below)
    return s;
  }
  function end(req) {
    const sid = parseCookies(req.headers.cookie)[cookie];
    if (sid && sessions.delete(keyOf(sid))) saveSessions();
    return `${cookie}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
  }
  // Sign out everyone signed in as `username` (Accounts uses it after a reset).
  function endFor(username) {
    for (const [k, s] of sessions) if (s.username === username) { sessions.delete(k); sessionsChanged = true; }
  }
  // Every minute: forget timed-out sessions, save if anything changed, and
  // (with Accounts) copy the list of people when it's due — every minute
  // while waiting to be allowed, so approval takes effect quickly.
  setInterval(() => {
    const now = Date.now();
    for (const [k, s] of sessions) if (!alive(s, now)) { sessions.delete(k); sessionsChanged = true; }
    if (sessionsChanged) saveSessions();
    if (mode === 'accounts' && (acc.status !== 'approved' || now - (acc.syncedAt || 0) >= SYNC_MS)) {
      sync().catch((e) => { acc.error = e.message; });
    }
  }, 60e3).unref();
  if (mode === 'accounts') setTimeout(() => sync().catch((e) => { acc.error = e.message; }), 2000).unref();

  // ---- finding Accounts by itself ----
  // Accounts answers /health with { app: "accounts" }. Looked for on this
  // server: itself (apps on the host's network) and the container's gateway
  // (apps in their own network). Remembered for a minute.
  let found = { at: 0, url: '' };
  function gateway() {
    try {
      for (const line of fs.readFileSync('/proc/net/route', 'utf8').split('\n').slice(1)) {
        const f = line.trim().split(/\s+/);
        if (f[1] === '00000000' && /^[0-9A-F]{8}$/i.test(f[2])) return [3, 2, 1, 0].map((i) => parseInt(f[2].slice(i * 2, i * 2 + 2), 16)).join('.');
      }
    } catch { /* not Linux */ }
    return '';
  }
  async function discover() {
    if (Date.now() - found.at < 60e3) return found.url;
    const tries = [clean(process.env.ACCOUNTS_URL || ''), 'http://127.0.0.1:8094', gateway() && `http://${gateway()}:8094`].filter(Boolean);
    let url = '';
    for (const t of [...new Set(tries)]) {
      try {
        const r = await fetch(t + '/health', { signal: AbortSignal.timeout(2500) });
        const j = await r.json().catch(() => ({}));
        if (r.ok && j.app === 'accounts') { url = t; break; }
      } catch { /* not there */ }
    }
    found = { at: Date.now(), url };
    return url;
  }

  // Accounts by default: an app that was never set up, and finds Accounts on
  // this server, uses it straight away (no first-use screen to go through).
  if (mode === 'local' && !state.local) {
    discover().then((u) => {
      if (!u || mode !== 'local' || state.local) return;
      state.accountsUrl = u; accBase = u; mode = 'accounts';
      save();
      console.log(`Found Accounts at ${u}: signing in with home accounts`);
      sync().catch((e) => { acc.error = e.message; });
    }).catch(() => {});
  }

  // ---- updates (optional) ----
  const updates = updatesOpt && updatesOpt.repo ? require('./updates.cjs').create({ ...updatesOpt, appName, dataDir, canRestart }) : null;
  const msgs = new WeakMap();

  // ---- pages ----
  function setCookie(res, value) {
    const prev = res.getHeader('Set-Cookie');
    res.setHeader('Set-Cookie', [...(prev ? [].concat(prev) : []), value]);
  }
  function sendHtml(res, body, status = 200) {
    res.writeHead(status, {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
    });
    res.end(body);
  }
  function redirect(res, to) { res.writeHead(303, { Location: to }); res.end(); }
  const note = (msg, kind) => (msg ? `<div class="cl-note ${kind || 'error'}" role="status">${esc(msg)}</div>` : '');

  const rememberBox = `<label class="cl-remember"><input type="checkbox" name="remember" value="1"> Remember this computer for 30 days</label>`;
  function loginPage({ token, error, username = '', next = '' }) {
    if (mode === 'local') {
      return page('Sign in', `${note(error)}
<form method="post" action="/login">
  <input type="hidden" name="csrf" value="${esc(token)}"><input type="hidden" name="next" value="${esc(next)}">
  <input type="hidden" name="username" value="admin">
  <label class="cl-field"><span>Admin password:</span><input name="password" type="password" autocomplete="current-password" enterkeyhint="go" required autofocus></label>
  ${rememberBox}
  <p><button class="cl-btn cl-btn-primary" type="submit">Sign in</button></p>
</form>`);
    }
    const waiting = mode === 'accounts' && acc.status !== 'approved'
      ? note(`${appName} is waiting to be allowed in Accounts (Accounts \u203a Apps \u203a Allow).${base ? ' Until then, sign in with your WebMail account.' : ''}`, 'warn') : '';
    const intro = mode === 'webmail' ? 'Sign in with your <strong>WebMail</strong> account.'
      : mode === 'accounts' ? `Sign in with your home account${base ? ': the same user name and password as WebMail' : ''}.`
        : typeof customIntro === 'function' ? customIntro() : customIntro;
    const adminNote = mode === 'custom' ? '' : adminOnly
      ? `Only administrators can use ${esc(appName)}.${mode === 'webmail' ? ' Use the user name <strong>admin</strong> and the WebMail admin password.' : ''}`
      : `Administrator? Use the user name <strong>admin</strong>${mode === 'webmail' ? ' and the WebMail admin password' : ''}.`;
    return page('Sign in', `${note(error)}${waiting}
${intro ? `<p>${intro}</p>` : ''}
<form method="post" action="/login">
  <input type="hidden" name="csrf" value="${esc(token)}"><input type="hidden" name="next" value="${esc(next)}">
  <label class="cl-field"><span>User name:</span><input name="username" value="${esc(username)}" autocomplete="username" autocapitalize="none" spellcheck="false" placeholder="for example: noah" enterkeyhint="next" required${username ? '' : ' autofocus'}></label>
  <label class="cl-field"><span>Password:</span><input name="password" type="password" autocomplete="current-password" enterkeyhint="go" required${username ? ' autofocus' : ''}></label>
  ${rememberBox}
  <p><button class="cl-btn cl-btn-primary" type="submit">Sign in</button></p>
</form>
${adminNote ? `<p class="cl-small cl-muted">${adminNote}</p>` : ''}`);
  }
  // The first-use screen (the app on its own): what it does, and two ways to start.
  function welcomePage({ token, error, accountsAddress = '', found = '' }) {
    const offer = found ? `<div class="cl-note ok" role="status">Accounts is running on this network at <b>${esc(found)}</b>. Use it, and people sign in here with their home account.</div>
<form method="post" action="/welcome" autocomplete="off">
  <input type="hidden" name="csrf" value="${esc(token)}"><input type="hidden" name="how" value="accounts"><input type="hidden" name="accounts" value="${esc(found)}">
  <p><button class="cl-btn cl-btn-primary" type="submit">Sign in with home accounts</button></p>
</form>` : '';
    return page('Welcome to ' + appName, `<div class="cl-welcome">${welcome.about ? `<p>${welcome.about}</p>` : ''}${note(error)}${offer}
<h2 class="cl-welcome-h">Use ${esc(appName)} on its own</h2>
<p class="cl-small cl-muted">Choose a password for ${esc(appName)}'s administrator. You sign in with it here.</p>
<form method="post" action="/welcome" autocomplete="off">
  <input type="hidden" name="csrf" value="${esc(token)}"><input type="hidden" name="how" value="own">
  <label class="cl-field"><span>Password:</span><input name="password" type="password" autocomplete="new-password" minlength="10" required autofocus></label>
  <label class="cl-field"><span>Retype password:</span><input name="confirm" type="password" autocomplete="new-password" minlength="10" required></label>
  <p><button class="cl-btn cl-btn-primary" type="submit">Start</button></p>
</form>
<h2 class="cl-welcome-h">Or sign in with your home accounts</h2>
<p class="cl-small cl-muted">If you run the Accounts app, type its address. People then sign in here with their home account, once you press Allow next to ${esc(appName)} on Accounts' Apps page.</p>
<form method="post" action="/welcome" autocomplete="off">
  <input type="hidden" name="csrf" value="${esc(token)}"><input type="hidden" name="how" value="accounts">
  <label class="cl-field"><span>Accounts address:</span><input name="accounts" value="${esc(accountsAddress || found)}" placeholder="http://192.168.1.20:8094" inputmode="url" autocapitalize="none" spellcheck="false" required></label>
  <p><button class="cl-btn" type="submit">Connect to Accounts</button></p>
</form></div>`);
  }
  // After the admin password: what to do first.
  function nextPage() {
    const items = (welcome.next || []).map((n) => `<li><a href="${esc(n.href)}"><b>${esc(n.label)}</b></a>${n.text ? ` &mdash; ${esc(n.text)}` : ''}</li>`).join('');
    return page(`${appName} is ready`, `<p>You're signed in as the administrator.</p>
${items ? `<p>Where to start:</p><ul class="cl-welcome-next">${items}</ul>` : ''}
<p><a class="cl-btn cl-btn-primary" href="/">Open ${esc(appName)}</a></p>
<p class="cl-small cl-muted">To use your home accounts later, set ACCOUNTS_URL in the app's settings.</p>`);
  }
  // A one-time password was right: choose your own.
  function choosePage({ token, chooseId, username, error }) {
    // (Whether to remember this computer was chosen on the sign-in page; it's kept with chooseId.)
    return page('Choose your password', `${note(error, error ? 'error' : '')}
<p>Welcome, <b>${esc(username)}</b>. You signed in with a one-time password. Choose your own password: it works in every home app${base ? ' and in WebMail' : ''}.</p>
<form method="post" action="/login/choose" autocomplete="off">
  <input type="hidden" name="csrf" value="${esc(token)}"><input type="hidden" name="choose" value="${esc(chooseId)}">
  <input type="hidden" name="username" value="${esc(username)}" autocomplete="username">
  <label class="cl-field"><span>New password:</span><input name="password" type="password" autocomplete="new-password" minlength="10" required autofocus></label>
  <label class="cl-field"><span>Retype it:</span><input name="confirm" type="password" autocomplete="new-password" minlength="10" enterkeyhint="go" required></label>
  <p><button class="cl-btn cl-btn-primary" type="submit">Save and sign in</button></p>
</form>
<p class="cl-small cl-muted">At least 10 characters, with letters and at least one number or symbol.</p>`);
  }
  // At least 10 characters with a letter and a non-letter.
  function passwordProblem(pw) {
    if (!pw || pw.length < 10) return 'Use at least 10 characters.';
    if (pw.length > 200) return 'That password is too long.';
    if (!/[a-z]/i.test(pw) || !/[^a-z]/i.test(pw)) return 'Use letters and at least one number or symbol.';
    return null;
  }

  // Handle /login, /login/choose, /logout and /welcome. Returns true if it answered the request.
  // (/welcome, not /setup: apps have their own /setup pages, e.g. Backups.)
  async function handle(req, res, url) {
    const p = url.pathname;
    const ip = String(req.socket.remoteAddress || '');
    if (updates && await updates.handle(req, res, p, {
      current, csrf, csrfOk, readForm, sendHtml, redirect, page,
      takeMsg: (s) => { const m = msgs.get(s); msgs.delete(s); return m; }, setMsg: (s, m) => msgs.set(s, m),
    })) return true;
    if (p === '/welcome') {
      if (mode !== 'local' || state.local) {
        // The "what next" list, once, for the administrator who just started.
        const s = current(req);
        if (s && s.admin && mode === 'local' && !state.welcomed) { state.welcomed = true; save(); sendHtml(res, nextPage()); return true; }
        redirect(res, '/'); return true;
      }
      const token = csrf(req, res);
      if (req.method !== 'POST') { sendHtml(res, welcomePage({ token, found: await discover() })); return true; }
      const f = await readForm(req);
      if (!csrfOk(req, f.csrf)) { sendHtml(res, welcomePage({ token, error: 'This page expired. Try again.' }), 400); return true; }
      if (f.how === 'accounts') {
        const again = (error) => sendHtml(res, welcomePage({ token, error, accountsAddress: f.accounts }), 400);
        let u;
        try { u = new URL(String(f.accounts || '').trim()); } catch { again('Type the whole address, for example http://192.168.1.20:8094'); return true; }
        if (!/^https?:$/.test(u.protocol) || u.username || u.password) { again('Use an address that starts with http:// or https://'); return true; }
        const addr = clean(u.origin + u.pathname);
        let okHealth = false;
        try { const r = await fetch(addr + '/health', { signal: AbortSignal.timeout(6000) }); okHealth = r.ok; } catch { okHealth = false; }
        if (!okHealth) { again(`Nothing answered at ${addr}. Check the address and that Accounts is running.`); return true; }
        state.accountsUrl = addr; accBase = addr; mode = 'accounts';
        save();
        sync().catch((e) => { acc.error = e.message; });
        redirect(res, '/login');
        return true;
      }
      const problem = passwordProblem(f.password) || (f.password !== f.confirm ? "The two passwords don't match." : null);
      if (problem) { sendHtml(res, welcomePage({ token, error: problem }), 400); return true; }
      state.local = scryptHash(f.password);
      save();
      setCookie(res, start({ username: 'admin', displayName: 'Administrator', admin: true, via: 'local' }));
      redirect(res, '/welcome');
      return true;
    }
    if (p === '/setup' && mode === 'local' && !state.local) { redirect(res, '/welcome'); return true; }
    if (p === '/login/choose' && req.method === 'POST') {
      const token = csrf(req, res);
      const f = await readForm(req);
      const now = Date.now();
      for (const [k, v] of choosing) if (now - v.at > 15 * 60e3) choosing.delete(k);
      const c = choosing.get(String(f.choose || ''));
      if (!csrfOk(req, f.csrf) || !c) { sendHtml(res, loginPage({ token, error: 'That took too long. Sign in again with the one-time password.', username: f.username }), 400); return true; }
      const again = (error, status = 400) => sendHtml(res, choosePage({ token, chooseId: f.choose, username: c.username, error }), status);
      const problem = passwordProblem(f.password) || (f.password !== f.confirm ? "The two passwords don't match." : null);
      if (problem) { again(problem); return true; }
      const a = await accountsCall('POST', '/api/auth/choose', { username: c.username, password: c.password, newPassword: String(f.password) });
      if (!a.reachable) { again("Accounts can't be reached right now. Try again in a minute.", 503); return true; }
      if (!a.ok || !a.user) {
        if (a.code === 'weak-password') { again(a.error); return true; }
        choosing.delete(String(f.choose));
        sendHtml(res, loginPage({ token, error: a.error || 'That didn\u2019t work. Sign in again.', username: c.username }), a.status || 400);
        return true;
      }
      choosing.delete(String(f.choose));
      const user = fromAccounts(a.user);
      if (adminOnly && !user.admin) { sendHtml(res, loginPage({ token, error: `Your password is saved. Only administrators can use ${appName}.`, username: c.username }), 403); return true; }
      if (onSignIn) { try { await onSignIn(user, String(f.password)); } catch (e) { console.error('after sign-in:', e.message); } }
      setCookie(res, start(user, c.remember));
      redirect(res, safeNext(c.next));
      sync().catch(() => {});                          // pick up the new password for the offline copy soon
      return true;
    }
    if (p === '/login') {
      if (mode === 'local' && !state.local) { redirect(res, '/welcome'); return true; }
      const token = csrf(req, res);
      const next = url.searchParams.get('next') || '';
      if (req.method !== 'POST') {
        if (current(req)) { redirect(res, safeNext(next)); return true; }
        sendHtml(res, loginPage({ token, next }));
        return true;
      }
      const f = await readForm(req);
      const again = (error, status) => sendHtml(res, loginPage({ token, error, username: f.username, next: f.next }), status);
      if (!csrfOk(req, f.csrf)) { again('This page expired. Try again.', 400); return true; }
      const name = String(f.username || '').trim().toLowerCase();
      const key = ip + '|' + name;
      if (limited(key) || limited(ip)) { again('Too many tries. Wait five minutes and try again.', 429); return true; }
      const r = await check(name, f.password);
      if (!r.ok && r.choose) {
        // A right one-time password: ask for their own (kept in memory for 15 minutes).
        if (choosing.size > 200) choosing.clear();
        const chooseId = crypto.randomBytes(18).toString('base64url');
        choosing.set(chooseId, { username: name, password: String(f.password || ''), next: f.next, remember: f.remember === '1', at: Date.now() });
        sendHtml(res, choosePage({ token, chooseId, username: name }));
        return true;
      }
      if (!r.ok) { failed(key); failed(ip); again(r.error, 401); return true; }
      if (adminOnly && !r.user.admin) { again(`Only administrators can use ${appName}.`, 403); return true; }
      if (onSignIn) { try { await onSignIn(r.user, String(f.password || '')); } catch (e) { console.error('after sign-in:', e.message); } }
      setCookie(res, start(r.user, f.remember === '1'));
      redirect(res, safeNext(f.next));
      return true;
    }
    if (p === '/logout' && req.method === 'POST') {
      const f = await readForm(req);
      if (csrfOk(req, f.csrf)) setCookie(res, end(req));
      redirect(res, '/login');
      return true;
    }
    return false;
  }

  // Use before any page that needs a signed-in person. Returns the person, or
  // null after sending them to the sign-in page (or a 401 for /api/ requests).
  function guard(req, res, url) {
    const s = current(req);
    if (s) return s;
    if (mode === 'local' && !state.local) { redirect(res, '/welcome'); return null; }
    if (url.pathname.startsWith('/api/')) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Please sign in again.', redirect: '/login' }));
      return null;
    }
    const next = req.method === 'GET' ? url.pathname + url.search : '/';
    redirect(res, '/login' + (next !== '/' ? '?next=' + encodeURIComponent(next) : ''));
    return null;
  }

  // The "Signed in as … · Sign out" bit for an app's header.
  function headerHtml(s, token) {
    if (!s) return '';
    const home = homeUrl || (mode === 'accounts' && accBase ? accBase + '/home' : '');
    const upd = updates && s.admin ? (updates.available()
      ? `<a href="/updates" class="cl-update" title="A new release is ready to install">Update available</a>`
      : '<a href="/updates" title="Check for a new release">Updates</a>') : '';
    return `${home ? `<a href="${esc(home)}" title="The home network page">Home</a>` : ''}${upd}<span title="${esc(s.email || s.username)}"><strong>${esc(s.displayName || s.username)}</strong></span>
<form method="post" action="/logout"><input type="hidden" name="csrf" value="${esc(token)}"><button type="submit">Sign out</button></form>`;
  }

  // How this app signs people in, for a status line on its settings page.
  function status() {
    return {
      mode, accountsUrl: accBase, webmailUrl: base,
      accounts: mode === 'accounts' ? { status: acc.status || 'new', people: Array.isArray(acc.people) ? acc.people.length : 0, syncedAt: acc.syncedAt || null, error: acc.error || '' } : null,
    };
  }
  // The people in the copy from Accounts (Backups uses it to turn off removed people).
  const people = () => (mode === 'accounts' && acc.status === 'approved' && Array.isArray(acc.people) ? acc.people : null);

  return { handle, guard, current, check, csrf, csrfOk, headerHtml, get mode() { return mode; }, status, people, sync, endFor, passwordProblem, start, discover, updates };
}

module.exports = { create, scryptHash, scryptVerify };
