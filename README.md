# GLSL Gallery 2026 (KDU hiro)

学生の GLSL 作品を並べて公開するギャラリー。`docs/` 配下だけが GitHub Pages で公開される。

## 構成

```
docs/                       # ← ここだけが公開される
├── index.html              # ギャラリー(一覧)ページ
├── view.html                # 個別シェーダーの表示ページ
├── css/
├── js/
│   └── engine/              # WebGL レンダラー本体
├── shaders/
│   ├── list.json            # ※Actions が生成(コミットしない)
│   └── <id>/
│       ├── shader.json
│       └── image.glsl ...
├── assets/
│   ├── textures/
│   └── thumbs/               # ※Actions が生成(コミットしない)
└── movie/                    # 各シェーダーの 1920x1080 ループMP4 (手動生成・コミットする)

scripts/
├── build-list.mjs           # docs/shaders を走査して list.json を生成
├── build-thumbs.mjs         # puppeteer でサムネイル画像を生成
├── build-movies.mjs         # puppeteer + ffmpeg で docs/movie/<id>.mp4 を生成
└── lib/estimate-loop-duration.mjs  # image.glsl の iTime 使用状況から動画の長さを推定

.github/workflows/deploy.yml # push時に list.json / thumbs をビルドして GitHub Pages に公開
```

## シェーダーを追加する

1. `docs/shaders/<id>/` ディレクトリを作る(`<id>` は URL に使われる英数字推奨)。
2. `shader.json` を書く:

```json
{
  "id": "your-id",
  "title": "作品タイトル",
  "author": "作者名",
  "description": "説明",
  "tags": ["tag1", "tag2"],
  "created": "2026-09-29",
  "buffers": { "image": "image.glsl" }
}
```

`loopSeconds`(任意)を足すと、動画書き出し時の長さの自動推定より優先される。

3. `image.glsl` に Shadertoy 形式のフラグメントシェーダーを書く。**shadertoy.com と同じ流儀で、`mainImage(out vec4 fragColor, in vec2 fragCoord)` の実装だけを書けばよい**(`precision` 宣言・uniform 宣言・`main()` はエンジン側が自動で付与するので書かない)。利用可能な uniform:

   | uniform | 型 | 内容 |
   |---|---|---|
   | `iResolution` | `vec3` | キャンバス解像度 (px) |
   | `iTime` | `float` | 経過時間 (秒) |
   | `iTimeDelta` | `float` | 直前フレームからの経過時間 (秒) |
   | `iFrame` | `int` | フレーム番号 (0始まり) |
   | `iFrameRate` | `float` | 推定フレームレート (fps) |
   | `iMouse` | `vec4` | `xy`=マウス座標, `z`=押下中なら1 |
   | `iDate` | `vec4` | `xyzw`=年, 月(1-12), 日, 経過秒(その日の00:00から) |
   | `iChannel0`〜`iChannel3` | `sampler2D` | テクスチャチャンネル(未設定時は1x1のダミー) |
   | `iChannelResolution` | `vec3[4]` | 各チャンネルの解像度 |

   参考実装: [`docs/shaders/sample-01/image.glsl`](docs/shaders/sample-01/image.glsl)

## ローカルでの確認

```bash
npm install
npm run build:list    # docs/shaders/list.json を生成
npm run build:thumbs   # docs/assets/thumbs/*.png を生成 (puppeteer が必要)
```

その後 `docs/` を任意の静的サーバーで配信して確認する(例: `npx serve docs`)。

## 動画書き出し(docs/movie/)

各シェーダーを 1920x1080 の MP4 に変換して `docs/movie/<id>.mp4` に書き出す。list.json/thumbs と違い、生成に時間がかかる(ソフトウェアレンダリングで 1 本あたり数分)ことと `ffmpeg` が別途必要なことから、CI では自動実行せず手動で生成してコミットする運用にしている。

```bash
npm install
npm run build:list     # 先に docs/shaders/list.json を最新化しておく
npm run build:movies   # 要 ffmpeg (winget install Gyan.FFmpeg / choco install ffmpeg など)
```

**長さ**: 固定秒数ではなく、`image.glsl` が `iTime` をどう使っているか(`sin`/`cos`/`mod` に掛かっている係数、`float t = iTime*0.5;` のような1段階のエイリアスも追跡)から「一番遅く回っている成分の周期」を自動推定し、8〜20秒の範囲に丸めて使う(`scripts/lib/estimate-loop-duration.mjs`)。個別に秒数を指定したい場合は `shader.json` に `"loopSeconds": 12` を足せば自動推定より優先される。全シェーダーに固定秒数を強制したい場合は環境変数で上書きできる:

```bash
MOVIE_DURATION=10 MOVIE_FPS=24 npm run build:movies
```

**シームレスループ**: 動画をそのまま `<video loop>` 等で流しっぱなしにしても継ぎ目が目立たないように、実際には (長さ + 1秒) ぶん多く撮影し、末尾の1秒を先頭へクロスフェードしてから繋ぎ直している(`MOVIE_LOOP_OVERLAP=0` で無効化可能)。ただし `mod()`/`sin`/`cos` で明確に周期を持つ動きは自動推定で高精度に長さを合わせられる一方、fbmノイズやレイマーチを使う有機的な映像は数学的に厳密な周期を持たないため、推定した長さが実際の周期と完全には一致しないことがある。クロスフェードはその場合でも継ぎ目を目立たなくするための保険。

仕組み: `view.html?id=<id>&capture=1` で開くと UI(戻るリンク・キャプション)を隠し、`window.__renderer.renderOnce(t)` を外部から固定タイムステップで直接呼び出せるようにしている。実時間のrequestAnimationFrame任せではなくこの方式で1フレームずつ撮影するため、マシンの描画速度に関わらず常に同じ滑らかさの動画になる。

**スマホでの軽量化**: `view.html` はタッチ主体のデバイス(`matchMedia("(hover: none) and (pointer: coarse)")`)で開かれた場合、WebGLでのリアルタイム描画を行わず、代わりに対応する `docs/movie/<id>.mp4` を `<video autoplay loop muted playsinline>` で再生する(スマホのGPUでシェーダーをリアルタイム描画するのは負荷・電池消費が大きいため)。該当シェーダーの mp4 が未生成の場合は通常のWebGL描画にフォールバックする。

## BGM(docs/shaders/<id>/sounds.mp3)

シェーダーのフォルダに `sounds.mp3` を置くと、`view.html` でその作品を開いている間ループ再生される(動画再生/WebGL描画どちらの場合でも有効)。ファイルが無いシェーダーは何も再生されない。ブラウザの自動再生制限により音声付きの再生はユーザー操作なしに始められないことがあるため、最初の再生が拒否された場合は最初のクリック/タップ/キー入力で再生を再試行する。

## デプロイ

`main` ブランチへの push で GitHub Actions が `list.json` とサムネイルを再生成し、`docs/` を GitHub Pages にデプロイする。リポジトリの Settings → Pages で Source を "GitHub Actions" に設定しておくこと。
