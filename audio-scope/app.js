/* Audio Scope UI — microphone, files, and a built-in test tone.
 * Only the local analyzer.wasm is fetched. All audio stays on this device.
 * Window choice and rendering are JS; FFT and metrics are exclusively Wasm.
 */
(() => {
  'use strict';

  const WINDOW = 4096;
  const HOP = 1024;
  const TEST_RATE = 48000;
  const $ = (id) => document.getElementById(id);
  const ids = [
    'wasmStatus', 'recordBtn', 'stopBtn', 'recordStatus', 'playback',
    'downloadLink', 'fileInput', 'testToneBtn', 'channelSelect',
    'rms', 'peak', 'dominantHz', 'centroidHz', 'waveform', 'spectrum'
  ];
  const ui = Object.fromEntries(ids.map((id) => [id, $(id)]));
  const missing = ids.filter((id) => !ui[id]);
  if (missing.length) {
    console.error('Audio Scope: 必須UI要素が見つかりません:', missing.join(', '));
    return;
  }

  let wasm = null;
  let wasmMemory = null;
  let audioContext = null;
  let stream = null;
  let recorder = null;
  let chunks = [];
  let tickHandle = null;
  let recordStarted = 0;
  let recordState = 'idle'; // idle, starting, recording, stopping
  let recordingObjectUrl = null;
  let currentBuffer = null;
  let analysisSerial = 0;

  function message(where, text) {
    where.textContent = text;
  }

  function setRecordingControls() {
    const busy = recordState !== 'idle';
    ui.recordBtn.disabled = !wasm || busy;
    ui.stopBtn.disabled = !wasm || (recordState !== 'recording');
  }

  function reportError(error, prefix = 'エラー') {
    const text = error instanceof Error ? error.message : String(error);
    message(ui.recordStatus, prefix + '：' + text);
  }

  async function loadWasm() {
    message(ui.wasmStatus, 'Wasm を読み込み中…');
    ui.testToneBtn.disabled = true;
    ui.fileInput.disabled = true;
    setRecordingControls();
    try {
      // The only fetch in this application. There is no network audio upload.
      const response = await fetch('./analyzer.wasm');
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const bytes = await response.arrayBuffer();
      const instance = await WebAssembly.instantiate(bytes, {});
      const exports = instance.instance.exports;
      const required = [
        'get_input_ptr', 'get_input_capacity', 'analyze', 'get_rms',
        'get_peak', 'get_dominant_hz', 'get_centroid_hz',
        'get_spectrum_ptr', 'get_spectrum_len'
      ];
      for (const name of required) {
        if (typeof exports[name] !== 'function') {
          throw new Error('必要なWasm関数がありません: ' + name);
        }
      }
      if (!(exports.memory instanceof WebAssembly.Memory)) {
        throw new Error('Wasmメモリを取得できません');
      }
      if (exports.get_input_capacity() !== WINDOW ||
          exports.get_spectrum_len() !== WINDOW / 2) {
        throw new Error('Wasm解析バッファのサイズが不正です');
      }
      wasm = exports;
      wasmMemory = exports.memory;
      message(ui.wasmStatus, 'Wasm 読み込み済み（' + bytes.byteLength + ' bytes）');
      ui.testToneBtn.disabled = false;
      ui.fileInput.disabled = false;
      setRecordingControls();
    } catch (error) {
      wasm = null;
      wasmMemory = null;
      message(ui.wasmStatus, 'Wasm 読み込み失敗：' + error.message +
        '。JavaScript解析には切り替えません。');
      setRecordingControls();
    }
  }

  function context() {
    if (!audioContext || audioContext.state === 'closed') {
      const Context = window.AudioContext || window.webkitAudioContext;
      if (!Context) throw new Error('このブラウザはAudioContextに対応していません');
      audioContext = new Context();
    }
    return audioContext;
  }

  function setChannels(buffer) {
    ui.channelSelect.replaceChildren();
    for (let index = 0; index < buffer.numberOfChannels; index++) {
      const option = document.createElement('option');
      option.value = String(index);
      option.textContent = 'CH ' + (index + 1);
      ui.channelSelect.append(option);
    }
    ui.channelSelect.value = '0';
    ui.channelSelect.hidden = buffer.numberOfChannels < 2;
    ui.channelSelect.disabled = buffer.numberOfChannels < 2;
  }

  function chooseWindow(samples) {
    const count = samples.length;
    if (count <= WINDOW) {
      const padded = new Float32Array(WINDOW);
      padded.set(samples);
      return { data: padded, count, start: 0 };
    }

    // Always evaluate the last full window, even when the signal ends
    // between hop boundaries; this avoids losing a loud tail.
    const end = count - WINDOW;
    let bestStart = 0;
    let bestEnergy = -1;
    function evaluate(start) {
      let energy = 0;
      for (let i = start; i < start + WINDOW; i++) {
        const value = samples[i];
        energy += value * value;
      }
      if (energy > bestEnergy) {
        bestEnergy = energy;
        bestStart = start;
      }
    }
    for (let start = 0; start <= end; start += HOP) evaluate(start);
    if (end % HOP !== 0) evaluate(end);
    return { data: samples.slice(bestStart, bestStart + WINDOW),
      count: WINDOW, start: bestStart };
  }

  function drawEmpty(canvas, label) {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const width = canvas.width;
    const height = canvas.height;
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#475569';
    ctx.font = '14px sans-serif';
    ctx.fillText(label, 12, 24);
  }

  function drawGraph(canvas, values, kind, sampleRate) {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const width = canvas.width;
    const height = canvas.height;
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = '#cbd5e1';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, height / 2);
    ctx.lineTo(width, height / 2);
    ctx.stroke();

    ctx.strokeStyle = kind === 'wave' ? '#2563eb' : '#7c3aed';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    if (kind === 'wave') {
      const scale = height * 0.43;
      for (let x = 0; x < width; x++) {
        const index = Math.min(values.length - 1,
          Math.floor(x * values.length / width));
        const y = height / 2 - values[index] * scale;
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
    } else {
      // A linear-frequency spectrum: one displayed column represents
      // the maximum magnitude among its FFT bins (peak-preserving).
      const peaks = new Float32Array(width);
      let maximum = 0;
      for (let bin = 1; bin < values.length; bin++) {
        const x = Math.min(width - 1, Math.floor(bin * width / values.length));
        peaks[x] = Math.max(peaks[x], values[bin]);
        maximum = Math.max(maximum, values[bin]);
      }
      for (let x = 0; x < width; x++) {
        const y = height - 8 -
          (maximum > 0 ? peaks[x] / maximum * (height - 20) : 0);
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.fillStyle = '#334155';
      ctx.font = '12px sans-serif';
      ctx.fillText('0 Hz', 6, 14);
      ctx.fillText(Math.round(sampleRate / 2) + ' Hz', Math.max(6, width - 85), 14);
    }
    ctx.stroke();
  }

  function showMetrics(rms, peak, dominantHz, centroidHz) {
    ui.rms.textContent = rms.toFixed(6);
    ui.peak.textContent = peak.toFixed(6);
    ui.dominantHz.textContent = dominantHz.toFixed(2) + ' Hz';
    ui.centroidHz.textContent = centroidHz.toFixed(2) + ' Hz';
  }

  function analyzeSamples(samples, sampleRate) {
    if (!wasm || !wasmMemory) throw new Error('Wasmが読み込まれていません');
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
      throw new Error('サンプリング周波数が不正です');
    }

    const selected = chooseWindow(samples);
    const ptr = wasm.get_input_ptr();
    const length = wasm.get_input_capacity();
    const memory = wasmMemory.buffer;
    if (ptr % 4 !== 0 || ptr + length * 4 > memory.byteLength) {
      throw new Error('Wasm入力バッファが不正です');
    }

    const view = new Float32Array(memory, ptr, length);
    view.fill(0);
    view.set(selected.data);
    wasm.analyze(selected.count, sampleRate);
    const result = [
      wasm.get_rms(),
      wasm.get_peak(),
      wasm.get_dominant_hz(),
      wasm.get_centroid_hz()
    ];
    if (!result.every(Number.isFinite)) {
      throw new Error('Wasmが不正な解析数値を返しました');
    }
    const spectrumPtr = wasm.get_spectrum_ptr();
    const spectrumLength = wasm.get_spectrum_len();
    if (spectrumLength !== WINDOW / 2 || spectrumPtr % 4 !== 0 ||
        spectrumPtr + spectrumLength * 4 > wasmMemory.buffer.byteLength) {
      throw new Error('Wasmスペクトルバッファが不正です');
    }
    const spectrum = new Float32Array(wasmMemory.buffer,
      spectrumPtr, spectrumLength).slice();
    showMetrics(...result);
    drawGraph(ui.waveform, selected.data, 'wave', sampleRate);
    drawGraph(ui.spectrum, spectrum, 'spectrum', sampleRate);
  }

  async function analyzeBuffer(buffer) {
    if (!wasm) throw new Error('Wasmが読み込まれていません');
    currentBuffer = buffer;
    setChannels(buffer);
    analyzeSelectedChannel();
  }

  function analyzeSelectedChannel() {
    if (!currentBuffer) return;
    const channel = Number(ui.channelSelect.value) || 0;
    if (channel < 0 || channel >= currentBuffer.numberOfChannels) {
      throw new Error('チャンネル選択が不正です');
    }
    analyzeSamples(currentBuffer.getChannelData(channel),
      currentBuffer.sampleRate);
  }

  async function decodeBlob(blob) {
    const serial = ++analysisSerial;
    const bytes = await blob.arrayBuffer();
    // decodeAudioData can detach the passed buffer; always use a fresh copy.
    const decoded = await context().decodeAudioData(bytes.slice(0));
    if (serial === analysisSerial) await analyzeBuffer(decoded);
  }

  function errorMessage(error) {
    if (error && error.name === 'NotAllowedError') {
      return 'マイクの使用が拒否されました。ブラウザの許可設定を確認してください。';
    }
    if (error && error.name === 'NotFoundError') {
      return 'マイクが見つかりません。接続を確認してください。';
    }
    if (error && error.name === 'NotReadableError') {
      return 'マイクを使用できません。他のアプリが利用中の可能性があります。';
    }
    if (error && error.name === 'SecurityError') {
      return 'このページではマイクを利用できません。HTTPSまたはlocalhostで開いてください。';
    }
    if (error && error.name === 'AbortError') {
      return 'マイクの初期化が中断されました。';
    }
    return 'マイク録音に失敗しました：' + (error && error.message || String(error));
  }

  function supportedMimeType() {
    const candidates = [
      'audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'
    ];
    if (typeof MediaRecorder.isTypeSupported !== 'function') return '';
    return candidates.find((type) => MediaRecorder.isTypeSupported(type)) || '';
  }

  function extensionForMime(mime) {
    const normalized = (mime || '').toLowerCase();
    if (normalized.includes('mp4') || normalized.includes('aac')) return 'm4a';
    if (normalized.includes('ogg')) return 'ogg';
    if (normalized.includes('wav')) return 'wav';
    if (normalized.includes('webm')) return 'webm';
    return 'audio';
  }

  function stopStreamTracks() {
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
      stream = null;
    }
  }

  function stopTick() {
    if (tickHandle !== null) {
      clearInterval(tickHandle);
      tickHandle = null;
    }
  }

  function elapsedText() {
    const elapsed = Math.max(0, (performance.now() - recordStarted) / 1000);
    return '録音中 ' + elapsed.toFixed(1) + ' 秒';
  }

  async function beginRecording() {
    if (!wasm || recordState !== 'idle') return;
    recordState = 'starting';
    message(ui.recordStatus, 'マイクの許可を確認中…');
    setRecordingControls();

    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new DOMException(
          'マイクはHTTPSまたはlocalhostでのみ利用できます', 'SecurityError');
      }
      if (typeof MediaRecorder === 'undefined') {
        throw new Error('このブラウザはMediaRecorderに対応していません');
      }
      // Explicitly disable processing for measurement-friendly recording.
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false
        }
      });

      const type = supportedMimeType();
      recorder = type ? new MediaRecorder(stream, { mimeType: type }) :
        new MediaRecorder(stream);
      chunks = [];

      recorder.addEventListener('dataavailable', (event) => {
        if (event.data && event.data.size > 0) chunks.push(event.data);
      });
      recorder.addEventListener('error', (event) => {
        stopStreamTracks();
        stopTick();
        recordState = 'idle';
        setRecordingControls();
        message(ui.recordStatus, errorMessage(event.error || new Error('録音処理エラー')));
      });
      recorder.addEventListener('stop', async () => {
        stopStreamTracks();
        stopTick();
        recordState = 'idle';
        setRecordingControls();
        if (chunks.length === 0) {
          message(ui.recordStatus, '録音データがありません。');
          return;
        }
        const mime = recorder.mimeType ||
          (chunks[0] && chunks[0].type) || type || 'application/octet-stream';
        const blob = new Blob(chunks, { type: mime });
        if (recordingObjectUrl) URL.revokeObjectURL(recordingObjectUrl);
        recordingObjectUrl = URL.createObjectURL(blob);
        ui.playback.src = recordingObjectUrl;
        ui.playback.controls = true;
        ui.downloadLink.href = recordingObjectUrl;
        ui.downloadLink.download = 'audio-scope-recording.' + extensionForMime(mime);
        ui.downloadLink.hidden = false;
        message(ui.recordStatus, '録音完了（' + blob.size + ' bytes）。解析中…');
        try {
          await decodeBlob(blob);
          message(ui.recordStatus, '録音完了（' + blob.size + ' bytes）。解析完了');
        } catch (error) {
          message(ui.recordStatus, '録音完了（' + blob.size +
            ' bytes）。解析エラー：' + error.message);
        }
      }, { once: true });

      recorder.start();
      recordStarted = performance.now();
      recordState = 'recording';
      message(ui.recordStatus, elapsedText());
      tickHandle = setInterval(() => {
        if (recordState === 'recording') {
          message(ui.recordStatus, elapsedText());
        }
      }, 100);
      setRecordingControls();
    } catch (error) {
      stopStreamTracks();
      stopTick();
      recorder = null;
      recordState = 'idle';
      setRecordingControls();
      message(ui.recordStatus, errorMessage(error));
    }
  }

  function endRecording() {
    if (recordState !== 'recording' || !recorder) return;
    recordState = 'stopping';
    setRecordingControls();
    message(ui.recordStatus, '録音を停止しています…');
    stopTick();
    // Release microphone immediately; the recorder's stop event finalizes data.
    stopStreamTracks();
    try {
      if (recorder.state !== 'inactive') recorder.stop();
    } catch (error) {
      recordState = 'idle';
      message(ui.recordStatus, '録音停止エラー：' + error.message);
      setRecordingControls();
    }
  }

  async function onFileChange() {
    const file = ui.fileInput.files && ui.fileInput.files[0];
    if (!file) return;
    try {
      await decodeBlob(file);
      message(ui.recordStatus, '音声ファイルを解析しました：' + file.name);
    } catch (error) {
      reportError(error, 'ファイルの読み込み・解析エラー');
    }
  }

  function onTestTone() {
    if (!wasm) {
      message(ui.wasmStatus, 'Wasmを読み込めていないため解析できません');
      return;
    }
    const tone = new Float32Array(TEST_RATE);
    for (let i = 0; i < tone.length; i++) {
      tone[i] = 0.8 * Math.sin(2 * Math.PI * 440 * i / TEST_RATE);
    }
    // Test tone uses the same window selection and Wasm analysis path,
    // but doesn't need a microphone or AudioContext.
    analysisSerial++;
    currentBuffer = null;
    ui.channelSelect.hidden = true;
    ui.channelSelect.disabled = true;
    try {
      analyzeSamples(tone, TEST_RATE);
      message(ui.recordStatus, '440Hzテスト音を解析しました（48,000Hz・振幅0.8・1秒）');
    } catch (error) {
      reportError(error, 'テスト音の解析エラー');
    }
  }

  ui.recordBtn.addEventListener('click', () => { void beginRecording(); });
  ui.stopBtn.addEventListener('click', endRecording);
  ui.fileInput.addEventListener('change', () => { void onFileChange(); });
  ui.testToneBtn.addEventListener('click', onTestTone);
  ui.channelSelect.addEventListener('change', () => {
    try { analyzeSelectedChannel(); }
    catch (error) { reportError(error, 'チャンネル解析エラー'); }
  });
  window.addEventListener('pagehide', () => {
    stopTick();
    stopStreamTracks();
    if (recordingObjectUrl) {
      URL.revokeObjectURL(recordingObjectUrl);
      recordingObjectUrl = null;
    }
  });

  ui.playback.controls = true;
  ui.channelSelect.hidden = true;
  ui.channelSelect.disabled = true;
  ui.downloadLink.hidden = true;
  ui.testToneBtn.disabled = true;
  ui.fileInput.disabled = true;
  showMetrics(0, 0, 0, 0);
  drawEmpty(ui.waveform, '4096サンプルの波形');
  drawEmpty(ui.spectrum, '4096点FFTスペクトル');
  void loadWasm();
})();
