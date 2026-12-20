# Audio Scope — WebAssembly音声解析

公開予定URL: https://2rwa.github.io/tmp-202611/audio-scope/

ブラウザで動作する日本語の音声解析・マイク録音ツールです。4096点FFTと数値指標の計算は **Cから生成する本物のWebAssembly** が実行します。JavaScriptは画面、入力、録音、デコード、表示、4096サンプル窓の選択を担当し、解析をJavaScriptのFFTで代替しません。

> **開発状況:** このREADMEはC解析コアおよびビルドスクリプトの追加時点で作成しました。画面・録音・テスト・公開の実装は後続コミットで追加します。上記URLが現在この機能を提供することを保証するものではありません。

## 使い方（画面実装後）

1. ページを開き「Wasm 読み込み済み」と読み込んだバイト数が表示されることを確認します。読み込みに失敗した場合はエラーを表示し、JavaScriptによる解析への自動切り替えはしません。
2. **マイク録音:** 「録音開始」を押してブラウザのマイク使用を許可し、「録音停止」で終了します。録音中は経過時間が表示されます。終了後は音声の再生、ダウンロード、および自動解析ができます。停止時にはマイクのtrackを停止します。許可拒否やデバイス未検出時には日本語でエラーを表示します。
3. **ファイル入力:** `audio/*` の音声ファイルを選択します。ブラウザの `AudioContext.decodeAudioData` でデコードします。ステレオ音声の場合は **CH 1 / CH 2** を選んで解析し直せます。録音した音声も同じデコード経路を使います。
4. **440Hzテスト音:** ボタンを押すと、48,000Hzサンプリング、振幅0.8、1秒の正弦波をブラウザ内で合成して解析します。マイクの許可は不要です。
5. 結果には **RMS、ピーク、支配的周波数（Hz）、スペクトル重心（Hz）** および波形・FFTスペクトルを表示します。

録音形式は、対応する場合 `audio/webm;codecs=opus`、`audio/webm`、`audio/mp4`、ブラウザ既定の順に選択します。ダウンロード拡張子は実際の形式に合わせます。

## 解析方式

- 解析窓は **4096サンプル**。長い入力では先頭から **1024サンプル刻み** で4096サンプル窓を調べ、**生サンプルのRMSが最大の窓**を選びます。最後の端数に対応する窓も評価します。短い音声はFFT入力を **ゼロ詰め** します。
- Wasmコア: radix-2反復型4096点FFT（ビット反転並べ替え）、Hann窓、DCを除外した最大スペクトルbinによる支配的周波数、bin 1以降の `Σ(周波数 × マグニチュード) / Σ(マグニチュード)` によるスペクトル重心。
- RMSとピークはHann窓を掛ける前の生サンプルから算出します。無音はすべての数値指標を0にします。周波数bin幅は `sampleRate / 4096` です。短い入力のRMSは実サンプル数を分母とし、ゼロ詰めを分母へ含めません。
- 入力は静的 `float[4096]`、スペクトルは静的 `float[2048]` です。`get_input_ptr()` のアドレスにJSから `Float32Array` で書き込み、`analyze(sample_count, sample_rate)` を呼んで結果を取得します。
- 公開するWasm関数は `get_input_ptr`、`get_input_capacity`、`analyze`、`get_rms`、`get_peak`、`get_dominant_hz`、`get_centroid_hz`、`get_spectrum_ptr`、`get_spectrum_len` の9個です。`sin`、`cos`、`sqrt` はlibmに依存しないC実装を使用します。

## ビルド

前提: `clang` と `wasm-ld`（LLVM lld）。リポジトリのルートで実行します。

```sh
bash audio-scope/build.sh
# 出力先は任意に指定可能。存在しないディレクトリも自動作成します。
bash audio-scope/build.sh /tmp/audio-scope-build/analyzer.wasm
```

`build.sh` は `clang --target=wasm32 -O2 -nostdlib`、`--no-entry`、9つの明示的export、`--initial-memory=262144` を使用します。既定の出力は `audio-scope/analyzer.wasm` です。**生成されたWasmはソース管理に含めず、CIとPagesビルドのたびに生成します。** ブラウザで動かす際は、WasmをHTTPで取得できる静的サーバーが必要です。HTMLを `file://` で直接開く方法は使用しません。

## テスト（テスト実装追加後）

Node.js 22以上でビルドしたWasmを実際にインスタンス化して検証します。テストスクリプトは後続コミットで追加します。

```sh
bash audio-scope/build.sh audio-scope/analyzer.wasm
node tests/audio-scope.test.mjs
# 外部依存のPlaywright 1.56.1とChromiumを準備してから:
node tests/audio-scope.browser.cjs
```

Nodeテストでは440Hz（RMS約0.5657、ピーク約0.8、支配的周波数約440Hz、重心約440Hz）、880Hz、無音、2048点スペクトル、画面の静的要件を確認します。PlaywrightではChromiumの `--use-fake-device-for-media-stream` と `--use-fake-ui-for-media-stream` を使い、録音開始・停止、blob URL、解析結果を確認します。**テストでユーザーの実マイクを録音しません。** GitHub Actionsでは専用回帰テストと既存Pages workflowへの統合を予定しています。

## プライバシーとマイク許可

**音声データを外部サーバーへ送信しません。** 解析、テスト音の生成、ファイルのデコード、録音と表示はブラウザ内で完結します。`fetch` は同じサイトにある **`analyzer.wasm` の読み込みだけ**に使用し、録音データや解析結果の転送には使いません。音声をダウンロードするかどうかは利用者が選べます。

マイクへのアクセスにはブラウザの許可が必要です。**マイクはHTTPSまたはlocalhostなどの安全なコンテキストでのみ利用できます。** マイクを許可しなくてもファイル入力と内蔵440Hzテスト音は利用できます。許可を拒否した場合はその旨を表示します。
