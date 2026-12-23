'use strict';
// ============================================================================
// util.cjs — small helpers: escaping HTML, reading request bodies, sending
// responses, CSRF tokens, who may connect, sizes and times.
// ============================================================================
const crypto = require('crypto');

// Make text safe to put inside HTML by replacing the five special characters.
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Read a small request body into a string, refusing anything over `limit` bytes.
function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Request too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
// Read an HTML form post into an object.
async function readForm(req, limit) {
  return Object.fromEntries(new URLSearchParams(await readBody(req, limit)));
}
// Read a JSON body (from the other apps) into an object.
async function readJson(req, limit = 16 * 1024) {
  const text = await readBody(req, limit);
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw Object.assign(new Error('Bad JSON'), { status: 400 }); }
}

// "a=1; b=2" → { a: '1', b: '2' }
function parseCookies(h) {
  const out = {};
  for (const part of String(h || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) { try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* skip */ } }
  }
  return out;
}

// Headers for the app's own pages: no sniffing, no framing, no referrer,
// scripts and pictures only from here.
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: https://*.floatplane.com; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-src 'none'; frame-ancestors 'none'",
};
function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
  res.end(body);
}
function html(res, body, status = 200) {
  // Pages leave <!--signin--> in their header for "name · Sign out" (set by the server).
  if (res.signinHeader !== undefined) body = String(body).replace('<!--signin-->', res.signinHeader);
  send(res, status, body, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
}
function json(res, obj, status = 200) {
  send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
}
function redirect(res, loc) {
  send(res, 303, '', { Location: loc });
}

// Constant-time comparison of two strings.
function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

// CSRF protection: a random token in a cookie, which every form must send
// back. Another website can't read our cookie, so it can't forge it.
function csrfToken(req, res) {
  let t = parseCookies(req.headers.cookie).af_csrf;
  if (!t || !/^[A-Za-z0-9_-]{20,}$/.test(t)) {
    t = crypto.randomBytes(18).toString('base64url');
    const prev = res.getHeader('Set-Cookie');
    res.setHeader('Set-Cookie', [...(prev ? [].concat(prev) : []), `af_csrf=${t}; Path=/; SameSite=Strict; HttpOnly`]);
  }
  return t;
}
function csrfOk(req, value) {
  const t = parseCookies(req.headers.cookie).af_csrf;
  return Boolean(t && value && safeEqual(t, value));
}

// Where a request came from.
function clientIp(req) {
  return (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}
// True for home-network, loopback and VPN (Tailscale 100.64.0.0/10) addresses.
function isPrivate(ip) {
  return /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|169\.254\.)/.test(ip)
    || ip === '::1' || /^f[cd][0-9a-f]{2}:/i.test(ip) || /^fe80:/i.test(ip);
}

// 1234567890 → "1.2 GB"
function fmtSize(n) {
  if (n == null || Number.isNaN(n)) return '';
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) { n /= 1000; i++; }
  return `${i ? n.toFixed(n < 10 ? 1 : 0) : n} ${units[i]}`;
}
// "3 hours ago"
function ago(t) {
  if (!t) return 'never';
  const s = Math.round((Date.now() - (typeof t === 'number' ? t : Date.parse(t))) / 1000);
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)} minutes ago`;
  if (s < 129600) return `${Math.round(s / 3600)} hours ago`;
  return `${Math.round(s / 86400)} days ago`;
}

// "Dec 18, 3:04 PM"
function fmtTime(t) {
  if (!t) return '';
  return new Date(t).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

module.exports = {
  esc, readBody, readForm, readJson, parseCookies, send, html, json, redirect, safeEqual, sha256,
  csrfToken, csrfOk, clientIp, isPrivate, fmtSize, ago, fmtTime, SECURITY_HEADERS,
};
