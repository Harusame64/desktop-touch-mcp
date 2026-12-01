# OCR Golden Fixtures

## 目的

OCR 品質の回帰を数えるための golden fixture。`tests/integration/ocr-golden.test.ts` が参照する。

**試料はこのリポジトリが書いたページ（`source.html`）だけから作る。** 利用者のアプリ・アカウント・メールは撮らない
（2026-12-01 利用者の判断。以前は利用者の Outlook PWA を撮る手順だったため、試料は一度もコミットされなかった）。

## ファイル構成

| ファイル | 内容 |
|---|---|
| `source.html` | 試料のページ。メールソフト風のツールバーとフォルダ一覧、アクセスキー付きのメニューバー、小さいダイアログのボタン、同じ文字の `OK` が 2 つ。文言はすべてこのファイルに書いたもの |
| `page.png` | `source.html` の窓を撮った PNG（グレースケール・normalize 済み、preprocess 前） |
| `expected.json` | `known_correct`（正しく読まれるべき語）と `known_broken`（現状の誤認識例） |

## Fixture の作り方（Windows）

1. 使い捨てのプロファイルでページを開く（アカウント・履歴・拡張機能を使わない）:

   ```powershell
   $p = Join-Path $env:TEMP "dt-ocr-golden-profile"
   $edge = (Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe" -ErrorAction SilentlyContinue).'(default)'
   if (-not $edge) { $edge = "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" }
   & $edge `
     --guest --user-data-dir=$p --no-first-run --app="file:///$((Resolve-Path tests/fixtures/ocr/source.html) -replace '\\','/')" `
     --window-size=900,640
   ```

   **ゲストの Edge が他に開いていない状態で起動する**（起動済みのゲストに渡すと `--window-size` が効かず、大きさが変わる。win2, 2026-12-01）。
   窓のタイトルは `desktop-touch OCR golden`（ゲストなので ` - [ゲスト]` が付く）。**`--guest` は外さない**: 使い捨ての
   `--user-data-dir` だけだと、Edge が Windows の Microsoft アカウントで自動サインインして同期を始めた台がある（win2, 2026-11-12）。

2. 撮る:

   ```bash
   UPDATE_FIXTURES=1 RUN_OCR_GOLDEN=1 npx vitest run --project integration
   ```

   `page.png` と `expected.json` が書かれる。読み方は SoM の道と同じ（native の前処理で ×2、語の結合）。
   `known_correct` はそのとき読めたページの語（以後ひとつも落ちてはいけない。撮り直しで基準は増えるだけで、
   前の基準の語が読めなくなっていれば書かずに止まる。始め直すときは `expected.json` を消す）、`unread` はまだ読めない語（記録だけ）。
   語が「読めた」とは、まとめた語がその語そのもの（空白と後ろの件数 `(3)` は除く）であること。`全員に返信` は `返信` を読んだことにならない。
   native の前処理（addon）が無い台では品質の検査は飛ばされる（基準を ×2 で読んでいるため）。基準は ×2 の読みだけで、
   144 dpi 以上の窓で SoM が ×1 で読む道は測っていない。
   撮る窓は、タイトルがページ名だけ（ゲストなら ` - [ゲスト]` 付き）の 1 枚に限る。普段使いのブラウザで同じページを
   タブで開いていると数えないが、同じ名前の窓が 2 枚あれば止まる。
   品質の検査は、PNG が出来たあとに `RUN_OCR_GOLDEN=1` だけでもう一度走らせる（撮る回は PNG が無い状態で読み込まれるので飛ばされる）。

3. 窓を閉じ、`$p` のフォルダを消す。

## 注意

- `page.png` は公開リポジトリに入る。**`source.html` 以外のものが映っていないこと**（他の窓・通知・タスクバー）を見てからコミットする
- 撮った台の DPI・字体で結果が変わる。撮り直したら `expected.json` も一緒に更新する
