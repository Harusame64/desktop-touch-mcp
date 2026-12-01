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
   & "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" `
     --user-data-dir=$p --no-first-run --app="file:///$((Resolve-Path tests/fixtures/ocr/source.html) -replace '\\','/')" `
     --window-size=900,640
   ```

   窓のタイトルは `desktop-touch OCR golden`。

2. 撮る:

   ```bash
   UPDATE_FIXTURES=1 RUN_OCR_GOLDEN=1 npx vitest run --project integration
   ```

   `page.png` と `expected.json` が書かれる（`known_correct` は既存の値、無ければ試験の `PAGE_WORDS`）。

3. 窓を閉じ、`$p` のフォルダを消す。

## 注意

- `page.png` は公開リポジトリに入る。**`source.html` 以外のものが映っていないこと**（他の窓・通知・タスクバー）を見てからコミットする
- 撮った台の DPI・字体で結果が変わる。撮り直したら `expected.json` も一緒に更新する
