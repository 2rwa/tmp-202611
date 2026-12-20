#!/usr/bin/env node
/**
 * Audio Scope's dependency-free WebAssembly and static UI regression checks.
 *
 * Run from the repository root (or any working directory):
 *   bash audio-scope/build.sh
 *   node tests/audio-scope.test.mjs
 *   WASM_PATH=/absolute/path/analyzer.wasm node tests/audio-scope.test.mjs
 *
 * A failed assertion prints its individual name and causes a nonzero exit.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, isAbsolute, resolve } from 'node:path';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const wasmPath = process.env.WASM_PATH
  ? (isAbsolute(process.env.WASM_PATH)
    ? process.env.WASM_PATH
    : resolve(process.cwd(), process.env.WASM_PATH))
  : resolve(repositoryRoot, 'audio-scope/analyzer.wasm');

const ids = [
  'wasmStatus', 'recordBtn', 'stopBtn', 'recordStatus', 'playback',
  'downloadLink', 'fileInput', 'testToneBtn', 'channelSelect',
  'rms', 'peak', 'dominantHz', 'centroidHz', 'waveform', 'spectrum'
];

let passed = 0;
let failed = 0;

function check(label, assertion) {
  try {
    assertion();
    passed += 1;
    console.log('PASS ' + label);
  } catch (error) {
    failed += 1;
    console.error('FAIL ' + label + ': ' + (error.stack || error.message || error));
  }
}

function approximately(label, actual, expected, tolerance) {
  check(label + ' (actual=' + actual + ', expected=' + expected + ' ±' + tolerance + ')',
    () => {
      assert.ok(Number.isFinite(actual), 'result must be finite');
      assert.ok(Math.abs(actual - expected) <= tolerance,
        'absolute error ' + Math.abs(actual - expected) +
        ' exceeds tolerance ' + tolerance);
    });
}

async function main() {
  const html = await readFile(resolve(repositoryRoot, 'audio-scope/index.html'), 'utf8');
  const app = await readFile(resolve(repositoryRoot, 'audio-scope/app.js'), 'utf8');

  for (const id of ids) {
    check('index.html has unique required id ' + id, () => {
      const occurrences = [...html.matchAll(new RegExp('\\bid=["\\x27]' + id +
        '["\\x27]', 'g'))].length;
      assert.equal(occurrences, 1, 'id must appear exactly once');
    });
    check('app.js references required id ' + id, () => {
      assert.ok(app.includes("'" + id + "'") ||
        app.includes('"' + id + '"'), 'missing app.js id reference');
    });
  }

  check('file input has type=file and accept=audio/*', () => {
    assert.match(html, /<input\b[^>]*\bid="fileInput"[^>]*\btype="file"[^>]*\baccept="audio\/\*"/);
  });
  check('playback uses audio controls', () => {
    assert.match(html, /<audio\b[^>]*\bid="playback"[^>]*\bcontrols\b/);
  });
  check('app.js includes getUserMedia', () => assert.match(app, /\bgetUserMedia\b/));
  check('app.js includes MediaRecorder', () => assert.match(app, /\bMediaRecorder\b/));
  check('app.js includes decodeAudioData', () => assert.match(app, /\bdecodeAudioData\b/));
  check('index.html loads app.js', () => assert.match(html, /\bsrc=["']\.\/app\.js["']/));
  check('XHR is absent from HTML and app', () => {
    assert.ok(!html.includes('XMLHttpRequest') && !app.includes('XMLHttpRequest'));
  });
  check('sendBeacon is absent from HTML and app', () => {
    assert.ok(!html.includes('navigator.sendBeacon') &&
      !app.includes('navigator.sendBeacon'));
  });
  check('app.js contains exactly one fetch call', () => {
    const matches = app.match(/\bfetch\s*\(/g) || [];
    assert.equal(matches.length, 1);
    assert.match(app, /fetch\s*\(\s*['"]\.\/analyzer\.wasm['"]\s*\)/);
  });

  const binary = await readFile(wasmPath);
  check('Wasm binary has standard magic bytes', () => {
    assert.equal(binary.subarray(0, 4).toString('hex'), '0061736d');
  });
  const { instance } = await WebAssembly.instantiate(binary, {});
  const wasm = instance.exports;

  const exportedNames = [
    'get_input_ptr', 'get_input_capacity', 'analyze', 'get_rms',
    'get_peak', 'get_dominant_hz', 'get_centroid_hz',
    'get_spectrum_ptr', 'get_spectrum_len'
  ];
  for (const name of exportedNames) {
    check('Wasm exports function ' + name, () => {
      assert.equal(typeof wasm[name], 'function');
    });
  }
  check('Wasm exports linear memory', () => {
    assert.ok(wasm.memory instanceof WebAssembly.Memory);
  });
  check('input capacity is 4096', () => assert.equal(wasm.get_input_capacity(), 4096));
  check('spectrum length is 2048', () => assert.equal(wasm.get_spectrum_len(), 2048));

  const inputPtr = wasm.get_input_ptr();
  const spectrumPtr = wasm.get_spectrum_ptr();
  check('input pointer points inside Wasm memory', () => {
    assert.equal(inputPtr % 4, 0);
    assert.ok(inputPtr >= 0 && inputPtr + 4096 * 4 <= wasm.memory.buffer.byteLength);
  });
  check('spectrum pointer points inside Wasm memory', () => {
    assert.equal(spectrumPtr % 4, 0);
    assert.ok(spectrumPtr >= 0 &&
      spectrumPtr + 2048 * 4 <= wasm.memory.buffer.byteLength);
  });

  // Keep the test on a real Wasm instance and pass input through the shared
  // static Float32Array, just as app.js does. No JS FFT is involved.
  const sampleRate = 48000;
  function run(samples) {
    const buffer = new Float32Array(wasm.memory.buffer, inputPtr, 4096);
    buffer.fill(0);
    buffer.set(samples);
    wasm.analyze(samples.length, sampleRate);
    return {
      rms: wasm.get_rms(),
      peak: wasm.get_peak(),
      dominantHz: wasm.get_dominant_hz(),
      centroidHz: wasm.get_centroid_hz(),
      spectrum: new Float32Array(
        wasm.memory.buffer, spectrumPtr, wasm.get_spectrum_len()).slice()
    };
  }
  function sine(frequency) {
    return Float32Array.from({ length: 4096 },
      (_, index) => 0.8 * Math.sin(2 * Math.PI * frequency * index / sampleRate));
  }

  const tone440 = run(sine(440));
  approximately('440Hz sine RMS', tone440.rms, 0.5657, 0.01);
  approximately('440Hz sine peak', tone440.peak, 0.8, 0.001);
  approximately('440Hz sine dominant frequency', tone440.dominantHz, 440, 12);
  approximately('440Hz sine spectral centroid', tone440.centroidHz, 440, 25);
  check('440Hz spectrum contains finite nonnegative magnitudes', () => {
    assert.equal(tone440.spectrum.length, 2048);
    assert.ok(tone440.spectrum.every(v => Number.isFinite(v) && v >= 0));
    assert.ok(tone440.spectrum.some(v => v > 0));
  });

  const tone880 = run(sine(880));
  approximately('880Hz sine dominant frequency', tone880.dominantHz, 880, 12);

  const silence = run(new Float32Array(4096));
  for (const key of ['rms', 'peak', 'dominantHz', 'centroidHz']) {
    check('silence ' + key + ' is exactly zero', () => {
      assert.equal(silence[key], 0);
    });
  }
  check('silence spectrum is all zero', () => {
    assert.ok(silence.spectrum.every(value => value === 0));
  });

  // Check that the sample_count contract also supports a short buffer.
  const short = run(new Float32Array([0.5, -0.5]));
  approximately('short input RMS ignores FFT zero padding', short.rms, 0.5, 0.00001);
  approximately('short input peak', short.peak, 0.5, 0.00001);

  // A second silent analysis after a nonzero buffer must not retain prior data.
  const silenceAfterShort = run(new Float32Array(4096));
  check('no stale RMS after short input', () => {
    assert.equal(silenceAfterShort.rms, 0);
  });

  console.log('\nAudio Scope: ' + passed + ' passed, ' + failed +
    ' failed, ' + (passed + failed) + ' assertions total.');
  if (failed > 0) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  console.error('FATAL Audio Scope regression: ' + (error.stack || error));
  console.error('Test aborted; run failed (nonzero exit).');
  process.exitCode = 1;
}
