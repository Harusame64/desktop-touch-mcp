# Operation Verification Matrix — 各 operation tool の delivery 検証契約 (SSOT)

- Status: **Draft (起草、Phase 3 SSOT)**
- Date: 2026-05-08
- Authors: Claude (Opus, max effort)
- Scope: 29 tool 中 side-effect を起こす全 tool に対し「送り → 観測 → ok 判定」の規範を SSOT 化 (28 → 29 by ADR-015 invariant 6 carve-out: `excel` tool, action='run_vba' commit-axis + action='check_access_vbom' query-axis per ADR-015 §4.4)
- 役割: issue #173 §S-1 の silent-success 監査を進める Phase 3 child issues (#177-#181) の実装規範
- 関連:
  - 親 issue: #173 (audit) / #184 (Phase 3 epic)
  - child: #177 keyboard / #178 mouse_click / #179 scroll / #180 clipboard / #181 browser_*
  - 規範モデル: PR #174 (v1.3.2) `terminal({action:'send'})` BG path に WM_CHAR + UIA TextPattern read-back を実装済
  - error code SSOT: `src/tools/_errors.ts` (SUGGESTS dictionary + classify())
  - layer 構造: `docs/architecture-3layer-integrated.md` / `docs/layer-constraints.md` (L4 Cognitive Projection / L5 MCP Tool Surface)

---

## 1. 本書の役割と読み方

### 1.1 位置づけ

issue #173 で Windows Terminal silent fail が 11 日間 production で `ok:true` を返し続けていた regression を発見した。直接の原因は `bg-input.ts` の `TERMINAL_WINDOW_CLASSES` 分類ミスだったが、**「送ったあとに何を観測して `ok` を判定するか」が tool ごとに揃っていなかった** ことが根の問題。

本書は v1.3.2 で確立した terminal verification (post-send UIA read-back + tail-N fallback + typed `BackgroundInputNotDelivered`) を **規範モデル** として、他の operation tool 全部に同じ契約を要求するための SSOT。

各 child issue (#177-#181) は本書の該当行に書いてある verification 契約をそのまま実装規範として使う。後続の PR レビューで「ok 判定の手前で何を verify すべきか」を毎回議論しないで済むよう、ここで先に決める。

### 1.2 読み方

各 tool は以下の 6 観点で 1 行に整理する。

| 観点 | 意味 |
|---|---|
| **Tool** | MCP に register された tool 名 (29 tool / `docs/layer-constraints.md` §6.3 invariant 6 + ADR-015 §2.3 single-tool carve-out for `excel`) |
| **API レイヤ** | side-effect を発射する OS / プロトコル境界 (PostMessage WM_CHAR / SendInput / SetClipboardData / CDP / SetForegroundWindow / UIA InvokePattern など) |
| **現在の post-verification** | v1.3.2 時点で実装されている事後検証。「なし」は ack 値だけで `ok` を判定している silent-success 候補 |
| **期待される verification** | 送信後に観測すべき副作用と判定方法。terminal の post-send UIA read-back と同じ厚みを目標 |
| **失敗時 signal** | 配信未確認時に envelope に載せる signal。3 種別を prefix で区別する: `code:` (typed error code、`src/tools/_errors.ts` SUGGESTS dictionary 登録) / `reason:` (envelope.reason または completion.reason field) / `warning:` (warnings 配列要素)。SSOT として混在を許すが prefix で明示する |
| **関連 child issue / PR** | 実装担当 issue 番号、すでに land 済なら PR 番号 |

### 1.3 verification の 3 階梯

各 tool の検証は以下のいずれか 1 段以上を満たす:

1. **Strict** — side-effect を引き起こした **直後** に副作用そのものを別 API で読み戻し、bit-level で照合する (terminal({action:'send'}) BG path の UIA TextPattern read-back、clipboard 期待実装の `GetClipboardData` 読戻し)
2. **Indirect** — side-effect の代理指標を観測する (mouse_click 後の focus 維持、scroll 後の scrollPos diff、browser_click 後の DOM mutation)
3. **Unverifiable** — 観測経路が無いか false-positive 率が高すぎて strict / indirect どちらも不可。**`ok:true` のまま黙って返さない**: 必ず `hints.verifyDelivery: "unverifiable"` + 理由を明示 (§4 hint shape 参照)

`ok:true` を返してよいのは「Strict / Indirect で確認できた」または「Unverifiable と明示した」のいずれかに限る。**ack だけで `ok:true` は禁止**。

### 1.4 29 tool 中 verification 対象の境界

L5 MCP Tool Surface (§6) は 29 tool (28 baseline + 1 ADR-015 carve-out for `excel`)。本書の対象は **side-effect を起こす tool** に限り、pure-observation tool (screenshot / desktop_state / desktop_discover / wait_until / clipboard:read / terminal:read / server_status / browser_overview / browser_search / browser_locate / workspace_snapshot / **excel:check_access_vbom** (per-action query-axis, tool overall is commit-axis per ADR-015 §4.4)) は §3 で **side-effect: none → verification: N/A** として一括 justify する。

Justify の理由: query 軸 tool は L5 invariant 2 (副作用ゼロ、event_id を新規発行しない、`docs/layer-constraints.md` §6.3) に縛られるため、本書が要求する「送り → 観測 → ok 判定」契約はそもそも構文的に存在しない。silent-success という failure mode は副作用 commit 軸 tool 限定の概念。

---

## 2. 規範モデル: terminal({action:'send'}) BG path (v1.3.2)

後続の child issue が参照する規範実装。何を真似すればよいかを最初に固定する。

### 2.1 何をしているか (実装位置: `src/tools/terminal.ts:299-496`)

```
Phase 1: pre-send baseline 採取
  baselineRaw   = await getTextViaTextPattern(win.title)
  baselineMarker = makeMarker(stripAnsi(baselineRaw))     # SHA-256 hash of last 256 chars

Phase 2: side-effect injection
  for chunk of input.chunks(chunkSize):
    postCharsToHwnd(hwnd, chunk)        # PostMessage WM_CHAR
    if not result.full:
      → fail BackgroundInputIncomplete   # partial write は double-input 防止のため fail

Phase 3: settle
  await sleep(150ms)                     # conhost render time

Phase 3.5: verifiable gate (実コード terminal.ts:423-424)
  verifiable = verificationNeeded                     # method:'background' OR DTM_BG_AUTO=1 (non-terminal)
            && textPatternAvailable(win.title)        # UIA TextPattern provider あり
            && !checkText.includes("\n")              # embedded newline は prompt 割込みで substring includes() false-fail (§4.3 reason 参照)
  # verifiable=false の場合 verifiedDelivery は初期値 "unverifiable" のまま、Phase 4 を skip

Phase 4: post-send read-back (verifiable=true のときのみ実行)
  verifiedDelivery = "unverifiable"        # 初期値、Phase 4 で上書きされる
  if verifiable:
    postRaw     = await getTextViaTextPattern(win.title)
    diff        = applySinceMarker(stripAnsi(postRaw), baselineMarker)
    exact       = diff.text.includes(checkText)
    tail        = checkText.replace(/\s+/g, "").slice(-8)
    tailMatch   = tail.length >= 4 && diff.text.replace(/\s+/g, "").includes(tail)
    verifiedDelivery = exact || tailMatch     # boolean で上書き

Phase 5: 判定
  if verifiedDelivery === false:
    → fail BackgroundInputNotDelivered       # WT silent drop / UIPI / etc
  if verifiedDelivery === "unverifiable":
    → ok with hints.verifyDelivery = "unverifiable" (§4、verifiable=false 由来)
  else:                                       # verifiedDelivery === true
    → ok                                     # 正常配信
```

### 2.2 なぜこの形か

| 設計判断 | 理由 |
|---|---|
| pre-send baseline + diff | scrollback の prior history で false-positive を起こさない。marker SHA-256 で boundary が再帰可能 |
| 150ms settle | conhost render に十分、かつ tool round-trip SLO (commit p99 < 200ms、`docs/layer-constraints.md` §6.4) 内に収まる |
| exact substring + tail-N fallback | 短い single-line は exact、console-width soft-wrap が混じる長文は tail-N で救済。tail-N 4 字未満は noise なので gate (PR #174 Codex P1 round 2) |
| whitespace strip 対称 | 片側だけ strip は dead code (PR #174 Codex round 3 P2) — 両側 strip で soft-wrap 改行を相殺 |
| embedded newline は verifiable=false | conhost が CR で行確定 → 次行の前に prompt が割り込み、includes() が false-fail。multi-line silent fail 検出は本 patch の scope 外 (PR #174 P2-1) |
| `verificationNeeded` gate (`method:'background'` 明示 OR `DTM_BG_AUTO=1` && non-terminal) | conhost 経由 auto-route は well-tested、150ms 余分 read-back はコスト負担に見合わない (PR #174 P2-4) |
| BackgroundInputNotDelivered は SSOT 化 | `_errors.ts:130` SUGGESTS dictionary 登録。call site の inline suggest は禁止 (PR #174 round 2 P1-1) — 同 code を返す全箇所が同 suggest を返す保証 |

### 2.3 後続 child issue が継承する原則

1. **必ず pre-send baseline を取る** — 副作用 commit 後に「何が変わったか」を語るには before/after の差分が要る
2. **typed code を `_errors.ts` SUGGESTS に登録** — 命名規則 `<Channel>InputNotDelivered` / `<Channel>NotDelivered` (`BackgroundInputNotDelivered`、`MouseClickNotDelivered`、…) で揃える
3. **read-back が原理的にできないケースは Unverifiable hint を返す** — `ok:true + hints.verifyDelivery` で曖昧さを明示 (§4 規範 shape)
4. **suggest[] は call site でなく `_errors.ts:SUGGESTS` で集中管理** — 同 code が違う suggest を返す inconsistency を SSOT で禁止

---

## 3. Tool 別 verification 契約

29 tool 中、側面別の整理:

- **§3.1 commit 軸 (verification 対象)**: 18 tool / 29 — 本書の主対象 (17 baseline + `excel` per ADR-015 §4.4)
- **§3.2 query 軸 (verification: N/A)**: 11 tool / 29 — side-effect なしのため対象外、justify のみ (`excel:check_access_vbom` is per-action query-axis; the `excel` tool overall is commit-axis-classified per ADR-015 §4.4)

### 3.1 Commit 軸 — verification 契約あり

表中 "現在の post-verification" は v1.3.2 時点の実装事実、"期待される verification" は本 SSOT が要求する目標。両者の差分が child issue (#177-#181) の実装スコープ。

| Tool | API レイヤ | 現在の post-verification | 期待される verification | 失敗時 signal | 関連 child issue / PR |
|---|---|---|---|---|---|
| `terminal` (action:`send` BG) | PostMessage WM_CHAR | **Strict** — pre-send baseline + UIA TextPattern read-back (exact + tail-N fallback、150ms settle) | (現状で SSOT 規範) hidden-input prompt detect 済 (#183 完了): baseline 末尾行が password / passphrase / secret / sudo / `Password for ` / `^>$` パターンならverificationを skipし `hints.verifyDelivery: {status:"unverifiable", reason:"hidden_input_prompt", channel:"wm_char", fallback:"method:'foreground'"}` を返す | code: `BackgroundInputNotDelivered` ✅ (既存) / hint: `verifyDelivery.reason='hidden_input_prompt'` (#183) | (PR #174 完了 / #183 完了) |
| `terminal` (action:`send` `foreground_flash`) | Win32 SetClipboardData + AttachThreadInput / Alt unlock + SendInput Ctrl+V (+ optional Enter) + clipboard restore | **Implementation Land (ADR-013 v1.4 / Option E)** — `method:'foreground_flash'` 明示 opt-in path、`background` 契約とは分離した妥協 BG (foreground を 50-80ms 一時占有)、native `win32_foreground_flash_inject` で input 制限 (改行禁止 + UTF-16 < 5KiB) + 3 point clipboard sequence + paste warning ContentDialog scan + foreground restore ladder + verify | (本 PR で SSOT 規範) `hints.backgroundChannel:"clipboard_flash"` + `typingLeakRisk:true` + `flashDurationMs` + `foregroundStealMethod` + `foregroundRestored` + `foregroundRestoreMethod` + `clipboardRestored` + `clipboardSkippedFormats[]`。WT class への明示 opt-in 専用 (`canInjectViaPostMessage` は touch せず、`background` で WT は引き続き unsupported) | reason: `input_contains_newline` / `input_exceeds_paste_warning_threshold` / `foreground_steal_denied` / `focus_wait_timeout` / `clipboard_lock_contention` / `foreground_restore_failed` / `wt_paste_warning_intercepted` / `send_input_failed` (§4.3 reason enum 参照、本 PR で追加) / internal #286: Windows Terminal 宛てで `focusFirst:true` のとき `WindowsTerminalTargetUnsafe`（何も打たない、`context.detail`）。前面を取る前に `tab_split` / `tab_not_terminal` / `tab_unreadable` / `tab_reader_unavailable`、前面を取った後に `tab_changed`（利用者の窓を戻す。戻せなければ `foregroundRestored:false`）/ `foreground_moved`（読む間に別の窓が前に出た）。flash は最小化した窓を `minimized` で断り、flash の `terminal_tab_changed` / `terminal_focus_failed` は `tab_changed` / `pane_not_focused` | (本 PR、ADR-013 v1.4) |
| `terminal` (action:`send` FG) | SetForegroundWindow + SendInput / clipboard paste | **Strict (focus 不到達 → suppress)** — focus 不到達なら `ForegroundRestricted` typed code で keystrokes 抑止、focus 取れた場合のみ送信 → `detectFocusLoss` で post-send 焦点維持確認 | (現状で SSOT 規範) — FG path は SendInput 射出時 focus 必要、不到達なら silent ok:true ではなく ok:false で early return | code: `ForegroundRestricted` (#202、focus_window と共通) / internal #286: Windows Terminal 宛てで `focusFirst:true` のとき `WindowsTerminalTargetUnsafe`（何も打たない、`context.detail`）。前面を取る前に `tab_split` / `tab_not_terminal` / `tab_unreadable` / `tab_reader_unavailable`、前面を取った後に `tab_changed`（利用者の窓を戻す。戻せなければ `foregroundRestored:false`）/ `foreground_moved`（読む間に別の窓が前に出た）。internal #370: 貼る直前にそのタブのペインへキーボードの焦点を置き、届かなければ `pane_not_focused`（利用者の窓を戻す）。焦点を置けない古い addon は前面を取る前に `pane_focus_unavailable`。焦点を置く直前に別の窓が前に出ていたら `foreground_moved`（戻さない）。internal #371: server が WT の中で動くとき、client のコンソールの題名と同じ名前のタブは `own_tab`（状態記号は無視）。題名が読めなければ送って `hints.warnings` で言う | (PR #202) |
| `terminal` (action:`run`) | send → wait → read 合成 | **Strict** — completion.reason = `quiet`/`pattern_matched`/`timeout`/`window_closed`/`window_not_found`/`send_failed` を区別、`send_failed` は send 側 code を warnings に surface | (現状で SSOT 規範) | reason: `completion.reason='send_failed'` + nested send code (warnings 配列) | (PR #174 完了) |
| `keyboard` (action:`type` BG) | PostMessage WM_CHAR | **None** — `postCharsToHwnd.full=true` の ack のみ | **Strict** — terminal({action:'send'}) BG と同型: pre-send focused-element value 採取 → WM_CHAR 送信 → UIA TextPattern / ValuePattern read-back で input substring 確認 | code: `BackgroundInputNotDelivered` (terminal と共有、同 channel WM_CHAR / 同症状 silent drop) | #177 |
| `keyboard` (action:`type` `foreground_flash`) | Win32 SetClipboardData + AttachThreadInput / Alt unlock + SendInput Ctrl+V + clipboard restore | **Implementation Land (ADR-013 v1.4 / Option E)** — terminal:send foreground_flash と同 channel、Enter は default 送らない (`pressEnter: false`)。それ以外の検証契約は terminal:send foreground_flash 行と同一。**`replaceAll: true` は wm_char fallback 経路では `BackgroundModifierComboUnsupported` で拒否（送らない。PostMessage の Ctrl は押下状態にならず "a" を打つため、v2.0.0 の dogfood で実測）、clipboard_flash 経路では `warnings: ["ReplaceAllNotSupportedOnClipboardFlash"]` を返す** (Round 2 P1-3、postKeyComboToHwnd は WT XAML pipeline で silent drop、native side `select_all_first` option は followups §2.3 carry-over) | (本 PR で SSOT 規範) `hints.backgroundChannel:"clipboard_flash"` + `typingLeakRisk:true` + `flashDurationMs` + `foregroundStealMethod` + `foregroundRestored` + `foregroundRestoreMethod` + `clipboardRestored` + `clipboardSkippedFormats[]` | reason: terminal:send foreground_flash 行と同 enum (本 PR で §4.3 に追加) | (本 PR、ADR-013 v1.4) |
| `keyboard` (action:`press` `foreground_flash`) | (rejected) | **Early reject** — key combo paste は semantics に合わない (Ctrl+V を combo paste で送る循環構造)。handler が即 `ForegroundFlashNotApplicableToKeyPress` で fail | (本 PR) suggest に keyboard:type / terminal:send への誘導 | code: `ForegroundFlashNotApplicableToKeyPress` (新規、§5.2) | (本 PR、ADR-013 v1.4) |
| `keyboard` (action:`type` FG) | SendInput | **Strict (focus 不到達 → suppress)** — focus 不到達なら `ForegroundRestricted` typed code で keystrokes 抑止、focus 取れた場合のみ送信 → `detectFocusLoss` で post-send focus 維持確認 | (現状で SSOT 規範) — terminal:send FG / focus_window と同型 contract。public #1066: 送った後 press と同じ規則の `hints.verifyDelivery`（focus 維持なら `focus_only` + `typed_text_not_read_back`、文字を受けない部品なら `unverifiable` + `focus_takes_no_text`） | code: `ForegroundRestricted` (#202、focus_window と共通) / internal #372: Windows Terminal（`wt_xaml_pipeline` と読めた窓だけ。クラスが読めない窓は従来どおり）宛てでは `terminal` と同じ `WindowsTerminalTargetUnsafe`（何も打たない）。前面を取る前にタブを読み、取った後に読み直し・前面の確認・ペインへの焦点。`method:'foreground_flash'` も同じ（`minimized`、flash の `focusTerminalPane`） | (PR #202) |
| `keyboard` (action:`press` BG) | PostMessage WM_KEYDOWN/UP | **None** — `postKeyComboToHwnd` の ack のみ。**Ctrl/Shift/Alt を含む combo は送らず** `BackgroundModifierComboUnsupported`（明示の BG）／FG へ回す（auto） | **Indirect** — combo の semantic 効果 (e.g. escape でダイアログが閉じる、pagedown でスクロール位置が動く) は target ごとに分岐するため `verifyDelivery: "unverifiable"` hint で degradation を明示。**例外**: enter / tab / arrow は terminal-class なら post-send UIA read-back で文字位置 / 行追加で検出可 | code: `BackgroundKeyNotDelivered` (新規、§5) | #177 |
| `keyboard` (action:`press` FG) | SendInput VK_*（public #1066: 既定 80 ms 押し続けてから離す（タイマーの刻み 15.6 ms で実際は約 109 ms — win2 実測 85〜111 ms、中央値 109）、`holdMs` で 0〜1000。down / hold / up を 1 つの keyboard lock の中で。win2 実測: 約 15 ms 押しでは 1 コマごとに key を読むゲームが 24 fps で 20 回中 12 回取りこぼし、1 コマ分押せば毎回見えた。SendInput の押し続けは auto-repeat しない） | **Strict (focus 不到達 → suppress)** — focus 不到達なら `ForegroundRestricted` typed code で combo 抑止、focus 取れた場合のみ送信 → `detectFocusLoss` で post-send focus 維持確認 | (現状で SSOT 規範) — terminal:send FG / keyboard:type FG / focus_window と同型 contract。public #1066: 送った後 `hints.verifyDelivery` を必ず返す — focus 維持を確認できたら `{status:'focus_only', reason:'key_effect_not_observable', channel:'sendinput'}`、前面が移ったら `unverifiable` + `focus_moved_after_send`、`trackFocus:false` なら `focus_not_tracked`、比べられなかったら（前面に題名のある窓が無い等）`focus_not_checked`（Ruffle 0.8.0 の窓で ok:true のまま key が効かず、hint が無かった） | code: `ForegroundRestricted` (#202、focus_window と共通) | (PR #202) |
| `keyboard` (action:`sequence` FG) | SendInput (atomic, `withKeyboardLock`) | **Strict (focus 不到達 → suppress)** — focus 不到達なら `ForegroundRestricted` で step 1 つも実行しない。step 0 以降は **hwnd ベース** `checkForegroundOnce` で各 step 直前に foreground 確認、奪われたら `MenuFocusLostMidSequence` + `context.remaining: Step[]` で abort（title rename mid-sequence にも堅牢）| **Indirect (規範)** — Alt メニュー mnemonic の semantic 効果（menu open）は直接観測不能なので全 step 完走後に `hints.verifyDelivery: {status:'focus_only', reason:'menu_state_not_observable', channel:'sendinput'}` を emit。**N=1 含む全 N で一律 `focus_only`** (#278 issue 規約 option (a)、`focus_only` は本 tool のシグネチャ — N=1 を `keyboard:press` の `delivered` / `unverifiable` 契約に派生させない: 1-step sequence は呼び側が `keyboard:press` で書き直せば press 契約を得られるため、sequence tool 内では observation 契約を一貫させる)。並行 `screenshot` / `desktop_state` は input lock を取らないため sequence 中に並行可能だが、mid-sequence で modifier が物理的に down のスナップショットを観測しうる旨を caller は認識する必要あり | code: `ForegroundRestricted` / `MenuFocusLostMidSequence` (本 PR #257); BG/foreground_flash は **schema-time reject** (typed `BackgroundNotApplicableToSequence` / `ForegroundFlashNotApplicableToSequence` は SUGGESTS に登録、defense-in-depth 用) | (本 PR、#257) |
| `mouse_click` | SendInput MOUSEEVENTF_LEFTDOWN/UP | **Indirect (限定)** — `detectFocusLoss` で foreground 変化のみ確認、click が届いたかと focus 維持の区別なし | **Strict (focus 不到達 → suppress) + Indirect (強化、hint で表現)** — homing 経路で foreground 不到達 (Win11 refusal) を検出した時点で **click 自体を suppress** し `ForegroundRestricted` typed code で early return (誤クリック防止)。focus 取れた場合のみ pre-click element under cursor (UIA `ElementFromPoint`) と post-click foregroundWindow / focusedElement / scrollPos の diff で「click が何かに届いた」を確認、`verifyDelivery` 値を 3 値化: `delivered` / `focus_only` / `unverifiable`。**`MouseClickNotDelivered` typed code は §5.2 で予約のみ** — false-positive risk (click が target に消費されたが side-effect が観測経路を持たない app) が高すぎるため emit せず、degradation は `verifyDelivery: focus_only` / `unverifiable` hint で表現する (#178 PR #190 で確定した実装判断、SUGGESTS と classify() は登録済) | code: `ForegroundRestricted` (#202、early-return); hint: `verifyDelivery.status` 3 値 (#178、click 後 verification の表現) | #178 / #202 |
| `mouse_drag` | SendInput sequence | **None** — drag 完了後の状態確認なし | **Indirect (hint で表現)** — drag start/end 周囲の `ElementFromPoint` diff、または target window scroll/move の鏡映観測。tab-drag は別 heuristic (既存 `detectTabDragRisk`) が前段で gate 済なので drag 自体の delivery 検証はその下流。**`MouseDragNotDelivered` typed code は §5.2 で予約のみ** — drag は click より false-positive 率さらに高 (modifier-key state / mid-drag release / dragdrop API target 状態) のため emit せず、`verifyDelivery` hint で degradation 表現 (#178 PR #190 と同実装判断、SUGGESTS と classify() は登録済) | hint: `verifyDelivery.status` 3 値 (#178); code: 予約のみ | #178 (子のサブ) |
| `scroll` (action:`raw`) | SendInput WHEEL_DELTA | **None** — wheel 送信の ack のみ、scroll が起きたかは未確認 | **Indirect** — pre/post で UIA `ScrollPattern` の `VerticalScrollPercent` / `HorizontalScrollPercent` diff、なければ window 内 image hash diff (overflow:hidden ancestor で吸われた case を catch)。**page-end disambiguation**: pre.percent が境界値 (V=0/100、H=0/100) で post も同値 → page-end success (no fail)、pre が境界外で post も同値 → silent drop (`ScrollNotDelivered` fail)。Win32 scrollbar が無い (Chromium overlay) target は既存 `ScrollbarUnavailable` で fallback 案内済 | code: `ScrollNotDelivered` (新規、§5) | #179 |
| `scroll` (action:`to_element`) | UIA ScrollItemPattern + CDP `scrollIntoView` | **Indirect** — element bounds が visible viewport 内に入ったか確認済 (既存実装) | (現状維持) `entity_outside_viewport` 復帰の代理指標として既に厚い | (現状で SSOT 候補、追加 code 不要) | — |
| `scroll` (action:`smart`) | 多経路 (CDP / UIA / image) | **Indirect** — 各 strategy の成功条件を strategy 別に判定 (CDP: scrollIntoView 後の rect、UIA: ScrollItemPattern、image: perceptual hash diff) | (現状維持) | code: strategy 別既存 (`VirtualScrollExhausted` / `OverflowHiddenAncestor` / `TargetClipped` / `TargetOutOfView`) | — |
| `scroll` (action:`capture`) | screenshot loop + scroll | **Indirect** — frame seam + sizeReduced flag で degradation 表現 | (現状維持) | (現状で SSOT 候補) | — |
| `scroll` (action:`read`) | scroll + OCR | **Indirect** — `stopWhenNoChange` で page-end 検出 | (現状維持) | (現状で SSOT 候補) | — |
| `clipboard` (action:`write`) | Set-Clipboard (PowerShell ラッパ) | **None** — `Set-Clipboard` が成功 (powershell.exe exit 0) のみ確認 | **Strict** — write 直後に `Get-Clipboard -Raw` (= clipboard:read 同経路) で読み戻し → 書込み内容と byte 単位 (UTF-16LE) で一致確認。clipboard format 衝突 (他 app が割り込み Set した) で 不一致のとき surface | code: `ClipboardWriteNotDelivered` (新規、§5) | #180 |
| `focus_window` | SetForegroundWindow + AttachThreadInput **auto-escalate ladder** (default → 100ms wait → re-enum → force → re-enum) | **Indirect (強化)** — post enum で `isActive` 確認、SW_RESTORE 後の rect 取得、Win11 foreground refusal を 2 段 ladder で吸収 | (現状で SSOT 候補) — Win11 foreground-stealing protection で 2 段共拒否時は `ForegroundRestricted` typed code で fail。**silent ok:true は禁止** (#197 で除却済) | code: `WindowNotFound` または `ForegroundRestricted` (#197); 補助 hint: `hints.forceFocusEscalated:true` (default 失敗 → force 成功時) | #197 |
| `desktop_act` | UIA InvokePattern / TogglePattern / setValue / etc | **Strict (per pattern)** — invoke 後の attention signal (`changed` / `dirty` / `settling`) と `next` hint で post-state を caller に明示 | (現状で SSOT 候補) — pattern ごとの成功確認 + attention で曖昧さ吸収 | reason: `executor_failed` (既存、recovery hint 付き) | — |
| `click_element` | UIA InvokePattern / mouse_click fallback | **Indirect** — `isAutoGuardEnabled` の post-perception | (現状維持) — desktop_act の subset、検証契約は同等 | code: `InvokePatternNotSupported` / `ElementDisabled` (既存) | — |
| `window_dock` | SetWindowPos + WM_SIZE | **Indirect** — post.rect 確認 | (現状維持) | (現状で SSOT 候補) | — |
| `workspace_launch` | start app exe + wait | **Indirect** — wait_until で window_appears | (現状維持) | code: `WaitTimeout` (既存) | — |
| `run_macro` | tool sequence 合成 | **per-step verification** — 各 step は所属 tool の verification 契約を継承 | (現状で SSOT 候補) — 本書の他行が直接 apply | (per-step: 各 step の signal が warnings 配列に集約) | — |
| `notification_show` | Win32 toast | **Unverifiable hint emit** (PR #217 / J1 land 後) — `hints.verifyDelivery: {status: "unverifiable", reason: "user_visible_side_effect_uninspectable", channel: "win32_balloon_tip"}` を successful response 全件に emit | **Unverifiable** (規範) — toast が user に reach したかは原理的に観測不能 (OS が consent UI を出すか sink するかは user の Focus Assist 設定依存)。`hints.verifyDelivery: {status: "unverifiable", reason: "user_visible_side_effect_uninspectable", channel: "win32_balloon_tip"}` を返す (channel 値は production NotifyIcon API surface 由来) | (unverifiable hint で表現、追加 code 不要) | PR #217 (J1) |
| `browser_click` | CDP `Runtime.evaluate` で click() dispatch | **Indirect** — element が viewport 内、click() 後の DOM ack | **Indirect (強化、hint で表現)** — click() 直前 / 直後で DOM mutation (例: `aria-pressed` toggle、URL 変化、window onload) のいずれかを確認 + 一定時間内に **何も変わらない** click は `unverifiable` hint。SPA ボタンが何も attach されていない silent-fail を catch。**観測経路 (規範)**: `Runtime.evaluate` で `MutationObserver(document.body, {subtree:true,childList:true,attributes:true})` を click 直前に install → click() dispatch → 500ms timeout で `anySignal = mutationCount > 0 \|\| urlChanged` を判定。`activeElementChanged` は `observedSignals` で報告するが **delivery 信号には含めない** (focusable control への click は handler 不在でも focus を更新するため、focus-only を `delivered` に流すと silent-fail regression を見逃す — browser.ts:1107-1114 で意図的に除外、PR #181 Codex P1 の出発点)。`anySignal` 0 件 → `unverifiable` (reason ∈ {`iframe_context_mismatch`, `no_dom_mutation`, `probe_install_failed`, `probe_read_failed`})。**`BrowserClickNotDelivered` typed code は §5.2 で予約のみ** — false-positive risk が高いため emit せず、degradation は `verifyDelivery: unverifiable` hint で表現 (browser.ts:1136 「we don't escalate to BrowserClickNotDelivered fail」と整合、SUGGESTS と classify() は登録済) | hint: `verifyDelivery.status` **2 値** (`delivered` / `unverifiable`) — CDP 経路では `focus_only` は semantic N/A (UIA 経路 mouse_click family でのみ 3 値、PR #219 J4 narrow); code: 予約のみ | #181 |
| `browser_eval` | CDP `Runtime.evaluate` | **Strict** — `result.value` を返却済 (eval は値を返す API、ack ≠ 値) | (現状維持) | code: `BrowserNotConnected` (既存、CDP 接続失敗) | — |
| `browser_navigate` | CDP `Page.navigate` | **Indirect** — frameStoppedLoading / loaderId | (現状維持) | (現状で SSOT 候補) | — |
| `browser_fill` | CDP `Input.dispatchKeyEvent` + value set | **None** — `Input.dispatchKeyEvent` ack のみ、`element.value` の検証なし | **Indirect (強化)** — fill 後に `element.value` が指定値と一致するか CDP `Runtime.evaluate` で read-back。値が一致しない場合は `BrowserFillNotDelivered` (false-positive 注意: React controlled input が onChange で値を変換した場合は配信成功でも mismatch、§5.2 命名 justify 参照) | code: `BrowserFillNotDelivered` (新規、§5、`BrowserClickNotDelivered` 同系); hint: `verifyDelivery.status` **2 値** (browser_click と同じ CDP 経路 narrowing — `focus_only` は UIA 経路 mouse_click family のみ、PR #219 J4 family inheritance sync) | #181 |
| `browser_form` | fill + submit composite | **per-step verification** — 各 fill は browser_fill の契約を継承、submit は browser_navigate と同等の loaderId 観測 | (現状維持) | (per-step: 各 fill/submit signal が warnings 配列に集約) | — |
| `browser_open` | CDP target attach + tab list | **Indirect** — attach 後の target list rebuild | (現状維持) | code: `BrowserNotConnected` (既存) | — |

合計: **17 commit 軸 tool / 28 行**(複数 action を持つ tool は action 別に行を立てる)。**Phase 3 epic #184 の 8 child issue (#176-#183) と #197/#202 で全 9 行 verification 実装完了**: keyboard(type BG / press BG) #177 / `mouse_click` `mouse_drag` #178 / scroll(raw) #179 / clipboard(write) #180 / `notification_show` (Unverifiable 規範) / `browser_click` `browser_fill` #181 / focus_window auto-escalate #197 / FG path foreground-refusal 統一 #202。`terminal` 各 action は v1.3.2 (PR #174) で完了済のため対象外。**`MouseClickNotDelivered` / `MouseDragNotDelivered` / `BrowserClickNotDelivered` typed code は SUGGESTS と classify() に登録済 + 予約状態** (false-positive risk のため hint level で degradation 表現する実装判断、上記 3 行と §5.2 false-positive policy に詳細注記)。

**Regression test pin**: keyboard:type の foreground-refusal contract は `tests/unit/issue-184-foreground-refusal-pin.test.ts` で pin 済 (PR #208)。残る 3 tool (`keyboard:press` は同 helper `focusWindowForKeyboard` を共有 → 同 pattern 即適用可、`mouse_click` は別 helper `applyHoming` で homing block 内 ladder、`terminal:send` は inline 5-retry + auto-escalate ladder で `findTerminalWindow` mock 必要) の pin は **issue #207 で carry-over** (handler 別 mock scaffolding 固有のため、representative pin の reuse 範囲を超える)。

### 3.2 Query 軸 — side-effect: none → verification: N/A

L5 invariant 2 (`docs/layer-constraints.md` §6.3 invariant 2: query 軸 tool は副作用ゼロ、event_id を新規発行しない) に縛られるため、本書の「送り → 観測 → ok 判定」契約は構文的に存在しない。下表は完全性のため列挙する。

| Tool | 副作用 | 備考 |
|---|---|---|
| `screenshot` | none | LLM 観測専用、PNG 返却 |
| `desktop_state` | none | focused window/element + attention signal |
| `desktop_discover` | none | actionable entities + lease (lease 発行は L4 内部 state、L1 commit ではない) |
| `wait_until` | none | polling 観測のみ。検出した state change を caller に返却 |
| `clipboard` (action:`read`) | none | `Get-Clipboard -Raw` |
| `terminal` (action:`read`) | none | UIA TextPattern / OCR、`sinceMarker` で incremental |
| `server_status` | none | tier 状態など metric 取得 |
| `browser_overview` | none | DOM tree summary |
| `browser_search` | none | DOM 探索 |
| `browser_locate` | none | DOM 解決 |
| `workspace_snapshot` | none | window enum |

合計: **11 query 軸 tool**(verification 対象外)。17 + 11 = 28、tool 不変原則 (§6.3 invariant 6) と整合。

---

## 4. Unverifiable hint の規範 shape

§3.1 で `unverifiable` を選んだ tool は次の形で envelope に hint を載せる。Acceptance Criteria 4 番目 (issue #176) の必須項目。

### 4.1 hint 配置位置

L4 envelope (`docs/architecture-3layer-integrated.md` ADR-010 §5) の `hints` フィールド配下、tool 個別 key として `verifyDelivery` を予約する。既存 hint shape (`hints.target` / `hints.warnings` / `hints.terminalMarker` / `hints.caches`) と同層。

### 4.2 規範 shape

```jsonc
{
  "ok": true,
  // ... tool 固有の payload
  "hints": {
    "verifyDelivery": {
      "status": "unverifiable",                 // "delivered" | "focus_only" | "unverifiable"
      "reason": "wt_xaml_pipeline",             // §4.3 enum 参照
      "channel": "wm_char",                     // 送信した API 経路
      "fallback": "method:'foreground'"          // caller が試すべき次の手 (任意)
    }
  }
}
```

### 4.3 `reason` の typed enum (初期値、追加は本書の §4.3 を直接更新する)

> **`foreground_flash` 系 8 値は「native の typed enum」であって `context.reason` の値域ではない**（§5.2 `ForegroundFlashFailed` 行 / Round 4 P2-4）。`ClipboardError::as_reason()` の 4 値（`clipboard_empty_failed` / `clipboard_alloc_failed` / `clipboard_set_data_failed` / `hidden_owner_create_failed`）が native message から透過し、未知の native error（panic 文言含む）も raw で載る（原文は `context.rawError`）。また **失敗 envelope に載るのは `reason` / `rawError` / `windowTitle` のみ** — `foregroundStealMethod` / `foregroundRestored` 等の hints は**成功時 result 専用**なので、失敗時の回復案内はそれらを前提にできない（Round 6 P2-1: `already_foreground` かどうかが失敗側から判別できないため、`focus_window` 案内は hedge してある）。

| reason | 意味 | 該当ケース |
|---|---|---|
| `read_back_unsupported` | 送信先が観測経路を提供しない | UIA TextPattern 不在の terminal、browser_eval result が `undefined` |
| `hidden_input_prompt` | echo を抑制する入力 | password / sudo / ssh / Read-Host -AsSecureString。terminal で false-positive 元 |
| `wt_xaml_pipeline` | Windows Terminal XAML host が WM_CHAR を sink するが echo は出る環境差 | `wt_xaml_pipeline` は今は `BackgroundInputNotDelivered` (Strict fail) で扱うが、edge case で degradation 表現が必要なときに使う |
| `embedded_newline` | multi-line input は prompt 割込みで substring includes() が false-fail | terminal({action:'send'}) BG で input に `\n` 含む場合 |
| `multi_strategy_dispatch` | scroll(action:'smart') 等で strategy が image fallback まで降りた | strategy 名と confidence は別 hint で表現 |
| `user_visible_side_effect_uninspectable` | OS / user 環境にしか観測点がない | notification_show、focus assist で suppressed されたかは server から見えない |
| `key_effect_not_observable` | foreground の key は前面の窓へ送るだけで、app が受け取ったかは読めない（public #1066） | keyboard(action:'press') FG。ゲームの窓（wgpu/winit）で効かないことがある — 目に見える効果で確かめる |
| `typed_text_not_read_back` | foreground の type は打った文字を読み返さない（public #1066） | keyboard(action:'type') FG |
| `focus_moved_after_send` | 送った後に前面が別の窓へ移った（`focusLost` が付く）。alt+tab / alt+f4 のように移すための key なら効いた結果なので、再送の合図ではない | keyboard FG press / type |
| `focus_not_tracked` | `trackFocus:false` で送った後の前面を確かめていない | keyboard FG press / type |
| `focus_not_checked` | 前面と比べられなかった（宛先が無い、前面に題名のある窓が無い、窓の一覧が読めない） | keyboard FG press / type |
| `focus_takes_no_text` | フォーカスが文字を受けない部品にあり、打った文字は入っていない（`hints.focusTakesNoText`） | keyboard FG type |
| `tier_pinned_observation_missing` | Tier fallback (`server_status` 参照) で観測経路が degraded | hardware-assisted observation が disable な環境 |
| `input_contains_newline` | `method:'foreground_flash'` の input pre-flight で改行 (LF / CR) 検出 | ADR-013 §3.3.1 構造的回避、WT `multiLinePasteWarning` を trigger させない。caller suggest = 改行除去 + 分割 inject。Opus PR #240 Round 1 P1-3 で size threshold と分離 |
| `input_exceeds_paste_warning_threshold` | `method:'foreground_flash'` の input pre-flight (UTF-16 >= 5KiB) で reject | ADR-013 §3.3.1 構造的回避、WT `largePasteWarning` を trigger させない。caller suggest = 分割 inject |
| `foreground_steal_denied` | `method:'foreground_flash'` ladder 段 1 (AttachThreadInput) + 段 2 (Alt unlock) 全 fail | Win11 foreground-stealing protection で両段拒否、本 channel が caller bypass を諦めたケース |
| `focus_wait_timeout` | `method:'foreground_flash'` で WT が 30ms 以内に focus を取れず | ladder で foreground 移動はしたが GUI thread が hwndFocus を確立せず |
| `clipboard_lock_contention` | `method:'foreground_flash'` の `OpenClipboard` retry 上限 (100ms / 10 retry) 超過 | 他 process が clipboard をロック中 |
| `foreground_restore_failed` | `method:'foreground_flash'` で restore ladder + verify が 2 retry 超 fail | original_fg への復帰が確認できず、user に foreground 残存 risk |
| `wt_paste_warning_intercepted` | `method:'foreground_flash'` で WT `Microsoft.UI.Xaml.Controls.ContentDialog` を UIA scan 検出 → Esc dismiss + fail | 構造的回避 (§3.3.1) が破られた fail-safe path、本来 trigger 確率 ~0 |
| `send_input_failed` | `method:'foreground_flash'` で `SendInput` が 0 件 inject (Win11 input restriction 等) | 物理 input simulation 拒否 |

`reason` enum の追加は **本書の §4.3 を直接更新する PR を切る** こと。`_errors.ts` の SUGGESTS 拡張と同様の SSOT 扱い。

### 4.4 status 3 値の意味

- `delivered` — Strict / Indirect verification を **passed**。`ok:true` の単独で十分だが、明示が要るときに付与
- `focus_only` — focus 維持は確認できたが click/keystroke が target に消費されたかは未確認 (mouse_click / keyboard FG の Indirect 限界)
- `unverifiable` — Strict / Indirect どちらの観測経路も使えなかった。`reason` 必須

`status` を省略した場合のデフォルトは `delivered`。query 軸 tool は `verifyDelivery` 自体を出さない (副作用が無いので status の概念がない)。

---

## 5. 新規 error code の命名 justify

§3.1 で提案した新 code は `_errors.ts:SUGGESTS` に追加が必要。命名は既存 code (`BackgroundInputNotDelivered` 等) との整合を最優先。

### 5.1 命名規則

`<Channel><Action>NotDelivered` — channel は API 経路 (Background / Mouse / Scroll / Clipboard / Browser…)、action は省略可 (channel から自明な場合)。`NotDelivered` は send 系で配信未確認のとき限定 (受信側 disable / not-found は別 code、`ElementDisabled` / `ElementNotFound` 等の既存)。

### 5.2 提案 code 一覧と justify

| 新 code | 由来 | 状態 | なぜこの命名か |
|---|---|---|---|
| `BackgroundKeyNotDelivered` | keyboard(action:`press` BG) | ✅ Emitted | `BackgroundInputNotDelivered` は WM_CHAR (文字) 軸。WM_KEYDOWN/UP (key combo) は別 channel (postKey vs postChar の API 区別)。combo の semantic 検証は target ごとに違うので、failure mode を別 code にした方が classify と suggest の対応が乱れない |
| `MouseClickNotDelivered` | mouse_click | **🔒 Reserved (not emitted)** | issue #176 body の表に既出。`Background…` 系列とは channel が SendInput で別、SUGGESTS は click 固有 (UIA InvokePattern fallback、focus 維持確認 vs click 配信の区別、desktop_act 経路)。**§3.1 line 144 で「false-positive policy」により emit 格下げ**: click が target に消費されたが side-effect が観測経路を持たない app で false escalation する risk が高いため、production は `verifyDelivery: focus_only / unverifiable` hint で degradation を表現。SUGGESTS と classify() は将来の opt-in に備えて pre-register |
| `MouseDragNotDelivered` | mouse_drag | **🔒 Reserved (not emitted)** | drag は click sequence の特殊形だが failure mode が click とは質的に違う: sequence 中断 (途中で release が抜ける)、modifier-key state (drag 中に Shift/Ctrl が外れる)、tab-drag 検出 (`detectTabDragRisk` 後段)、dragdrop API 経路 (DROPEFFECT 取得失敗) など。`MouseClickNotDelivered` と suggest が異なるので分離 (SUGGESTS dictionary の 1:1 mapping を保つ)。**§3.1 line 145 で同 policy** — false-positive 率が click より高いため reserved |
| `ScrollNotDelivered` | scroll(action:`raw`) | ✅ Emitted | wheel SendInput の delivery 失敗。`OverflowHiddenAncestor` / `ScrollbarUnavailable` は **検出済** の degradation case で既に区別がある。`ScrollNotDelivered` は scroll が API ack 成功したのに ScrollPercent が動いていない silent drop case 用 |
| `ClipboardWriteNotDelivered` | clipboard(action:`write`) | ✅ Emitted | clipboard format 衝突 / 他 app の Set 割り込みで Set-Clipboard 成功後に値が変わっている case。`Write` 明示は read action (副作用なし、対象外) との非対称性を表記 |
| `BrowserClickNotDelivered` | browser_click | **🔒 Reserved (not emitted)** | CDP で click() dispatch が成功しても DOM が応答しない silent SPA-button case。`browser_click` 名前空間で `Browser*` prefix を維持、既存 `BrowserNotConnected` / `BrowserSearchNoResults` 等と命名整合。**§3.1 line 159 で同 policy** — DOM mutation observer の false-positive (CSS animation / unrelated DOM change) で escalate する risk が高いため reserved (`browser.ts:1136` "we don't escalate to BrowserClickNotDelivered fail" と整合) |
| `BrowserFillNotDelivered` | browser_fill | ✅ Emitted | input.value が dispatchKeyEvent 後も指定値にならない case (React controlled input が onChange で書き戻すなど) |
| `ForegroundFlashRequiresTarget` | keyboard(action:`type` `foreground_flash`) | ✅ Emitted (ADR-029 OQ8) | `foreground_flash` は windowTitle/hwnd 必須 (flash 先が無い)。`NotDelivered` 系でなく pre-flight reject なので `Requires*` 命名。既存 `ForegroundFlashNotApplicableTo*` と family prefix 整合 |
| `ForegroundFlashUnsupported` | keyboard(action:`type`) / terminal(action:`send`) `foreground_flash` | ✅ Emitted (ADR-029 OQ8) | channel resolver が全 channel を拒否 (context.reason は flash 経路で実際に produce され得る 3 値 = chromium / uwp_sandboxed / class_unknown。両 flash call site が `allowedChannels: ["wm_char", "clipboard_flash"]` を渡すため `wt_xaml_pipeline` は channel 化され、拒否は必ずこの 3 値のいずれか。`no_supported_channel` は wm_char が allowed から除外されたときだけ返る (`background-channel-resolver.ts` step 1) が flash call site はどこも除外しないため emit されない — Codex round 6 / Round 7 P2-1。`elevated_target` / `user_disabled_foreground_flash` は union に居るだけで**どの経路も emit しない** ため suggest / docs で例示しない — Round 3 P2-2)。`BackgroundInputUnsupported` の flash 版 — channel 軸が違うため別 code (SUGGESTS 1:1 mapping 維持) |
| `ForegroundFlashFailed` | keyboard(action:`type`) / terminal(action:`send`) `foreground_flash` | ✅ Emitted (ADR-029 OQ8 follow-up) | channel は取れたが flash sequence が完走しなかった。**`context.reason` の値域は `ForegroundFlashErrorReason` の 8 値だけではない** (Round 4 P2-4): `ClipboardError::as_reason()` の 4 値 (`clipboard_empty_failed` / `clipboard_alloc_failed` / `clipboard_set_data_failed` / `hidden_owner_create_failed`) が native message からそのまま透過し、未知の native error（panic 文言含む）も `bg-input.ts` の `KNOWN_FLASH_REASONS` を通らず raw で載る（その場合は `context.rawError` が原文）。**recovery が同一でないので SUGGESTS は reason 別に書く** (Round 3 P1)。3 群: **未貼付** = validate reject 2 種 + clipboard 系 4 種 + `foreground_steal_denied` / `focus_wait_timeout` + addon 欠落 shortcut (`bg-input.ts`)。**「未貼付」≠「副作用ゼロ」**: step 4-10 は 1 つの IIFE なので step 5 (`focus_wait_timeout`) / step 6・8 (`send_input_failed`) の早期 return は末尾の **foreground restore を飛ばし、target が前面に残る**（IIFE 後に走るのは clipboard restore のみ）。`foreground_steal_denied` は steal 前なので前面は変わらないが、ladder の `alt_unlock` 試行で Alt down/up が旧前面窓に入り得る。**`focus_wait_timeout` と `send_input_failed` の 2 つだけ**が SUGGESTS で `focus_window` を案内するのはこのため（`foreground_steal_denied` は前面が変わらないので案内しない。`already_foreground` = 元から target が前面だった場合はどの reason でも戻す先が無いので、文言は hedge してある）、**貼り付け済み** = `foreground_restore_failed`（ただし `inner?` が `paste_warning_detected` 判定より先に伝播するため、intercept を**マスクし得る** → 断定せず target を読む）、**判別不能** = `send_input_failed`（step 6 の Ctrl+V 失敗 = 未貼付 と step 8 の Enter 失敗 = 貼付済み が同一 reason）。clipboard paste は原子的なので「truncate」する reason は存在しない。Unsupported (channel が無い) と Failed (channel はあった) で recovery が違うため分離。classify は先頭の declared-code arm が `<Code>:` prefix を detail 走査前に解決するため message tail の snake_case reason (`focus_wait_timeout` ⊃ "timeout") は poach されない — 専用 arm は wrapper prefix 付きで substring cascade に落ちる shape のための defense として **generic arm より前に配置** を維持 (SpawnFailed と同型)。**今日この wrapper shape を emit する producer は src に無い** (prefix 合成は `cdp-bridge.ts` の `CDP: ${inner}` のみで `CDP` は SUGGESTS key ではない) — defense-in-depth |
| `ForegroundFlashChannelNotImplemented` | keyboard(action:`type`) / terminal(action:`send`) `foreground_flash` | **🔒 Reserved (not emitted)** | flash 経路の channel narrow-reject (`keyboard.ts` / `terminal.ts`)。`wm_char` branch は必ず return し、`unsupported` は手前で return するため、この reject に到達するのは `kind === "cooperative_bridge"` の時だけ — そして resolver は `cooperative_bridge` を**構築しない**（`background-channel-resolver.ts` は型 union に持つだけで生成箇所ゼロ、ADR-013 Option F = Phase 3 MVP scope 外）。よって現状到達不能 (Round 7 P2-3)。SUGGESTS / classify に pre-register するのは上記 False-positive policy と同型（classify は専用 prose arm を持たず leading-code arm でのみ解決 — compact producer のため）。**CHANGELOG では announce しない**: user が遭遇し得ない code を「新しく返る」と書くのは誤り |
| `TabDragBlocked` | mouse_drag | ✅ Emitted (ADR-029 OQ8) | tab-strip 起点 drag の安全 gate (allowTabDrag:true opt-in で解除)。delivery 失敗でなく intent 確認 gate なので `Blocked` 命名 (`AutoGuardBlocked` と同系) |
| `CrossWindowDragBlocked` | mouse_drag | ✅ Emitted (ADR-029 OQ8) | start/end が別 window (or desktop) に跨る drag の安全 gate (allowCrossWindowDrag:true opt-in)。message prose は hwnd 数値のみ — 先頭 `<Code>:` prefix は classify の declared-code arm が detail 走査前に解決するため poach 免疫だが、**wrapper prefix 付きで substring cascade に落ちる shape では window title interpolate が generic "window not found" arm に poach され得る** ので title-free を維持。今日この wrapper shape を emit する producer は無く defense-in-depth (routing test が現行文字列と wrapper prefix 変種の両 shape を pin) |

**False-positive policy (PR #208 audit で明文化)**: typed code emit と hint level degradation 表現は SSOT 上 **同等価値**。北極星「`ok:true` を返してよいのは Strict / Indirect / Unverifiable と明示」(§1.3) は hint level でも満たせるため、false-positive risk が高い tool では `verifyDelivery: focus_only / unverifiable` hint で degradation を伝え、typed code は SUGGESTS / classify() に pre-register して将来の policy 反転に備える。**Reserved の 3 code を Emitted に昇格させる場合は別 ADR 起票** (false-positive 率の measurement + opt-in policy 設計)。

### 5.3 既存 code との衝突チェック

**`_errors.ts` の `SUGGESTS` が SSOT** — 本節に entry 名を列挙しない。列挙は必ず腐り、しかも「列挙は散文より強く読まれる」ため腐った列挙は積極的に誤誘導する（Round 4 P3-7: 旧列挙は 35 件で止まっていたが実体は 80 件だった）。衝突チェックは列挙の目視ではなく **grep で行う**: 追加したい code 名で `Grep "<Code>" src/tools/_errors.ts` を叩き、① `SUGGESTS` に同名 entry が無いこと ② `classify` の既存 arm の判定文字列と**部分一致の包含関係**が無いこと（包含があると cascade 上流に poach される）を確認する。なお producer が `<Code>: detail` 形で emit する場合、先頭の declared-code arm（SUGGESTS 登録 key の exact-case prefix 一致）が substring cascade より先に解決するため、detail 側の keyword 衝突は leading form には及ばない — 包含チェックが効くのは bare form / wrapper prefix 付き shape。

§5.2 の新 code 7 件 (`BackgroundKeyNotDelivered` / `MouseClickNotDelivered` / `MouseDragNotDelivered` / `ScrollNotDelivered` / `ClipboardWriteNotDelivered` / `BrowserClickNotDelivered` / `BrowserFillNotDelivered`) はすべて未使用。collision なし。

ADR-029 OQ8 追加 6 件 (`ForegroundFlashRequiresTarget` / `ForegroundFlashUnsupported` / `ForegroundFlashFailed` / `ForegroundFlashChannelNotImplemented` / `TabDragBlocked` / `CrossWindowDragBlocked`): 既存 code と同名・substring 包含なし (`foregroundflashunsupported` は `foregroundflashnotapplicableto*` の substring ではないため family 内 arm 順序は非依存。`foregroundflashchannelnotimplemented` も family のどの判定文字列とも包含関係が無く、専用 prose arm を持たない — leading-code arm でのみ解決するため cascade 位置の制約も生じない)。ただし `ForegroundFlashFailed` のみ message tail に snake_case reason (`focus_wait_timeout` ⊃ "timeout") が付く。先頭 `<Code>:` 形は classify 先頭の declared-code arm が detail 走査前に解決するため poach されず、専用 arm の**配置が order-dependent** (generic `timeout` arm より前) なのは **substring cascade に落ちる shape — wrapper prefix 付き — に限る**。今日この shape を emit する producer は無く defense-in-depth (§5.2 該当行と `_errors.ts` classify コメント参照)。`tests/unit/oq8-failwith-suggest-routing.test.ts` が production の先頭形 (declared-code arm 経由の end-to-end) と wrapper prefix 変種 (producer 文字列を mouse.ts 等から導出した wording tripwire) の両方を pin。

**Cascade 順序そのものの検証 (Round 10 以降、Round 11 で firing set 単位に一般化)**: 上記の grep 目視に加え、`tests/unit/classify-cascade-order-invariant.test.ts` が classify の substring arm をソースから出現順に機械抽出する (Round 14 以降は TypeScript compiler API による AST 走査 — 整形に依存しない)。compound (`&&`) arm も skip せず、条件式を DNF 展開して **firing set**(全 token が message に揃ったとき arm が発火する token 集合)の列としてモデル化する — Round 10 の literal 単位検証の一般化。検証は毎回全数で: ① 各 firing set の合成メッセージが wrapper 付きで自 arm に到達すること (firing-set self-routing — 包含関係のある arm 順序違反はここで落ちる)、② 全 arm 順序対 × firing set 組合せの合成メッセージで先行 arm が勝つこと (抽出忠実性)、③ モデル水準の well-posedness 2 補題 — 各 firing set 自身のメッセージが自 arm に route する shadow lemma + pair メッセージが第三の arm を起こさない pair lemma (Round 10 の「包含 literal を持つ arm が被包含側より先」ルールを firing set に置き換えた一般形)、④ compound arm の firing-set shape (code → sets) の**完全 pin** — disjunct 追加・compound arm の新設/解体は必ずここで落ち、明示的な判断を強制する (Round 11)、⑤ wrapper-immune disjunct (`m === "disabled"` / `m.startsWith("guard failed")`) の**所有 arm exact pin + 素の message の end-to-end routing pin** — wrapper が defeat する disjunct はモデルの routing からは落とすが、「落とすものも owner + shape で pin する」一般則に従い、他 arm への graft / 移動 / 削除 / 重複は必ずここで落ちる (Round 13 — 到達可能な firing set を既に持つ arm に `|| m === "disabled"` を graft する変異が、全 rule green のまま production の "disabled" routing を変えた、Codex P2 実測)。抽出完全性は Round 14 で「region 内 regex 5 カウント一致」から **AST 走査の全 statement モデル化**に置換 (Codex P2 実測 — 行頭に `if` / `return` が来ない `} else if (…) return classify(…);` 形の tail 単文 arm が arm regex と 5 カウント全てをすり抜け 8/8 green だった): classify() 本体の全 statement を parser が列挙し、frame 4 種 (`const declared` + declared-code guard arm / `const m = message.toLowerCase()` / `const leadingCode` + leading-code guard arm / ToolError fallback return) は位置と shape で exact pin、cascade 内は if / else-if chain の arm のみ許可、想定外の statement 種・else 分岐・「単一の `return { code: "…" }` object literal」以外の arm body・モデル外の条件式 (`m.startsWith` の別引数を含む) はすべて named bail する。これにより Round 12 の既知限界「region 外に arm を足す形は原理的に不可視」は classify() 本体については解消 — 残る trust anchor は `_errors.ts` の `classify` FunctionDeclaration そのもので、classify の外 (failWith / errorFromMessage 等) で行われる routing は引き続き本 test の視野外 (oq8 end-to-end 側の領分)。抽出は lazy (memoized) 化され先頭の専用 named test が最初に起動するため、bail は file collection error ではなく原因 assertion 付きの test failure として報告される (Round 13 — Round 12 時点は module scope 実行で "no tests" 表示だった)。包含クラスの順序 pin は手書き不要。**非包含の順序 intent** (例: `SpawnFailed` arm を generic `window not found` arm より先に置く) はソースから導出不能なため、手書き intent anchor **4 本**が引き続き担う: `SpawnFailed` = `phase7-f3-spawn-failed-typed-code.test.ts` case #6 / `CoordinateOutsideReachableBounds` と `CursorPlacementBlocked` = `reachable-bounds.test.ts` の両 "wins over the generic classify arms" loop / `ForegroundFlashFailed` = `oq8-failwith-suggest-routing.test.ts` の "keeps the timeout-bearing flash reason out of the generic UiaTimeout arm" (wrapper prefix 付き `CDP: ForegroundFlashFailed: focus_wait_timeout` で "timeout" 競合を実搬送)。

### 5.4 `_errors.ts:classify()` への登録

新 code は `_errors.ts` の以下 2 箇所に登録する:

1. `SUGGESTS` dictionary に key と suggest[] 配列を追加
2. `classify()` で `m.includes("...notdelivered")` 系の lowercase substring match を 1 行追加 (既存の `BackgroundInputNotDelivered` パターン参照)

なお SUGGESTS に key を登録した時点で、`<Code>: detail` / bare `<Code>` の 2 形は classify の declared-code arm（先頭）/ leading-code arm（末尾）が code ごとの専用 arm 無しでも解決する。手順 2 の substring arm は wrapper prefix 付きで message 中程に code が現れる shape のための defense-in-depth として引き続き追加する。

実装時の例 (#177-#181 PR で実コード化):

```ts
// _errors.ts SUGGESTS 内
MouseClickNotDelivered: [
  "Retry with elementName + windowTitle to use UIA InvokePattern (more reliable than pixel click)",
  "Verify the element receives focus on click — some apps consume click without changing foreground",
  "Use desktop_act(lease, action='click') with a freshly-discovered lease",
],

// _errors.ts classify() 内
if (m.includes("mouseclicknotdelivered") || m.includes("mouse click not delivered")) {
  return { code: "MouseClickNotDelivered", suggest: SUGGESTS.MouseClickNotDelivered };
}
```

---

## 6. Acceptance Criteria コード化

issue #176 の Acceptance Criteria に対する本書の対応:

| AC | 対応箇所 | status |
|---|---|---|
| `docs/operation-verification-matrix.md` が main にマージされている | 本書 | (PR merge 待ち) |
| 29 tool 中 "side-effect を起こす" 全 tool の行が表に存在 | §3.1 (18 行) + §3.2 で justify (11 行)、合計 29 一致 (`excel` Phase 4 land) | ✅ |
| 各 tool の「失敗時に返すべき code」が明記 | §3.1 各行 "失敗時 error code" 列、新 code 6 件は §5 で justify | ✅ |
| `unverifiable` (検証不能) ケースの hint shape も規範化 | §4 全体 (shape / reason enum / status 3 値) | ✅ |

---

## 7. 後続 child issue の実装手順 (テンプレ)

各 #177-#181 PR は本書の該当行を参照しながら以下を実装する。レビューで「何を verify すべきか」議論を回避する目的。

1. **本書の §3.1 該当行を読む** — "期待される verification" 列をそのまま実装目標にする
2. **`_errors.ts` 拡張** — §5.4 のテンプレに従って新 code を SUGGESTS + classify() に登録
3. **handler 実装** — terminal({action:'send'}) BG path (`src/tools/terminal.ts:299-496`) を規範に、pre-side-effect baseline → side-effect → post-state read-back → 判定
4. **unverifiable case の hint** — §4.2 規範 shape で `hints.verifyDelivery` を返す
5. **E2E テスト** — 本書の verification を skip path で silent-pass しないよう、`tests/e2e/` の skip を `productBugCandidate` / `envOnly` に分類する (#182、Phase 3 残作業)
6. **CHANGELOG** — Changed セクションに新 code 追加、Known limitations に false-positive 既知のものを記載 (terminal の hidden-input 例参照、CHANGELOG v1.3.2 entry)

---

## 8. Out of scope (本書が扱わないもの)

- **各 tool の実コード変更** — 本 PR は doc 起草のみ。実装は #177-#181
- **既存 silent-success の retroactive fix** — 各 child issue で個別対応
- **hidden-input prompt 自動 detect** — #183 で完了。`isHiddenInputPrompt(baselineRaw)` が src/tools/terminal.ts に export される
- **E2E skip path 分類** — 別 issue (#182、Phase 3 残作業)
- **Windows Terminal への信頼性ある BG 入力経路** — Phase 4 (#185、ConPTY ADR)、本 SSOT の verification 契約とは独立

---

## 9. Related Files

- 規範実装: `src/tools/terminal.ts:299-496` (terminal({action:'send'}) BG path)
- error code SSOT: `src/tools/_errors.ts` (SUGGESTS dictionary + classify())
- BG input engine: `src/engine/bg-input.ts` (`canInjectViaPostMessage`、TERMINAL_WINDOW_CLASSES、WT exclusion)
- envelope architecture: `docs/adr-010-presentation-layer-self-documenting-envelope.md`
- L4/L5 layer 制約: `docs/layer-constraints.md` §5-6
- Phase 3 epic: issue #184
- Audit 起源: issue #173 (Phase 1)

---

END OF Operation Verification Matrix (Draft, Phase 3 SSOT).
