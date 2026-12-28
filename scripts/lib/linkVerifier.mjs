// Shared local verification behavior. Keep this file identical in the two site repos.
// Bump after changing verification rules so older verdicts are rechecked.
export const CACHE_VERSION = 1;
export const DEFAULTS = { healthyDays: 14, brokenDays: 1, uncertainDays: 1, concurrency: 4, timeoutMs: 30000 };
const DAY = 86400000;
const verdict = (value, detail, extra = {}) => ({ verdict: value, detail, ...extra });
const hostIs = (host, domain) => host === domain || host.endsWith('.' + domain);
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function urlKey(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Expected an HTTP URL without embedded credentials');
  url.hash = '';
  return url.href;
}

export function groupInput(items) {
  if (!Array.isArray(items)) throw new Error('Stage-one results must be an array');
  const groups = new Map();
  for (const [index, item] of items.entries()) {
    if (!item || typeof item.url !== 'string') throw new Error('Invalid stage-one result at index ' + index);
    let url;
    try { url = urlKey(item.url); } catch { throw new Error('Invalid URL in stage-one result at index ' + index); }
    if (!groups.has(url)) groups.set(url, { url, references: [] });
    const line = Number(item.line);
    const reference = { path: typeof item.path === 'string' ? item.path : '(unknown source)',
      line: Number.isInteger(line) && line > 0 ? line : null, url: item.url,
      stage1: { status: item.status ?? null, check: item.check || 'http', description: item.description || '' } };
    const references = groups.get(url).references;
    if (!references.some(r => r.path === reference.path && r.line === reference.line && r.url === reference.url)) references.push(reference);
  }
  return [...groups.values()];
}

export function profileTarget(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  const host = url.hostname.toLowerCase();
  let parts;
  try { parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); } catch { return null; }
  const one = (parts[0] || '').toLowerCase();
  let platform, identity;
  if (host === 'bsky.app' && parts.length === 2 && one === 'profile') { platform = 'bluesky'; identity = parts[1]; }
  else if (hostIs(host, 'instagram.com') && parts.length === 1 && !['accounts','direct','explore','p','reel','reels','stories','about','privacy','legal'].includes(one)) { platform = 'instagram'; identity = one; }
  else if ((hostIs(host, 'x.com') || hostIs(host, 'twitter.com')) && parts.length === 1 && !['i','intent','home','search','share','login','signup','settings','notifications','messages','explore'].includes(one)) { platform = 'x'; identity = one; }
  else if (hostIs(host, 'facebook.com')) {
    if (one === 'profile.php' && /^\d+$/.test(url.searchParams.get('id') || '')) identity = url.searchParams.get('id');
    else if (parts.length === 1 && !['login','login.php','sharer','sharer.php','dialog','share','watch','groups','pages','privacy','help','settings','marketplace'].includes(one)) identity = one;
    else if (one === 'people' && parts.length === 3 && /^\d+$/.test(parts[2])) identity = parts[2];
    if (identity) platform = 'facebook';
  } else if (parts.length === 1 && /^@[\w.-]+$/.test(parts[0])) { platform = 'mastodon'; identity = parts[0].slice(1); }
  return platform && identity ? { platform, identity: identity.startsWith('did:') ? identity : identity.toLowerCase(), host } : null;
}

function sameProfile(value, target) {
  const other = profileTarget(value);
  return other?.platform === target.platform && other.identity === target.identity &&
    (target.platform !== 'mastodon' || other.host === target.host);
}

export async function publicProfileCheck(url, { fetchImpl = fetch, timeoutMs = DEFAULTS.timeoutMs } = {}) {
  const target = profileTarget(url);
  if (!target || !['bluesky', 'mastodon'].includes(target.platform)) return null;
  const endpoint = target.platform === 'bluesky'
    ? 'https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=' + encodeURIComponent(target.identity)
    : new URL('/api/v1/accounts/lookup?acct=' + encodeURIComponent(target.identity), url).href;
  const unknown = verdict('UNKNOWN', 'Public profile API inconclusive; browser verification required', { method: 'public_api', apiEndpoint: endpoint });
  try {
    const response = await fetchImpl(endpoint, { headers: { Accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    const data = await response.json();
    unknown.apiStatus = response.status;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return unknown;
    if (target.platform === 'bluesky') {
      const identity = target.identity.startsWith('did:') ? data.did : String(data.handle || '').toLowerCase();
      if (response.status === 200 && String(data.did || '').startsWith('did:') && identity === target.identity) {
        return verdict('ALIVE', 'Bluesky API confirmed profile identity', { method: 'public_api', apiEndpoint: endpoint, apiStatus: response.status });
      }
      const missing = ['ProfileNotFound','AccountNotFound','AccountDeactivated','AccountTakedown'].includes(data.error) ||
        (data.error === 'InvalidRequest' && ['profile not found','actor not found','account not found'].includes(String(data.message || '').toLowerCase()));
      if ([400,404].includes(response.status) && missing) return verdict('DEAD', 'Bluesky API reports account unavailable', { method: 'public_api', apiEndpoint: endpoint, apiStatus: response.status });
    } else if (response.status === 200 && data.id && !data.suspended && sameProfile(data.url, target) &&
      [target.identity, target.identity + '@' + target.host].includes(String(data.acct || '').toLowerCase())) {
      return verdict('ALIVE', 'Mastodon API confirmed profile identity', { method: 'public_api', apiEndpoint: endpoint, apiStatus: response.status });
    }
    // A Mastodon 404 may mean the host does not implement the API at all.
  } catch { /* A missing API or a rate limit falls back to the installed browser. */ }
  return unknown;
}

export function classifyPage(url, { status, destination = url, title = '', text = '', meta = {}, canonical = '', headings = [], usernames = [], nicknames = [], profileHeader = false, challenge = false, structured = [] } = {}) {
  const evidence = { method: 'browser', httpStatus: status ?? null, destination };
  if ([404,410].includes(status)) return verdict('DEAD', 'Browser confirmed HTTP ' + status, evidence);
  if (!(status >= 200 && status < 300)) return verdict('UNKNOWN', 'Browser returned ' + (status ? 'HTTP ' + status : 'no HTTP response'), evidence);
  const target = profileTarget(url);
  const titles = (title + ' ' + (meta['og:title'] || '')).toLowerCase();
  const notice = (title + ' ' + headings.join(' ') + ' ' + text.slice(0, 1000)).toLowerCase().replaceAll('’', "'");
  if (challenge || /^(just a moment[.!…]*|access denied|checking your browser[.!…]*|attention required[.!]*)$/i.test(title.trim()) ||
      /^(checking your browser|verify (that )?you are human|performing security verification)/im.test(text.trim())) {
    return verdict('UNKNOWN', 'Browser reached a bot challenge', evidence);
  }
  let finalURL, originalURL;
  try { finalURL = new URL(destination); originalURL = new URL(url); } catch { return verdict('UNKNOWN', 'Invalid browser destination', evidence); }
  const loginRoute = /\/(accounts\/login|login|login.php|i\/flow|checkpoint)(\/|$)/i.test(finalURL.pathname);
  const requestedLogin = /\/(accounts\/login|login|login.php|signin|sign-in)(\/|$)/i.test(originalURL.pathname);
  const loginTitle = /^(log in|login|sign in|sign up)(\b|$)/i.test(title.trim());
  const blocked = /log in to continue|log into facebook|login to instagram|sign in to x|sign in to twitter|you must log in|temporarily blocked|try again later/.test(notice);
  if ((target && (loginRoute || loginTitle || blocked)) || (!target && (blocked || loginTitle && !requestedLogin || loginRoute && finalURL.href !== originalURL.href))) {
    return verdict('UNKNOWN', 'Page is behind a login wall or platform restriction', evidence);
  }
  // Meta uses the same notices for private/restricted and removed content.
  if (!target) {
    if ((hostIs(originalURL.hostname, 'facebook.com') || hostIs(originalURL.hostname, 'instagram.com')) && /(?:this (?:page|content|account)|sorry, this page) isn't available|user not found/.test(notice)) {
      return verdict('UNKNOWN', 'Content may be removed, private, or restricted; review manually', evidence);
    }
    return verdict('ALIVE', 'Browser reached HTTP ' + status + ' (generic soft 404s are not detected)', evidence);
  }
  const atName = new RegExp('(^|[^\\w.])@' + escapeRegex(target.identity) + '(?![\\w.])', 'i');
  const metrics = /followers|following|posts|likes/i.test((meta['og:description'] || '') + ' ' + text);
  const routeMatches = sameProfile(destination, target);
  const canonicalMatches = sameProfile(canonical || meta['og:url'] || '', target);
  const entities = structured.flatMap(value => {
    let data;
    try { data = typeof value === 'string' ? JSON.parse(value) : value; } catch { return []; }
    return Array.isArray(data) ? data : [data, ...(Array.isArray(data?.['@graph']) ? data['@graph'] : []), data?.mainEntity];
  });
  let positive = entities.some(entity => entity && ['Person','Organization','ProfilePage'].includes(entity['@type']) &&
    [entity.url, entity['@id']].some(value => typeof value === 'string' && sameProfile(value, target)));
  let aliasIdentity = false;
  if (target.platform === 'instagram') positive ||= atName.test(titles) && metrics;
  if (target.platform === 'x') positive ||= (profileHeader && usernames.some(name => atName.test(name))) || (atName.test(titles) && canonicalMatches && metrics);
  if (target.platform === 'facebook') {
    aliasIdentity = /^\d+$/.test(target.identity) && ['al:android:url','al:ios:url'].some(key => new RegExp('(?:page/|profile/|id=)' + target.identity + '(?:\\D|$)').test(meta[key] || ''));
    positive ||= (canonicalMatches || aliasIdentity) && !!titles.trim() && (meta['og:type'] === 'profile' || metrics);
  }
  if (target.platform === 'bluesky') positive ||= canonicalMatches && atName.test(titles);
  if (target.platform === 'mastodon') positive ||= nicknames.some(name => name.trim().replace(/^@/, '').toLowerCase() === target.identity) && routeMatches;
  if ((routeMatches || aliasIdentity) && positive && !loginTitle) return verdict('ALIVE', 'Requested profile identity confirmed', evidence);
  if (target.platform === 'x' && !blocked && /this account doesn't exist|account suspended/.test(notice)) return verdict('DEAD', 'Platform reports requested account unavailable', evidence);
  if (['facebook','instagram'].includes(target.platform) && /(?:this (?:page|content|account)|sorry, this page) isn't available|user not found/.test(notice)) {
    return verdict('UNKNOWN', 'Profile may be removed, private, or restricted; review manually', evidence);
  }
  return verdict('UNKNOWN', 'Page did not expose matching profile identity', evidence);
}

export async function checkInBrowser(browser, url, { timeoutMs = DEFAULTS.timeoutMs } = {}) {
  const context = await browser.createBrowserContext();
  let timer;
  try {
    const page = await context.newPage();
    const attempt = async () => {
      try {
        await page.setViewport({ width: 1280, height: 800 });
        await page.setBypassServiceWorker(true);
        await page.setRequestInterception(true);
        page.on('request', request => {
          const action = ['image','media','font'].includes(request.resourceType()) ? request.abort() : request.continue();
          action.catch(() => {});
        });
        const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: Math.min(timeoutMs, 20000) });
        if (!(response?.status() >= 200 && response.status() < 300)) return classifyPage(url, { status: response?.status(), destination: page.url() });
        const target = profileTarget(url);
        if (target) {
          await page.waitForFunction(profile => {
            const title = document.title + ' ' + (document.querySelector('meta[property="og:title"]')?.content || '');
            const text = document.body?.innerText || '';
            const description = document.querySelector('meta[property="og:description"]')?.content || '';
            if (document.querySelector('input[type="password"]') || /this account doesn.t exist|this (page|content|account) isn.t available|user not found|account suspended/i.test(text.slice(0, 1000))) return true;
            const identity = '@' + profile.identity;
            if (profile.platform === 'instagram') return title.toLowerCase().includes(identity) && /followers|following|posts/i.test(description + text);
            if (profile.platform === 'x') return [...document.querySelectorAll('[data-testid="UserName"]')].some(node => node.innerText.toLowerCase().includes(identity));
            if (profile.platform === 'facebook') return document.querySelector('meta[property="og:type"]')?.content === 'profile' || document.querySelector('main h1');
            if (profile.platform === 'mastodon') return document.querySelector('.h-card .p-nickname');
            return title.toLowerCase().includes(identity);
          }, { timeout: Math.min(5000, timeoutMs) }, target).catch(() => {});
        }
        const evidence = await page.evaluate(() => ({
          title: document.title, text: (document.body?.innerText || '').slice(0, 65536),
          meta: Object.fromEntries([...document.querySelectorAll('meta[property], meta[name]')].map(node => [node.getAttribute('property') || node.getAttribute('name'), node.content])),
          canonical: document.querySelector('link[rel="canonical"]')?.href || '',
          headings: [...document.querySelectorAll('h1, h2')].slice(0, 12).map(node => node.innerText),
          usernames: [...document.querySelectorAll('[data-testid="UserName"]')].map(node => node.innerText),
          nicknames: [...document.querySelectorAll('.h-card .p-nickname')].map(node => node.textContent),
          profileHeader: !!document.querySelector('[data-testid="UserProfileHeader_Items"], [data-testid="UserDescription"]'),
          challenge: !!document.querySelector('form#challenge-form, #challenge-running, #challenge-stage, #px-captcha'),
          structured: [...document.querySelectorAll('script[type="application/ld+json"]')].map(node => node.textContent),
        }));
        return classifyPage(url, { ...evidence, status: response?.status(), destination: page.url() });
      } catch {
        if (browser.connected === false) throw new Error('Browser disconnected');
        return verdict('UNKNOWN', 'Browser request failed or timed out', { method: 'browser' });
      }
    };
    return await Promise.race([attempt(), new Promise(resolve => {
      timer = setTimeout(() => resolve(verdict('UNKNOWN', 'Browser URL timeout', { method: 'browser' })), timeoutMs);
    })]);
  } finally {
    clearTimeout(timer);
    await Promise.race([context.close().catch(() => {}), new Promise(resolve => { const closeTimer = setTimeout(resolve, 1000); closeTimer.unref?.(); })]);
  }
}

export function cacheCurrent(entry, now, options = {}) {
  if (!entry || entry.version !== CACHE_VERSION || !['ALIVE','DEAD','UNKNOWN'].includes(entry.verdict)) return false;
  const policy = { ...DEFAULTS, ...options };
  const age = now - Date.parse(entry.checkedAt);
  const days = entry.verdict === 'ALIVE' ? policy.healthyDays : entry.verdict === 'DEAD' ? policy.brokenDays : policy.uncertainDays;
  return Number.isFinite(age) && age >= 0 && age < days * DAY;
}

async function concurrent(items, limit, fn) {
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(items.length, limit) }, async () => {
    while (index < items.length) await fn(items[index++]);
  }));
}

export async function verifyLinks(items, options = {}, dependencies = {}) {
  const policy = { ...DEFAULTS, ...options };
  const groups = groupInput(items);
  const cache = options.cache || {};
  const now = dependencies.now || Date.now;
  const api = dependencies.publicCheck || publicProfileCheck;
  const browserCheck = dependencies.browserCheck || checkInBrowser;
  const records = new Map(), pending = [];
  let incomplete = false;
  const record = (group, result, cached = false, finished = true) => {
    const checkedAt = cached ? result.checkedAt : new Date(now()).toISOString();
    records.set(group.url, { ...result, url: group.url, checkedAt, cached,
      paths: [...new Set(group.references.map(r => r.path))], references: group.references });
    if (!cached && finished) cache[group.url] = { ...result, checkedAt, version: CACHE_VERSION };
  };
  await concurrent(groups, policy.concurrency, async group => {
    const contradicted = cache[group.url]?.verdict === 'ALIVE' && group.references.some(ref => [404,410].includes(Number(ref.stage1.status)));
    if (!policy.fresh && !contradicted && cacheCurrent(cache[group.url], now(), policy)) return record(group, cache[group.url], true);
    const result = await api(group.url, { timeoutMs: policy.timeoutMs, fetchImpl: dependencies.fetchImpl });
    if (result && ['ALIVE','DEAD'].includes(result.verdict)) record(group, result);
    else pending.push({ group, api: result });
  });
  if (pending.length) {
    let browser;
    try { browser = await dependencies.launch(); }
    catch {
      incomplete = true;
      for (const { group, api: apiResult } of pending) record(group, verdict('UNKNOWN', 'Installed Chrome could not start; verification incomplete', { method: 'browser', api: apiResult }), false, false);
    }
    if (browser) {
      try {
        await concurrent(pending, policy.concurrency, async ({ group, api: apiResult }) => {
          try {
            const result = await browserCheck(browser, group.url, policy);
            record(group, { ...result, ...(apiResult ? { api: apiResult } : {}) });
          } catch {
            incomplete = true;
            record(group, verdict('UNKNOWN', 'Browser verification unavailable; check incomplete', { method: 'browser', api: apiResult }), false, false);
          }
        });
      } finally { await browser.close().catch(() => {}); }
    }
  }
  const results = [...records.values()].sort((a, b) => a.url.localeCompare(b.url));
  const counts = Object.fromEntries(['ALIVE','DEAD','UNKNOWN'].map(value => [value, results.filter(r => r.verdict === value).length]));
  return { results, cache, summary: { status: incomplete ? 'incomplete' : 'complete', counts, urls: groups.length,
    cached: results.filter(r => r.cached).length }, exitCode: incomplete ? 2 : counts.DEAD ? 1 : 0 };
}

export function pagesWithFindings(results, selected) {
  const pages = new Map();
  for (const result of results.filter(row => row.verdict === selected)) {
    for (const ref of result.references || []) {
      if (!pages.has(ref.path)) pages.set(ref.path, new Map());
      const urls = pages.get(ref.path);
      if (!urls.has(result.url)) urls.set(result.url, { ...result, lines: new Set() });
      if (ref.line) urls.get(result.url).lines.add(ref.line);
    }
  }
  return [...pages].sort(([a], [b]) => a.localeCompare(b));
}

const escapeHTML = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
export function htmlReport(results, summary) {
  let body = '<h1>Link check results</h1>';
  body += summary.status === 'failed' ? '<p>Verification failed: ' + escapeHTML(summary.error) + '</p>'
    : '<p>' + (summary.counts?.DEAD || 0) + ' broken · ' + (summary.counts?.UNKNOWN || 0) + ' uncertain</p>';
  if (summary.status === 'incomplete') body += '<p>Verification incomplete. Some links could not be checked.</p>';
  for (const [value, label] of [['DEAD','Pages with broken links'], ['UNKNOWN','Pages with uncertain links']]) {
    body += '<h2>' + label + '</h2>';
    const groups = pagesWithFindings(results, value);
    if (!groups.length) body += '<p>None.</p>';
    for (const [source, urls] of groups) {
      body += '<h3>' + escapeHTML(source) + '</h3><ul>';
      for (const row of urls.values()) body += '<li><a href="' + escapeHTML(row.url) + '">' + escapeHTML(row.url) + '</a>' +
        ' — ' + escapeHTML(row.detail) + (row.lines.size ? ' · line ' + [...row.lines].sort((a,b) => a-b).join(', ') : '') +
        '<br><small>Checked ' + escapeHTML(row.checkedAt) + (row.cached ? ' · cached' : '') + '</small></li>';
      body += '</ul>';
    }
  }
  return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">' +
    '<title>Link check results</title><style>body{font:16px system-ui;max-width:70rem;margin:2rem auto;padding:0 1rem}li{margin:1rem 0;overflow-wrap:anywhere}small{color:#555}</style>' + body + '</html>\n';
}
