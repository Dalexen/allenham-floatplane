'use strict';
// ============================================================================
// server.cjs — the web page: what each address shows or does. The work itself
// is done by the engine (src/Engine.ts); this file only passes on what the
// person asked for.
//  • Everything needs a sign-in (signin.cjs: home accounts, or this app's own
//    admin password), and only administrators may use it: the Floatplane
//    account belongs to one person.
//  • Every change is a POST with a CSRF token, so no other site can send it.
// No frameworks: just Node's built-in http module.
// ============================================================================
const http = require('http');
const fs = require('fs');
const path = require('path');
const U = require('./util.cjs');
const V = require('./views.cjs');
const signin = require('./signin.cjs');

const STATIC = {
  '/classic.css': 'text/css; charset=utf-8',
  '/style.css': 'text/css; charset=utf-8',
  '/dialog.js': 'text/javascript; charset=utf-8',
  '/app.js': 'text/javascript; charset=utf-8',
  '/icon.svg': 'image/svg+xml',
};
const REPO = 'Dalexen/allenham-floatplane';

function startWeb(engine, { config, version, UserError }) {
  // The built app is one file, app/server.js, next to its public folder.
  const appDir = process.env.APP_DIR || path.dirname(require.main ? require.main.filename : process.argv[1]);
  const publicDir = path.join(appDir, 'public');
  V.setup({ appName: config.appName, version, mediaLabel: config.mediaLabel });

  const auth = signin.create({
    updates: { repo: REPO, appDir, asset: (v) => `https://github.com/${REPO}/releases/download/v${v}/allenham-floatplane.tar.gz` },
    appName: config.appName,
    appId: 'floatplane',
    cookie: 'af_session',
    dataDir: config.dataDir,
    webmailUrl: config.webmailUrl,
    accountsUrl: config.accountsUrl,
    adminOnly: true,
    // An update restarts the app; running downloads would have to start over
    canRestart: () => (engine.view().jobs.some((j) => j.state === 'active') ? 'A video is downloading. Install the update when it has finished, or pause the downloads first.' : ''),
    page: V.signinPage,
    welcome: {
      about: 'Downloads videos from the Floatplane channels you subscribe to, ready to watch in Jellyfin.',
      next: [{ href: '/', label: 'Connect Floatplane', text: 'sign in on Floatplane\u2019s own site' }, { href: '/channels', label: 'Channels', text: 'choose what to download' }],
    },
  });

  const flashes = new WeakMap();
  const takeFlash = (s) => { const f = flashes.get(s); flashes.delete(s); return f; };
  const setFlash = (s, msg, kind = 'ok') => flashes.set(s, { msg, kind });
  const number = (value, min, max, fallback) => { const n = Number(value); return value !== '' && Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback; };
  const videos = (n) => `${n} video${n === 1 ? '' : 's'}`;

  // ---- what each button does: returns where to go next ----
  async function act(p, form, s) {
    const get = (name) => form.get(name) || '';
    if (p === '/connect') { await engine.connect(); return '/'; }
    if (p === '/connect/cancel') { engine.cancelConnect(); return '/'; }
    if (p === '/disconnect') { engine.disconnect(); setFlash(s, 'Floatplane is disconnected.'); return '/settings'; }
    if (p === '/pause' || p === '/resume') { engine.setPaused(p === '/pause'); return '/'; }
    if (p === '/check') { engine.check(); return '/'; }
    if (p === '/retry') { engine.retryFailed(); return '/'; }
    if (p === '/clear') { engine.clearWaiting(); return '/'; }
    if (p === '/add') {
      const ids = [...get('link').matchAll(/floatplane\.com\/post\/([\w-]{1,64})/gi)].map((m) => m[1]);
      if (!ids.length) throw new UserError('That isn\u2019t the address of a Floatplane post. It looks like https://www.floatplane.com/post/\u2026');
      const n = await engine.pick(ids);
      setFlash(s, n ? `Added ${videos(n)} to the queue.` : 'That video is already on the server or in the queue.', n ? 'ok' : 'info');
      return '/';
    }
    if (p === '/pick') {
      const back = /^\/browse\?[^\\]*$/.test(get('back')) ? get('back') : '/browse';
      const ids = (get('one') ? [get('one')] : form.getAll('post')).filter((id) => /^[\w-]{1,64}$/.test(id)).slice(0, 50);
      if (!ids.length) { setFlash(s, 'Tick the videos you want first.', 'info'); return back; }
      try {
        const n = await engine.pick(ids);
        setFlash(s, n ? `Added ${videos(n)} to the queue.` : 'Those videos are already on the server or in the queue.', n ? 'ok' : 'info');
      } catch (e) { if (!(e instanceof UserError)) throw e; setFlash(s, e.message, 'error'); }
      return back;
    }
    let m = /^\/job\/([\w-]{1,64})\/(next|remove)$/.exec(p);
    if (m) { engine[m[2]](m[1]); return '/'; }
    m = /^\/video\/([\w-]{1,64})\/delete$/.exec(p);
    if (m) { await engine.deleteVideo(m[1]); return '/'; }
    m = /^\/channels\/([\w-]{1,64})$/.exec(p);
    if (m) {
      const creator = engine.creators.find((c) => c.id === m[1]);
      if (!creator) throw new UserError('That creator isn\u2019t in the list any more.');
      engine.setChannels(m[1], creator.channels.map((_, index) => ({
        index,
        on: get(`on_${index}`) === '1',
        back: get(`back_${index}`) === '' ? undefined : number(get(`back_${index}`), -1, 1000, 0),
        keepDays: number(get(`keep_${index}`), 0, 3650, 0),
      })));
      setFlash(s, `Saved the ${creator.title} channels.`);
      return '/channels';
    }
    if (p === '/catalogue') { await engine.refreshCatalogue(); setFlash(s, 'The channel list is up to date.'); return '/channels'; }
    if (p === '/settings') {
      const now = engine.settings;
      engine.saveSettings({
        quality: engine.qualities.includes(get('quality')) ? get('quality') : now.quality,
        parallel: number(get('parallel'), 1, 4, now.parallel),
        speedLimit: number(get('speedLimit'), 0, 10000, now.speedLimit),
        keepFree: number(get('keepFree'), 1, 100000, now.keepFree),
        checkEvery: number(get('checkEvery'), 5, 1440, now.checkEvery),
        captions: get('captions') === '1',
        stripPrefixes: get('stripPrefixes') === '1',
      });
      setFlash(s, 'Saved.');
      return '/settings';
    }
    if (p === '/jellyfin') {
      const address = get('url').trim().replace(/\/+$/, '');
      if (address && !/^https?:\/\/[^\s/?#@]+(\/[^\s?#@]*)?$/i.test(address)) throw new UserError('Type Jellyfin\u2019s whole address, for example http://192.168.1.20:8096');
      const name = await engine.saveJellyfin(address, get('apiKey').trim());
      setFlash(s, name ? `Connected to ${name}. It's told about new videos from now on.` : address ? 'Saved the address. Add an API key to use it.' : 'Saved. Jellyfin finds new videos by itself.', name || !address ? 'ok' : 'info');
      return '/settings';
    }
    return null;
  }
  // Where a problem with an action is shown.
  const pageOf = (p) => (/^\/(channels|catalogue)/.test(p) ? '/channels' : /^\/(settings|jellyfin|disconnect)/.test(p) ? '/settings' : '/');

  // ---- the pages ----
  async function show(req, res, url, s, csrf) {
    const p = url.pathname;
    const v = engine.view();
    if (p === '/') return U.html(res, V.downloadsPage({ csrf, v, f: takeFlash(s) }));
    if (p === '/list') return U.send(res, 200, V.listHtml({ csrf, v }), { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Login': v.login.state });
    if (p === '/channels') {
      if (v.login.state === 'on' && !engine.creators.length) { try { await engine.refreshCatalogue(); } catch (e) { console.error('channels:', e.message); } }
      return U.html(res, V.channelsPage({ csrf, v, creators: engine.creators, f: takeFlash(s) }));
    }
    if (p === '/browse') {
      if (v.login.state === 'on' && !engine.creators.length) { try { await engine.refreshCatalogue(); } catch (e) { console.error('channels:', e.message); } }
      const { creators } = engine;
      const wanted = url.searchParams.get('creator') || '';
      const creator = creators.find((c) => c.id === wanted) || creators[0];
      const channel = url.searchParams.get('channel') || '';
      const q = {
        creator: creator ? creator.id : '',
        // Another creator was chosen: the channel number belonged to the one before
        channel: creator && creator.id === wanted && /^\d{1,3}$/.test(channel) && creator.channels[Number(channel)] ? channel : '',
        search: (url.searchParams.get('q') || '').trim().slice(0, 100),
        page: number(url.searchParams.get('page') || '0', 0, 5000, 0),
      };
      let found = null;
      let error = '';
      if (v.login.state === 'on' && creator) {
        try { found = await engine.browse({ creatorId: q.creator, index: q.channel === '' ? undefined : Number(q.channel), search: q.search, page: q.page }); } catch (e) { error = `Floatplane didn't answer: ${e.message}`; }
      }
      return U.html(res, V.browsePage({ csrf, v: engine.view(), creators, q, found, error, f: takeFlash(s) }));
    }
    if (p === '/settings') return U.html(res, V.settingsPage({ csrf, v, s: engine.settings, qualities: engine.qualities, jellyfinOn: engine.jellyfinOn(), f: takeFlash(s) }));
    if (p === '/activity') return U.html(res, V.activityPage({ csrf, v, events: engine.events }));
    return U.html(res, V.errorPage({ csrf, v, title: 'Not found', message: 'There is no page here.' }), 404);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const p = url.pathname;
      if (!config.allowPublic && !U.isPrivate(U.clientIp(req))) return U.send(res, 403, `${config.appName} only answers on your own network.`, { 'Content-Type': 'text/plain' });
      if (p === '/health') return U.json(res, { ok: true, app: 'floatplane', version, connected: engine.login.state === 'on' });
      if (STATIC[p]) return U.send(res, 200, fs.readFileSync(path.join(publicDir, p)), { 'Content-Type': STATIC[p], 'Cache-Control': 'public, max-age=300' });
      if (await auth.handle(req, res, url)) return undefined;
      const s = auth.guard(req, res, url);
      if (!s) return undefined;
      const csrf = U.csrfToken(req, res);
      res.signinHeader = auth.headerHtml(s, auth.csrf(req, res));
      if (req.method === 'GET' || req.method === 'HEAD') return await show(req, res, url, s, csrf);
      if (req.method !== 'POST') return U.send(res, 405, '');

      const form = new URLSearchParams(await U.readBody(req, 64 * 1024));
      if (!U.csrfOk(req, form.get('csrf'))) return U.html(res, V.errorPage({ csrf, v: engine.view(), title: 'Try again', message: 'That page was out of date. Go back, reload it and try again.' }), 403);
      try {
        const next = await act(p, form, s);
        if (next === null) return U.html(res, V.errorPage({ csrf, v: engine.view(), title: 'Not found', message: 'There is no page here.' }), 404);
        return U.redirect(res, next);
      } catch (e) {
        if (!(e instanceof UserError)) console.error(`${p}:`, e.message);
        setFlash(s, e instanceof UserError ? e.message : `That didn't work: ${e.message}`, 'error');
        return U.redirect(res, pageOf(p));
      }
    } catch (e) {
      console.error(e);
      if (!res.headersSent) U.json(res, { error: e.status === 413 ? 'Too much data.' : 'Something went wrong.' }, e.status || 500);
      return undefined;
    }
  });
  server.listen(config.port, () => console.log(`${config.appName} ${version} on port ${config.port}`));
  return server;
}

module.exports = { startWeb };
