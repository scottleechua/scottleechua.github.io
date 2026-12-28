import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CACHE_VERSION, cacheCurrent, checkInBrowser, classifyPage, groupInput, htmlReport, pagesWithFindings, profileTarget, publicProfileCheck, verifyLinks } from './lib/linkVerifier.mjs';

const url = 'https://example.com/page';
const item = (address = url, path = '_site/index.html', line = 12) => ({ url: address, path, line, status: 403 });
const timestamp = Date.parse('2026-12-28T00:00:00Z');
const browser = () => ({ close: async () => {} });
const apiNone = async () => null;
const currentEntry = verdict => ({ version: CACHE_VERSION, verdict, checkedAt: new Date(timestamp).toISOString(), detail: 'previous evidence' });

test('input validation rejects malformed schemas and non-HTTP or credential-bearing URLs', () => {
  for (const input of [{}, [null], [{ url: 'mailto:a@example.com' }], [{ url: 'https://user:pass@example.com' }]]) assert.throws(() => groupInput(input));
});

test('deduplication strips fragments, retains queries, and preserves every source line', () => {
  const groups = groupInput([item(url + '#one'), item(url + '#two', '_site/about.html', 41), item(url + '?page=2')]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].references.length, 2);
  assert.equal(groups[0].references[1].line, 41);
});

test('social post, share, and login routes are not mistaken for account profiles', () => {
  for (const address of ['https://instagram.com/p/abc/', 'https://x.com/intent/tweet', 'https://facebook.com/sharer.php', 'https://mastodon.example/@someone/123']) assert.equal(profileTarget(address), null);
  assert.equal(profileTarget('https://twitter.com/Someone').platform, 'x');
  assert.equal(profileTarget('https://mastodon.example/@someone').identity, 'someone');
});

test('browser blocks and server failures remain uncertain, while 404 and 410 are confirmed broken', () => {
  for (const status of [0,403,429,500,503,999]) assert.equal(classifyPage(url, { status }).verdict, 'UNKNOWN');
  for (const status of [404,410]) assert.equal(classifyPage(url, { status }).verdict, 'DEAD');
});

test('200 challenges and login walls remain uncertain', () => {
  assert.equal(classifyPage(url, { status: 200, title: 'Just a moment...' }).verdict, 'UNKNOWN');
  assert.equal(classifyPage(url, { status: 200, text: 'Log in to continue' }).verdict, 'UNKNOWN');
  assert.equal(classifyPage(url, { status: 200, destination: 'https://example.com/login', title: 'Sign in' }).verdict, 'UNKNOWN');
  assert.equal(classifyPage('https://x.com/someone', { status: 200, destination: 'https://x.com/i/flow/login' }).verdict, 'UNKNOWN');
});

test('a CAPTCHA privacy article is not automatically a bot challenge', () => {
  assert.equal(classifyPage('https://hcaptcha.com/privacy', { status: 200, title: 'hCaptcha Privacy Policy', text: 'We explain how CAPTCHA works.' }).verdict, 'ALIVE');
});

test('a login wall at the original URL stays uncertain, while an intentional login link can pass', () => {
  assert.equal(classifyPage('https://www.linkedin.com/in/artist', { status: 200, title: 'Sign in | LinkedIn' }).verdict, 'UNKNOWN');
  assert.equal(classifyPage('https://example.com/login', { status: 200, title: 'Sign in' }).verdict, 'ALIVE');
});

test('Instagram needs requested identity, rather than login or suggested-account metadata', () => {
  const address = 'https://www.instagram.com/artist/';
  assert.equal(classifyPage(address, { status: 200, title: 'Artist (@artist)', meta: { 'og:description': '100 followers' } }).verdict, 'ALIVE');
  assert.equal(classifyPage(address, { status: 200, title: 'Other (@other)', meta: { 'og:description': '100 followers' } }).verdict, 'UNKNOWN');
  assert.equal(classifyPage(address, { status: 200, title: 'Login • Instagram' }).verdict, 'UNKNOWN');
});

test('Facebook private/unavailable notices do not claim deletion', () => {
  for (const address of ['https://www.facebook.com/artist/', 'https://www.facebook.com/groups/example/']) {
    assert.equal(classifyPage(address, { status: 200, text: "This content isn't available right now" }).verdict, 'UNKNOWN');
  }
});

test('Facebook metadata confirms the requested account, including an explicit numeric-ID alias', () => {
  const address = 'https://www.facebook.com/artist/';
  assert.equal(classifyPage(address, { status: 200, title: 'Artist', canonical: address, meta: { 'og:type': 'profile' } }).verdict, 'ALIVE');
  assert.equal(classifyPage(address, { status: 200, title: 'Other', canonical: 'https://www.facebook.com/other/', meta: { 'og:type': 'profile' } }).verdict, 'UNKNOWN');
  assert.equal(classifyPage('https://www.facebook.com/profile.php?id=123', { status: 200, destination: address, title: 'Artist', canonical: address, meta: { 'og:type': 'profile', 'al:android:url': 'fb://page/123' } }).verdict, 'ALIVE');
});

test('X requires matching profile header evidence and recognizes an explicit nonexistent account', () => {
  const address = 'https://x.com/artist';
  assert.equal(classifyPage(address, { status: 200, profileHeader: true, usernames: ['Artist @artist'] }).verdict, 'ALIVE');
  assert.equal(classifyPage(address, { status: 200, profileHeader: true, usernames: ['Other @other'] }).verdict, 'UNKNOWN');
  assert.equal(classifyPage(address, { status: 200, headings: ["This account doesn’t exist"] }).verdict, 'DEAD');
  assert.equal(classifyPage(address, { status: 200, profileHeader: true, usernames: ['Artist @artist'], text: "Someone else's account suspended" }).verdict, 'ALIVE');
});

test('Bluesky validates API identity rather than accepting any successful JSON', async () => {
  const address = 'https://bsky.app/profile/artist.example';
  const call = data => publicProfileCheck(address, { fetchImpl: async () => Response.json(data) });
  assert.equal((await call({ handle: 'artist.example', did: 'did:plc:abc' })).verdict, 'ALIVE');
  assert.equal((await call({ handle: 'other.example', did: 'did:plc:abc' })).verdict, 'UNKNOWN');
});

test('Bluesky only accepts recognized account-unavailable API responses as broken', async () => {
  const address = 'https://bsky.app/profile/artist.example';
  for (const [data, expected] of [[{ error: 'InvalidRequest', message: 'Bad query' }, 'UNKNOWN'], [{ error: 'ProfileNotFound' }, 'DEAD']]) {
    const result = await publicProfileCheck(address, { fetchImpl: async () => Response.json(data, { status: 400 }) });
    assert.equal(result.verdict, expected);
  }
});

test('Mastodon validates account and host; missing APIs fall back to a browser', async () => {
  const address = 'https://mastodon.example/@artist';
  let endpoint;
  const call = (data, status = 200) => publicProfileCheck(address, { fetchImpl: async value => { endpoint = value; return Response.json(data, { status }); } });
  assert.equal((await call({ id: '123', acct: 'artist', url: address })).verdict, 'ALIVE');
  assert.equal(new URL(endpoint).pathname, '/api/v1/accounts/lookup');
  assert.equal((await call({ id: '123', acct: 'artist', url: 'https://other.example/@artist' })).verdict, 'UNKNOWN');
  assert.equal((await call({ error: 'Record not found' }, 404)).verdict, 'UNKNOWN');
});

test('public API rate limits and malformed responses remain inconclusive', async () => {
  for (const response of [new Response('bad json', { status: 200 }), Response.json({ error: 'rate limit' }, { status: 429 })]) {
    assert.equal((await publicProfileCheck('https://bsky.app/profile/artist.example', { fetchImpl: async () => response })).verdict, 'UNKNOWN');
  }
});

test('cache expires by verdict, rejects future evidence and old checker versions', () => {
  assert.equal(cacheCurrent(currentEntry('ALIVE'), timestamp + 13 * 86400000), true);
  assert.equal(cacheCurrent(currentEntry('ALIVE'), timestamp + 14 * 86400000), false);
  assert.equal(cacheCurrent(currentEntry('UNKNOWN'), timestamp + 86400000), false);
  assert.equal(cacheCurrent(currentEntry('DEAD'), timestamp + 86400000), false);
  assert.equal(cacheCurrent(currentEntry('ALIVE'), timestamp - 1), false);
  assert.equal(cacheCurrent({ ...currentEntry('ALIVE'), version: 0 }, timestamp), false);
});

test('cache reuse does not extend the evidence date and uses current referring pages', async () => {
  const cache = { [url]: currentEntry('ALIVE') };
  const result = await verifyLinks([item(url, '_site/new.html', 99)], { cache }, { now: () => timestamp + 1000, publicCheck: async () => { throw new Error('Should be cached'); } });
  assert.equal(result.results[0].cached, true);
  assert.equal(result.results[0].checkedAt, cache[url].checkedAt);
  assert.equal(result.results[0].references[0].line, 99);
});

test('fresh bypasses cache and every unique URL is checked without a list cap', async () => {
  const cache = { [url]: currentEntry('ALIVE') };
  let checked = 0;
  const result = await verifyLinks([item(), item(url + '#anchor'), ...Array.from({ length: 42 }, (_, i) => item(url + '?n=' + i))], { cache, fresh: true }, {
    now: () => timestamp, publicCheck: apiNone, launch: async () => browser(), browserCheck: async () => { checked++; return { verdict: 'UNKNOWN', detail: 'blocked' }; },
  });
  assert.equal(checked, 43);
  assert.equal(result.summary.status, 'complete');
  assert.equal(result.results[0].references.length >= 1, true);
});

test('Chrome unavailable marks the run incomplete, leaves provisional failures uncertain, and does not cache them', async () => {
  const result = await verifyLinks([item()], {}, { publicCheck: apiNone, launch: async () => { throw new Error('No Chrome'); } });
  assert.equal(result.results[0].verdict, 'UNKNOWN');
  assert.equal(result.summary.status, 'incomplete');
  assert.equal(result.exitCode, 2);
  assert.equal(result.cache[url], undefined);
});

test('a new HTTP 404 forces browser verification instead of reusing an old healthy result', async () => {
  let checked = false;
  const result = await verifyLinks([{ ...item(), status: 404 }], { cache: { [url]: currentEntry('ALIVE') } }, {
    now: () => timestamp, publicCheck: apiNone, launch: async () => browser(), browserCheck: async () => { checked = true; return { verdict: 'DEAD', detail: 'Browser confirmed 404' }; },
  });
  assert.equal(checked, true);
  assert.equal(result.exitCode, 1);
  assert.equal(result.results[0].cached, false);
});

test('inconclusive API responses reach browser verification and preserve both stages', async () => {
  const result = await verifyLinks([item()], {}, { publicCheck: async () => ({ verdict: 'UNKNOWN', apiStatus: 429 }), launch: async () => browser(), browserCheck: async () => ({ verdict: 'ALIVE', detail: 'identity confirmed', method: 'browser' }) });
  assert.equal(result.results[0].verdict, 'ALIVE');
  assert.equal(result.results[0].api.apiStatus, 429);
});

test('authoritative API results need no browser', async () => {
  const result = await verifyLinks([item()], {}, { publicCheck: async () => ({ verdict: 'DEAD', detail: 'account not found', method: 'public_api' }), launch: async () => { throw new Error('Must not launch'); } });
  assert.equal(result.exitCode, 1);
  assert.equal(result.summary.status, 'complete');
});

test('browser infrastructure errors preserve finished results and mark incomplete verification', async () => {
  const result = await verifyLinks([item(), item(url + '/other')], {}, { publicCheck: apiNone, launch: async () => browser(), browserCheck: async (_browser, address) => {
    if (address.endsWith('/other')) throw new Error('Browser disconnected');
    return { verdict: 'ALIVE', detail: 'HTTP 200' };
  } });
  assert.equal(result.results.length, 2);
  assert.equal(result.summary.counts.ALIVE, 1);
  assert.equal(result.exitCode, 2);
  assert.equal(Object.keys(result.cache).length, 1);
});

test('real browser adapter closes its isolated context and never calls blocked HTTP alive', async () => {
  let closed = false;
  const page = { setViewport: async () => {}, setBypassServiceWorker: async () => {}, setRequestInterception: async () => {}, on: () => {},
    goto: async () => ({ status: () => 403 }), url: () => url };
  const result = await checkInBrowser({ createBrowserContext: async () => ({ newPage: async () => page, close: async () => { closed = true; } }) }, url);
  assert.equal(result.verdict, 'UNKNOWN');
  assert.equal(closed, true);
});

test('reports group findings per page, retain source lines, and escape untrusted content', () => {
  const results = [{ url, verdict: 'DEAD', detail: '<script>unsafe</script>', checkedAt: 'today', references: [{ path: '_site/<bad>.html', line: 12 }, { path: '_site/<bad>.html', line: 19 }] }];
  assert.equal(pagesWithFindings(results, 'DEAD')[0][1].get(url).lines.size, 2);
  const html = htmlReport(results, { status: 'complete', counts: { DEAD: 1 } });
  assert.match(html, /12, 19/);
  assert.match(html, /&lt;bad&gt;/);
  assert.doesNotMatch(html, /<script>/);
});

function cliFixture(fn) {
  const root = mkdtempSync(join(tmpdir(), 'local-link-verifier-test-'));
  try {
    const command = (args = []) => spawnSync(process.execPath, [fileURLToPath(new URL('./verifyLinks.mjs', import.meta.url)), ...args], {
      cwd: root, encoding: 'utf8', env: { ...process.env, CHROME_PATH: '/definitely/not/installed/chrome' },
    });
    fn(root, command);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('CLI missing and malformed input fail explicitly and replace stale report files', () => cliFixture((root, run) => {
  const output = join(root, 'report.json'), input = join(root, 'input.json');
  writeFileSync(output, '[{"verdict":"ALIVE"}]');
  assert.equal(run(['--input', input, '--out', output]).status, 2);
  assert.deepEqual(JSON.parse(readFileSync(output)), []);
  writeFileSync(input, '{invalid');
  assert.equal(run(['--input', input, '--out', output]).status, 2);
  assert.equal(JSON.parse(readFileSync(join(root, 'link-report-summary.json'))).status, 'failed');
}));

test('CLI validates options and a valid empty run succeeds without Chrome', () => cliFixture((root, run) => {
  assert.equal(run(['--concurrency', '0']).status, 2);
  const input = join(root, 'input.json'), output = join(root, 'report.json');
  writeFileSync(input, '[]');
  assert.equal(run(['--input', input, '--out', output]).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(output)), []);
}));

test('CLI cache survives between runs; fresh exposes a missing local browser instead of fabricating dead links', () => cliFixture((root, run) => {
  const input = join(root, 'input.json'), output = join(root, 'report.json'), cache = join(root, 'cache.json');
  writeFileSync(input, JSON.stringify([item()]));
  writeFileSync(cache, JSON.stringify({ version: CACHE_VERSION, entries: { [url]: { ...currentEntry('ALIVE'), checkedAt: new Date().toISOString() } } }));
  const args = ['--input', input, '--out', output, '--cache', cache];
  assert.equal(run(args).status, 0);
  assert.equal(JSON.parse(readFileSync(output))[0].cached, true);
  assert.equal(run([...args, '--fresh']).status, 2);
  assert.equal(JSON.parse(readFileSync(output))[0].verdict, 'UNKNOWN');
}));
