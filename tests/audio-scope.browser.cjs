'use strict';

/**
 * Playwright regression for Audio Scope (Chromium fake microphone only).
 *
 * Requires: npm install --no-save playwright@1.56.1
 *           npx playwright install --with-deps chromium
 *           bash audio-scope/build.sh
 * Run:      node tests/audio-scope.browser.cjs
 *
 * Serves the repository root at localhost. Never opens the user's microphone.
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const HOST = '127.0.0.1';
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function staticServer() {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://' + HOST);
      if (!['GET', 'HEAD'].includes(req.method)) {
        res.writeHead(405, { 'Content-Type': 'text/plain' });
        res.end('Method Not Allowed');
        return;
      }
      let decoded;
      try { decoded = decodeURIComponent(url.pathname); }
      catch {
        res.writeHead(400);
        res.end('Invalid URL');
        return;
      }
      if (decoded.includes('\0') || decoded.split('/').includes('..')) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      let target = path.resolve(ROOT, '.' + decoded);
      if (target !== ROOT && !target.startsWith(ROOT + path.sep)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      let stats;
      try { stats = await fs.stat(target); }
      catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('Not Found');
          return;
        }
        throw error;
      }
      if (stats.isDirectory()) {
        target = path.join(target, 'index.html');
        stats = await fs.stat(target);
      }
      if (!stats.isFile()) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      const content = await fs.readFile(target);
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(target).toLowerCase()] ||
          'application/octet-stream',
        'Content-Length': content.length,
        'Cache-Control': 'no-store'
      });
      res.end(req.method === 'HEAD' ? undefined : content);
    } catch (error) {
      console.error('Static server error:', error);
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Internal Server Error');
    }
  });
}

const metricIds = ['rms', 'peak', 'dominantHz', 'centroidHz'];

async function numericMetric(page, id) {
  const value = (await page.locator('#' + id).innerText()).trim();
  const numeric = Number.parseFloat(value);
  assert.ok(Number.isFinite(numeric),
    id + ' must show a finite numeric value, received: ' + JSON.stringify(value));
  return { displayed: value, numeric };
}

async function waitForRecordingCompletion(page) {
  await page.waitForFunction(() => {
    const element = document.getElementById('recordStatus');
    return element && element.textContent.includes('録音完了') &&
      !element.textContent.includes('解析中');
  }, null, { timeout: 20000 });
}

async function run() {
  const server = staticServer();
  let browser;
  let context;
  const consoleErrors = [];
  const pageErrors = [];
  const requestFailures = [];
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, HOST, resolve);
    });
    const address = server.address();
    const base = 'http://' + HOST + ':' + address.port;
    console.log('Serving repository root at ' + base);
    const wasmResponse = await new Promise((resolve, reject) => {
      http.get(base + '/audio-scope/analyzer.wasm', (response) => {
        response.resume();
        response.on('end', () => resolve({
          status: response.statusCode,
          mime: response.headers['content-type']
        }));
        response.on('error', reject);
      }).on('error', reject);
    });
    assert.equal(wasmResponse.status, 200, 'Wasm file must be served');
    assert.equal(wasmResponse.mime, 'application/wasm',
      'Wasm Content-Type must be application/wasm');
    console.log('PASS Wasm HTTP MIME: ' + wasmResponse.mime);

    browser = await chromium.launch({
      headless: true,
      args: [
        '--use-fake-device-for-media-stream',
        '--use-fake-ui-for-media-stream'
      ]
    });
    context = await browser.newContext({
      permissions: ['microphone'],
      baseURL: base
    });
    const page = await context.newPage();
    page.on('console', message => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
    page.on('pageerror', error => pageErrors.push(String(error)));
    page.on('requestfailed', request => {
      requestFailures.push(request.url() + ': ' +
        (request.failure() && request.failure().errorText));
    });

    const response = await page.goto('/audio-scope/', {
      waitUntil: 'load',
      timeout: 30000
    });
    assert.equal(response.status(), 200, 'Audio Scope page must load');
    await page.locator('#wasmStatus').getByText(/Wasm 読み込み済み/).waitFor({
      state: 'visible',
      timeout: 30000
    });
    const wasmStatus = (await page.locator('#wasmStatus').innerText()).trim();
    assert.match(wasmStatus, /^Wasm 読み込み済み（\d+ bytes）$/);
    console.log('PASS Wasm state: ' + wasmStatus);

    await page.locator('#testToneBtn').click();
    await page.waitForFunction(() => {
      return document.getElementById('recordStatus')?.textContent
        .includes('440Hzテスト音を解析しました');
    }, null, { timeout: 15000 });
    const testMetrics = {};
    for (const id of metricIds) testMetrics[id] = await numericMetric(page, id);
    const toneFrequency = testMetrics.dominantHz.numeric;
    assert.ok(toneFrequency >= 428 && toneFrequency <= 452,
      '440Hz test tone dominant frequency ' + toneFrequency +
      ' is outside the specified 428–452Hz interval');
    assert.ok(testMetrics.rms.numeric > 0, '440Hz RMS must be positive');
    assert.ok(testMetrics.peak.numeric > 0, '440Hz peak must be positive');
    console.log('PASS 440Hz test tone: ' +
      JSON.stringify(Object.fromEntries(metricIds.map(id => [id, testMetrics[id].displayed]))));

    await page.locator('#recordBtn').click();
    await page.waitForFunction(() => document.getElementById('recordStatus')
      ?.textContent.includes('録音中'), null, { timeout: 15000 });
    await page.waitForTimeout(1500);
    await page.locator('#stopBtn').click();
    await waitForRecordingCompletion(page);

    const recordStatus = (await page.locator('#recordStatus').innerText()).trim();
    assert.match(recordStatus, /録音完了/);
    assert.match(recordStatus, /解析完了/,
      'Recording must automatically decode and analyze successfully');
    const playbackSrc = await page.locator('#playback').getAttribute('src');
    const downloadHref = await page.locator('#downloadLink').getAttribute('href');
    assert.ok(playbackSrc?.startsWith('blob:'),
      'Playback src must be a blob URL, received: ' + playbackSrc);
    assert.ok(downloadHref?.startsWith('blob:'),
      'Download href must be a blob URL, received: ' + downloadHref);
    assert.equal(playbackSrc, downloadHref,
      'Recorded playback and download must reference the same blob');
    assert.equal(await page.locator('#downloadLink').isVisible(), true,
      'Download link must be visible after recording');
    const downloadName = await page.locator('#downloadLink').getAttribute('download');
    assert.match(downloadName || '', /^audio-scope-recording\.(webm|m4a|ogg|wav|audio)$/);
    const recordedMetrics = {};
    for (const id of metricIds) recordedMetrics[id] = await numericMetric(page, id);
    assert.ok(recordedMetrics.rms.numeric > 0,
      'Recorded fake-microphone audio must have positive RMS');
    assert.ok(recordedMetrics.peak.numeric > 0,
      'Recorded fake-microphone audio must have positive peak');

    console.log('PASS fake microphone recording: ' + recordStatus);
    console.log('Recorded metrics: ' +
      JSON.stringify(Object.fromEntries(metricIds.map(id => [
        id, recordedMetrics[id].displayed
      ]))));
    console.log('Recording blob URL prefixes: playback=' +
      playbackSrc.slice(0, 5) + ', download=' + downloadHref.slice(0, 5));
    console.log('Recording filename: ' + downloadName);

    assert.deepEqual(consoleErrors, [], 'Browser console errors');
    assert.deepEqual(pageErrors, [], 'Uncaught page errors');
    assert.deepEqual(requestFailures, [], 'Failed browser requests');
    console.log('PASS no browser console errors, page errors, or failed requests');
    console.log('Audio Scope Playwright fake-microphone regression PASSED');
  } finally {
    if (context) await context.close();
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
}

run().catch(error => {
  console.error('FAIL Audio Scope Playwright regression:', error.stack || error);
  process.exitCode = 1;
});
