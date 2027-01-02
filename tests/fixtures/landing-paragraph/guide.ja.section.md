## リカバリと lease

リカバリ — `response.attention` を毎観測でチェック、`desktop_discover` / `desktop_act` の `response.warnings[]` を読む:

- `lease_expired` / `lease_generation_mismatch` / `lease_digest_mismatch` / `entity_not_found` → `desktop_discover` を再実行
- `modal_blocking` → `response.blockingElement` (含まれていれば) がブロック中の modal を識別する。`role: "dialog"` は、別のダイアログ窓が対象の窓を無効にしていることを表す。`blockingElement.hwnd` がそのダイアログなので、`target.hwnd = blockingElement.hwnd` で `desktop_discover` し直して答えてからリトライ（`name` は題名で、空や他と同じことがある）。それ以外の role は、`desktop_discover` のスナップショットに写っている窓で、この entity を塞いでいるかを OS が答えられなかったもの。`blockingElement.hwnd` があれば `target.hwnd = blockingElement.hwnd` で `desktop_discover` し直して答え、無ければ `click_element(name=blockingElement.name)` で閉じる。そのあと元の対象を `desktop_discover` し直し、新しい lease で撃つ（この拒否はそのスナップショットから出たので、同じ lease では再び拒まれる）。`blockingElement` が無く、`response.detail` がブラウザのページの中のダイアログを挙げているときは、要素はそのダイアログの下にあり、何も押していない。`detail` にダイアログが出している操作が並ぶので、そのどれか（`desktop_discover` に出る）か Escape で答えてから、`desktop_discover` し直す
- `aim_route_failed` → `if_unexpected.detail` が「効いた可能性がある」と言っていなければ、何も押していないし打っていない（言っているときは、押し直す前に窓を見る。`click_element` も同じ）。ページの中でブラウザの要素が覆われているときは、覆っている物とその操作を `detail` が挙げる。先にそれに答えてから `desktop_discover` を再実行する
- `aim_occluded` → その点の上に別の窓が重なっていて押下がそちらへ届くため、何もしていない。目的の窓を前面に出す（`focus_window`）か、`click_element` を使う（リスト・ツリー・グリッドの項目には使わない。その Invoke は項目を開く・実行する・編集を始める）
- `entity_outside_viewport` → 要素が画面外へ移動: `scroll(action='to_element' | 'raw')` 後に `desktop_discover` 再実行（窓ごと移動・閉じた場合は再 discover）
- `origin_window_not_visible` → 要素の由来ウィンドウが最小化 / 非表示で、発見時の座標には何も描画されていない: `focus_window`（`title`、またはそのウィンドウを指す `hwnd`）で復元してから `desktop_discover` 再実行
- `coordinate_outside_reachable_bounds` → 座標がどのモニタ上にも無い。座標ベースのマウス入力（`mouse_click` / `mouse_drag` / `scroll` / `browser_click`、および `desktop_act` の mouse route）は**全モニタで動作する**ようになった（プライマリの左 / 上に置いたモニタを含む）ため、このエラーは通常「座標が古い」ことを意味する — 読み取った後にウィンドウが移動 / 閉じた場合。`desktop_discover` を再実行して新しい座標で操作する。サーバが内蔵の Windows 入力モジュール無しで動いている場合はプライマリモニタのみに fallback する（その旨がエラーメッセージに出る）。対処はウィンドウをプライマリへ移すか、サーバの再インストール
- `cursor_placement_blocked` → 座標はモニタ上にあるが、ポインタをそこへ置けなかったためクリックは送られていない。他のアプリがカーソルを自分のウィンドウ内に拘束している（全画面ゲームで多い）/ リモートデスクトップのセッションが切断・ロックされている / 他のプログラムがポインタを動かし続けている / モニタを着脱した直後、といった場合に起きる。カーソルを掴んでいるアプリから離れる、セッションに再接続する、モニタ構成を変えた場合は `desktop_discover` を取り直してから再試行する。カーソルを動かさない `click_element`（UIA invoke）はその間も使える（リスト・ツリー・グリッドの項目には使わない。その Invoke は項目を開く・実行する・編集を始める）
- `keyboard_target_unsafe` → 文字が指定した欄に届かないため `type` を拒否した。キーボードのフォーカスが別のコントロールか別のウィンドウにある、受け取るコントロールか指定した欄が読み取り専用、または指定した欄（かそのウィンドウ）が無効。何も入力されておらず、どれかは `if_unexpected.detail` に出る。無効なら、無効にしているもの（送信中のフォーム・ダイアログ・まだ済んでいない手順）が済むのを待つか答えてから、`desktop_discover` し直して入力し直す。クリックしても変わらない。`desktop_discover` は無効な欄を出さないので、そこに出ないあいだはまだ無効。指定した欄が読み取り専用なら、その欄は文字を受け付けないので、打ち直しても変わらない。別のコントロール / ウィンドウなら、指定した欄にフォーカスを移してから入力し直す。その道ごとの戻り方は `if_unexpected.detail` に出る。タイトルで指定したウィンドウなら同じ entity への `desktop_act`（`action='click'`）で移せる。ハンドルで指定したウィンドウでは、テキスト欄へフォーカスを移す道がまだ無いので、ウィンドウのタイトルで `desktop_discover` し直し、そこから欄をクリックする——ただし共通ダイアログ（名前を付けて保存・開く）はタイトルもハンドルに解決するので、その道は開かない。別のウィンドウのときは、まず欄のウィンドウを前面に出す（`focus_window`）: 最後に持っていたフォーカスのまま前へ出るうえ、フォーカスを持っているウィンドウはたいてい欄の上に描かれている。前面の `keyboard` で打ち直さないこと: フォーカスを持っているものが文字を受け取ってしまう
- `executor_failed` → `if_unexpected.detail` が "Nothing was typed" か "Nothing was pressed" で始まるときは、何も入力も押下もされていない — detail のとおりにする。detail が、操作が効いた可能性がある、または項目が選択された可能性があると言うときは、まずウィンドウを確かめ、もう一度押さない（`click_element` も含む）。それ以外は desktop_act が取った経路が失敗した。クリックなら V1（`click_element` / `mouse_click` / `browser_click`）に、入力なら欄にフォーカスして `keyboard(action='type', method='foreground')` にフォールバック

成功した `type` に `landing: { confirmed: false, why }` が付くことがある。書き込みは背景の経路を通ったが、指定した欄に届いたことをサーバが確かめられなかった（例: WPF のウィンドウは欄ごとのウィンドウを持たない）。**これは報告であり、ここで解消できる状態ではない**——応答の中に文字が届いたかを示すものは無く、欄を読み返しても決着しない（`desktop_state` は前面について答え、値を一切返さないことも、同じ題の別の窓の欄を名乗ることもある。`hints.focusedElementValueAbsent` は落とした road を名乗る——`view_road_has_no_value` か `masked_on_this_road`。**hint が無いことは値が在った証拠ではない**）。`diff.value_changed` も配達ではない——その基準は書き込みではなく `desktop_discover` のスナップショットである。そして**空でない書き込みの再試行は反復ではない**——背景の書き込みは打鍵と同じくキャレット位置に入り、選択を置換する。

Lease ライフサイクル:

- `desktop_discover` のレスポンスに `softExpiresAtMs` (TTL の約 60%) が含まれます。これを過ぎたら lease 自体は valid でも proactive に `desktop_discover` を再実行することを推奨。`lease.expiresAtMs` だけが本当の correctness 境界です。
- TTL は `view` モード (`action`/`explore`/`debug`)、entity 数、レスポンスサイズに応じて伸縮 (上限 60 秒)。
- `DESKTOP_TOUCH_DISABLE_FUKUWARAI_V2=1` で V1 ツール (`get_windows` / `get_ui_elements` / `set_element_value`) にフォールバック可能 — トラブルシューティング目的のみ。標準は V2。
- OCR は Windows の地域設定（形式）の言語で読みます。別の言語のアプリ（日本語の Windows で英語のアプリなど）を読むときは、サーバの `env` に `DESKTOP_TOUCH_OCR_LANG`（例 `"en-US"`）を設定します。言語を指定しない OCR の読みすべてに効きます（`mouse_click(text=…)`・`desktop_discover` の OCR・`desktop_act`・`ocrLanguage` を渡さない `screenshot`・ターミナルやスクロールの読み）。その言語の OCR パック（設定 > 時刻と言語 > 言語と地域 > 言語のオプション > 光学式文字認識）が無いとき、または値が言語タグでないときは地域設定の言語で読み、`mouse_click`・`screenshot`・`desktop_discover`・ターミナルとスクロールの読みは、返事ごとに理由を添えます（`ocr_language_config_ignored`）。`desktop_act` の読みは添えません。パックを足したらサーバを再起動してください。

### Reactive Perception Graph

Reactive Perception Graph は desktop-touch の低コストな状況把握レイヤーです。対象の同一性・フォーカス・矩形・準備状態・guard 結果を操作間で維持し、Claude が小さな操作のたびにスクリーンショットで確認し直さなくて済むようにします。以前あった `perception_register` / `perception_read` / `perception_forget` / `perception_list` の4つのツールは廃止しました。いまは Auto Perception（常時オン）が同じ仕組みを自動で使います（下の「起動時に CLI を自動ドッキング」の節の中の Auto Perception を参照）。

---

