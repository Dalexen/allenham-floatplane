'use strict';
// ============================================================================
// views.cjs — the HTML for every page, built as template strings. Anything
// that came from a person or from Floatplane goes through esc() so it can't
// inject HTML. Styling: app/public/classic.css (the shared "Classic Live"
// theme) and app/public/style.css.
// ============================================================================
const { esc, fmtSize, fmtTime, ago } = require('./util.cjs');
const icons = require('./icons.cjs');

let BRAND = 'Floatplane Downloader';
let VERSION = '';
let FOLDER = 'Media/Floatplane';
function setup({ appName, version, mediaLabel }) { BRAND = appName; VERSION = version; FOLDER = mediaLabel; }

const SOURCE = 'https://github.com/Dalexen/allenham-floatplane';
const ORIGINAL = 'https://github.com/Inrixia/Floatplane-Downloader';
const brandHtml = () => `${icons.logo('floatplane')}<span>${esc(BRAND)}</span>`;

function page(title, body) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} - ${esc(BRAND)}</title>
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/classic.css">
<link rel="stylesheet" href="/style.css">
</head>
<body>
${body}
<script src="/dialog.js"></script>
<script src="/app.js"></script>
</body>
</html>`;
}
const flash = (f) => (f && f.msg ? `<div class="cl-note ${f.kind === 'info' ? '' : esc(f.kind || 'ok')}" role="status">${esc(f.msg)}</div>` : '');
const hidden = (csrf) => `<input type="hidden" name="csrf" value="${esc(csrf)}">`;
const postButton = (action, csrf, label, { cls = 'cl-btn cl-btn-small', confirm = '' } = {}) => `<form method="post" action="${esc(action)}" class="af-inline"${confirm ? ` data-confirm="${esc(confirm)}"` : ''}>${hidden(csrf)}<button class="${cls}" type="submit">${esc(label)}</button></form>`;
const option = (value, label, chosen) => `<option value="${esc(value)}"${String(value) === String(chosen) ? ' selected' : ''}>${esc(label)}</option>`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// "Dec 19, 2026"
const fmtDate = (t) => new Date(t).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
// 754 → "12:34"
function fmtLength(s) {
  if (!(s > 0)) return '';
  const t = Math.round(s);
  const two = (n) => String(n).padStart(2, '0');
  return t >= 3600 ? `${Math.floor(t / 3600)}:${two(Math.floor(t / 60) % 60)}:${two(t % 60)}` : `${Math.floor(t / 60)}:${two(t % 60)}`;
}
function fmtLeft(s) {
  if (!(s > 0) || !Number.isFinite(s)) return '';
  if (s < 90) return `${Math.round(s)} s left`;
  if (s < 5400) return `${Math.round(s / 60)} min left`;
  return `${Math.round(s / 3600)} h left`;
}

function shell(title, active, inner, { csrf, login }) {
  const item = (href, id, label, icon) => `<a class="cl-item${active === id ? ' active' : ''}" href="${href}"${active === id ? ' aria-current="page"' : ''}>${icons.svg(icon)}<span class="cl-name">${label}</span></a>`;
  return page(title, `
<div class="cl-app" data-login="${esc(login)}">
  <header class="cl-header">
    <a class="cl-brand" href="/">${brandHtml()}</a>
    <div class="cl-header-links"><!--signin--></div>
  </header>
  <div class="cl-body">
    <nav class="cl-nav af-nav" aria-label="Pages">
      <div class="cl-nav-head">Floatplane</div>
      <div class="cl-navlist">
        ${item('/', 'downloads', 'Downloads', 'download')}
        ${item('/channels', 'channels', 'Channels', 'rss')}
        ${item('/browse', 'browse', 'Browse videos', 'play')}
        ${item('/settings', 'settings', 'Settings', 'settings')}
        ${item('/activity', 'activity', 'Activity', 'clock')}
      </div>
    </nav>
    <main class="cl-main">${inner}</main>
  </div>
  <footer class="cl-footer">${esc(BRAND)} ${esc(VERSION)} &middot; <a href="${SOURCE}" target="_blank" rel="noopener">Source code (AGPL)</a><a href="${ORIGINAL}" target="_blank" rel="noopener">Based on Inrixia's Floatplane Downloader</a><span>Not made by or connected with Floatplane</span></footer>
</div>`);
}

// ---- connecting to Floatplane ----

function connectBox({ csrf, login }) {
  let body;
  if (login.state === 'waiting') {
    body = `<ol class="cl-steps">
      <li>Open Floatplane and sign in there if it asks you to:
        <p><a class="cl-btn cl-btn-primary" href="${esc(login.url)}" target="_blank" rel="noopener noreferrer">Open Floatplane</a></p></li>
      <li>Check that it shows this code, then approve it:
        <p class="af-code">${esc(login.code)}</p></li>
      <li>Come back here. This page moves on by itself.</li>
    </ol>
    <p class="cl-small cl-muted">Floatplane calls it &ldquo;floatplane-downloader&rdquo;, the name of the original program. The code works until ${esc(new Date(login.expires).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }))}.</p>
    ${postButton('/connect/cancel', csrf, 'Stop connecting', { cls: 'cl-btn' })}`;
  } else if (login.state === 'starting') {
    body = '<p>Asking Floatplane for a code&hellip;</p>';
  } else if (login.state === 'unreachable') {
    body = `<div class="cl-note warn">Floatplane can't be reached right now: ${esc(login.error)}. It's tried again every five minutes.</div>${postButton('/connect', csrf, 'Connect again', { cls: 'cl-btn' })}`;
  } else {
    body = `${login.error ? `<div class="cl-note error" role="alert">${esc(login.error)}</div>` : ''}
    <p>Connect your Floatplane account to see the channels you're subscribed to. You sign in on Floatplane's own site, so your password is never typed here.</p>
    ${postButton('/connect', csrf, 'Connect Floatplane', { cls: 'cl-btn cl-btn-primary' })}`;
  }
  return `<div class="cl-box"><div class="cl-box-title">Connect Floatplane</div><div class="cl-box-body">${body}</div></div>`;
}

// ---- Downloads ----

function jobRow(j, csrf) {
  const active = j.state === 'active';
  const pct = j.total ? Math.min(100, Math.floor((j.bytes / j.total) * 1000) / 10) : 0;
  const base = `/job/${encodeURIComponent(j.id)}`;
  let state;
  if (active) {
    const parts = [j.step];
    if (j.step === 'Downloading') parts.push(`${fmtSize(j.bytes)}${j.total ? ` of ${fmtSize(j.total)}` : ''}`, j.speed ? `${fmtSize(j.speed)}/s` : '', j.speed && j.total ? fmtLeft((j.total - j.bytes) / j.speed) : '');
    state = parts.filter(Boolean).map(esc).join(' &middot; ');
  } else if (j.state === 'failed') state = `<span class="af-bad">Failed: ${esc(j.error)}</span>`;
  else state = `Waiting${j.picked ? ' &middot; chosen by hand' : ''}${j.error ? ` &middot; <span class="af-warn">${esc(j.error)}</span>${j.retryAt > Date.now() ? ` &middot; tries again at ${esc(fmtTime(j.retryAt))}` : ''}` : ''}`;
  return `<tr>
    <td><b>${esc(j.title)}</b>
      ${active ? `<div class="cl-progress blue" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><i style="width:${pct}%"></i></div>` : ''}
      <div class="cl-small cl-muted">${esc(j.channel)} &middot; ${esc(fmtDate(j.released))}${j.duration ? ` &middot; ${esc(fmtLength(j.duration))}` : ''}</div>
      <div class="cl-small af-state">${state}</div></td>
    <td class="actions">${j.state === 'failed' ? postButton(`${base}/next`, csrf, 'Try again') : ''}${j.state === 'waiting' ? postButton(`${base}/next`, csrf, 'Download next') : ''}
      ${postButton(`${base}/remove`, csrf, active ? 'Stop' : 'Remove', active ? { confirm: `Stop downloading "${j.title}" and take it off the list?` } : {})}</td>
  </tr>`;
}

// The status line, the queue and the finished videos (also fetched by app.js to refresh them).
function listHtml({ csrf, v }) {
  const count = (state) => v.jobs.filter((j) => j.state === state).length;
  const [active, waiting, failed] = ['active', 'waiting', 'failed'].map(count);
  const speed = v.jobs.reduce((sum, j) => sum + j.speed, 0);
  const summary = [
    active ? `<b>${active}</b> downloading${speed ? ` at ${esc(fmtSize(speed))}/s` : ''}` : '',
    waiting ? `<b>${waiting}</b> waiting` : '',
    failed ? `<b class="af-bad">${failed}</b> failed` : '',
    `<b>${esc(fmtSize(v.free))}</b> free on the server`,
    v.checking ? 'Looking for new videos&hellip;' : v.checkedAt ? `Looked for new videos ${esc(ago(v.checkedAt))}` : '',
  ].filter(Boolean).join(' &middot; ');
  // Long queues: the first 100 are enough to look at
  const rows = v.jobs.slice(0, 100).map((j) => jobRow(j, csrf)).join('');
  const more = v.jobs.length > 100 ? `<div class="cl-box-body cl-muted">And ${v.jobs.length - 100} more.</div>` : '';
  const done = v.finished.map((f) => `<tr>
      <td><b>${esc(f.title)}</b><div class="cl-small cl-muted">${esc(f.channel)} &middot; ${esc(fmtDate(f.released))}</div></td>
      <td class="num nowrap">${esc(fmtSize(f.bytes))}</td><td class="nowrap cl-muted">${esc(ago(f.at))}</td>
      <td class="actions">${postButton(`/video/${encodeURIComponent(f.id)}/delete`, csrf, 'Delete', { confirm: `Delete "${f.title}" from the server? Jellyfin won't have it any more.` })}</td></tr>`).join('');
  return `${v.lowSpace ? '<div class="cl-note warn" role="alert">Downloads are on hold: the server is nearly full. Make room, or change how much to keep free in Settings.</div>' : ''}
${v.paused ? '<div class="cl-note warn">Paused. Nothing new starts until you press Resume.</div>' : ''}
${v.checkError ? `<div class="cl-note error">Looking for new videos didn't work: ${esc(v.checkError)}</div>` : ''}
<div class="af-bar"><span>${summary}</span><span class="af-buttons">
  ${v.paused ? postButton('/resume', csrf, 'Resume', { cls: 'cl-btn cl-btn-primary' }) : postButton('/pause', csrf, 'Pause', { cls: 'cl-btn' })}
  ${v.login.state === 'on' ? postButton('/check', csrf, 'Look now', { cls: 'cl-btn' }) : ''}
  ${failed ? postButton('/retry', csrf, 'Try failed again', { cls: 'cl-btn' }) : ''}
  ${waiting + failed > 1 ? postButton('/clear', csrf, 'Clear waiting', { cls: 'cl-btn', confirm: `Take the ${waiting + failed} videos that aren't downloading off the list? Channels don't add them again; you can still pick them on Browse videos.` }) : ''}
</span></div>
<div class="cl-box"><div class="cl-box-title">Downloading</div>
  ${rows ? `<table class="cl-table"><tbody>${rows}</tbody></table>${more}` : `<div class="cl-box-body cl-muted">Nothing in the queue. ${v.login.state === 'on' ? '<a href="/channels">Turn on a channel</a> or <a href="/browse">pick videos</a>.' : ''}</div>`}</div>
<div class="cl-box"><div class="cl-box-title">On the server${v.finishedCount ? ` <span class="cl-small cl-muted">&middot; ${plural(v.finishedCount, 'video')}, ${esc(fmtSize(v.finishedBytes))}${v.finishedCount > v.finished.length ? `; the newest ${v.finished.length} are shown` : ''}</span>` : ''}</div>
  ${done ? `<table class="cl-table"><tbody>${done}</tbody></table>` : `<div class="cl-box-body cl-muted">Finished videos appear here and in Jellyfin, from the <b>${esc(FOLDER)}</b> folder.</div>`}</div>`;
}

function downloadsPage({ csrf, v, f }) {
  const on = v.login.state === 'on';
  return shell('Downloads', 'downloads', `${flash(f)}
${on ? `<form method="post" action="/add" class="cl-box">${hidden(csrf)}
  <div class="cl-box-title">Add a video by its address</div>
  <div class="cl-box-body af-add"><input class="cl-input" name="link" aria-label="Address of a Floatplane post" placeholder="https://www.floatplane.com/post/&hellip;" autocomplete="off" spellcheck="false" required>
    <button class="cl-btn cl-btn-primary" type="submit">Download</button></div>
</form>` : connectBox({ csrf, login: v.login })}
<div id="dl-list" data-refresh="/list">${listHtml({ csrf, v })}</div>`, { csrf, login: v.login.state });
}

// ---- Channels ----

const BACK = [[5, 'and the latest 5'], [25, 'and the latest 25'], [100, 'and the latest 100'], [-1, 'and everything older']];
const KEEP = [[0, 'Keep them'], [7, '7 days'], [30, '30 days'], [90, '90 days'], [365, '1 year']];

function channelsPage({ csrf, v, creators, f }) {
  const boxes = creators.map((c) => {
    const rows = c.channels.map((ch, i) => {
      const have = v.perChannel[ch.title];
      const keep = KEEP.some(([d]) => d === ch.keepDays) ? KEEP : [...KEEP, [ch.keepDays, `${ch.keepDays} days`]];
      return `<tr>
        <td class="af-pic">${ch.icon || c.icon ? `<img src="${esc(ch.icon || c.icon)}" alt="" width="32" height="32" loading="lazy">` : ''}</td>
        <td><label class="af-on"><input type="checkbox" name="on_${i}" value="1"${ch.on ? ' checked' : ''}> <b>${esc(ch.title)}</b></label>
          ${have ? `<div class="cl-small cl-muted">${plural(have.count, 'video')} on the server, ${esc(fmtSize(have.bytes))}</div>` : ''}</td>
        <td><select class="cl-input" name="back_${i}" aria-label="Which videos of ${esc(ch.title)}">${ch.on
    ? `<option value="">${ch.back === undefined ? 'New ones, as they come out' : 'Getting older ones\u2026'}</option>${BACK.map(([n, t]) => option(n, `New ones, ${t}`)).join('')}`
    : `<option value="0">New ones only</option>${BACK.map(([n, t]) => option(n, `New ones, ${t}`)).join('')}`}</select></td>
        <td><select class="cl-input" name="keep_${i}" aria-label="How long to keep ${esc(ch.title)}">${keep.map(([d, t]) => option(d, t, ch.keepDays)).join('')}</select></td>
        <td class="nowrap"><a href="/browse?creator=${encodeURIComponent(c.id)}&amp;channel=${i}">Browse</a></td>
      </tr>`;
    }).join('');
    return `<form method="post" action="/channels/${encodeURIComponent(c.id)}" class="cl-box">${hidden(csrf)}
  <div class="cl-box-title">${esc(c.title)}</div>
  ${rows ? `<table class="cl-table af-channels"><thead><tr><th></th><th>Channel</th><th>Download</th><th>Delete after</th><th></th></tr></thead><tbody>${rows}</tbody></table>
  <div class="cl-box-body"><button class="cl-btn cl-btn-primary" type="submit">Save</button></div>` : '<div class="cl-box-body cl-muted">Floatplane lists no channels here.</div>'}
</form>`;
  }).join('');
  return shell('Channels', 'channels', `${flash(f)}
${v.login.state === 'on' ? `<p>Tick a channel to download its videos as they come out. Nothing is downloaded from channels that aren't ticked. <b>${esc(fmtSize(v.free))}</b> is free on the server.</p>` : connectBox({ csrf, login: v.login })}
${boxes || (v.login.state === 'on' ? '<div class="cl-note">No subscriptions found on this Floatplane account.</div>' : '')}
${v.login.state === 'on' ? `<p class="cl-small cl-muted">&ldquo;Delete after&rdquo; counts from the day a video came out, and leaves videos you picked yourself alone.</p>${postButton('/catalogue', csrf, 'Reload the channel list', { cls: 'cl-btn' })}` : ''}`, { csrf, login: v.login.state });
}

// ---- Browse ----

function browsePage({ csrf, v, creators, q, found, error, f }) {
  if (v.login.state !== 'on') return shell('Browse videos', 'browse', `${flash(f)}${connectBox({ csrf, login: v.login })}`, { csrf, login: v.login.state });
  const creator = creators.find((c) => c.id === q.creator);
  const link = (page) => `/browse?${new URLSearchParams({ creator: q.creator, channel: q.channel, q: q.search, page: String(page) })}`;
  const pills = { saved: '<span class="cl-pill ok">On the server</span>', waiting: '<span class="cl-pill wait">Waiting</span>', active: '<span class="cl-pill wait">Downloading</span>', failed: '<span class="cl-pill bad">Failed</span>' };
  const cards = (found ? found.posts : []).map((p) => {
    const can = !p.locked && p.state !== 'saved' && p.state !== 'active' && p.state !== 'waiting';
    return `<li class="af-card${can ? '' : ' done'}"><label>
      <span class="af-thumb">${p.image ? `<img src="${esc(p.image)}" alt="" loading="lazy">` : ''}${p.duration ? `<span class="af-length">${esc(fmtLength(p.duration))}</span>` : ''}</span>
      <span class="af-title">${can ? `<input type="checkbox" name="post" value="${esc(p.id)}"> ` : ''}${esc(p.title)}</span></label>
      <span class="cl-small cl-muted">${esc(fmtDate(p.released))}${p.channel ? ` &middot; ${esc(p.channel)}` : ''}${p.videos > 1 ? ` &middot; ${p.videos} videos` : ''}</span>
      <span class="af-foot">${p.locked ? '<span class="cl-pill bad">Not in your plan</span>' : pills[p.state] || ''}${can ? `<button class="cl-btn cl-btn-small" type="submit" name="one" value="${esc(p.id)}">Download</button>` : ''}</span></li>`;
  }).join('');
  return shell('Browse videos', 'browse', `${flash(f)}
<form method="get" action="/browse" class="af-filter">
  ${creators.length > 1 ? `<label>Creator <select class="cl-input" name="creator" data-submit>${creators.map((c) => option(c.id, c.title, q.creator)).join('')}</select></label>` : `<input type="hidden" name="creator" value="${esc(q.creator)}">`}
  <label>Channel <select class="cl-input" name="channel" data-submit><option value="">All channels</option>${(creator ? creator.channels : []).map((ch, i) => option(i, ch.title, q.channel)).join('')}</select></label>
  <label>Search <input class="cl-input" type="search" name="q" value="${esc(q.search)}" maxlength="100"></label>
  <button class="cl-btn" type="submit">Show</button>
</form>
${error ? `<div class="cl-note error" role="alert">${esc(error)}</div>` : ''}
${cards ? `<form method="post" action="/pick" id="pick">${hidden(csrf)}<input type="hidden" name="back" value="${esc(link(q.page))}">
  <ul class="af-cards">${cards}</ul>
  <div class="af-pickbar"><button class="cl-btn cl-btn-primary" type="submit" data-count="Download ticked">Download ticked</button>
    <button class="cl-btn" type="button" data-all>Tick all</button>
    <span class="af-pages">${q.page > 0 ? `<a href="${esc(link(q.page - 1))}">&lsaquo; Newer</a>` : ''} Page ${q.page + 1} ${found.more ? `<a href="${esc(link(q.page + 1))}">Older &rsaquo;</a>` : ''}</span></div>
</form>` : error ? '' : '<div class="cl-note">No videos found.</div>'}`, { csrf, login: v.login.state });
}

// ---- Settings ----

function settingsPage({ csrf, v, s, qualities, jellyfinOn, f }) {
  const number = (name, label, value, min, max, unit, note = '') => `<label class="cl-field"><span>${label}</span><input class="cl-input af-num" type="number" name="${name}" min="${min}" max="${max}" value="${esc(value)}" required> ${unit}${note ? ` <small class="cl-small cl-muted">${note}</small>` : ''}</label>`;
  const check = (name, label, on) => `<label class="cl-remember"><input type="checkbox" name="${name}" value="1"${on ? ' checked' : ''}> ${label}</label>`;
  return shell('Settings', 'settings', `${flash(f)}
${v.login.state === 'on' ? `<div class="cl-box"><div class="cl-box-title">Floatplane</div><div class="cl-box-body">
  <p><span class="cl-dot ok"></span>Connected as <b>${esc(v.login.username)}</b></p>
  ${postButton('/disconnect', csrf, 'Disconnect', { cls: 'cl-btn cl-btn-danger', confirm: 'Disconnect Floatplane? Nothing new is downloaded until you connect again. Videos on the server stay.' })}
</div></div>` : connectBox({ csrf, login: v.login })}
<form method="post" action="/settings" class="cl-box">${hidden(csrf)}
  <div class="cl-box-title">Downloads</div><div class="cl-box-body">
  <label class="cl-field"><span>Quality</span><select class="cl-input af-num" name="quality">${qualities.map((q) => option(q, q === '2160' ? '2160p (4K)' : `${q}p`, s.quality)).join('')}</select> <small class="cl-small cl-muted">or the best below it, when a video doesn't have it</small></label>
  ${number('parallel', 'Downloads at the same time', s.parallel, 1, 4, '')}
  ${number('speedLimit', 'Speed limit', s.speedLimit, 0, 10000, 'Mbit/s', '0 = none')}
  ${number('keepFree', 'Always keep free on the server', s.keepFree, 1, 100000, 'GB', 'downloads wait when there\u2019s less')}
  ${number('checkEvery', 'Look for new videos every', s.checkEvery, 5, 1440, 'minutes')}
  ${check('captions', 'Save captions, when a video has them', s.captions)}
  ${check('stripPrefixes', 'Leave the show\u2019s name out of titles (&ldquo;TL: New GPUs&rdquo; becomes &ldquo;New GPUs&rdquo;)', s.stripPrefixes)}
  <p><button class="cl-btn cl-btn-primary" type="submit">Save</button></p>
</div></form>
<div class="cl-box"><div class="cl-box-title">Jellyfin</div><div class="cl-box-body">
  <p>Videos are saved in <b>${esc(FOLDER)}</b>, with a folder for each channel. To see them in Jellyfin, once:</p>
  <ol class="cl-steps"><li>In Jellyfin, open <b>Dashboard &rsaquo; Libraries &rsaquo; Add Media Library</b>.</li>
    <li>Content type <b>Shows</b>, any name, and add the <b>Floatplane</b> folder.</li>
    <li>Leave <b>Nfo</b> ticked under metadata readers. The titles, dates and pictures come from it.</li></ol>
  <h3>Tell Jellyfin about new videos straight away <span class="cl-small cl-muted">(optional)</span></h3>
  <p class="cl-small cl-muted">Jellyfin usually notices new videos by itself. If yours doesn't, make an API key in Jellyfin (Dashboard &rsaquo; API Keys) and fill this in.</p>
  <form method="post" action="/jellyfin" autocomplete="off">${hidden(csrf)}
    <label class="cl-field"><span>Jellyfin's address</span><input class="cl-input af-wide" name="url" value="${esc(s.jellyfin.url)}" placeholder="http://192.168.1.20:8096" inputmode="url" spellcheck="false"></label>
    <label class="cl-field"><span>API key</span><input class="cl-input af-wide" name="apiKey" type="password" autocomplete="off" placeholder="${jellyfinOn ? 'Saved. Leave empty to keep it.' : ''}"></label>
    <p><button class="cl-btn" type="submit">Save and test</button></p>
  </form>
</div></div>`, { csrf, login: v.login.state });
}

function activityPage({ csrf, v, events }) {
  const rows = events.map((e) => `<tr><td class="nowrap cl-muted">${esc(fmtTime(e.at))}</td><td>${esc(e.text)}</td></tr>`).join('');
  return shell('Activity', 'activity', `<div class="cl-box"><div class="cl-box-title">Activity</div>
  ${rows ? `<table class="cl-table"><tbody>${rows}</tbody></table>` : '<div class="cl-box-body cl-muted">Nothing yet.</div>'}</div>`, { csrf, login: v.login.state });
}

function errorPage({ csrf, v, title, message }) {
  return shell(title, '', `<div class="cl-note error" role="alert">${esc(message)}</div><p><a href="/">Back to Downloads</a></p>`, { csrf, login: v.login.state });
}

// The sign-in page design, used by signin.cjs for its forms.
function signinPage(title, inner) {
  return page(title, `
<div class="cl-signin-page">
  <div class="cl-signin-brand">${brandHtml()}</div>
  <div class="cl-signin-card">
    <h1>${esc(title)}</h1>
    <div class="cl-box-body">${inner}</div>
  </div>
  <div class="cl-signin-foot">Floatplane videos in your Jellyfin &middot; <a href="${SOURCE}" target="_blank" rel="noopener">Source code</a></div>
</div>`);
}

module.exports = { setup, signinPage, downloadsPage, listHtml, channelsPage, browsePage, settingsPage, activityPage, errorPage };
