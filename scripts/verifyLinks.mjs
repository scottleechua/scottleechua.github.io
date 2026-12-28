// Stage 2: verify HTMLProofer candidates locally using public APIs and installed Chrome.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import puppeteer from 'puppeteer-core';
import { CACHE_VERSION, DEFAULTS, htmlReport, pagesWithFindings, verifyLinks } from './lib/linkVerifier.mjs';

const HELP = 'Usage: node scripts/verifyLinks.mjs [--fresh] [--healthy-days 14] [--broken-days 1] [--uncertain-days 1]\n' +
  '  [--input tmp/broken-external-links.json] [--out tmp/link-report.json]\n' +
  '  [--cache tmp/link-verification-cache.json] [--concurrency 4] [--timeout 30]\n' +
  'Uses installed Google Chrome; set CHROME_PATH for another installation. No browser download or cloud service.\n';

function optionsFrom(argv) {
  const options = { ...DEFAULTS, input: 'tmp/broken-external-links.json', out: 'tmp/link-report.json', cacheFile: 'tmp/link-verification-cache.json' };
  const flags = { '--healthy-days': 'healthyDays', '--broken-days': 'brokenDays', '--uncertain-days': 'uncertainDays', '--concurrency': 'concurrency', '--timeout': 'timeoutMs' };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--fresh') options.fresh = true;
    else if (['--input','--out','--cache'].includes(flag)) {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('Missing value for ' + flag);
      options[{ '--input': 'input', '--out': 'out', '--cache': 'cacheFile' }[flag]] = value;
    } else if (flags[flag]) {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value) || value <= 0 || (flag === '--concurrency' && !Number.isInteger(value))) throw new Error('Invalid value for ' + flag);
      options[flags[flag]] = flag === '--timeout' ? value * 1000 : value;
    } else throw new Error('Unknown option: ' + flag);
  }
  return options;
}

function writeAtomic(filename, text) {
  mkdirSync(dirname(filename), { recursive: true });
  const temporary = filename + '.' + process.pid + '.tmp';
  writeFileSync(temporary, text);
  renameSync(temporary, filename);
}

function writeReports(options, results, summary) {
  writeAtomic(options.out, JSON.stringify(results, null, 2) + '\n');
  writeAtomic(join(dirname(options.out), 'link-report-summary.json'), JSON.stringify(summary, null, 2) + '\n');
  writeAtomic(join(dirname(options.out), 'link-report.html'), htmlReport(results, summary));
}

function printFindings(results, selected, heading) {
  const pages = pagesWithFindings(results, selected);
  if (!pages.length) return;
  console.log('\n' + heading);
  for (const [source, urls] of pages) {
    console.log('  ' + source);
    for (const row of urls.values()) console.log('    ' + row.url + ' — ' + row.detail +
      (row.lines.size ? ' (line ' + [...row.lines].sort((a,b) => a-b).join(', ') + ')' : ''));
  }
}

async function main() {
  if (process.argv.slice(2).some(arg => ['--help','-h'].includes(arg))) { console.log(HELP); return; }
  let options;
  try { options = optionsFrom(process.argv.slice(2)); }
  catch (error) { console.error(error.message + '\n' + HELP); process.exitCode = 2; return; }
  try {
    let items;
    try { items = JSON.parse(readFileSync(options.input, 'utf8')); }
    catch { throw new Error('Stage-one results are missing, unreadable, or invalid JSON; run stage 1 first'); }
    let cache = {};
    try {
      const stored = JSON.parse(readFileSync(options.cacheFile, 'utf8'));
      if (stored.version === CACHE_VERSION && stored.entries && typeof stored.entries === 'object' && !Array.isArray(stored.entries)) cache = stored.entries;
      else console.log('Ignoring an obsolete verification cache.');
    } catch (error) {
      if (error.code !== 'ENOENT') console.log('Ignoring an unreadable verification cache.');
    }
    const outcome = await verifyLinks(items, { ...options, cache }, {
      launch: () => puppeteer.launch({ headless: true, protocolTimeout: options.timeoutMs,
        ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }) }),
    });
    const summary = { ...outcome.summary, completedAt: new Date().toISOString(),
      cacheDays: { healthy: options.healthyDays, broken: options.brokenDays, uncertain: options.uncertainDays } };
    writeReports(options, outcome.results, summary);
    writeAtomic(options.cacheFile, JSON.stringify({ version: CACHE_VERSION, entries: outcome.cache }, null, 2) + '\n');
    console.log('Stage 2: ' + summary.counts.DEAD + ' broken, ' + summary.counts.UNKNOWN + ' uncertain, ' + summary.counts.ALIVE +
      ' verified (' + summary.cached + ' cached). ' + summary.status + '.');
    printFindings(outcome.results, 'DEAD', 'Pages with broken links:');
    printFindings(outcome.results, 'UNKNOWN', 'Pages with uncertain links:');
    console.log('\nReports: ' + options.out + ' and ' + join(dirname(options.out), 'link-report.html'));
    if (summary.status === 'incomplete') console.log('Chrome verification could not finish. Fix the local browser setup and rerun.');
    process.exitCode = outcome.exitCode;
  } catch (error) {
    const summary = { status: 'failed', error: error.message, completedAt: new Date().toISOString() };
    // Replace old findings so stale successful output cannot masquerade as this run.
    writeReports(options, [], summary);
    console.error('Stage 2 failed: ' + error.message);
    process.exitCode = 2;
  }
}

await main();
