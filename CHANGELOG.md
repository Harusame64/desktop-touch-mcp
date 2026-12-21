# Changelog

## [2.4.6] - 2026-12-21 — ws updated for two denial-of-service advisories

### Security
- **ws was updated from 8.23.0 to 8.23.4 for two high-severity denial-of-service advisories**
  (GHSA-8862-65x6-997w, GHSA-25qv-j4h4-x525). ws carries the server's connection to Chrome and Edge, used by the
  `browser_*` tools and by other tools when they read or act on a browser page (`desktop_discover` / `desktop_act`,
  for example). Before 8.23.4, the other end of a connection could tie up the server's CPU or memory: with a
  compressed message past the size limit, whose decompression was not stopped, or with many small chunks, which took
  quadratic time to process. The server finds the browser only through a debugging port on this machine (127.0.0.1),
  so the exposure was low, but every release since 0.4.0 ships an affected version.
- **semver was updated from 5.7.2 to 5.7.3 for a medium-severity advisory** (GHSA-rfgr-cjwv-66j6, slow parsing of a
  crafted version range). The 5.7 copy is used only by the clipboard library's process launcher, which passes it
  fixed strings, so the exposure was low.

### Changed
- The image library sharp was updated from 0.35.5 to 0.35.6. It fixes memory leaks in some image operations and
  improves ICC colour-profile handling.
- The MCP SDK was updated from 1.32.2 to 1.32.3. Nothing the server offers changes with it; when a request breaks
  the protocol, the SDK's error message is shorter and may not list every invalid item.

### Fixed — Windows
- **`mouse_click({windowTitle, text})` on a window on another virtual desktop says whether one with that title is here.**
  The `WindowOnOtherDesktop` refusal answered `context.sameTitleOnScreen: false` even when a window with the same
  title was on this desktop; it now answers `true`. A window named by `hwnd` is not compared by title, as before.
- **`terminal(action:'run')` says when `DESKTOP_TOUCH_OCR_LANG` was not used.** When the output was read by OCR while
  the setting was set but not in effect (not a language tag, or no OCR pack for it), `run` dropped the
  `ocr_language_config_ignored` warning that `terminal(action:'read')` gives. It now passes it on in its `warnings`,
  as it already did for `ocr_language_fallback`.

## [2.4.5] - 2026-12-02 — Click a native window's label by its text, or a screenshot's pixels by its captureId

Thanks to @yan-vision for reporting #1066, #1067, #1068, #1069 and #1070 from scripted tests of a Ruffle app, with the
exact calls and replies. The keyboard hold and delivery report, the minimized-window refusal, the capture geometry,
clicks by `captureId` and by text, and the new `wait_until` conditions in this release follow those reports.

`mouse_click` can now press a label in a window UI Automation cannot see (a game, a canvas, a Flash player) by its
text, read by OCR at the moment of the call, and can press the pixels or numbered marks of an earlier screenshot by
its `captureId`, following the window if it moved. OCR reads small text better and places words on their ink.
`scroll(action:'smart')` says when the target is still not on screen. Some calls that answered `ok: true` now refuse:
- `scroll(action:'smart')` when the target is still outside the window after the scroll (`TargetOutOfView`), where
  it answered `scrolled: true` with a `viewportPosition` of `'above'`, `'below'`, `'left'` or `'right'`.
- `scroll(action:'smart')` on a page locked by `html`/`body` `overflow:hidden` (an open dialog) when the target is
  out of the window (`OverflowHiddenAncestor`, `context.boxKind: "page"`), where it scrolled nothing and said nothing.
- `screenshot` of a minimized window with `detail` `image`, `text` (a terminal's text is still read), `ocr` or `som`,
  or `mode:'background'` (`WindowMinimized`), where it
  answered with an image of the caption buttons, no words, or controls at old positions.

### Added — Windows
- **`mouse_click({windowTitle | hwnd, text, nth?})` clicks a label by its text, read by OCR at call time.** The window is
  brought forward (restored if minimized; one that stays minimized is `WindowMinimized`) and read, and the label
  whose whole text is `text` is clicked at its centre. Case, full/half width, spaces and dashes are ignored; a label
  that only contains the text (`Press Start to begin` for `Start`) does not match. The reply's `clickedText`
  (`{text, read, nth, of}`) says which label was pressed, with a warning when it was read with other case or dashes.
  Nothing is clicked when no label or several labels match:
  - `TextNotFound`: `context.read` lists every label read, and `context.near` the ones that could be meant. Those are
    never clicked. They are labels equal but for the OCR's look-alikes (o/0, l/1/i, a dash read as ー or ・), labels
    with a Japanese access key (`ヘルプ(H)`, `開く(O)...`, also with the key letter or ellipsis misread), and labels
    with one or two extra characters at one end (an icon read into the label). They stay unclicked because `Start`
    and `Restart` differ the same way. Before refusing, the window is read a second time with stronger image
    processing; a label only that read finds is listed first in `context.near` (`context.rereadMatched: true`), not
    clicked. When the second read ran but could not be used, `context.rereadFailed` says why.
  - `TextNotUnique`: `context.matches` lists the matches and `context.read` every label, to tell them apart by what
    is around them; `nth` (1-based, top to bottom, then left to right) picks one.

  Each listed label carries `text`, `clickAt` and `region`, and its `confidence` when there is one. When the read could
  be saved, `context.captureId` names it and each label also has an `element` number, so the next call can be `mouse_click({captureId, element})`, chosen by its place or despite a garbled
  text. Lists are cut at 50. `text` with `x`/`y`, `captureId`, `origin`, `scale`, `element` or `fixId`, and `nth`
  without `text`, are refused as `InvalidArgs`.
- **`mouse_click` and `mouse_drag` take a screenshot's `captureId` (the id, or its `screenshot://by-ref/` uri, in `captureId`).** `x`/`y`
  are then pixels of that image, placed with the origin and scale saved with the capture, so the caller keeps no
  origin that can go stale. For a window capture, the window is brought forward by its handle. If it moved since the capture, the point
  moves with the window's top-left corner (with `homing:false` the offset is reported, not applied); a resize is
  reported but does not rescale the point. The reply's `capture` says what happened (`windowMoved`,
  `windowResized`, `corrected`). Refused before anything is clicked: `CaptureWindowGone`
  (closed, or the handle now names another process), `CaptureWindowMinimized`, `CaptureNotFound` and
  `CaptureHasNoOrigin`. `InvalidArgs` answers a pixel outside the image, `captureId` with `origin`/`scale`, and an
  `hwnd` that is not the capture's window. A `windowTitle` naming another window, `elementName` and `elementId` are
  not used, and `hints.warnings` says so. Before a click, the pixels around the point are compared with the window's
  pixels now: `capture.atPoint` is `{changed, similarity}` (with a warning to take a new screenshot when `changed`),
  or `{unread: <reason>}`; the click is made either way. The check is skipped with `verifyDelivery:false`, for a display
  capture, and in `mouse_drag`.
- **`mouse_click({captureId, element})` clicks a numbered mark by its number.** `screenshot(detail:'som')` now
  returns a `captureId` for its annotated image, as a `mouse_click({text})` refusal does for its read; the number keeps naming that mark however a later read spells its
  text. The window is followed as above, and the reply's `capture.element` names the mark. `element` without a
  `captureId`, with `x`/`y`, or with a number the capture does not have is `InvalidArgs`.
- **`wait_until` waits for a line in a file (`file_contains`) or for a process to end (`process_exited`).**
  `file_contains` takes an absolute `target.path` and `target.pattern`, with optional `target.regex` (boolean) and
  `target.fromOffset` (default: the file's end when the wait starts). It answers the first matching line written after
  `fromOffset` as `{path, matchedLine, offset}`; pass `offset` as the next wait's `target.fromOffset` to go on. A file not there yet is
  waited for; a replaced or truncated file is read again from its start. On timeout, `lastLook.why` is
  `file_not_found`, `file_unreadable` or `no_match`. `process_exited` takes `target.pid`, or `target.windowTitle`
  for the process owning that window, and also counts a pid Windows has given to a newer process as ended; there is
  no exit code.
- **`DESKTOP_TOUCH_OCR_LANG` sets the OCR language** (a language tag such as `en-US`, in the server's `env`) for
  every OCR read whose call passes no `ocrLanguage`: `mouse_click({text})`, `desktop_discover`'s OCR lane, `desktop_act`'s reads
  after an action, `screenshot`, and the terminal and scroll reads. When it is unset, all of them use the system
  locale's language; `desktop_act`'s reads used Japanese whatever the locale before. When the value is not a language
  tag, the locale's language is used. When Windows has no OCR pack for it, the first read uses a language Windows
  picks, and later reads use the locale's. `mouse_click({text})`, `screenshot`, `desktop_discover`, `scroll(action:'read')`
  and `terminal(action:'read')` say why (`ocr_language_config_ignored`, `ocr_language_fallback`); `desktop_act`'s reads do not.
- **`screenshot`'s image replies carry their geometry as a JSON block.** Window, display, full-screen and
  `mode:'background'` images come with one more text block, `{"capture": {...}}`, with the same values the reply's text gives:
  `width`, `height`, `mimeType`, `captureId`, `uri`, `dotByDot`, `origin` and `scale`, plus `window`, `frameRect` and
  `captureSource` for a window and `displayId` for a display.
- **`desktop_state` with `includeDocument` adds `pageScroll` `{box, y, maxY}`** when `body` or an app shell scrolls
  the page instead of the document. The `document` field's scroll position is unchanged, and still reads `y: 0, maxY: 0`
  on such a page.

### Changed — Windows
- **`scroll(action:'smart')` answers `TargetOutOfView` when the target stays outside the window.** Its `context`
  carries `scrolled`, now measured from what moved, besides `viewportPosition`, `pageRatio`, `ancestors`,
  `occludedBy` and `warnings`. In view now means at least half of the target, or half the window for a target larger
  than it, is shown on each axis, so a target taller than the window, scrolled to its start, is in view.
- **`scroll(action:'smart')` clears a fixed or sticky band (a site's top bar, a cookie banner) over the target's top
  or bottom edge** by scrolling the box that can move the target past it. `occludedBy` names the `side`, the band, the
  `box`, `movedPx` and `stillCovered`; a band nothing can clear is reported, not worked around. A band at least half as tall as its box is
  taken for part of the layout: it is neither cleared nor reported. A target that is not covered is no longer moved.
- **`scroll(action:'smart')` refuses an `overflow:hidden` ancestor only when the target is out of its view.** It
  refused any such ancestor, even with the target on screen (each story title on Hacker News). It now refuses with
  `OverflowHiddenAncestor` only when none of the target can be shown in that box, in `body` as the page's scroll
  box, or in a page locked by `html`/`body` `overflow:hidden` or `clip`. `context.box`, `boxKind` (`box`/`body`/
  `page`) and `axis` say which, and the advice says what to do (close an open dialog first, use the page's own
  control, or pass `expandHidden:true`).
- **`pageRatio` is measured against the box that scrolls the page**, in `scroll(action:'smart')` and
  `browser_overview`. On a page that `body` or an app shell scrolls, it gave the target's place in the window.
- **`screenshot` refuses a minimized window with `WindowMinimized`**, with advice to restore it first. A terminal's
  text is still read under `detail:'text'`. Picked by title, a shown window wins over a minimized one of the same
  title.
- **Foreground `keyboard(action:'press')` holds its keys 80 ms, as a person does.** A press went up after about
  15 ms, and a game that reads key state once a frame missed about half of them. `holdMs` (0–1000) sets the hold;
  `0` is the old timing. Background key presses are unchanged and warn when they cannot apply `holdMs`.
- **Foreground `keyboard` press and type say what is known about delivery.** `hints.verifyDelivery` is always set:
  `{status, reason}`. When the target kept the foreground, status is `focus_only`, with reason
  `key_effect_not_observable` (press) or `typed_text_not_read_back` (type). Otherwise, and for `type` into a focused
  control that takes no text, status is `unverifiable`, with reason `focus_moved_after_send`, `focus_not_tracked`,
  `focus_not_checked` or `focus_takes_no_text`. Confirm a key in a game by its visible effect.
- **`desktop_discover` falls back to OCR when UI Automation shows a window only as its title bar, or its title bar
  and one blank surface** (a game, a canvas, a single image). Such windows were counted as readable, so discover listed only
  the title bar and every `query` was `query_no_match`. `screenshot`'s `hints.uiaSparse` (and `ocrFallback:'auto'`)
  follows the same rule.
- **`desktop_discover`'s `query` finds OCR labels with `mouse_click({text})`'s folding, and more loosely.** A label OCR read with a
  neighbour (`OK Cancel`) is also offered as `OK` and `Cancel`. On OCR labels, a query also matches with case, width,
  spaces, dashes and the OCR's look-alikes ignored, and a Japanese label with its access key (`開く(O)...` for `開く`).
  Labels equal to the query once case, width, spaces and dashes are set aside come first, then those with an access key, then look-alikes, then the rest.
  A part of a label matches too, ranked last. UI Automation labels keep the substring rule.
- **OCR reads windows at full size and places words on their ink.** `screenshot(detail:'ocr')`, the `detail:'text'`
  OCR fallback, `scroll(action:'read')` and `terminal` read by OCR take the window at its own size, enlarged for the
  display's dpi, instead of shrunk to 1280 px. Small text on a maximized window is read far better, at about 50 to
  110 ms more per read (more on a 4K screen). Word positions now undo the OCR engine's own tilt
  correction, which had moved them about 7 to 30 px off the text even when it was straight.
- **OCR no longer joins words across rows.** Words are joined into labels within the lines the OCR engine
  reports. Two rows of a paragraph had been read as one-character pairs from each row; they now read as their
  sentences, and an icon stays apart from its label. Japanese menu items on one row (`ファイル(F)` · `編集(E)`) stay
  separate. A Japanese label the engine splits into two lines on the same row is joined again. On such windows the
  `detail:'som'` mark numbers change.
- **OCR no longer lowers the confidence of product names and ids** (`AMD Ryzen 7 5700X`, `admin01`) for mixing
  look-alike letters and digits; they keep their score and get no "Use dotByDot" suggestion.

### Fixed — Windows
- **`desktop_discover` with `view:"debug"` returns each entity's `rect`**, as its schema says; it needed
  `debug: true` too.
- **`screenshot(detail:'ocr', region)` cuts the region from the origin the reply reports** (the visible frame),
  where it used the window rectangle, so a word within about 7 px of the region's edge was kept or dropped wrongly.
- **OCR says when its positions may be off by the window border.** When a capture's visible frame cannot be placed,
  `screenshot(detail:'ocr')` and the `detail:'text'` OCR fallback add a `hints.warnings` entry to read again before
  clicking.
- **A short, wide window keeps its origin when scaled down.** `screenshot` with `dotByDotMaxDimension` on such a
  window (1900×61 at 768) said its frame had no screen origin.

### Changed — all platforms
- **A reply that is exactly one JSON text block also carries it as `structuredContent`.** Replies with an image,
  prose or several blocks carry none, so their text still reaches the model.

### Fixed — all platforms
- **cross-spawn is updated to 7.1.2 and 6.0.10** for GHSA-ghv9-86vm-4v8m (command injection on Windows when
  spawning batch files).

## [2.4.4] - 2026-11-28 — Clicks and fills in Chrome and Edge go where a person would, and say what is in front when they cannot

`browser_click` and `desktop_act` on a Chrome or Edge page now press an element the way a person would: past its own
label, a skin drawn over it or a sticky header. Browser calls, `browser_fill` included, work on the tab the call
started on. Some calls that answered `ok: true` (or pressed or wrote) now refuse, with nothing done:
- `browser_fill` into a field that is disabled, not shown, inside an `inert` part of the page or outside an open
  modal `<dialog>`; into a read-only input of a choice widget, or by selector into a `div[role=combobox]`; and on a
  disabled select or option, a multiple select, or a select hidden behind a widget (`BrowserNoActionableTarget`).
- `browser_fill` on a `<select>` with a value no option has (`InvalidArgs`, where it used to clear the choice).
- `browser_click` by selector when a banner, menu or overlay that is not a modal dialog covers the element
  (`BrowserPointCovered`), where the press could land on the cover.
- `browser_click` by axis when several matching controls can each be pressed, or with one match in each element a
  comma or class `scope` matches (`BrowserAmbiguousTarget`), where it pressed one, or the first.
- `desktop_act` on a browser element covered by a dialog or anything else (`modal_blocking` / `aim_route_failed`),
  behind another window (`aim_occluded`) or behind a window this server may not act through
  (`aim_blocked_by_excluded_window`), where the press could land on what is in front. On the OS-cursor road, an
  element whose centre is covered, or that only an off-centre point would reach, is `aim_route_failed`, with nothing
  clicked.
- `browser_overview` with a scope that matches nothing (`ScopeNotFound`, where it listed the whole page).
- `scroll(action:'smart')` on a target an ancestor cuts off (`TargetClipped`), where it answered `in-view`.

A few answers change code: a match only scrolled out of view is `ElementNotInViewport`, and `wait_until` answers
`BrowserNotConnected` or `InvalidArgs` at once instead of `WaitTimeout`.

### Changed — Windows
- **`desktop_act` presses a browser element by sending the click to its tab.** It used to move the OS cursor to the
  element's point, so a window in front of that point (even another window of the same page) took the click and the
  act answered `ok: true`. The press now goes to the tab over CDP, after an element outside the viewport is scrolled into view (one that
  cannot be brought into view is refused as `aim_route_failed`); on that road the window is not brought forward,
  the tab is not switched to, and a window in front cannot take it. The OS cursor is used only when the press could
  not be sent at all; a press that was sent and then failed (its landing could not be read, or it could not be
  verified) does not fall back to the OS road. That road brings the browser and the tab forward, presses the element's
  centre only, refuses when something covers it, and names what is in front (`aim_occluded` for another window).
  When the press was sent but did not finish, the act answers `aim_route_failed`, says it may
  have taken effect, and does not press again.
- **`desktop_act` on a browser element presses it the way a person would, and refuses only what a person would have
  to deal with first.** It presses a visible part of the element, its own `<label>`, a skin its widget draws over it
  (iCheck), or the element once a sticky header is scrolled off it. A dialog in front (Bootstrap, a native
  `<dialog>`, SweetAlert2) is refused as `modal_blocking`, and anything else in front (an open date picker, a cookie
  banner, a loading overlay that stays after a short wait) as `aim_route_failed`; either way nothing is pressed, and
  `if_unexpected.detail` names what is in front and what it offers. Before, such a press closed the dialog or picked
  a date, and another control's label could take it. If the layout moves between the read and the press, the press
  is stopped in the page.
- **`browser_click` presses past a label, a skin or a sticky header, and refuses a banner, menu or overlay in
  front.** Both the selector road and a single by-axis match press a point a person would press: a visible part of
  the element, its own label, a skin the browser confirms, the widget drawn in its place, the button or link it sits
  in, or the element once a sticky header is scrolled off it. The reply's `pressedAt` says where. When nothing reaches
  the element, it refuses before any focus or cursor move: a dialog that blocks the page is `BrowserModalBlocking` as
  before, now with `context.offers`, and anything else in front is `BrowserPointCovered` with
  `context.coveredBy: "page"`, `context.cover` and `context.offers`. Before, by selector, the OS click landed on a
  cover that was not a modal dialog and the call could still answer success (`verifyDelivery: "delivered"` or
  `"unverifiable"`); by axis, such a match stopped as `BrowserNoActionableTarget` without naming the cover. A press
  whose first event lands on something else in the page is stopped there (`context.coveredBy: "page_stopped"`), and
  `context.pageReacted` says whether the page still reacted.
- **`browser_click` by axis no longer picks one of several controls a person can each press.** With one match that
  passes the hit test at its centre beside others pressed through their own labels (a plain radio beside two
  visually hidden ones, a visible checkbox beside an sr-only one), it pressed the first. It now answers
  `BrowserAmbiguousTarget`. A single match, and a match beside one that is covered, disabled or of another role,
  resolve as before.
- **`browser_click` says `ElementNotInViewport` when every match it could press is only scrolled out of view.** On
  the by-axis road and when a selector's first match is hidden, it answered `BrowserNoActionableTarget` ("target a
  parent button/link"). Now the answer is `ElementNotInViewport`, with `scrollIntoView:true` as the next step on the
  selector road and a scroll first on the by-axis road; nothing is pressed or scrolled. A target in a fixed drawer or
  sheet, or one scrolling cannot bring in, keeps `BrowserNoActionableTarget`.
- **`by:'role'` and `by:'ariaLabel'` read the browser's accessibility tree, in `browser_click`, `browser_fill` and
  `browser_search`.** They used to read roles and names from the page's markup themselves, and missed a checkbox
  named by its `<label>`, a name from `aria-labelledby`, a submit input as a `button`, and widgets such as Select2
  and Choices. They now take the role and accessible name the browser computes, and a widget drawn for a hidden
  `<select>` is found by that select's `<label>`. Two changes follow ARIA: `role:'textbox'` no longer matches a
  search field (`searchbox`) or a number field (`spinbutton`), and two elements with the same accessible name are
  ambiguous (add `role` to pick one). `browser_search` keeps every result it found before and adds the tree's; a
  result's `role` is the browser's. When the tree cannot be read, the old reading is used.
- **`browser_fill` does not type into a field a person cannot reach.** It wrote, and answered `ok: true` with
  `verifyDelivery: "delivered"`, into a field that was disabled (itself or a `<fieldset disabled>`), a native control
  not shown (`type=hidden`, `display:none`, `visibility:hidden`, inside a closed `<details>`), a field inside a part
  of the page marked `inert`, or one outside the top modal `<dialog>` while it is open. These are now refused with
  nothing written, as `BrowserNoActionableTarget`; for `inert` and the modal dialog, `context.focusAt` names where
  the focus is (a field by its name, never its value). The check runs before the field is focused and again after,
  so a focus handler that opens a modal dialog is caught when the page has the focus. Unchanged: a field behind an
  `aria-modal` element with no `inert` and a plain read-only field are written as before.
- **`browser_fill` sets a native `<select>` as a person picks an option, by selector or by name.** It used to write
  the value straight in: a value no option has (an option's shown text, say) cleared the choice, fired `change`, and
  left a React or Vue form's state empty. It now takes the option whose value is `value`, else the one option showing
  that text (the reply's `chose` names its value), and fires `input` and `change` as a pick does; picking the option
  already chosen fires nothing. A value or text no option has, or several share, is `InvalidArgs`; a disabled select
  or option, a multiple select, or a select hidden behind a widget is `BrowserNoActionableTarget`. Either way the
  select is not touched. `by:'ariaLabel'` (the select's `<label>`) now sets it in one call, where it pointed at
  `browser_search` and a second fill.
- **`browser_fill` refuses an element that takes no text, and says what to do instead.** A read-only input of a
  choice widget (Ant Design's Select, Vuetify's v-select, a read-only MUI Autocomplete) was written while the
  widget's choice stayed the same, and on MUI answered `verifyDelivery: "delivered"`; a `div[role=combobox]` by
  selector took a value that read back as a match. Both are now refused before the focus moves, as
  `BrowserNoActionableTarget`. The next steps follow what the element is: for a choice widget, press it with
  `browser_click`, then its option by its text; for an option, press it; otherwise `by:'ariaLabel'`, or `by:'role'`
  with `pattern:'textbox'`. An autocomplete a person types into, and a `contenteditable`, take text as before.
- **`desktop_discover` names browser controls that share a label by what tells them apart.** A "Delete" in each row
  of a table, or an "Add to cart" on each product card, was one entity, and only the first could be reached. Each is
  now listed as `Delete — Alpha`, `Add to cart — <the card's heading>`, taking the words of the smallest block that
  holds it and none of its namesakes (a row, a card, the landmark it sits in, or the heading before it). Controls
  still alike after that are each numbered in page order, `Delete — Alpha (1 of 2)` and `(2 of 2)`, or
  `Delete — (1 of 2)` when no words were found. `query` matches a control's own name, not the added words. A label
  that appears once on the page is unchanged.
- **`wait_until` answers at once when waiting cannot help.** `element_matches` with no browser on the port polled to
  `timeoutMs` and answered `WaitTimeout`; it now answers `BrowserNotConnected` at once, as `url_matches` does. An
  invalid regex or CSS scope is `InvalidArgs` at once, and so is a `tabId` that names no open tab (for `url_matches`
  and `element_matches`). When a tab that was open closes during the wait (a sign-in popup closing itself), the wait
  goes on (`context.lastLook.error` says so), where it could answer `BrowserNotConnected`. With only a `tabId`,
  `element_matches` searches the port that tab is on.
- **`scroll(action:'smart')` answers `TargetClipped` when an ancestor cuts the target off.** A row far down an
  `overflow:clip` box, or under a `clip-path`, answered `ok: true, viewportPosition: 'in-view'` with none of it on
  screen, because only the window was looked at. The browser is now asked whether the target shows once every clip
  above it applies; when it does not, the answer is `TargetClipped` (the scrolls already ran; `context` says where
  it stands), and the advice is to show it with the page's own control. A tall target partly shown stays `in-view`.
  A target with no box (`display:none`, an `<option>`, the inside of a closed `<details>`) answers
  `viewportPosition: null` with a warning, and when the clip could not be checked (a page not shown), `in-view` comes
  with a warning that it is the window's answer only.
- **`scroll(action:'smart', expandHidden:true)` no longer changes the page's CSS.** It set an `overflow:hidden`
  ancestor to `auto` and put it back within the same call, writing `overflow:hidden` inline even where a stylesheet
  had set it, and the answer said to call again to restore. `expandHidden` now only allows scrolling inside such an
  ancestor; the answer names those ancestors and says the page's CSS is not changed. Without it, such a target is
  refused as before (`OverflowHiddenAncestor`).
- **`scope` covers every element it matches.** A comma or class scope (`'#s1, #s2'`, `'.card'`) searched only the
  first element, so `browser_click` with one match in each section pressed the first instead of answering
  `BrowserAmbiguousTarget`. This applies to `browser_click`, `browser_fill`, `browser_search`, `browser_overview` and
  `wait_until`. `browser_overview` with a scope that matches nothing answers `ScopeNotFound`, where it listed the
  whole page.

### Fixed — Windows
- **`desktop_discover` lists the controls the browser's accessibility tree shows.** iCheck's checkbox, a radio of no
  size pressed through its label, Select2's and Choices' widgets and a `role=checkbox` element were left out, and a
  native checkbox was offered for typing. They are now listed: a checkbox, radio or switch as a `button` to press,
  and a widget's combobox named by its label or the value it shows. A field hidden from people (a widget's hidden
  `<select>`, a honeypot) stays out.
- **Selectors from `browser_overview` and `desktop_discover` match their element alone.** They could return an id
  the page repeats, a radio group's shared `name`, a link path other links share, or a path that matched every card
  or row like it; a click on it pressed the first match. Each selector is now checked against the document and made
  longer until it names only that element.
- **An element's text leaves out what the page does not draw.** `browser_search` `by:'text'` and `by:'regex'` with
  `visibleOnly:false` matched a `<script>`'s source, a `<style>`'s rules, a `<noscript>`, a `<template>` and the
  `<title>`, and an element with a script inside reported its source as its text in `browser_search`,
  `browser_overview` and `desktop_discover`. Only drawn text counts now; a hidden element's text is still found
  with `visibleOnly:false`.
- **`browser_click`'s and `browser_fill`'s ambiguity candidates are listed by the name a person reads.** Two "X"
  buttons labelled "Close dialog" and "Close panel" were both listed as "X", and a widget found through a hidden
  select's label had no name. A control pressed through its own label (a visually hidden radio or checkbox) is now
  listed with `receivesEvents: true`.
- **When a by-axis search finds nothing to act on, the answer says what it counted.** "0 match(es) found but none is
  an auto-actionable target" covered no match at all, only hidden matches, and matches of another role. The answer,
  still `BrowserNoActionableTarget`, now gives those counts (also in `context`), says when the search stopped before
  reading every match, and, with a scope, says that it searches inside what the scope matches. While a modal
  `<dialog>` is open, it adds that `by:'role'` and `by:'ariaLabel'` cannot see the page behind it
  (`context.behindModal`).
- **`browser_click` works on a page whose form has a control named `closest`, `matches`, `contains`,
  `parentElement` or `querySelectorAll`.** `browser_click` could answer `ToolError` ("is not a function") when its
  press point fell on such a form, and a by-axis click hung on a control named `parentElement` until the client gave
  up. Both now work; `browser_overview` and `browser_form` read such a form too.
- **`by:'role'`, `by:'ariaLabel'` and `desktop_discover` answer at once in a background tab.** In a background tab,
  each such call waited about 15 seconds and then answered from the markup alone, without the browser's roles and
  names. A background tab's accessibility tree is now read in small pieces, and answers as the tab in front does.
  A very large page (past a bound on what is read) falls back to the markup at once, as before but without the wait;
  a scope keeps the read small on such a page.
- **Two by-axis calls at once on one tab no longer break each other.** The first to finish released what the other
  was still reading, so a `browser_fill` by `ariaLabel` could answer "nothing matches" and a search fell back to the
  markup.
- **Each browser call works on the tab it started on.** With no `tabId`, `browser_navigate`, `browser_fill`,
  `browser_form`, `browser_eval`, `browser_get_dom`, `browser_overview`, `browser_search`, `browser_get_app_state`,
  by-axis `browser_click` and `scroll(action:'smart')` looked up the most recently used tab again at each step, so a
  tab brought to the front mid-call took the rest: `browser_fill` wrote into the other tab's field and answered
  `verifyDelivery: "delivered"`, and `browser_navigate` answered with the other tab's title. The tab is now chosen once.
  `browser_navigate` answers `NavigateFailed` when its tab closes while loading. With `lensId` and no `tabId`,
  `browser_eval`, `browser_click` and `browser_navigate` act on the lens's tab, where the guard checked the lens's
  tab while the call ran on another.
- **A wait answers by its `timeoutMs`, however slow one look is.** `wait_until` waited out a whole `intervalMs` or a
  slow look past its deadline (5 s for a 1 s timeout), and on a page whose script held its thread `url_matches`
  answered `BrowserNotConnected` after 15 s against a live browser. A look still running at the deadline is now
  dropped, and the timeout says so (`context.lastPoll`). The same holds for the waits in `browser_open`,
  `browser_navigate` and `workspace_launch`; `browser_open`'s timeout now says its last probe had not answered,
  instead of "Last error: null". `browser_navigate` with `waitForLoad` on such a page answered at about
  18 s against a `loadTimeoutMs` of 3 s; it now answers near `loadTimeoutMs`, with the title and URL from the
  browser's tab list and `PageNotAnswering` in `hints.warnings`.
- **A sideways `scroll` through CDP no longer gets stuck or goes back a page.** In Chrome (where it was measured), a
  horizontal wheel past a page's edge started its back/forward gesture: every later sideways wheel scrolled nothing,
  and a wheel of `amount` 2 or more could leave a back/forward navigation pending that the next pointer move carried
  out. A sideways wheel is now sent one notch at a time, in every browser on the CDP port, Edge included. On
  Windows, when one has room but nothing moves, the pointer is moved off the page and the wheel is sent once more.
  Up and down are unchanged.

## [2.4.3] - 2026-11-14 — The first start of a new version installs with PowerShell 7's module path set

One fix: on Windows, a first install or an upgrade stopped with nothing unpacked when PowerShell 7's `PSModulePath`
was in the environment or saved for the user. The ways it showed are below.

### Fixed — Windows
- **The first run of a new version installs when PowerShell 7's module path is in the environment.** The launcher
  unpacks the release zip with Windows PowerShell 5.1, which loaded PowerShell 7's archive module instead of its own
  and could not use it. The install stopped with nothing unpacked, and the server did not start. It looked like this:
  - the launcher's lines (stderr) ended with
    `Extracting desktop-touch-mcp-windows.zip under <DESKTOP_TOUCH_MCP_HOME> left 0 of 6690 files.` (the count depends
    on the version), then `The extractor reported:` and
    `Cannot find an overload for "ExtractToDirectory" and the argument count: "3".`, at a line of
    `…\Modules\Microsoft.PowerShell.Archive\Microsoft.PowerShell.Archive.psm1` under PowerShell 7's install folder
    (`MethodCountCouldNotFindBest`), and it exited 1;
  - an MCP client saw the server close before it answered, with no tools (`MCP error -32000: Connection closed`).

  It happened with PowerShell 7.7 installed, in either of two ways, both measured:
  - the client was started from a PowerShell 7 prompt, so it inherited PowerShell 7's `PSModulePath`;
  - a `PSModulePath` naming PowerShell 7's module folder was saved for the user (`HKCU\Environment`), even with no
    such variable in the client's own environment.

  Only the first start of a new version (a first install, or an upgrade) unpacks a zip; a version already installed
  kept starting. The launcher now loads the archive module that ships with the
  PowerShell running it, and runs Windows PowerShell without the inherited variable. On 2.4.2 or earlier, when the
  variable came from a PowerShell 7 prompt, starting the client from Windows PowerShell or `cmd` avoids it.

## [2.4.2] - 2026-11-14 — Scrolls and clicks in Chrome and Edge land on the page, and more replies say when nothing happened

`scroll` on Chrome and Edge moves the page rather than DevTools, a side panel, a PDF's thumbnails or another window,
and takes CDP in more cases when its port is open. Some calls that answered `ok: true` now refuse, with nothing done:
`notification_show` with an empty body, `keyboard` into a window its own dialog has disabled, `scroll(action:'smart')`
on the image road for a window on another virtual desktop or disabled by its dialog, and `browser_click` when its
point would land on DevTools or another pane.

### Added — Windows
- **`focus_window` takes `hwnd`**, from `desktop_discover`'s `windows[].hwnd` or a refusal's suggestion: exactly
  that window. A title can name another window showing the same one, and one with no title could not be named at
  all. `title` works as before (internal #401).
- **`server_status` says which version answered (`version`).** Telling the build apart took `--help` or another
  tool (internal #377).

### Fixed — Windows
- **`scroll` on a Chrome or Edge page reached through CDP answers by what the browser actually scrolled.** It used
  to read only the page's own position, so a page that scrolls a pane inside it (Gmail, Slack, Notion) answered
  `ScrollNotDelivered` while the pane moved, and a page already at its end answered the same. Now the wheel counts as
  delivered when something the browser hit under the point moved the way the wheel turns, or when all of it is
  already at its end. When the page cancels the wheel itself, or nothing that scrolls can be seen where it landed
  (another site's frame, a closed component), the answer is `unverifiable` with the road on, not a failure. When the
  wheel could not be sent at all, the reply says nothing was sent (internal #403).
- **`scroll` on a Chrome or Edge page whose title has `&`, `<`, `>`, `"` or `'` goes through CDP when its port is
  open.** The browser's tab list gives those titles HTML-escaped (`&amp;`), so the page was not matched to its window
  and the wheel went the window road. Tab titles are now read as the page has them, which also fixes how they read
  in `browser_*` replies and in finding the tab's window (internal #406).
- **`scroll` on a Chrome or Edge window with a side panel open goes through CDP when the browser's CDP port is
  open.** With the bookmarks, reading list or an extension's panel beside the page, the window's tab was not looked
  for, and the wheel went the window road. The page is now told from the panel by the area the browser draws its tabs
  in, and its tab is found as for any window. A point over the panel is said to be off the page. A split view (two
  pages side by side), and an older Chrome that has no such area, take the window road as before (internal #410).
- **`scroll` on a Chrome or Edge window with DevTools docked, reached without CDP, no longer scrolls DevTools.**
  UIA's search for something to scroll reached DevTools' Elements tree before the page and scrolled it, answering
  `delivered` while the page stayed still. That search now passes over DevTools, unless the window is DevTools
  itself; when the page has nothing UIA can scroll, the wheel is posted to the page as for any other window
  (internal #407).
- **`scroll` on a Chrome or Edge page reached without CDP moves the page, not a PDF's thumbnails or the New Tab
  page's customize button.** UIA's search for something to scroll took those first and answered `delivered` while
  the page stayed still. When the page's place on screen is known, UIA now moves only the page's own document under
  the point the wheel would be posted to (for a PDF, its body). When nothing there can be moved that way, the wheel
  is posted to the page (internal #409).
- **`scroll` on a Chrome or Edge page reached without CDP moves the page with a side panel open beside it.** With
  the bookmarks, reading list or an extension's panel open, the page's place could not be told from the panel's,
  so UIA could take the panel and answer `delivered`, and in a narrow window the wheel went to the window's centre on
  the panel. The page is now told by the area the browser draws its tabs in, the page is scrolled as above, and `x`/`y`
  on the page are used. In browsers whose accessibility tree has no such area (older Chrome), and with two pages
  side by side or a crashed tab, nothing changes (internal #409).
- **`scroll` with `x`/`y` on a Chrome or Edge window reached without CDP also scrolls what is at that point.** The
  wheel posted to the window carried the page's centre (or another visible point), and UIA, tried first, moved only
  the document. With two panes side by side, the one at the centre scrolled; with a box pointed at, the document
  scrolled. Now a point on the visible page is where the wheel goes, and UIA is not tried for it. A point off the
  page, or covered there by another window, keeps the old point, and the reply says so (internal #404).
- **`scroll` with `x`/`y` on a Chrome or Edge page reached through CDP scrolls what is at that point.** The point
  was dropped on that road and the wheel always went to the middle of the page, so with two panes side by side (a
  mail list and a reading pane, a sidebar) the one at the middle scrolled instead of the one pointed at. A point off
  the page (the tab strip, a DevTools pane) still scrolls the middle, and the reply says so (internal #403).
- **`browser_click` asks who is on top of its point again right before the press**, not only before the cursor
  moves. With DevTools undocked over the browser window, the first check found the browser window in front, the click
  went into DevTools and the reply said `ok`. A window on top at the press is refused by the same rule as before; for
  an undocked DevTools window the refusal says to dock, close or move it (internal #399).
- **The `focus_window` call that `browser_click`'s and `scroll`'s refusals suggest now works.** They named the window
  by `hwnd`, which `focus_window` did not take, so following them failed. `browser_click` on a minimized window says
  where to read its `hwnd` (`desktop_discover`'s `windows[]`) instead of only "focus_window by its title"
  (internal #401).
- **`scroll` with `hwnd` on a Chrome or Edge window behind another scrolls that window, or says it cannot, instead of
  scrolling the one in front.** Chromium sends a posted wheel to the window under its point, and the point was the
  window's centre, so with the centre covered the front window scrolled and the reply said `ok`. The point is now
  where the target's own page shows; when its page shows nowhere (covered, minimized, on another desktop) nothing
  is sent and the reply says so, with `focus_window` and `browser_eval` as the roads on.
  A window with no page drawn yet, with nothing in front of it, is still scrolled as before (internal #396).
- **`browser_click` hits the element with DevTools or a side bar open.** The click point was computed from the page's
  own `window.screenX` and the frame width, split evenly left and right, so with DevTools docked it landed half the
  panel off (+278 px docked right, into DevTools), and with Edge's vertical tabs 122 px off, answering `ok: true`.
  The point now comes from the window the page is drawn in, measured exact in every layout tried (DevTools docked
  right, left or bottom, maximized, zoomed, Edge's vertical tabs). `desktop_act` on a browser element and
  `browser_locate`'s `clickAt` use the same point; `browser_locate` says when it could only estimate it.
  `browser_click` refuses, saying what to do next, when its point would land on DevTools or another pane of the
  browser window, when the window is minimized or on another desktop after it was brought forward, or when the page
  cannot be told from another pane. When that window cannot be read at all, the point is computed as before (internal #306,
  ADR-040).
- **With DevTools open, a browser call without `tabId` works on the page, not on DevTools.** DevTools' own front end
  is listed as a page and was taken as the default tab, so `browser_click` with a selector answered "Element not
  found". It is now skipped, as the sign-in and sync dialogs are, and the next most recently used page is taken.
  `browser_open`'s tab listings mark it `devtools: true` and do not report it as the active tab, and a scroll
  aimed at an undocked DevTools window goes to that window, not through CDP to the page. This applies wherever CDP
  is used, macOS included (internal #398).
- **A wheel sent to one browser window no longer scrolls another window's page.** `scroll` on a Chrome or Edge
  window went through CDP to the most recently used page of the browser on the CDP port, whichever window it was:
  with Edge on the port, a Chrome window's scroll moved Edge's page, and a scroll for a window behind another moved
  the one in front, answering `delivered_via_cdp`. It now goes through CDP only to the tab that window itself shows.
  A covered or minimized window is refused as above, with nothing sent; a window of another browser, or one whose
  tab cannot be named (its title names no tab, two maximized windows showing the same title), gets the wheel by
  the window. UI Automation is no longer tried on a covered or minimized Chrome or Edge window either: its hidden
  page keeps the scroll position it had when last shown, so UI Automation moved it to an unrelated place while
  the reply said nothing had moved (internal #319, #396).
- **`desktop_discover` lists a text box named only by the label beside it.** A WPF `TextBox` labelled through
  `Label.Target` has an empty UI Automation name and no `LabeledBy`, so discover left it out. Such a text box is now
  listed under the text laid out directly left of it on its row, or directly above it at its left edge, with
  `labelInferred: true`. That needs an AutomationId no other element in the window carries, since the box is
  addressed by it; boxes without one are left out as before. Such a box is offered to type into and read, not to
  click, and a write that finds its AutomationId more than once (an offscreen row of the same template) goes to the
  one at the discovered position or is refused. The label is for reading and `query` (internal #293).
- **`screenshot(detail:'text')` reads Git Bash.** mintty exposes no text to UI Automation, so the call returned only
  the window's scroll buttons and no text. Its text is now read with OCR and returned as `textContent`, with
  `hints.textSource: "ocr"`. When OCR cannot run, or with `ocrFallback:'never'`, the window's controls are listed as
  before (internal #363).
- **`screenshot` reads the window `hwnd` names.** `detail:'text'` found its window by title, so given the handle
  of one of two same-titled windows it read the other, and an untitled window answered the window list. A console
  with no title (conhost started directly) is one such window. Given a handle (or `@active`), `detail:'text'`, `'ocr'`,
  `'som'` and `'image'` now read that window, untitled included. A handle that names no window it can place answers
  `WindowNotFound` rather than a same-titled window. Before, `detail:'image'` with an untitled window's handle captured
  the whole screen, and `'som'` refused it (internal #362, #393).
- **OCR says which language read the text.** Windows reads with an installed OCR pack only. When the language asked
  for has none (`'en'` on a Japanese machine without the English pack), it reads with another one, and `scroll read`
  still answered `language: "en"`. It now names the language that read and keeps the one asked for in
  `requestedLanguage`. `scroll read`, `screenshot` OCR (`detail:'ocr'`, `'som'` and the text fallback) and `terminal
  read`/`run` over OCR add an `ocr_language_fallback` warning that says how the user adds the pack. `win-ocr.exe`'s
  own "pack not installed" error was not valid JSON and now is (internal #357).
- **`terminal run` that times out says the command may still be running.** It answers `ok: true` (the output was read,
  and a failure would invite sending the command again), with nothing saying what the timeout meant. `warnings` now
  says to read the terminal before sending anything else (internal #377).
- **`notification_show` refuses an empty body instead of answering `ok: true` for a balloon that never appears.** Windows
  does not show a balloon with no text, and the call still reported success. A body that is empty or only spaces is
  now `InvalidArgs` (internal #377).
- **`browser_*` tools say `BrowserNotConnected` when the browser cannot be reached.** With the browser closed, they
  answered `ToolError` with no `suggest`. They now answer `BrowserNotConnected`, with the advice to call
  `browser_open` (internal #377).
- **`terminal run` with `until: {mode: 'exit'}` no longer ends `output` with the next prompt.** The shell's prompt after
  the command, padded to the width in Windows Terminal, came back as the last line of `output`, and as all of it for a
  command that printed nothing. `output` now ends with the command's last line; what is printed after the run ends is
  not in it (internal #377).
- **A refused `mouse_drag` no longer offers a `fixId` that clicks.** When the guard refused a drag, the reply said to
  approve with `mouse_click({fixId})`, and that clicked the point the guard had refused instead of dragging.
  `browser_navigate` and `browser_eval` were likewise told to approve with `browser_click`, and `set_element_value` with
  `click_element`. A `fixId` is now offered only by the calls that accept one (`mouse_click`, `keyboard` type and
  sequence, `click_element`, `browser_click`), and is taken only by the call it was offered to: a `keyboard` reply names
  its action (internal #378).
- **`keyboard` refuses a window that its own dialog has disabled, instead of answering `ok: true`.** With Notepad's
  Save As open, `keyboard` type, press and sequence named at Notepad brought it in front of the dialog, reported
  success, and typed nothing (with `forceFocus` and `use_clipboard` too). `method: 'background'` and
  `foreground_flash` typed into the dialog's file-name field instead. They now answer `WindowBlockedByDialog` before
  anything is focused or sent; `context.dialogHwnd` names the dialog to type into instead. A disabled window whose
  dialog is not showing (minimized with it) is refused too. Unchanged: an `hwnd` naming the window still goes to its
  dialog and says so (`parent_disabled_prefer_popup`), as for `click_element`; a console window is not refused, since
  a console disabled by its Properties dialog still takes the keys into its input line (internal #380).
- **The `keyboard` and `click_element` descriptions no longer say the auto-guard checks for a modal.** It checks only
  that the window is still the same one. `keyboard` refuses a window its dialog has disabled where the keys are
  delivered (above); `click_element` does not look for a modal dialog, and its description now says that an `hwnd`
  whose window is disabled by its dialog acts on the dialog (internal #383).
- **`terminal send` with `focusFirst: false` no longer pastes into whatever app is in front.** With a Notepad in front,
  a send naming a console answered `ok: true`, named the console in `hints.target`, and put the text into the Notepad.
  `focusFirst: false` still sends to the window already in front, but only when that window is the terminal; otherwise
  — another app, the terminal's own dialog, or no window at all (a locked session) — it answers `TerminalNotInFront`
  with `context.inFront`, and nothing is sent (internal #387).
- **`scroll` capture and read no longer bring a window in front of its own dialog.** With Notepad's Save As open,
  capture and read brought the disabled Notepad forward, the dialog lost its focus, and capture answered `ok: true`
  with one frame. Capture now answers `WindowBlockedByDialog`; read does not bring the window forward or send a page
  key (it would reach the dialog), returns what the window shows, and says why it stopped (internal #381).
- **`scroll(action:'smart')` on the image road refuses a window on another virtual desktop, or one its dialog has
  disabled.** On another desktop it answered `ok: true, scrolled: true` while the window stayed where it was and the
  window in front kept the foreground; it now answers `WindowOnOtherDesktop`. A window its dialog has disabled is not
  brought in front of the dialog any more (`WindowBlockedByDialog`), as for capture above (internal #382, #381).
- **`key_locker` `fill_once` works again after the locker helper is killed.** Every later call answered
  `fill_aborted` `locker disposed` with `cleanupFailed: true` until the server restarted. A helper that stopped is now
  replaced on the next call (after one that stops again within 30 seconds, calls are refused until 30 seconds have
  passed), a helper whose
  connection dropped while it still ran is ended, and a secret that went with a stopped helper is not reported as left
  behind (internal #329).
- **`fill_once`'s hints say what happened.** A capture dialog open longer than the server waits, and a helper that
  stopped during the call (read the terminal first: it may have stopped while typing), no longer get "the pane
  changed or could not be verified" (internal #330). Any other error, which may have come while typing, is no longer
  told that nothing was typed. A protocol mismatch's advice now says to reinstall first, as its
  message does (internal #343).

### Fixed — macOS (preview)
- **`desktop_act` no longer says "nothing was done" when a press or a write failed after it was sent.** A button that
  closes its own window (Delete, Send) is gone before the app answers, and the act answered "the element is no longer
  there. Nothing was done", inviting a second press. An error after the press or write was sent now says it may have
  happened and to discover before acting again; refusals before anything was sent are unchanged (internal #366).

## [2.4.1] - 2026-11-11 — Pastes into Windows Terminal are checked, and more replies say when nothing happened

Some calls that answered `ok: true` now refuse, with nothing typed: `terminal` `send` / `run` and `keyboard` `type`
into a Windows Terminal tab that is split, is not a terminal, changed on the way, or is the one the client runs in
(`WindowsTerminalTargetUnsafe`). The release zips now install their dependencies from a committed lock.

### Added — Windows
- **`desktop_discover` marks list, tree and grid items as `listitem`, and `desktop_act` can select them.** Such an
  item read through UI Automation used to come back as role `unknown` with primaryAction `read`, and
  `action:"select"` was refused on every target. An item that exposes SelectionItem now offers `select`
  (its primaryAction), `click`, and `invoke` when it can be opened. `select` takes the same road as the item's
  click, and `auto` on such an item selects or clicks it, never invokes it; `invoke` still opens or runs it.
  `select` on any other target is refused as before (internal #233).
- **`key_locker` `fill_once` can keep a password for one pane, so you type it only once.** Pass a `tag`
  (for example `tag:'jump'` for a jump host you re-enter). The first time, you type the password as before; it is
  typed into the prompt and then kept in the locker's memory for that `launch_console` pane until the pane
  closes. Each later `fill_once` with the same tag shows a Fill / Cancel window with the tag, the pane and the
  assistant's reason, and nothing is typed until you press Fill. Tick "Don't ask again" in that window and later
  fills of that tag in that pane, at a prompt with the same text, go in without it (the reply says
  `tagAlways:true`, and `list` names these tags in `paneTagsNoConfirm`), until the pane closes or the tag is
  forgotten or retyped. Other tags, and a prompt with other text (sudo, another host), still ask. Past the first
  ssh hop the prompt is text the remote side prints, so a fake prompt that copies that text exactly gets the
  password without asking. It is never written to disk, and every check
  `fill_once` makes before typing still runs on each fill. `retype:true` asks you to type it again,
  `action:'forget_tag'` erases it, and `list` shows the kept tag names per pane (`paneTags`). At most 8 tags per
  pane. The locker helper's protocol version is now 4 (3 for the kept tags, 4 for internal #342), so `bin/key-locker.exe` must come from this release
  (internal #281).

### Changed — Windows
- **`terminal` `send` and `run` no longer paste into a split Windows Terminal tab, or one that changed on the way.**
  Windows Terminal takes input only through the foreground, and `terminal` brings it in front and pastes without
  asking (`desktop_act` asks first). It now checks the selected tab, and refuses with `WindowsTerminalTargetUnsafe`
  (nothing typed; `context.detail` says which) when:
  - the selected tab is split into panes, is not a terminal (the Settings tab), or cannot be read;
  - the selected tab changed while the window was being brought in front. The window you were in is put back, and
    `context.foregroundRestored:false` says when that did not work;
  - another window came in front while the tab was read, after the terminal was brought in front;
  - the server cannot read Windows Terminal's tabs at all (native UI Automation disabled with
    `DESKTOP_TOUCH_DISABLE_NATIVE_UIA=1`, or an old native addon). Such a server pasted into Windows Terminal
    before; it now refuses every time.

  A terminal that is the window in front is not refused. The tab the client runs in is: when this server runs inside
  Windows Terminal, it reads the title of the client's console and refuses a selected tab with that name
  (`own_tab`), whatever status symbol either one shows. When that title cannot be read, the text is sent and
  `hints.warnings` says the check could not run (internal #371). Right before pasting, it now puts the keyboard focus on the tab's terminal pane, so an
  open find box or a focused tab item no longer takes the text (`send` answered `ok:true` with nothing run). When
  the focus does not arrive, nothing is typed (`pane_not_focused`) (internal #370). `method:'foreground_flash'`
  makes the same checks and refuses a minimized window (it does not restore one). With `focusFirst:false` nothing
  is checked. `run` names the check in its `send_failed` warning (internal #286).

  `keyboard(action:'type')` into Windows Terminal now makes the same checks, on its default road and with
  `method:'foreground_flash'`. Before, it typed into a split tab's focused pane or an open find box and answered
  `ok:true`, and the flash into the Settings tab lost the text with `ok:true`. Only a window read as Windows
  Terminal is checked: unlike `terminal`, a window whose class cannot be read is typed into as before (internal
  #372).
- **The key locker says in the diagnostic log how each watch for a password prompt ended.** After a command such as
  `ssh`, the locker watches the pane for a password prompt. A watch that ended without filling anything left no
  trace. Now every end writes one line to the diagnostic log (`kind: "key_locker_poll"`):
  - no prompt came before the watch timed out;
  - a newer command replaced the watch, the session changed under it, the emergency stop was on, `fill_once` took the
    pane, or the pane closed;
  - the fill or capture ended, with the outcome and its reason (saved, filled, cancelled, declined, refused …);
  - the watch failed, with the error's name and code, written once per watch.

  It never contains a secret, an error message or other free text (internal #283).
- **`key_locker` `fill_once` no longer types into a prompt that a background ssh made look like a password
  prompt.** It types only when the console is not echoing, and an ssh started in the background
  (`Start-Process ssh -NoNewWindow`) leaves the console that way while the shell's own `Read-Host` reads: the
  secret went to that read. It now also declines, with `fill_aborted` code `other_reader`, unless the `ssh`, `sudo`,
  `su` or `doas` on the pane's console is running in front (the shell, or a program like git, is waiting for it).
  A kept tag's fill goes through the same check. Not covered: a script that starts ssh in the background and then
  itself opens that process's handle (for example `$p.Handle`) passes the check (internal #333).
- **A line break sent to a console window in the background is an Enter.** `keyboard` `type` (which goes to a
  console window in the background by default) and `terminal` `send` in the background (all but the console paste
  that `method: "auto"` uses for a line it runs) posted each line break as the character 0x0D, which PowerShell
  shows as a literal `m`: the line was never run, and the reply was `ok: true`. In a console window `\n`, `\r`
  and `\r\n` are now each one Enter key event, as a single Enter already was, so each line runs in order. Other windows still get the character, because an Enter key in a
  dialog's text box would press its default button (internal #325).

### Fixed — Windows
- **`terminal send` into Windows Terminal runs a line that ends in a newline.** A trailing newline in the text did
  not run it there: a single line stayed on the prompt, and text with a line break inside raised Windows
  Terminal's multi-line paste warning, which held the paste. Both answered `ok:true`. The trailing newline is now
  sent as the Enter when the text is pasted (typed text keeps its line breaks). Text with a line break inside also gets a warning that, in PowerShell, its last line may not
  have run (internal #375).
- **`terminal run` with `until:{mode:'exit'}` finishes in PowerShell inside Windows Terminal.** Every run there timed
  out after 30 s with `BaselineMarkerLost`, with its last line left on the prompt: after a multi-line paste,
  PowerShell's line editor drops the first Enter. In Windows Terminal a one-line command is now sent as one line,
  and a command that throws still reports its exit code. Its echoed line is no longer part of `output`. A command
  with a line break, a `#` or the stop-parsing token `--%`, or one that does not parse, can still time out there. A classic console is
  unchanged (internal #374).
- **`desktop_act` with a lease from a replaced view says to discover again, not that the element is gone.** A
  later `desktop_discover` of the same window replaces the view its earlier leases came from. Acting with such a
  lease was refused as `entity_not_found`, whose advice says the element may have been removed or renamed. It is
  now refused as `lease_generation_mismatch` (discover again and use the new lease). A lease whose view was never
  issued, or whose session has expired, still answers `entity_not_found` (internal #361).
- **The npm launcher exits 1 after a failed download on Node 24.19, with no native assertion.** When the
  release fetch failed (a 404, for example), it printed `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`
  after the real message and exited with another code. That came from Node.js itself, and Node 24.20 no longer does
  it (internal #290).
- **After an action that closes a dialog, `post.focusedWindow` names the window left in front, not the dialog.**
  The window in front was read right after the action returned, before the dialog had let go. So pressing キャンセル
  in Notepad's 名前を付けて保存 answered `"名前を付けて保存"` 9 times in 10, and pressing OK in a message box answered its
  title every time. When a modal dialog was in front before or right after a successful action, the read now waits about
  120 ms at most for another window to come to the front, and reads again. Modal means a window that disabled its owner,
  or a standard dialog with no owner in the window list (a message box, the Run box). When the window left in front is one the post can name, such an action also reports
  `windowChanged: true`. A dialog that stays open, or one the action opened, is reported as before, after the wait. A
  modeless dialog such as Notepad's 検索 does not wait while Notepad stays enabled, nor does any other window. When `focusedWindow` is `null`,
  `focusedWindowUnread` says why: `foreground_not_listed` (no window in front, or one the window list leaves out, such
  as the desktop, the taskbar or an invisible window) or `foreground_unreadable` (internal #284).
- **`desktop_state` `hasModal` now goes by what a modal does, not by window titles.** It used to look for words such
  as Error, Confirm or 確認 in the titles of the windows on screen. So Notepad showing `error.log` was taken for a
  dialog. Dialogs titled like their app were missed: Notepad's save prompt (「メモ帳」) and VS Code's Open File and
  save prompt. `hasModal` is now true when a window on screen is disabled, which is what a modal dialog does to the
  window it blocks. A message box with no owner still counts by its title. A file's properties sheet blocks no window
  on screen and does not count. Not seen: a modal that an app draws inside its own window, or one that disables no
  window on screen (its owner is hidden, or its framework blocks input without disabling the window). An app that disables its own window while it is busy reads as a modal (internal #269).
- **`screenshot` `mode: 'background'` says when its title matched more than one window.** It captured the first
  window whose title contained the text, with no word that others matched too. The reply now says how many
  windows match, names the others by title and handle, and says to pass `hwnd` to capture another (internal #248).
- **`terminal` `run` no longer tells you to run a command again when it could not find its output.** The run
  finds its output by locating the text that was on screen before the send. When that text was redrawn
  afterwards (a terminal opened seconds before and still settling, or a prompt that rewrites itself on Enter),
  the command could still run, but the reply was `BaselineMarkerLost` with advice to rerun it, so the command
  ran twice. The reply now says the command may have run, and to read the same terminal before sending it
  again. The run itself is unchanged: it still waits out its time and answers `BaselineMarkerLost` with empty
  output in that case (internal #241, still open for that).
- **`desktop_discover` says when UI Automation was busy, instead of calling a window empty.** While another act
  held UI Automation (a button that opened a modal message box), a discover of a different window waited out the
  8 s native read and fell back to a second reader, which can see fewer controls, or none, in some windows. The
  reply said `uia_no_elements`, as for a window with no controls. Such a read now carries `uia_read_while_busy`
  instead, and is not remembered for later calls (internal #240).
- **A type into Word's body is not passed on an empty read.** After typing, `desktop_act` reads the page text
  back and refuses with `value_not_applied` only when it did not change. Right after a type, that read could
  catch the page Word had just scrolled away from, whose visible text is empty, and an empty read counted as
  "the text changed", so the check passed without having seen the page. An empty page body is now left out of
  the read, and a read that saw no text where the page had text is read again; if no read sees the page, the
  type passes unconfirmed, as an unreadable page always has (internal #237).
- **`desktop_act` presses the control it discovered, not another one with the same text.** The UI Automation
  click looked its element up by name alone, as a substring, so where the controls have no AutomationId (common
  in WPF) another control with the same text earlier in the window could be the one pressed: a click on a
  "Save" button pressed the "Save" menu item above it, and answered `ok: true`. The lookup now also matches the
  control type discover read (internal #233).
- **`screenshot` `detail: "text"` lists the controls of a window a PowerShell or cmd script shows.** A window
  counted as a terminal when its owning process was a shell, so a WinForms form shown from a script, or
  `Out-GridView`, came back with no actionables and an empty terminal text. Whether a window is a terminal is
  now decided by the window's class: a classic console or Windows Terminal (internal #229).
- **One window is one `desktop_discover` view, however its handle is spelled.** `target.hwnd: "500"` and
  `"0x1F4"` name the same window but kept two separate views, so discovering it again under one spelling
  left the leases from the other usable. They now share one view, and a new discover makes the older
  leases stale under either spelling (internal #215).
- **`scroll` `capture` no longer stops after one frame on pages that repeat.** On a page of equal-height
  sections whose height divides the Page Down distance, one Page Down changed only the section numbers. The
  page-end test compared two thin bands of the frame, saw no change, and answered `ok: true` with the first
  screen only. Notepad, whose lines differ only by their text, lost the last screen the same way. When the window
  reports its scroll position through UI Automation (Chrome and Notepad do), a position that moved means the page
  has not ended, and once it has moved, the page ends only when it reaches the end of its range, whatever the
  pixels show. Windows that report none end as before (internal #326).
- **`scroll` `capture` and `read` no longer send keys to another window.** When Windows refused to bring the
  target window to the front, they went on anyway. Ctrl+Home and Page Down then went into the window that was in
  front, and `capture` answered `ok: true` with a single frame of that other window. `capture` now tries once more
  with the forced request and refuses with `ForegroundRestricted` if the window still is not in front, before
  sending anything. It checks again before every key and every frame. If the window loses the front before the first
  frame, `capture` refuses the same way (at most Ctrl+Home went to the target, nothing to another window); after
  that, it stops with the frames taken so far (`stoppedReason: "foreground_lost"`) rather than pull it back. `read` needs
  the front only where it falls back to sending keys. For a window that takes page keys only in front, such as
  Chrome, it asks with the forced request at the start, and when the window is not in front before a page key it
  stops with `stoppedReason: "foreground_refused"` and keeps the pages it read. Neither brings forward a window on another virtual desktop (internal #326).
- **Ctrl+C stops a command in a `key_locker` `launch_console` pane again.** In a classic console pane, Ctrl+C was
  ignored, so a running command could not be interrupted. The pane inherited "ignore Ctrl+C" from the way it was
  started. Its shell now turns normal Ctrl+C handling back on as it opens, whatever it inherited, and prints one line
  in the pane if it cannot. Panes in Windows Terminal were not affected (internal #344).
- **`excel` `run_vba` returns when the macro fails, instead of waiting for ever.** A runtime error in a hidden
  run opened a VBA error dialog nobody could see, and the call never returned. The tool's server then timed out and
  left Excel and the workbook behind. A runtime error now fails the call with `VbaMacroExecutionFailed` and the
  VBA error number and text. A hidden run that has not returned after `timeoutSeconds` (new, default 30) has its
  own Excel ended and fails the call the same way. This covers a compile error, a MsgBox or InputBox, `End`, and
  an endless loop. A visible run is timed only when you pass `timeoutSeconds`, since you may be answering its
  MsgBox or working in that Excel. A `Sub` that takes required arguments is now refused before Excel starts, since
  run_vba calls it with none. The name `DesktopTouchRunGuard` is now taken by the tool (internal #350).
- **`excel` `run_vba` runs the macro.** The module the code went into was named after the macro, and Excel then
  refused every run with "cannot run the macro" (0x800a03ec), whatever the code. The module now has its own
  name (#895).
- **`excel` `run_vba` no longer leaves a workbook with your macro behind.** Each run saved a `.xlsm` with the
  macro's code into `%LOCALAPPDATA%\desktop-touch-mcp\trusted-vba` and never removed it. The workbook is now
  removed once the macro has run, and any left from earlier runs is removed at the start of the next one
  (internal #336).
- **`excel` `run_vba` no longer leaves Excel running after a failed run.** Each failed run left one Excel with no
  window, holding that run's workbook open until you ended it or signed out. A hidden run now closes its workbook
  whether the macro ran or failed, and its Excel is quit when nothing else is open in it. A visible run
  (`visible:true`) leaves its Excel window for you to close, as before, and keeps the workbook on screen when the
  macro fails. A hidden Excel still stays running when the macro left another workbook open (internal #345).
- **A control character sent to a console window in the background acts as its Ctrl key.** `terminal` `send` and
  `keyboard` `type` in the background typed U+0003 as the letter `c` (and dropped the Ctrl of the others), so a
  "Ctrl+C" never stopped anything and left a stray `c` on the next line. U+0001 to U+001A (other than Tab,
  Backspace, and the line breaks, which stay Enter) are now sent as Ctrl + their letter; U+0003 interrupts a
  running command or `cmd` as the real Ctrl+C does, cancels a PowerShell line at its prompt, and is passed to the
  remote side inside `ssh`. Like the real key, it also stops other programs running in that console. It must be a
  send of its own (the command first, then `"\u0003"` alone): PowerShell drops input that arrives with it, so a
  U+0003 with other text in the same call is refused (`InvalidArgs`), and `pressEnter` adds no Enter after it.
  It needs `bin/console-input.exe`; without it a Ctrl+C is not sent. A `launch_console` window ignores Ctrl+C
  for now (internal #340).
- **A password the key locker captured is written to disk only when you press Save.** When autofill captures a new
  password, it was stored (encrypted) at once and erased if you chose Not now or Never; if the server went away
  while the "Save this secret for next time?" window was open, it stayed on disk under an id nothing pointed to.
  It is now held in the locker's memory until you press Save. If the locker cannot write it then, it is erased
  and asked for again next time (internal #342).
- **`terminal` `read` and the key locker read a `launch_console` window by its handle, whatever its title.** Two
  classic locker windows ssh'd to the same host both get the title `user@host: ~`; reading either by `paneId`
  answered `TerminalWindowNotFound`, and `fill_once` declined `prompt_unreadable`, until one of the titles was
  changed. The same could happen for a moment while ssh changed the title at login. A classic pane is now read
  from its own window; a Windows Terminal pane still goes by its tab title (internal #331, #337).
- **The key locker's windows close themselves after about 3 minutes, and say so.** A password or confirm window
  left open stayed on screen after the server had stopped waiting: `fill_once` answered that the request timed out,
  with `cleanupFailed` and "the locker refused the write" although nothing was typed, and a password typed later
  went nowhere. The window now closes within about 3 minutes of the request as a cancel (counted from when the
  server asked, so a window that waited behind another one still closes in time), says so when it opens, and
  `fill_once` answers `reason:"dialog_timeout"`; `save` answers `captured:false` with `timedOut:true`
  (internal #338).
- **`key_locker` no longer reports a password as typed while the console is selecting text.** In a console window in
  selection mode (Mark, or text selected with the mouse), the console holds input until the selection ends:
  `fill_once` answered `filled:true` / `verified`, but the password sat unread, and the prompt kept waiting. The
  locker now declines any write while a selection is in progress, with `fill_aborted` code `console_selecting` and
  a hint to press Esc in that window. `fill_once` also runs the locker's checks before it opens the password
  window, so you are not asked to type a password that would then be refused (internal #335).
- **Text sent to a console window in the background keeps runs of the same character.** `terminal` `send` with
  `method:"background"` (and `keyboard` `type` to a console in the background, which goes the same way) into
  PowerShell 7 lost repeated characters: `ssh -p 2222` ran as `ssh -p 2`, `--git` as `-git`, and the reply still
  said `ok:true`. The console merged each run of posted characters into one and lost its count. Text for a console
  window is now written into its input as key presses by a small helper, `bin/console-input.exe`, which the console
  does not merge, in one run per send (the Enter too), and the reply says `channel:"console_input"`; other windows
  still get posted characters. If the helper cannot start (it needs the .NET 10 runtime), the old way is used.
  A run that may have written part of the text is reported as incomplete, never sent again (internal #334).
- **`key_locker` `launch_console` opens a Windows Terminal tab where Node said `wt.exe` was missing.** Its default
  (a tab in Windows Terminal) answered `KeyLockerWtUnavailable: Windows Terminal (wt.exe) was not found` on a
  machine that has it (found with Node v24.20.0): `wt.exe` is an app-execution alias, and that Node reports such a
  file as missing when asked whether it exists. The check now reads the alias itself. `host:'classic'` was not affected.

### Added — macOS (preview)
- **A window can be targeted by its id, so a window the app retitles is not lost.** `desktop_discover` takes
  `target.windowId` and `screenshot` takes `windowId`, in place of a title; `desktop_state` lists each window's
  `windowId` in `windows[]`. The id stays the same when the app retitles the window — TextEdit naming a new document
  after its first line, a Finder window moved to another folder — where a discover by the old title answered
  `no_window_matches_title`. A discover by id answers the window's current title in `target.title`, and the read after
  an act stays on that window. A sheet has an id of its own (TextEdit's save sheet), which reads only the sheet. A closed
  window answers `no_window_with_id`. An off-screen window that Accessibility does not show answers `window_not_shown`:
  it was closed (an app can keep a closed sheet's window listed) or it is on another Space, so after an act the diff does
  not claim its entities disappeared. A title and an id together are refused (internal #265).
- **`desktop_act` can open Finder's sidebar entries.** They came back as texts that could only be read, so a caller
  could not move the window to another folder. Each is now a `listitem` named by its text, and `invoke` moves the window
  there. `auto` and `click` do not open one. Just before opening, the act checks that the entry is still the one it was
  named for; another is refused and nothing is opened. An entry whose name another entry in the window shows is not
  offered. Finder answers an error even when it opened, so the act answers `ok` with `open.confirmed: false` and
  `next: refresh_view`; discover again by the window's id, without a target, or by the new window title. List rows are not offered yet
  (internal #259; rows: #365).
- **`desktop_discover` can list the app's menu bar (`menuBar: true`).** Each item is a `menuitem` named by its path,
  such as `表示 > 科学計算`, and `desktop_act` `click` presses it without bringing the app forward. Some buttons
  that open a menu answer `ok` and open nothing (Calculator's mode button); the same choice is usually in the
  menu bar. The Apple menu is left out. Reading a large app's menu bar adds up to about 2 s, so it is read only
  when asked (internal #258).

### Fixed — macOS (preview)
- **`desktop_act` with a lease from a replaced view answers `lease_generation_mismatch`, not `entity_not_found`.** A
  later `desktop_discover` of the same window replaces the view its earlier leases came from; acting with one of
  them now says so. Discover again and use the new lease. The tool and server descriptions name it (internal #361).
- **`desktop_act` no longer presses the next row's button when the leased row went away.** Rows of a list often
  have alike buttons (each row's Delete). When a row above the leased one was removed and the next row moved into its
  place, the act took that row's button for the leased one and pressed it: in Safari, R1's Delete deleted R2. For an
  element that has an alike one in the window, the act now also checks the elements next to it, as discovered. When
  they changed, the act is refused with `entity_not_found` and nothing is pressed; discover again. A change farther
  away (more than three elements on either side) does not refuse it, but a text right next to it that keeps changing (a
  clock) does. Not covered: a button alone in its own container, or a row's name held inside another element, such as a
  heading; and an element whose neighbours the discover did not read in full (internal #271; those cases: #367).
- **`desktop_discover` says whether a checkbox is ticked and which option a pop-up shows.** A checkbox, radio button or
  pop-up came back as a `button` with no state, so a caller could not tell whether a box was ticked or which option
  was chosen. Their state now comes back as `value`: `1` on, `0` off and `2` mixed for a checkbox or radio button
  (for a tab, `1` is the selected tab), `1` expanded and `0` collapsed for a disclosure triangle, and the text a
  pop-up shows (the chosen option; a pull-down menu shows its title). Choosing an option is not added (internal #262).
- **`desktop_act` `type` reaches a web page's text field that does not have the focus.** Safari accepted the write
  to an unfocused `<input>` but kept it empty, and the act answered `value_not_applied`. Clicking the field first
  helped. When a write leaves a web page's field unchanged and the field has no focus, the act now presses it once,
  which focuses it without bringing Safari forward, and writes again. Native fields are not pressed. Adding text with `append: true` to such a field still
  answers `value_not_applied`: Safari ignores that kind of insertion even with the focus (internal #261).
- **A window's close, minimize, zoom and full-screen buttons are named in the app's language.** They came back in
  English (`Close window`) beside controls named in Japanese, so a `query` such as "閉じる" did not find them. They now
  carry the name macOS gives them in that app first, with the English after it: `閉じるボタン (Close window)`. An app
  running in English keeps `Close window` (internal #264).
- **`desktop_act` no longer reports a Finder rename that did not happen.** A file name in a Finder window was offered
  as a text field you could `type` into. The write changed only what the window showed: the file kept its name (until
  the window was reopened), and the reply was `ok: true`. A name that stands for a file is now a `label` you can read,
  and `type` on it answers `action_not_offered` with nothing written. Finder's own rename box, opened with Return,
  is still a text field, but the file is renamed only when Return is pressed there, which these tools cannot do yet
  (internal #256).

## [2.4.0] - 2026-10-30 — Line breaks are typed as Enter, and typing, browser clicks and docking say when they did not do what was asked

A minor version because some calls that answered `ok: true` now refuse: a `keyboard` `type` of a space or line break by
keystroke with the focus on a button (`FocusedControlTakesNoText`), a `browser_click` on a tab its window is not showing
(`BrowserPointCovered`), and a `window_dock` of a window that stays maximized. Replies also gain fields
(`sizeDiffers`, `hints.focusTakesNoText`, `context.activatedTab`), and `browser_click` takes `forceFocus`.

### Changed — Windows
- **`desktop_act` click on a text field puts the focus in it when the window was named by handle.** A web page's
  text area or input has no Invoke in UI Automation, and a click aimed by handle, which does not finish as a
  coordinate click, answered `aim_route_failed` on every build. A text field (`Edit`) with no Invoke
  now has the keyboard focus moved into it, which is what the click was for. When the focus is not moved (a browser
  window behind another one is left where it is), the click is refused as before. A click aimed by title still
  finishes as a coordinate click (internal #324).
- **`desktop_act` no longer refuses a field inside a page's modal panel because of that panel.** A web page's side
  panel marked `role="dialog" aria-modal="true"` reads through UI Automation as a modal window, and an act on its
  own text area was refused with `modal_blocking` naming the panel. A modal window is no longer counted against an
  element below it in the tree `desktop_discover` read; a field outside it is still refused. Behind a real
  `<dialog>` opened with `showModal()` the page's fields leave the tree, so none is let through (internal #321).
- **`focus_window` with `chromeTabUrlContains` finds the window by the title it had before the switch.** A browser
  window's title is the title of the tab it shows, so the window's title copied before the call stopped matching once the tab
  was activated: the tab was switched and the reply was `WindowNotFound`. Windows the title names now are tried
  first, as before; then a window the title named before the switch, if it now shows the activated tab. When no window is found, the
  reply's `context.activatedTab` names the tab that was activated (internal #320).
- **`window_dock` says when the window did not take the size, and places it in the corner at the size it kept.** A window with a minimum
  size of its own (Edge will not go below 516 px wide) was left at its own width with its edge past the screen, and
  the reply was `ok: true` with nothing flagged. It is now placed in the corner at the size it kept (a window larger than the work area keeps its top-left
  corner inside it, so its title bar stays reachable), and the reply
  carries `sizeDiffers` (`"width"`, `"height"`) and says so in `hint`. A window that stays maximized is not docked:
  `ok: false` (internal #317).
- **A line break typed by keystroke is a plain Enter.** `keyboard` `type` and `terminal` `send` by keystroke sent
  `\n` as Ctrl+Enter (the key Windows names for LF): a browser text area got no line break, and in chat and mail
  apps Ctrl+Enter sends. `\r\n` was Enter then Ctrl+Enter, two line breaks in Notepad. Now `\n`, `\r` and `\r\n`
  are each one Enter, and the focus leash never splits `\r\n` across two chunks. A paste is unchanged
  (internal #323).
- **`keyboard` `type` no longer presses a button the focus is on, and says when the focus takes no text.**
  With the keyboard focus on a control that takes no text — a button, check box, radio button, link, menu item or
  tab — a space sent by keystroke pressed it, and a paste of 180 characters answered `typed: 180` with nothing
  inserted. Text sent by keystroke with a space or a line break is now refused with `FocusedControlTakesNoText` and
  `context.focusedType` before anything is sent, `replaceAll`'s Ctrl+A included. Other text, and any paste, is sent
  as before, because some windows take the keys themselves with the focus on a button (Calculator takes `12+3=`
  after a digit was clicked); the reply then carries `hints.focusTakesNoText` and a warning that nothing was inserted
  unless the window handles the keys. Text boxes, documents, combo boxes (Chromium's web text inputs), list items,
  a web link (Chromium gives it a value), and a focused control UI Automation cannot read, are typed into as before (internal #322).
- **`browser_click` on a tab behind another tab no longer clicks the tab in front.** When the browser window was
  already in front, the click landed on whichever tab its window showed, pressing that page's own button, and
  answered `ok: true`. It now refuses with `BrowserPointCovered` and `context.coveredBy: "tab"` when another tab of
  the same window is showing, and nothing is clicked. (When two browser windows sit at the same place, the tab is
  brought forward to tell which window holds it, as before, so it then shows and is clicked.) The refusal names the tab (`context.target`) and
  the tab showing (`context.showing`) and says how to select it. When the window is brought forward, the tab still
  comes forward with it, as before. With the display off every page reads hidden; then it cannot tell which tab is
  showing and clicks as before (internal #318).
- **A `browser_*` call without `tabId` skips the browser's sign-in and consent dialogs.** It used the first target
  of type page, which can be one of them: Edge listed its sync dialog (`edge://sync-confirmation-dialog`) ahead of
  the page, and `browser_click` looked for the selector there. Such a dialog is now skipped while a page exists, and
  the guard and the `scroll` wheel route, which took the first target of any type (an extension's background page,
  a service worker), use the same tab as the call. A New Tab or settings tab in front is still the one used
  (internal #308).
- **Bringing a maximized window forward keeps it maximized.** `focus_window`, `browser_click`, `keyboard`,
  `mouse_click`, `terminal` and the scroll tools turned a maximized window to its normal size when they brought
  it forward. Only a minimized window is restored now, and one minimized from maximized comes back maximized.
  `window_dock` still turns a maximized window to its normal size before resizing it (internal #307).
- **`browser_click` takes `forceFocus`, and says so when another app's window keeps the browser behind it.**
  When Windows keeps another app's window in front of the tab's browser window (an Edge window behind Chrome),
  the click is still refused with `BrowserPointCovered` and nothing is clicked; the refusal now says that
  `forceFocus: true` brings the browser window forward by force (AttachThreadInput), as `keyboard`,
  `mouse_click` and `terminal` already allow. It is off by default (and follows `DESKTOP_TOUCH_FORCE_FOCUS`).
  With it on, the point is still checked before clicking (internal #305).
- **A keyboard or UI Automation write refused because two windows share a title now says when one of them is
  minimised.** A window with the same title that is only minimised (the same page minimised in another browser)
  still counts, and the write is still refused with `ambiguous_target` rather than sent to a window you may not
  have meant. The refusal now names the minimised window's handle and the handle of the one on screen, and for
  `keyboard` it adds that `windowTitle: "@active"` reaches the window in front (internal #309).

## [2.3.4] - 2026-10-28 — The server exits when its client is gone, and window handles name only the window they mean

Thanks to @boluogiegie for reporting #859, with the measurements and a bounded reproduction script.

### Security
- **Dependencies with open advisories were updated.** rustls 0.23.45 → 0.23.46 (GHSA-c8m5-c952-6cm4,
  GHSA-h2v8-394m-p7vv, GHSA-w44r-93j7-qv28, GHSA-vp88-798v-h67f; it comes in through the ONNX Runtime
  bindings) and qs 6.15.2 → 6.17.0 (GHSA-6pq8-jhm2-2vcw; it comes in through the MCP SDK's HTTP transport).

### Fixed — Windows
- **The server exits when its client stops reading its error output, instead of looping (#859).**
  When the pipe the client reads the server's stderr from was closed while the server kept running
  (for example, the client or the launcher above the server was killed), every report of the failed
  write failed again, and the server stayed alive writing about 2,500 error records a second to its
  diagnostic log. A 1.16.0 server, whose log had no size cap, filled a system drive overnight. 2.x
  rotates the log, but the process still never ended. The server now stops writing to a broken stderr
  and shuts down, reports an uncaught error only once, and exits within 20 seconds of starting to shut
  down even if its cleanup never finishes.
- **A window handle past 64 bits no longer reaches another window.** The native helpers read a handle
  from JavaScript as its low 64 bits, so `18446744073709556276` (2^64 + 0x1234) acted on window
  `0x1234`; on Windows, `scroll` with 2^64 plus a real window's handle scrolled that window. The tools
  that take `hwnd` (`screenshot`, `get_ui_elements`, `scroll`, `keyboard`, the input pipeline and
  `desktop_discover`) now refuse a value that names no window — zero, negative, past 64 bits, or a
  pseudo-handle such as `HWND_BROADCAST` — as `WindowNotFound`, or `InvalidArgs` from
  `desktop_discover` (internal #303). The native helpers read
  such a value as no window, and posting a message, pasting into a console, the IME and focusing now
  fail for it instead of acting on the server's own thread.
- **A window handle between 2^32 and 2^64 no longer reaches another window.** Windows reads only the
  low 32 bits of a handle, so `4294971956` (2^32 + 0x1234) acted on window `0x1234`. Such a value is
  now refused the same way as one past 64 bits; a handle whose high 32 bits are all ones and bit 31 is
  set (a 32-bit handle sign-extended) is still read (internal #314).
- **A packaged app's frame window is named as frozen when its app is.** A hidden packaged app (Settings,
  for one) has two windows: the frame, owned by ApplicationFrameHost, which Windows never suspends, and
  the app's own content window. Only the content was tested, so `windows[]` never marked the frame
  `isFrozen`, and `desktop_discover` by the frame's handle could read the suspended app's last frame
  as its contents. The frame is now tested through its content: its child window while shown, and the
  app's own window found by the frame's AppUserModelID while hidden (internal #250). A minimised window
  is now asked too, as a packaged app's frame is minimised without being hidden. A frame with no
  AppUserModelID, or whose app has no window, is still not marked.
- **`keyboard` with `windowTitle: "@active"` types into the foreground window when another window
  has the same title.** `@active` was turned into the foreground window's title and the windows were
  counted by that title again, so a second window showing the same page (minimised, for one) made the
  call stop with `ambiguous_target`. `@active` now holds the foreground window by its handle, as `hwnd`
  does (internal #309). A plain `windowTitle` still counts every window it matches.
- **`desktop_discover` names a frozen window as frozen when UI Automation cannot read it.** A hidden
  packaged app that Windows has suspended (Settings, for one) answered `entityZeroReason:
  "window_frozen"` when targeted by its handle, but `all_providers_failed` by its title. That told the
  caller to change providers, when the window's app was not running. When UI Automation fails on the
  target, discover now asks whether it is a hidden, frozen window, and answers `window_frozen` if so
  (internal #288). This covers the pinned handle, or the windows the title names when all of them are
  hidden. Nothing is captured; a title that also names a window on screen keeps the old answer.

## [2.3.3] - 2026-10-26 — The launcher cleans up old releases

Thanks to @yan-vision for reporting #848, with the measurements and the safety constraints the fix follows.

### Fixed — npm launcher
- **Old runtime releases no longer pile up in the cache (#848).** Each version left its ~184 MB runtime under
  `<cache root>/releases/` for good. Once the server has started, the launcher now removes old releases,
  keeping the one it runs and one other (normally the newest) by default. Set `DESKTOP_TOUCH_MCP_KEEP_RELEASES` to
  keep more, or `0` to keep all. Only releases the launcher installed and verified are removed; a release
  another client is running is kept, and so is one installed in the last ten minutes.
- **A download cut short no longer leaves its folder behind.** A launcher stopped mid-download (a client
  giving up on a slow start) left its `download-*` folder, up to the size of a release, under the cache
  root. Such a folder is now removed once the launcher that made it is gone.

## [2.3.2] - 2026-10-24 — browser_click lands where it aims; writes go to the field you named

### Fixed — Windows
- **`browser_click` no longer clicks a point another window covers.** It clicks with the OS cursor, so a
  window on top of the element took the click while the call answered `ok: true` (Edge's first-run
  welcome panel did this). After bringing the browser forward and before moving the cursor, it now asks
  Windows which window is at the point. If it is another window, or a panel, popup or dialog of the
  browser itself, nothing is clicked and the call fails with `BrowserPointCovered`, naming the window (a
  window this server may not act through is not named). When Windows' hit test cannot answer, it clicks
  as before.
- **`browser_click` no longer clicks about 8 px below the element.** The window's invisible bottom
  border was counted as part of the toolbar, so every click landed 8–12 px low, and a thin element (a
  strip a dozen pixels high) was missed under `ok: true`. With DevTools or a side panel docked beside
  the page, the click is still off, by half the panel's width and by the old 8 px.
- **`browser_click` now clicks the right point at any page zoom.** At a zoom other than 100 % the point
  was off by up to a few hundred pixels (at 125 %, about 150 px right and 200 px down), so the click
  missed or was refused.
- **`browser_click` now clicks in the tab's own window when other windows show the same title.** It
  brought forward the first browser window whose title held the tab's title, so with two windows
  showing tabs of the same title, or a window of another Chromium browser with that title, the click
  could land in the other window's page under `ok: true`. It now asks the browser which window the tab
  is in, and brings that window forward, also when two maximized windows sit at the same place. When
  Windows does not let it come forward (an Edge window behind a Chrome window), the click is refused
  with `BrowserPointCovered`, as for any covered point.
- **A refused click on a list, tree or grid item no longer advises `click_element`.** When such a click
  was refused because a window covered the point, the pointer could not be placed or reached, or a
  window this server may not act through was on top (`aim_occluded`, `cursor_placement_blocked`,
  `coordinate_outside_reachable_bounds`, `aim_blocked_by_excluded_window`), the advice still said
  `click_element(name=…)` would reach it. On these items its
  UI Automation Invoke opens, runs or starts editing the item (Explorer opens the file, a grid cell
  starts editing), and some items have none. The advice now says not to use it, and to click the item
  with `desktop_act` again once the cause is cleared (or `action:'invoke'` to open it). The tool
  description, the server instructions and the guides say the same where they offer `click_element`.
- **`desktop_discover` no longer reads the window in front when `target.hwnd` is not a window handle.**
  An empty, zero, negative, non-numeric or out-of-range `target.hwnd`, sent without `windowTitle` or
  `tabId`, was read as no target, so the discover read the foreground window and an act on its lease
  wrote there with `ok:true`. It is now refused with `InvalidArgs` and nothing is read. With a
  `windowTitle` or `tabId` beside it, the call now reads that window; before, it read the window in
  front. The hint `keyboard` gives to use `desktop_discover` + `desktop_act` instead no longer names such an
  `hwnd`.
- **`desktop_act` `type` / `setValue` no longer types the text a second time when a field's value write
  fails after it has written.** Some fields write the value through UI Automation and then report the
  write as failed. The act then typed the text again with the keyboard, and the field held it twice
  (`abcabc`) under `ok:true`. After a failed write, the field's value is now read again. If it holds the
  value asked for, the act answers `ok:true`. If it changed to another value, the act is refused with
  `value_not_applied` and nothing else is typed. If it did not change or cannot be read, the act goes on
  to the keyboard as before. This is the native UI Automation client only; the PowerShell client does
  not read the value again. `set_element_value` gets the same read: a failed write that left the value
  asked for now answers success.
- **`desktop_act` `type` / `setValue` no longer writes into another field whose name contains the
  field's name.** Before, when the field had no AutomationId, the write went to the first element whose
  name *contained* the field's name, and answered `ok:true`: a write meant for "Name" could land in an
  earlier "Display Name", and of two fields both named "Name" the first always took it. The write now
  finds the field by its own window handle when it has one (WinForms and Win32 controls), and otherwise,
  for a field the native engine read, by its exact name and control type, using the field's position
  when several match. When the position no longer tells them apart, the act is refused with
  `entity_not_found` and nothing is written. Run `desktop_discover` again before the next act.
  `set_element_value` is unchanged.
- **`desktop_act` `type` / `setValue` no longer types into another control when a WPF field rejects the
  value write.** For a field with no window of its own whose value write failed, the background typing
  that follows could not tell where the characters would go, and answered `ok:true` with
  `landing.confirmed: false`. When the field could not take the focus, nothing was typed, or the
  characters went into the control that held the focus. The act now checks, right after the failed write,
  whether the focus is on the field or inside it. If the focus is elsewhere, it is refused with
  `keyboard_target_unsafe` (`other_control`) and nothing is typed. The check runs only for a field found
  by its exact name and control type. When the window is not in front, or the focus cannot be read, it
  types as before.

### Changed — Windows
- **`desktop_act` `type` / `setValue` now writes a WinForms editable combo box in a way the application
  sees.** In 2.3.1 such a write was refused, because UI Automation changed the box's text without the
  application noticing. The text is now typed into the box's own text field without taking the
  foreground, and the application takes it when the focus leaves the box, as it would from a person
  typing. The box's text is then read back. If it differs from what was asked, for example because an
  AutoComplete completed "ap" to "apple", the act fails with `value_not_applied` and says what the box now
  holds. When the text cannot be read back in time, the act answers `ok:true` with
  `landing.confirmed: false`. A line break, tab or other control character is refused before anything is
  typed. As with other fields, the keyboard focus stays in the box.

## [2.3.1] - 2026-10-13 — a click on a list item selects it, ssh key passphrases in fill_once, and guarded clicks under overlays

### Changed — Windows
- **A `desktop_act` click on a list, tree or grid item now selects it.** To open or run the item, use
  `action:"invoke"`. Before, the click went through UI Automation's Invoke, which acts as a double-click
  on list items: Explorer opened the file, and list boxes reported a double-click. A WinForms list view's
  Invoke did nothing, yet answered `ok:true`; a WinForms DataGridView cell's Invoke started editing it. A
  list item is now selected through UI Automation, and a Win32 or WinForms list box is told of the new
  selection the way a real click tells it. A tree item, and an item UI Automation cannot select (a
  DataGridView cell), are clicked with a single mouse click instead, checked against their window as any
  coordinate click is. Chromium-based content (UI Automation FrameworkId "Chrome") keeps Invoke, and
  buttons, other controls and `click_element` are unchanged.

### Fixed — Windows
- `key_locker` `fill_once` now accepts ssh's key passphrase prompt (`Enter passphrase for key '…':`).
  It was declined with `not_at_prompt`. Autofill of saved credentials is unchanged.
- When the server exits while a key locker dialog is open, the dialog now closes and the locker exits with
  it, and nothing typed into it is saved or typed anywhere. Before, the dialog stayed on screen after the
  server was gone, and a server that shut down normally could leave a second, windowless locker running.
- A `desktop_act` click whose UI Automation press failed after it was sent is now refused with
  `aim_route_failed`, saying the press may already have happened: look at the window before pressing
  again. Before, it fell back to a mouse press at the same point, and when the press had closed its
  own window, it answered that nothing was clicked.
- `desktop_act` `type` / `setValue` into a WinForms editable combo box is now refused with `executor_failed`,
  and nothing is written. UI Automation changed its text on screen without the application seeing the
  change, so the act answered `ok:true` while the application kept the old value. The reply says how to
  write it so the application sees it: click the box, type with `keyboard`, then move the focus away.
  A WinForms drop-down list, a WPF combo box and other text fields are unchanged.
- A `mouse_click` that names its window (`windowTitle` or `hwnd`) is no longer refused with
  `AutoGuardBlocked` everywhere under a click-through full-screen overlay, such as the one Dell's display
  manager draws. The guard now asks Windows which window a click at that point would reach, the same
  question `desktop_act` already asks. Before, it judged by window rectangles alone, so the overlay
  covered every point (a known issue since 2.0.0). `mouse_drag`'s checks against dragging across windows or
  out of a tab strip ask the same question, so they still refuse those drags under such an overlay.

## [2.3.0] - 2026-10-12 — macOS preview, one-time password fill for the key locker, and quieter background reading

### Added — macOS (preview)
- **desktop-touch now runs on Apple Silicon Macs (macOS 14 or later), as a limited preview — four tools only:**
  `desktop_state`, `desktop_discover`, `desktop_act` (press, replace or append text) and `screenshot`
  (one window). It works through macOS Accessibility and does not bring windows forward. Install with
  the same `npx` command; the launcher picks the macOS build. The other tools are Windows-only and are
  not listed on macOS. See "macOS (preview)" in the README for the permissions to grant.
- An act is refused (`entity_not_found`) when the window or the element it named changed since
  `desktop_discover`, and (`modal_blocking`) when a sheet or an app-modal window is open over it —
  nothing is pressed or typed.

### Added — Windows
- **`key_locker({action:'fill_once', paneId, reason})` — type a password once into a prompt that
  autofill does not handle.** For example, an `ssh` you run inside another `ssh` session (a jump
  host), where autofill stays out because it cannot see the inner login. You type the password
  into the locker's own dialog, which shows the assistant's reason. It is typed once into that
  `launch_console` pane's current password prompt and then forgotten; nothing is saved. It types
  only into a real password prompt (an `ssh` or `sudo` running in that pane, with the console not
  showing what is typed), and only if the pane still shows the same prompt when you close the dialog. Past the first `ssh` hop, the prompt comes from
  the remote machine, so check that the dialog's reason matches what you expect there.
  The dialog, and the check that the console is not echoing, are new in this release; if a real
  password prompt is refused with `echo_on`, nothing was typed — tell us.
- The locker's secret-entry dialog now says what the entry is for (for example
  `ssh://user@host:22`), instead of an internal id.

### Changed — Windows
- **The server no longer reads the window in front on its own.** Since 1.0 it captured and OCRed
  whichever window was in front, every few seconds while the screen changed, with no tool call —
  your own windows included. It now reads a window only when a tool asks for it, and
  `desktop_discover` no longer lists `visual_gpu` entities read from a window while it was in front
  earlier. When the window was out of sight at `desktop_discover`, the `desktop_act` that follows
  can wait up to half a second before acting (about 0.15 s measured), so that its change is not
  missed. `DESKTOP_TOUCH_ENABLE_DIRTY_RECTS=1` turns the background reading back on, from the first
  change on screen.

### Fixed — Windows
- **Your client now sees what each tool's arguments mean.** 91 arguments of the tools that take an
  `action` (`keyboard`, `scroll`, `terminal`, `browser_eval` and others) reached the client with no
  description, and 80 arguments across the tools without their default; those now reach it. Where
  an argument means different things for different actions, its description says which text is for
  which action. Four defaults still do not show: `keyboard.method` and `scroll.direction` (they
  differ by action) and `terminal.until` and `wait_until.target`.

## [2.2.0] - 2026-10-04 — Says what it could not see, instead of reporting it as seen

2.2 stops answering as if it had seen something it did not: a suspended app's last frame, a covered
window, a hidden window that shares a title. It also fixes two pieces of advice and a capture mode
that were wrong. Found by letting an agent use 2.1 for real work and reading where it went wrong.

### Fixed — things that could cost you work
- **A keyboard hint no longer leads to replacing a document.** After `keyboard({action:'type'})` into
  a text field, the hint recommended `desktop_act` type instead. An agent appending at the caret
  followed it, and the whole document was replaced. The hint now says that `desktop_act` replaces
  the field's whole value, and that `keyboard` remains the way to insert or append at the caret.
- **`window_dock` and `focus_window` act on the window you can see.** A minimised Store app (such as
  Calculator) has a hidden, suspended window with the same title, listed above the real one.
  `window_dock` moved that hidden window, made it topmost, and answered `ok`, while the app stayed
  minimised. `dock`, `pin` and `focus_window` now take the shown window. `dock` and `pin` refuse when
  only a hidden one matches, and `pin` says when the window it pinned is minimised.

### Fixed — reads that reported what was not there
- **A suspended app is not read from its last frame.** Windows suspends a Store app (Settings,
  Calculator…) a second or two after it is minimised or hidden. `desktop_discover` then OCRed its
  last frame, account name included, as if it were the window now. Every OCR road and
  `screenshot(detail='text')` now refuse such a window (`WindowFrozen`; discover's
  `entityZeroReason: "window_frozen"`). `desktop_discover`'s `windows[]` marks hidden windows
  `isCloaked`, and suspended ones `isFrozen`.
- **A covered window is not reported unchanged.** After an act, `observation` counts only the part of
  the window on screen. If part of the window was covered and nothing changed on the visible part,
  the answer is `indeterminate` with `visibleFraction`, not `no_change`.
- **`desktop_discover` says when its list was cut** at `maxEntities` (`entities_capped`,
  `entitiesCapped`). In Explorer, the default 20 used to cut the files and the item count silently.
- **`desktop_state`'s `cursorOverWindow`** no longer names a window on another virtual desktop or a
  minimised one.
- **Browser tabs opened on a port other than 9222** are read and acted on at that port by
  `desktop_discover`, `desktop_act`, `desktop_state(includeDocument)` and `wait_until`.

### Fixed — screenshots
- **`screenshot(mode='background')` works again.** Since at least 1.16 it failed with an empty
  reason on every window.
- **Dot-by-dot origins and OCR positions are right for GPU-composited windows.** A frame captured
  through Windows Graphics Capture starts at the window's visible frame, 7 px inside the window
  rectangle at default scaling. Origins and OCR boxes now use that frame; a click at an origin no
  longer lands 7 px off.

### Known limitations
- With a video playing behind a partly covered window, `observation` can still report the video's
  repaint as the act's change.
- `desktop_discover` aimed at a Store app's frame window (rather than its title) is not yet tested
  for suspension.
- Unchanged from 2.1: `terminal(action:'run')` can answer `BaselineMarkerLost` on its first run in a
  new console although the command ran.

## [2.1.0] - 2026-10-04 — Deeper UI Automation reads: more to see and more to act on. Acts no longer deadlock the mouse and window switching

Two changes. `desktop_discover`'s UI Automation read used to stop at depth 4, and now goes to
depth 64 and stops at 500 elements: browsers, Electron apps, Explorer, Settings and Word keep their
controls below depth 4, so 2.1 sees them and can act on them. And UI Automation is now handled so
that an act no longer leaves Windows unable to move the mouse or bring a window forward, takes the
window you are using, or sends your keys elsewhere. What UIA still cannot see falls back to OCR and
Set-of-Marks as before. Nothing is removed or renamed.

### Reads deeper: what 2.1 reads and acts on that 2.0 did not

Read: a default `desktop_discover`, elements read / time. Measured on one Windows 11 machine on
2026-10-03: the published 2.0.0 against 2.1.0, the first read after starting the server, median of 3.

| Window | 2.0.0 | 2.1.0 |
|---|---|---|
| Chrome page | blind (6 elements, OCR) / 387 ms | the page's controls (45) / 186 ms |
| VS Code | blind (6, OCR) / 389 ms | 128 elements / 201 ms |
| Edge | blind (7, OCR) / 451 ms | 59–78 elements / 210 ms |
| Long pages (Wikipedia, GitHub, NHK) | blind, OCR / 424–516 ms | 53–185 elements / 171–273 ms |
| Explorer | the item count missing (45) / 135 ms | included (111) / 290 ms |
| Settings (About) | the device's values missing (20) / 86 ms | included (73) / 203 ms |
| Word | the body not listed | each visible page's body, as a `textbox` |
| Store Notepad | its text as a label to read | a `textbox` that `type` reaches |

Act: `desktop_act`.

| Target | 2.0.0 | 2.1.0 |
|---|---|---|
| Windows Terminal (`type`) | `executor_failed` | asks the user, then pastes (needs a client with MCP elicitation, over stdio) |
| Word's body (`type`) | not listed, so not typed | typed at Word's caret |
| Calculator's digit buttons | not found, even by `query` | found by `query`, and pressed |

A browser or Electron window lists its page's controls first, ahead of the browser's tabs and
toolbar, when web content covers at least half the window. A read that fills the 500-element cap is
reported as `uia_tree_truncated` (an Excel sheet at 100 % zoom is about 517 elements). Without the
native UIA engine, the PowerShell fallback keeps the old depth.

**The visual fallbacks stay.** A window UI Automation still cannot see (games, RDP sessions, canvas
apps, apps with no accessibility tree) is read as before: `desktop_discover` runs OCR on it and returns
Set-of-Marks visual entities, and `screenshot(detail: "text")` still falls back to Windows OCR when the
UIA read is sparse. The one difference: a window UIA now reads, such as a browser page, is no longer
sent to OCR automatically. For text UIA does not expose (a spreadsheet cell, a page's body text), use
`screenshot(detail: "ocr")`.

### UI Automation handled correctly: no more input deadlock

In 2.0, pressing or writing to a control through UI Automation could leave Windows in a state where
the mouse could not be moved and no window could be brought forward until you clicked: when the window
acted on closed, the foreground was left on an invisible system window (GameInputSvc's), and
everything that needs the foreground failed from then on. In our runs on WinForms controls, 2.0 fell
into it every time.

The cause was UI Automation moving the keyboard focus to the target before each press or write. 2.1
turns that off and moves the focus itself, by roads that do not take the foreground:

- **No deadlock.** After presses and writes on Win32 and WinForms controls, closing the window leaves
  the foreground where it was. In the same runs, 2.1 fell into it 0 times.
- **Your window and keys stay yours.** The same focus move used to bring a window that was behind to
  the front, and the keys you were typing went into it. Win32, WinForms and WPF controls, and browser
  pages behind another window, are now acted on without coming to the front. A value written before
  a press is still committed, as when you click (a ToolStrip button does not commit it, for you either).
- **A busy window is waited for up to 7 s, then reported as not answering** (`aim_route_failed`),
  and nothing is typed or pressed another way. When it stopped answering mid-act, the `detail` says
  the act may still take effect.

### What comes back after an act is more accurate

| After an act | 2.0.0 | 2.1.0 |
|---|---|---|
| `observation` after a UI Automation press | `no_change` on the first act after starting (2 of 4): the repaint came while the press returned, and was missed | the repaint is seen (6 of 6): regions are collected from before the act to 150 ms after it, and 500 px or more inside the window is a change |
| A window that repaints itself (a console cursor, some WinForms and Java windows) | — | `motion: "indeterminate"`, `selfRepainting: true` when seen repainting twice, 300 ms or more apart, since the last discover or act (`observation.watchedBeforeMs`) |
| Rich narration, a value shown in a name (a calculator's display, an item count) | one element gone, another appeared | `post.rich.nameDeltas` (`type`, `before`, `after`; up to 3; a control replaced by one of another type is reported as gone and appeared) |
| Rich narration, a window the act retitled (typing in Notepad, opening a folder in Explorer) | `timeout` | the diff, read by the window's handle |
| `desktop_discover` after a change made outside `desktop_act` (another program, COM, an Alt-Tab) | the previous read, up to 30 s old | read again on every call (22–30 ms for Notepad) |

The screen's changed regions do not say which window drew them, so another window repainting over
the target, or the target's own activation, still counts as a change. Rich narration withholds a diff
of a window that fills the read cap (`diffDegraded: "tree_truncated"`), never reports a name change
for list, grid or tree rows (they are reused for other items), and reports a window that closed or
was replaced as `window_closed`, `target_changed` or `ambiguous_title`.

### Windows Terminal and Word

- **`desktop_act` types into Windows Terminal, after asking.** WT ignores characters sent in the
  background. Now the server asks the user through the MCP client's question form, every time, and
  on Accept pastes through the foreground and puts the previous window back. **This needs a client
  that supports MCP elicitation** (it declares the `elicitation` capability; added in MCP 2025-06-18)
  connected over stdio. Decline, Esc, no answer within 120 s, or a client that cannot ask types
  nothing and ends `foreground_not_allowed` with a `detail`; do not type into the terminal another way
  after a no. The question shows the whole text with the window's title and selected tab (one line,
  600 characters in all; a trailing newline is Enter) and says where the window is when another has
  its title; two in the same place are refused. Text with characters the question cannot show
  (control and invisible characters) is refused; emoji, keycaps and flags are asked about. Nothing is typed if the window or tab changed while the user answered, into a tab split
  into panes, into a terminal that is the window in front, when the tool call was cancelled, or when
  the terminal's input will not take the keyboard focus (`terminal_focus_failed`; an open find box
  would otherwise take the text).
- **Word's body is read, found and typed into.** `desktop_discover` lists each visible page's body as
  a `textbox`, and a `query` matches the words visible on a page (they are matched, not returned).
  `desktop_act(type)` posts the characters at Word's caret, in front or behind. The reply says the
  landing could not be confirmed, AutoCorrect applies, and `setValue` is refused (select, then type).
  Nothing is typed while a dialog is open over Word or when its document window changed since the
  read. **Known limitation:** just after Word opened, a type can deliver only its first ten
  characters and still answer `ok: true` (seen twice; typing into Word left behind about a second
  after it opened, 1 time in 6; not seen in 23 other tries; cause unknown).
  The page text is read back after each type: if it did not change at all, the act fails
  `value_not_applied` (a type that landed out of view can fail this way too), but a type cut short
  still answers `ok: true` — check the document.

### New

- `desktop_discover` and `desktop_act` take `uiaClient: "classic"`, which reads or acts through the
  UI Automation client 2.0 used, for a window the default client cannot serve. It moves the keyboard
  focus as 2.0 did, with the costs listed above; it waits as long as a busy window stays busy, but
  the call still answers within 8 s and another `classic` call is refused until it finishes; and it
  is released after each call. A reply made through it says so (`uiaClient`).
- `workspace_launch` returns the window it found as `windowTitle`, `hwnd` and `pid` (`foundWindow`
  stays). Its description names the parameter it takes, `waitMs` (default 2000), not `timeoutMs` or
  `detach`. It now prefers a new window over an existing one that only retitled, so a single-instance
  app that only retitles answers after the whole `waitMs`.
- `desktop_discover` says why a `query` found nothing: `constraints.query: "no_match"`, and
  `entityZeroReason: "query_no_match"` when the list is empty (scroll the text into view, or use
  `screenshot(detail: "ocr")`).
- New `desktop_discover` warnings, the first and last also set as `constraints.window` (and as
  `entityZeroReason` when nothing is returned):
  - `target_window_gone`: Windows says the `target.hwnd` handle is no longer a window (not for a
    hidden window or hwnd 0).
  - `target_title_mismatch`: `target.hwnd` and `target.windowTitle` name different windows; the
    handle wins.
  - `window_excluded`: a window this server keeps out of every tool, such as the key locker's, also
    for a call with no target while one is in front. It replaces `ingress_fetch_error`, whose advice
    was to retry; retrying gives the same answer.
- `keyboard(action:'type', use_clipboard:true)` and `terminal(action:'send')` pasting while the
  foreground window's IME was on carry `hints.clipboard.imeOpen: true`: the text may have gone into a
  pending composition (it answered `ok:true` with nothing inserted).

### Changed

- **A window on another virtual desktop is not brought forward.** Which window a title picks is
  unchanged, so such a window can still be picked, and then `keyboard`, `terminal` send and the
  mouse tools (when homing brings the window forward) end `WindowOnOtherDesktop` before anything is
  focused or sent; `context.sameTitleOnScreen` says whether a window with that title is on this
  desktop. Background input and screenshots still reach such a window, and `focus_window` still
  brings it forward. A window its app has hidden is not refused. The mouse tools now bring forward
  the window named by `hwnd`, not the first with its title.
- **A terminal is told by its window, not its title.** Console windows (cmd, PowerShell, WSL) and
  Windows Terminal are terminals whatever their title; a browser page titled "Bash scripting" is not.
  Git Bash (mintty) and ConEmu are now read as ordinary windows.
- **`desktop_discover` no longer answers from a cache.** `freshness.from` is `read`, or `unavailable`
  when the read failed; a failed read no longer returns the previous read as `staleCache`.
- The README's details moved to `docs/guide.md` (English) and `docs/guide.ja.md` (Japanese).

### Fixed

- A modeless window (one whose UI Automation `IsModal` is false, such as Find/Replace) no longer
  blocks acts or reports `modal_appeared`; it reports `entity_appeared`. A window that answers true,
  or does not answer (a title bar, an older native engine), blocks as before.
- A window listed as blocking is checked with Windows at act time: Calculator's own title bar no
  longer refuses its buttons, and a dialog that has since closed gives `lease_generation_mismatch`
  naming it instead of `modal_blocking`. An MDI modal child is no longer refused.
- A `type` that no route here can carry says so in `detail`: nothing was tried, why each route could
  not, and what to do instead. The old advice claimed setValue and WM_CHAR had been tried.
- The launcher says why a first install failed under a long cache path (`DESKTOP_TOUCH_MCP_HOME` or
  `%USERPROFILE%\.desktop-touch-mcp`, 126 characters or more with long paths off): how many files
  arrived, the longest path, and how much shorter the path must be.
- `desktop_discover` addressed by `hwnd` reports the window's title in `target.title`, not the hwnd
  (a window missing from the reply's `windows` list still reports the hwnd).
- The `keyboard` advice's `desktop_discover` example uses a target the tool accepts.

### Known limitations

- A Win32 menu item that opens a submenu can still leave the foreground on the invisible system window
  after the window closes.
- The PowerShell fallback, used when the native engine is unavailable, moves the focus as 2.0 did:
  after the window it acted on closes, the foreground can be left on the invisible system window.

## [2.0.0] - 2026-09-24 — An action that cannot be done is refused, not reported as done

2.0 changes what `desktop_act` does when the screen no longer matches what `desktop_discover`
saw. In 1.16.0 it guessed: it pressed the remembered coordinates, typed into whatever held the
focus, or treated `select` as a click, and answered `ok: true` whether or not the thing you asked
for happened. In 2.0 it checks first. When the window has moved on, the control is gone, a dialog
is in the way, or the target does not take that action, the act is refused under a named `reason`
with next steps, and nothing is pressed or typed. Several replies also changed shape, which is why
this is a major version. Read **Breaking changes** before upgrading if your agent branches on
`reason`, on warnings, or on the fields of a reply.

Staying on 1.16.0: pin `@harusame64/desktop-touch-mcp@1.16.0` in your MCP config. `npx` without a
version always takes the latest release.

### Breaking changes

If your agent only reads `ok` and follows `try_next`, most of this needs nothing from you. If code
matches on the values below, update it.

| Situation | 1.16.0 answered | 2.0.0 answers | What to do |
|---|---|---|---|
| `desktop_act` with a lease taken before another `desktop_discover` of the same window | `reason: "unknown"`, `most_likely_cause: "Unknown"`, empty `try_next` | `reason: "entity_not_found"` (`EntityNotFound`) with three next steps. The other stale-lease cases now answer `lease_generation_mismatch` / `lease_digest_mismatch`. `unknown` now means only that the tool itself threw | Match the three names instead of `unknown`. Discover again and act on the fresh lease |
| `desktop_act` click on a button renamed since discover (the old name is not part of the new one) | Pressed the renamed button by coordinate, `ok: true` | `entity_not_found`, nothing pressed | Discover again. This is the one case measured where 1.16.0 pressed the right control and 2.0.0 refuses. |
| `post.focusedElement` on a call that names no window (`mouse_click` with only `x`/`y`, `keyboard` with `windowTitle: "@active"`, `clipboard`, …) | The focused field's content. On some windows it came back in `name`, not `value` | No `value` and no `name`. `hasValuePattern` says whether the element has a value; `hints.postValueWithheld: "call_named_no_window"` says why it is missing | Name the window (`windowTitle` or `hwnd`) on the call, or read the field with `desktop_state` |
| `scroll` with `target: ""` | The tool ran and failed: `ToolError`, "All scroll strategies failed" | Refused by the MCP SDK before the tool runs: plain text `MCP error -32602: Input validation error: …`, with no `ok`, `code` or `suggest` | Pass a non-empty `target` |
| `desktop_discover` on a window with no usable accessibility tree | `warnings` held `visual_attempted_empty`; `constraints.visual: "attempted_empty"` | `warnings` hold `visual_backend_cannot_recognise` and `visual_not_attempted`; `constraints.visual: "backend_cannot_recognise"` | The default build's visual lane recognises nothing, so waiting does not change this. OCR entities are still returned |
| `browser_form` on a password field (or any field the page masks) | The value, in clear text | `value: null`, `valueWithheld: "masked"`, and `hasValue` | Nothing replaces the value. `browser_fill` no longer echoes it either |
| `desktop_act` with `action: "select"` | Pressed the target, exactly like `click`, `ok: true` | `action_not_offered` on every target, nothing done | Use `action: "click"` or `"invoke"`, and click the list item you want |
| `desktop_act` `type` / `setValue` on a button, check box, radio button, hyperlink or menu item | `ok: true`; the text went out as keystrokes to whatever held the focus | `action_not_offered`, nothing typed | Act on the text field itself |
| `keyboard` `press` of a combo with Ctrl, Shift or Alt, or `keyboard` `type` with `replaceAll: true`, with `method: "background"` (and `replaceAll` on the `foreground_flash` road's keystroke channel) | `ok: true`; the modifier was not held, so a letter or digit key was typed as plain text (measured: `ctrl+a` put an "a" into Notepad; `replaceAll`, which selects with the same Ctrl+A, read from the code) | `BackgroundModifierComboUnsupported`, nothing sent | Use `method: "foreground"` or leave `method` out: `"auto"` now sends these through the foreground, including to terminal windows, where a refused focus answers `ForegroundRestricted` |

**What a session pays up front grew by about 22%.** The server instructions plus the `tools/list`
reply went from 124,834 to 152,311 characters, mostly because the instructions and the
`desktop_discover` / `desktop_act` descriptions now spell out each refusal and what to do about
it. No tool was added or removed, and no argument was added, removed or made required. The one
schema change is that `scroll`'s `target` must not be empty (the row above).

One new refusal stops a write that should work: see **Known issues**.

### Acts that used to report success and now refuse

Each of these was measured side by side on the same test windows. In 1.16.0 the call answered
`ok: true` while doing nothing, or while acting on something other than the target. In 2.0.0 it is
refused and nothing is done. These are fixes, not counted as breaking for the version, but an agent
that got `ok: true` from them before will now see a refusal. The first two, and the background `ctrl+a`, also appear in the table
above, because an agent may have relied on them.

| What was asked | What happened in 1.16.0 (answered `ok: true`) | 2.0.0 answers |
|---|---|---|
| `select` on a button | The button was pressed | `action_not_offered` |
| `type` on a button, while a text field held the focus | The text was typed into the focused text field | `action_not_offered` |
| Click on a control removed after discover | The neighbouring control, now at that point, was pressed | `entity_not_found` |
| Click on a button while an owned modal dialog was open over its window | The covered button was pressed: a UI Automation invoke goes through even though the window is disabled | `modal_blocking`, with `blockingElement: { role: "dialog", hwnd }` naming the dialog |
| Click after the window was resized smaller, with another window behind it | The window behind was pressed | `aim_occluded` (the window now under the point is reported) |
| Click on an OCR label that had been repainted since discover (a window with no accessibility tree) | The label painted there now was pressed | `entity_not_found` |
| `type` into a field removed after discover, while another field held the focus | The text went into the focused field | `entity_not_found` |
| `type` into a read-only WPF text field | Nothing was written | `keyboard_target_unsafe` (`read_only`) |
| `type` into a WinForms NumericUpDown | The value did not change (measured on a pre-release build; 1.16.0 could not reach this control on the test window, see **New**) | `value_not_applied` |
| `type` into a WPF text field disabled after discover, while another field held the focus | The text went into the focused field (measured on a pre-release build; not measured on 1.16.0) | `keyboard_target_unsafe` (`disabled`) |
| `keyboard` `press` `ctrl+a` in the background (Notepad) | No select-all; the letter "a" was typed into the text (measured on the 2.0.0 release candidate before this fix; 1.16.0 has the same code) | `BackgroundModifierComboUnsupported` (see the table above) |
| `keyboard` `type` / `press` in the background into Notepad after this server moved the focus to another window | Nothing was typed — the window's thread had no focused control, so the characters went nowhere (measured on the 2.0.0 release candidate before this fix; 1.16.0 has the same code) | `BackgroundTargetHasNoFocus` with `method: "background"` or `"foreground_flash"`, nothing sent; where `DTM_BG_AUTO=1` makes `"auto"` choose the background road, the foreground road is taken instead. A single-window app that takes keystrokes on its own window (other than a console) is refused the same way while its thread has no focus |

The password value in `browser_form` also belongs here and is listed under **Breaking changes**.

### New

- **Passing `hwnd` reaches the one you named when two windows share a title.** 1.16.0 refused such
  a write with `ambiguous_target` even when `hwnd` was passed. Measured with two same-titled
  windows: `keyboard` `type` with the second window's `hwnd` wrote into the second window, and the
  first was unchanged. Details are under **All changes**.
- **A window 1.16.0 could not act on at all.** On one WinForms test window, 1.16.0 listed three
  entities with role `unknown` and refused every act there with `modal_blocking`. 2.0.0 lists its
  thirteen controls with their roles and acts on them. This was measured on that one window only.
- **Buttons inside an owned modal dialog.** A `desktop_discover` of the dialog returned no entities
  in 1.16.0 (measured once); 2.0.0 lists its buttons and presses them.
- **Discovering by window handle while another app is hung.** With a different app's window hung,
  a `desktop_discover` by `hwnd` took 16.0 s and found nothing in 1.16.0, and 8.7 s with the
  window's entities in 2.0.0. Discovering by title is unchanged (see **Known issues**).
- **New refusal reasons for `desktop_act`**, each with its own next steps, and each meaning that
  nothing was pressed or typed: `aim_window_gone`, `aim_identity_changed`,
  `aim_point_outside_window`, `aim_occluded`, `aim_blocked_by_excluded_window`,
  `aim_route_failed`, `keyboard_target_unsafe`, `window_excluded`, `action_not_offered` and
  `value_not_applied`. The server instructions list each one with its recovery.
- **New reply fields**: `response.freshness` and each entity's `status` / `observedAtMs` on
  `desktop_discover`; `diffUnchecked`, `if_unexpected.detail` and `landing` on `desktop_act`;
  `hasValuePattern` and `hints.postValueWithheld` in `post.focusedElement`;
  `blockingElement.hwnd` on `modal_blocking`; `why` / `via` and `context.lastLook` on
  `wait_until`; `engine.nativeUia` and `engine.nativeUiaEvidence` in `server_status`.
- **New environment variables**: `DESKTOP_TOUCH_KEYBOARD_RUNG_UNCHECKED`,
  `DESKTOP_TOUCH_DISABLE_NATIVE_UIA` and `DESKTOP_TOUCH_DIAGNOSTIC_LOG_MAX_BYTES`.

### Known issues

- **`desktop_act` `type` into the search field of the Windows Settings app is refused with
  `modal_blocking`.** The `blockingElement` it names is the Settings window's own title bar, not a
  dialog, and nothing is typed. This is an over-refusal: the field is writable and nothing is in
  the way. 1.16.0 refuses it the same way. Until it is fixed: click the field with `mouse_click`
  given only `x` and `y`, then `keyboard` `type` with the Settings window's `windowTitle` — that
  writes.
- **`desktop_discover` by title is still slow while another app is hung.** Measured with a
  different app's window hung: about 16 s and no entities, in both 1.16.0 and 2.0.0. Discover by
  `hwnd` instead (8.7 s with entities, above).
- **A control whose label changes between discover and act is refused.** The control is looked
  up by the name discover saw, so a `Play` button that has turned into `Pause` answers
  `entity_not_found`; discover again and act on the new lease. A label that changes continuously
  (a countdown such as `Resend code (59s)`) can be refused on every retry.
- **`desktop_discover` does not reach some common windows.** Calculator's digit buttons, File
  Explorer's items and the content of the Settings app are not listed as entities you can act on.
  `click_element`, or `mouse_click` followed by `keyboard`, reaches them.
- **A `mouse_click` that names its window is refused everywhere under a full-screen overlay.** Some
  monitor utilities draw a transparent full-screen window over the desktop (for example Dell's
  display manager). While one is present, `mouse_click` with `windowTitle` answers
  `AutoGuardBlocked` at every point. A `mouse_click` given only `x` and `y`, or `desktop_act`,
  still presses.
- **`desktop_act` `type` replaces the field's text when UI Automation writes it.** A reply with
  `executor: "uia"` means the field's whole value was set to your text, the same as `setValue`, and
  the write can move the focus to that field (in a browser, its window can come to the front). A
  reply with `executor: "keyboard"` means the text went in at the caret instead. UI Automation has no
  way to insert text, so this is unchanged from 1.16.0; to add to existing text, include it in what
  you pass, or click the field and use `keyboard` `type`.
- **Some controls are not listed by `desktop_discover`, in either version.** Disabled controls are
  not listed, so a click on one cannot be requested. The buttons of a Tk main window are not listed
  while a `grab_set` dialog is open over it.

### All changes

- **A click aimed at a window now checks that it is still that window, and follows it when it moves (for a window discovered by `hwnd`).**
  A `desktop_discover` returns coordinates, and `desktop_act` used to press them
  without asking whether anything had changed in between. Three things can have
  changed, and each of them produced a click that looked like it worked: the
  window can have closed and left its number to another one, something can have
  been drawn over the point, and the window can have moved with the point still
  inside it — so the press landed on whatever had arrived there and came back
  `ok: true`. The last one was measured on a window with five stacked buttons:
  the lease named the title bar, the window moved 71 pixels up, and the button
  that logged the press was one the lease had never mentioned.

  Coordinates now travel with the position they were measured in, and a press
  that would go somewhere else is refused rather than made. Three refusal
  reasons carry that:

  - `aim_identity_changed` — the handle names a different window now. Usually
    another process took it; it can also be the same program putting a different
    kind of window on the same number, which is why the window's class is
    compared as well as the process. Nothing was done, and the recovery is the
    same for all of them: discover again and act on what comes back.
  - `aim_occluded` — Windows' own hit test says a press at the point would land
    in another window drawn over it. Bring your window forward, or act through
    `click_element`, which does not use coordinates. A dropdown or menu your own
    window owns is *not* treated as being in the way, and neither is an overlay
    that lets presses pass through: with two kinds of click-through overlay
    measured, the press went through to the control underneath, as it did in
    1.16.0.
  - `aim_point_outside_window` — the coordinates can no longer be followed to the
    window they were measured in. Among the reasons: it was minimised; it was
    resized (the contents may have been laid out differently, so this is refused
    even where the point still falls inside); it moved while it was being read;
    the coordinates came from a stored visual snapshot whose moment cannot be
    established; or they were captured in a window other than the one the call
    named. A menu or dialog your window owns has an origin of its own and does
    not move with its owner, so it is pressed while it is still what sits under
    the point, and refused once something else is. When another window sits
    under the point, that is reported first: a window shrunk so that the point
    fell on the window behind it was measured to answer `aim_occluded`.

  **A window that only moved is followed instead of refused** — the point is
  carried by the same offset, so a press after a drag lands on the control you
  discovered. That applies to presses made by coordinate on a window that
  `desktop_discover` was given by `hwnd`, when the coordinates were measured in
  the same read that measured the window. A window discovered by title records no
  position to follow from, so its coordinates are not moved. A press that goes
  through UI Automation finds the control itself and does not use the point. A
  move large enough to take the point off the window is answered earlier, by the
  existing viewport check.

  If your window has not moved and nothing is on top of it, nothing about your
  calls changes.

- **`desktop_act` acts on the window `desktop_discover` read, and a closed window is no longer pressed blind.**
  With two same-titled windows open, 1.16.0 could discover one and act on the other: the act went to
  whichever came first in the window order. It now goes to the window discover read. A
  `desktop_discover` with no arguments now leaves the act a real target, so it is made through UI
  Automation instead of falling back to a mouse click at the entity's rectangle (on the machine where
  this was measured, 9.2 s by mouse before, 1.3 s through UI Automation after). When the window has
  closed, the act is refused — `aim_window_gone` when it was named by handle — instead of pressing
  where the window used to be. When the UI Automation route to a window named by handle fails, the
  act answers `aim_route_failed` instead of finishing as a coordinate press. An act on a window this
  server may not act on (the key locker's own windows) answers `window_excluded`; in 1.16.0 it
  answered `ok: false` while the fallback click still landed.

- **A control UI Automation cannot find is no longer pressed at its old coordinates.**
  When the control an act named has gone, the act answers `entity_not_found` and nothing is pressed;
  in 1.16.0 the press went out at the remembered point, and whatever was there took it. Before a
  coordinate press, the server also asks UI Automation what is at the point; when it names a
  different control, the press is refused with `entity_not_found`. A window whose title contains the
  control's name (a `Save` button in a `Save As` window) no longer answers for that control, in acts
  or in reads. **`wait_until` with `element_appears` no longer succeeds on a name that only the
  window's title carries** — if you used it to wait for a window, use `window_appears`.

- **A stale lease now says which part stopped fitting.**
  `desktop_act` takes the lease `desktop_discover` handed you, and it refuses when the lease no
  longer describes what is on screen. Three of those refusals used to come back as
  `reason: "unknown"` with no recovery hint at all — and a tool that crashed internally came back
  the same way, so four different situations were one response with nothing to tell them apart.

  They now arrive under their own names, each with what to do next:

  - `entity_not_found` — the entity the lease names is no longer in the view. This is the common
    case: measured with a lease taken before a second `desktop_discover` of the same window, 1.16.0
    answered `unknown` and 2.0.0 answers `entity_not_found` with three next steps. Discover again and
    act on the fresh entity; do not retry by coordinate.
  - `lease_generation_mismatch` — the `targetGeneration` in the lease is not the one the view is
    on any more, so the entity ids it carries describe a snapshot the server no longer answers
    from. Discover again and act on what comes back, and pass the lease back exactly as discover
    returned it.
  - `lease_digest_mismatch` — the element is still there, but the evidence it was described by no
    longer matches, so the lease does not vouch for what would be acted on. Discover again rather
    than retrying by coordinate: whatever changed may be what moved it.

  `reason: "unknown"` still exists, and for these refusals it no longer appears: it now means the
  tool itself threw, and its advice says the act may have taken effect before the throw, so observe
  the target before retrying. **If you branch on `reason`, this is a breaking change** — code that
  recognised a stale lease by `reason === "unknown"` will stop matching, and should test for the
  three names instead. Everything that matched a named reason is unaffected, and the
  `most_likely_cause` in the envelope carries the same split (`EntityNotFound` /
  `LeaseGenerationMismatch` / `LeaseDigestMismatch`).

- **An action the target does not offer is refused instead of being substituted.**
  `desktop_act` with `action: "select"` pressed the target, exactly as `click` would, and answered
  `ok: true`. No target offers `select`, so it is now refused with `action_not_offered` everywhere,
  and nothing is done: click the list item you want instead. `type` / `setValue` on a button is
  refused the same way. On a WinForms button, `setValue` answered `ok: true` with executor
  `keyboard`: no value was set, and the text went out as keystrokes to whatever held the focus. When
  UI Automation reports the target as a button, check box, radio button, hyperlink or menu item, a
  `type` or `setValue` is now refused with `action_not_offered` before anything is done. Text fields
  UI Automation does not call `Edit` (a `Document`, a custom control) and targets read by OCR are
  unchanged.

- **A `type` / `setValue` that would land somewhere else is refused, and one that cannot be confirmed says so.**
  When `desktop_act` falls back to sending keystrokes, 1.16.0 sent them to whatever held the focus
  and answered `ok: true`. Now, when the keystrokes would reach a different
  control or a different window, or the field is read-only or disabled, the act answers
  `keyboard_target_unsafe` and nothing is typed; `if_unexpected.detail` names which of
  `other_control`, `other_window`, `read_only` or `disabled` it was, and the way back. When the
  server cannot confirm where the keystrokes went (a WPF text field has no window of its own, for
  example), the act still answers `ok: true` and adds `landing: { confirmed: false, why }`. Set
  `DESKTOP_TOUCH_KEYBOARD_RUNG_UNCHECKED=1` to go back to the old behaviour, or to a comma-separated
  list of those four grounds to turn only those into marked successes.

- **A `type` into a disabled field that has no window of its own is refused instead of typed next door.**
  On a WPF window, a text box disabled after `desktop_discover`, with the focus on another text box in
  the same (enabled) window: `desktop_act` with `type` answered `ok:true` and the text went into the
  other text box. UI Automation had said the field is disabled, but for a field without a window of its
  own the check also required the whole window to be disabled before refusing. It now refuses on UI
  Automation's answer alone for such a field, with `keyboard_target_unsafe` (`disabled`), as it already
  did when Windows reports a field's own window disabled. The detail says it is UI Automation's report.
  A disabled button or label whose name contains the field's no longer answers for it.

- **A `type` into a read-only text field is refused on a Windows that is not in English, too.**
  On a Japanese Windows, `desktop_act` with `type` on a read-only WPF text box answered `ok:true`
  (with its mark that the write was not confirmed) and wrote nothing. The native UI Automation client's
  error for a read-only field comes back in the OS language, so it was never recognised as read-only.
  The native write now asks a text field (`Edit` or `Document`) whether it is read-only before
  writing, and answers in words the server recognises in any language, so such a `type` is refused
  with `keyboard_target_unsafe` (`read_only`) — as it already was on the PowerShell client and for
  WinForms text boxes. A read-only input in a web page read through UI Automation is refused the same
  way. Other controls that say they are read-only are still written to; when that write fails
  (measured on a read-only WPF combo box, which answered `ok:true` with nothing selected), they are
  refused the same way. `set_element_value` (registered with `DESKTOP_TOUCH_DISABLE_FUKUWARAI_V2=1`)
  on a read-only text field still fails; its error now reads `Value is read-only` instead of the
  OS-language text.

- **A `type` / `setValue` that UI Automation accepts but that changes nothing is refused instead of reported done.**
  On a WinForms NumericUpDown, `desktop_act` with `type` answered `ok:true` while the control's value
  stayed where it was: the native UI Automation client reads it as a combo box whose value accepts a
  write and ignores it. On a control that UI Automation does not report as a text field (`Edit` or
  `Document`), the native client's write now reads the value before and after. When it still reads back
  unchanged, and different from what was written, 300 ms later, the act answers `ok:false` with
  `value_not_applied`, and nothing else is tried: on that control, typing landed at its caret (`42420`
  for `4242`). Text fields are not checked: Chromium's inputs (Edge, WebView2) apply a write a moment
  after accepting it, and a check there refused writes that had landed. A value that reads back
  different from before counts as written, in whatever form. Password fields, and values that cannot be
  read, answer as before, and the PowerShell client does not make the check. A control already holding
  what a write normalises to reads back unchanged and is refused, and a clear (`""`) on a control whose
  value always reads empty is not caught. `set_element_value` uses the same write, so on such a
  control it now reports a failure instead of `ok:true` (with `DTM_SET_VALUE_CHAIN=1` it goes on to its
  other channels, as for any other failed write).

- **A `setValue` on a read-only field is refused instead of being typed somewhere else.**
  On Notepad, `desktop_act` with `setValue` on the status bar's read-only field answered `ok:true`
  and typed the text into the document body. UI Automation had already said the field is read-only;
  the keyboard fallback could not tell where its keystrokes would land for a field without a window
  of its own, and sent them anyway. For such a field, when the UI Automation write reports it is
  read-only, the act is now refused with `keyboard_target_unsafe` (ground `read_only`) before anything
  is typed. On the same field the native engine was measured not to reach the keyboard at all: it
  reads the field as a label, and the act answers `executor_failed` with nothing typed.

- **The modal check asks Windows, so real dialogs are caught and fewer false ones are reported.**
  1.16.0 decided whether a dialog blocked the target from the discover snapshot alone. A dialog in
  another top-level window (a WinForms `ShowDialog` or a `MessageBox`) was invisible to it, and any
  element with role `unknown` could be taken for a blocker, which refused acts next to a
  NumericUpDown. The check now asks Windows first: when the target's window is disabled by a dialog,
  the act answers `modal_blocking` with `blockingElement: { name, role: "dialog", hwnd }`. Re-discover
  with `target.hwnd` set to that handle, answer the dialog, then retry. When the target's own window
  takes input, the snapshot's guess is set aside, so a modeless owned window or an MDI child is
  pressed. A blocker found in the snapshot now carries its own `hwnd` too.

- **A refusal now carries what the refusing step knew.** `desktop_act` refusals can carry
  `if_unexpected.detail`: for `aim_occluded`, the window in the way and its handle; for
  `aim_route_failed`, whether UI Automation reported the element not found, without the needed
  pattern, disabled or read-only. The advice that follows depends on it. The backend's own error text
  is never passed through.

- **A label seen in this read no longer comes back a second time as its own stale copy.**
  On a window without an accessibility tree, every text label reached the caller twice: once as
  read by OCR, and once as the visual lane's replay of what OCR had seen a read earlier, each with
  its own entity id. The copy is now dropped when the same label, in the same place (within 8 px),
  was observed in the same read. A stale entity with nothing observed beside it is kept, labelled
  `status: "stale"`.
  Because the copies came first, a window with more than 20 labels used to fill the default
  `maxEntities` with copies and cut off the OCR entities. It now returns the OCR entities, in their
  own order. After a click, a stale copy is no longer reported as `entity_appeared`: nothing looked
  at it after the click.

- **A press on a stale label looks for it again first.** When `desktop_act` is asked to press an
  entity marked `status: "stale"`, the server reads the label again by OCR at that place before
  pressing. If it is gone, the act answers `entity_not_found` and nothing is pressed; 1.16.0 pressed
  whatever label had been painted there since. If the read cannot tell, the press goes ahead. This
  costs about 0.2 s per such press.

- **Each `desktop_discover` entity now says whether it was seen, or handed back from earlier.**
  After a window repainted, discover returned three labels that had left the screen next to the
  three that replaced them, all under `freshness.from: "read"`. Nothing on any entity told them
  apart. The visual lane hands back a snapshot kept from an earlier moment without looking at the
  window, and the reply did not say so.

  Entities now carry `status` and `observedAtMs`:

  - `status: "observed"` — a lane looked at the window and saw it, in the read that produced these
    entities. `freshness` says whether that read was this call.
  - `status: "stale"` — it was handed back from an earlier observation without looking. It may no
    longer be on screen, even when `freshness.from` is `"read"`. Confirm it is still there before
    acting on it.
  - No `status` — the source did not say.

  A stale entity still gets a lease, and it says what it is. Before a press, its label is looked for
  again (see above).

- **A `desktop_discover` reply now says whether it looked, or remembered.**
  Against a window that had stopped responding, discover came back in four milliseconds with six
  entities and a new generation, and nothing in the reply said that no lane had run — the entities
  were what the last successful read had seen, seconds earlier. The neighbouring tools were at
  least slow and empty about the same window; this one was fast and full.

  Every reply now carries `response.freshness`, with `observedAtMs` (when the read that produced
  the entities started) and `ageMs` (that moment to the reply):

  - `from: "cache"` — nothing was asked this time, so the entities are `ageMs` old. Read it before
    acting on their positions.
  - `from: "read"` — a fetch ran for this call, which is not a promise that it succeeded or that
    any lane looked. `ageMs` is then how long the fetch took and says nothing about how old the
    entities are, since a lane may replay an earlier snapshot; an empty `entities` still needs
    `warnings[]` and `constraints` to explain itself.
  - `from: "staleCache"` — the refresh failed and an earlier snapshot went out instead, with
    `ingress_fetch_error` in `warnings[]`. Do not act on those positions, and expect the same
    answer until the cause named in `warnings[]` clears.
  - `from: "unavailable"` — there is no observation to report, and then no `observedAtMs` and no
    `ageMs`.

  If `ageMs` is missing while `observedAtMs` is not, the two clocks disagreed and the reply cannot
  be dated.

  This field is an observation: it refuses nothing, re-reads nothing, and moves no cache lifetime.
  `attention` is a different signal and is unchanged — it reports the UI Automation cache's TTL, and
  it says `ok` for a window that has stopped answering.

- **`desktop_discover` says when its visual lane cannot recognise anything.** In the default build
  the visual lane recognises nothing. On a window with no usable accessibility tree, the reply said
  `visual_attempted_empty` — that the lane had looked and found nothing. It now says
  `visual_backend_cannot_recognise` and `visual_not_attempted` in `warnings`, and
  `constraints.visual: "backend_cannot_recognise"`. Waiting does not change it.

- **An act on a window whose accessibility tree is missing or too sparse now says which changes its
  `diff` did not look for.** On such a window, when discover saw no GPU-detected entities, a
  successful act's post-action check takes a faster road (one OCR instead of two) that reuses
  discover's entities as the "after" side, so it cannot see an entity vanish, move, appear or change
  value. Measured on hardware: a press that removed the label it pressed answered `["focus_shifted"]` there and
  `["entity_disappeared","focus_shifted"]` on the slower road. Those acts now carry
  `diffUnchecked` listing the six kinds they did not check; `focus_shifted` is still checked. This
  release reports the gap; it does not close it.

- **The focused field's value and name are returned only to a call that named its window.**
  Every action tool's `post.focusedElement` carried the value of whatever held the focus, up to
  4,096 characters, including on calls that touched no field (`clipboard`, `mouse_click`, `scroll`).
  Now `value` comes back only when the call named the window that holds the focus, by `hwnd` or
  `windowTitle`; `windowTitle: "@active"` names nothing. `name` is left out on calls that named no
  window, since it could be the previously focused element's name or, on some windows, the field's
  content. `hasValuePattern` is always there, and `hints.postValueWithheld` says why the value is
  missing: `call_named_no_window`, `not_the_window_you_named`, `target_came_from_elsewhere`,
  `foreground_moved_during_read` or `could_not_verify_the_window`. `desktop_state` still returns the
  focused field's value.

- **Browser tools never name a field by its value, and never read a masked one.**
  For an `<input>` with no label or placeholder, the browser tools used the field's value as its
  name, so `desktop_discover` labels and `browser_overview` text could show a password. A field is
  now named by its label, its accessible name or its selector (a nameless password field reads like
  `input[password] #pw`), never by its value. `browser_form` returns `value: null`,
  `valueWithheld: "masked"` and `hasValue` for a password field or one the page masks, and
  `browser_fill` does not echo the value for such a field. If you keyed on a nameless input's label,
  it has changed.

- **The server instructions now say what a malformed call answers.** When the arguments do not match
  a tool's schema, the MCP SDK refuses the call before the tool runs and answers
  `MCP error -32602: Input validation error: …` as plain text, with no `ok`, `code` or `suggest`,
  and `include` does not change it. Nothing said so, and it is the one answer a caller cannot get in
  the JSON envelope. The Failure recovery list now names it: nothing was done; correct the arguments
  and call again. `scroll`'s `target` is now required to be non-empty, so `target: ""` gets this
  answer.

- **A `wait_until` that times out says what it last saw.** A timeout used to look the same for
  "no window has that title", "no element has that name" and "the element is there, its value did
  not change", and against a title matching no window it advised checking the element name. The
  `WaitTimeout` now carries `context.lastLook` with `why` (`window_not_found`,
  `element_not_found`, `unreadable`, `read_unfinished` or `read_failed`) and `via` (`native`,
  `powershell` or `none`), and the first suggestion follows it. `scope_element` and `mouse_click`'s
  element re-query use the same answer. A `get_ui_elements` read cut off against a hung window
  answers with `context.readCutOff: true` and a short error, instead of the whole PowerShell script
  under an unrelated error code.

- **Two UI Automation reads of a hung window no longer wait twice.** The element lookup behind
  `wait_until` element conditions and `scope_element`, and the element-list read behind
  `desktop_discover`'s UI Automation lane, `get_ui_elements`, screenshots, narration and workspace
  reads, retried a timed-out native read through PowerShell. Against a window that is itself hung,
  that retry never succeeded while it stayed hung (0 of 12 measured on the first read), and it cost
  another budget. Now, when the native read times out, the server asks every window the read could
  mean whether it responds (a `WM_NULL` message, 200 ms), and skips the retry only when none does and
  Windows itself counts each as not responding. The read then ends at the native timeout:
  `read_unfinished` for element conditions, and the timeout error for element lists
  (`get_ui_elements` reports `UiaTimeout`). In every other case — a window that responds, one that
  cannot be asked, or any failure that is not a timeout — the retry runs as before. The other reads
  that fall back to PowerShell are unchanged.

- **One unresponsive app no longer stops the native UI Automation engine for the life of the server.**
  At start-up the engine registered a desktop-wide focus-change handler before serving any request.
  That registration waited on every app's UI Automation provider, with no time limit, so a single hung
  app (measured: a hung Xbox tray window) kept it from ever returning. Every native UI Automation call
  then waited out its 8 s timeout, as long as the server ran, before falling back to PowerShell. The
  registration now runs on its own thread, and requests are served at once (measured on the same
  machine: 0 of 7 answered before, 7 of 7 in 59–110 ms after). If it never returns, only focus-change
  events are missing. `server_status` now shows `nativeUiaEvidence.tasksDone` beside `tasksSent`, and
  `focusRegistration` (`pending` for long means focus events are off).

- **`server_status` says whether the native UI Automation engine is the one answering.**
  `engine.nativeUia` is `native`, `disabled` or `unavailable`, and `engine.nativeUiaEvidence` counts
  the work it has been sent and has finished. Set `DESKTOP_TOUCH_DISABLE_NATIVE_UIA=1` to send all UI
  Automation work through PowerShell instead; with it unset, nothing changes.

- **While the key locker is armed, a UI Automation call with an empty window title and no window handle is refused.**
  An empty title matches every window, so such a call went to whichever window UI Automation listed
  first, and that could be the locker's own window: the title check passed it, and the handle check
  never ran without a handle. It is now refused before anything is read or written, with an error
  that says to name the window or pass its handle. Writes and pinned reads that carry a window
  handle, and every call while no locker is armed, are unchanged.

- **Advice names only tools that exist in the running configuration.** With
  `DESKTOP_TOUCH_DISABLE_FUKUWARAI_V2=1`, or with the key locker off, some suggestions named tools
  that were not registered and could not be called. Suggestions are now resolved against the tools
  actually registered, and a suggestion with nothing to call is dropped. `run_macro`'s description
  now lists only the steps it can run.

- **`mouse_click` and `mouse_drag` can confirm delivery on installs without the native module.**
  On those installs, the pointer read behind `verifyDelivery` never ran, so every click answered
  `unverifiable`. It now runs.

- **Passing `hwnd` now really reaches that window when several share a title.**
  When two open windows have matching titles, the safety guard stops a keyboard
  or UI-element write with `ambiguous_target` and tells you to name the window
  by its handle instead. Passing `hwnd` did not lift that refusal. The handle
  was resolved and then dropped, and every layer after it went back to matching
  on the title — so the guard counted the same two windows again and refused the
  recovery call too. The case that surfaced this was an ordinary one: a
  minimised browser window whose page title happened to contain a project name
  made every `keyboard` write to that project's own window impossible to
  complete, with no way out from the tool arguments.

  Four separate steps were losing the handle, and all four now keep it. The
  safety guard resolves the window by handle instead of counting title matches.
  The focus step brings that exact window to the front instead of the first
  same-titled one. `method: "background"` and `method: "foreground_flash"` send
  their keystrokes to that window rather than to the frontmost title match. And
  `method: "auto"` reads the window class off that window when it decides
  whether the background channel applies at all. `click_element` and
  `set_element_value` were refused by the same guard and are fixed with it —
  their actual UI calls already went through the handle.

  The refusal itself now names the way out. `ambiguous_target` used to say only
  to use a more specific title, which is no help when both windows carry the
  same one; the message, the suggestions attached to it and the README table now
  point at `hwnd` first.

  Nothing else about the guard changes. A handle that no longer names a visible
  top-level window still stops with `target_not_found` rather than falling back
  to a title match, and the rest of the checks — the window having been replaced
  by a new process, a modal dialog on top, click coordinates — still run,
  against the window you named. Calls that pass only `windowTitle` are guarded
  exactly as before, `ambiguous_target` included: naming a handle is what turns
  that refusal off, and only for the call that names one. When a call does name
  a handle, the guard labels its `target` as `window#hwnd:<handle>` rather than
  `window:<title>` — the title names both windows on precisely the calls whose
  point is to tell them apart.

  `click_element` and `set_element_value` responses now describe the window that
  was acted on. `hints.target` and `hints.caches` were built from the first
  window whose title matched, so a call could operate on the window you named
  and hand you the other one's handle and cache state to reuse. This applies to
  those two only, because their actual UI call goes through the handle.
  `get_ui_elements` and `scope_element` are unchanged: their reads still find
  their window by title, and labelling a response with one window while its
  contents come from another would be worse than labelling it consistently.

  Three limits are worth knowing, all about what gets reported rather than
  about where the keys go:

  - When a `method: "background"` write is addressed by handle and more than one
    window carries its title, the delivery check is skipped and the result comes
    back `unverifiable`. That check reads the target back through UI Automation
    *by title*, so it could otherwise report a delivery that never happened, or
    deny one that did, from the other window's contents. The keys still go to the
    window you named; only the verdict is withheld. Note that `unverifiable` is
    not proof that this skip happened: the same verdict is returned whenever the
    read-back cannot read its target for any reason. On the machine where this
    was measured the skip was confirmed by timing instead — the skipped call
    costs about 400 ms less, which is the read-back it did not perform. **The
    count is taken before the action, so this does not cover a same-titled
    window that the action itself opens** — measured on a real desktop, 8 of 8
    such calls read the sibling back and reported a delivery that had happened as
    `BackgroundInputNotDelivered`, with or without a handle. Two things would
    close it, and they cost differently: counting again after the action and
    withholding the verdict when the desktop moved — which is what the narration
    path in this same release does for the identical shape — removes the false
    denial but returns no verdict; pinning the read-back to the handle removes it
    and keeps one. Both change what a delivery verdict means, so neither is in
    this release.
  - `narrate: "rich"` returns no before/after diff when the diff cannot be shown
    to describe the window that was acted on, and says which case in
    `diffDegraded`. That diff is built from UI Automation snapshots taken *by
    title*, so it would otherwise describe the window you did not write to.
    `ambiguous_title`: another open window's title contains the text this call
    resolved to. That covers a handle you named, and equally one the server
    resolved for you — `windowTitle: "@active"`, or the rescue that prefers a
    modal dialog over the window it blocks — because a resolved handle does not
    make the *snapshots* handle-based. `target_changed`: the window moved
    between the snapshot and the action (a modal closing, the foreground
    changing). `fix_target_unknown`: you retried with a `fixId`, and the window
    the stored fix names is not visible to the part that takes the snapshots — a
    fix exists because the guard found a narrower window than your argument did,
    so the two normally differ. The action itself is unaffected in every case —
    only the diff is withheld. `ambiguous_title` and `target_changed` apply to
    the tools this change covers that a caller can reach: `click_element` and
    `keyboard` (and `set_element_value`, which is registered only under
    `DESKTOP_TOUCH_DISABLE_FUKUWARAI_V2=1`).
    `fix_target_unknown` is wider on purpose, because its reason is wider: it
    applies to every tool whose snapshots follow the `windowTitle` argument while
    its handler adopts the fix's — which, counted, is `mouse_click`
    alone outside the three: a rich `fixId` retry there now returns the marker
    instead of a diff. (`mouse_drag` declares no `fixId`, so it cannot reach
    this and does not change.)
    `scroll`, `terminal`, `window_dock` and `focus_window` accept no `fixId`; the
    browser set accepts one but never snapshots by title. None of those five
    changes.
  - A window that **is open and has no title** — reached by handle, or by
    `windowTitle: "@active"` while it is in front — now gets its own answer from
    `set_element_value`, on the default configuration as well as with the chain
    armed. (Passing an EMPTY `windowTitle` is a different thing and keeps the
    ordinary advice: that query matches every window, and every window it
    matches can still be named and still takes a handle.) Passing `hwnd`
    does not reach a titleless window — the enumeration that resolves handles drops untitled
    windows — so the general advice ("pass hwnd, `desktop_discover` returns it")
    named two things that do not work, and following it returned
    `target_not_found`, whose advice is to run `desktop_discover` again. The
    refusal now says that, and names the one channel that does reach such a
    window: `keyboard` with `windowTitle: "@active"`, while the window is in the
    foreground, typing into whatever holds focus inside it.
  - `set_element_value` still stops with `ambiguous_target` while
    `DTM_SET_VALUE_CHAIN=1` is set. With that chain enabled a failed first
    attempt continues into two fallbacks that find their window by title — one of
    them a foreground select-all-and-replace — so lifting the refusal there would
    trade a stop for a write into the wrong field. **So the handle recovery
    described above does not reach `set_element_value` while that chain is on**
    — the refusal says so rather than repeating the general advice to pass
    `hwnd`, and points at `click_element` and `keyboard`, which do take the
    handle. Unset (the default), `set_element_value` takes the handle like
    everything else. With the chain enabled and the guard turned
    off, a call that falls through to one of those fallbacks reports the window
    the fallback resolved rather than the handle you named — the response
    follows the channel that actually wrote.

  A call that names a handle is also no longer offered a `fixId` retry when the
  guard stops it: the stored retry carries the title only, so following it came
  straight back to the same refusal. Re-issue the call with the same arguments
  instead — it is idempotent here.

  One consequence worth knowing: a window addressed by handle now keeps its own
  drift-detection state, so alternating between two same-titled windows by
  handle no longer reports the second one as the first one having been replaced.
  Addressing one window by `windowTitle` on one call and by `hwnd` on the next
  tracks it under two separate states, so drift detection restarts each time you
  switch; `desktop_state` reports the attention signal from whichever of the two
  was updated most recently. Pick one form per window if that matters to you.

  One more reporting change: for `keyboard` writes that name a handle, the
  focus-loss check now compares that exact window rather than a title
  substring. A dialog the write itself opens is no longer counted as the same
  window, so such a call can report `focusLost` where it previously did not.

- **The diagnostic log no longer grows without limit.** `~/.desktop-touch-mcp/logs/diagnostic.log`
  is append-only and had no ceiling of any kind — no size cap, no rotation, no
  age cutoff. On one long-running install it had reached **18.5 GB across 34.8
  million lines** before anyone noticed, from ordinary day-to-day traffic rather
  than any single runaway event. Nothing warned about it, and the only ways to
  stop it required knowing the log existed.

  The live file is now rolled to `diagnostic.log.1` when it passes 64 MiB, and
  at most two rolled generations are kept, so the log directory ordinarily holds
  roughly 192 MiB however long the server runs. If several MCP clients are
  running at once they share one log, and each checks the file's real size
  periodically rather than on every line, so the live file can overshoot before
  one of them rolls it — the overshoot grows with the number of servers, not
  without limit. And if the live file cannot be renamed at all (another program
  holding it open, or permission denied) rotation cannot happen and the log does
  keep growing; that case is no longer silent, because a
  `log_rotation_failed` record is written into the log itself — once per
  stretch of failed rolls, not once per line. Nothing about the
  events themselves changed, and with one server running the newest records are
  always in `diagnostic.log`; search `diagnostic.log*` when you are looking
  further back, or when several clients share the file.

  The ceiling is a size, not an age. Every record is measured against the limit
  before it is written, so a server left running for days rolls the file as it
  goes and never needs restarting or tidying up — but 192 MiB buys as much
  history as your traffic allows, which on the busy install that prompted this
  is a little over a day. Copy the file out if you need to keep a particular
  incident.

  Set `DESKTOP_TOUCH_DIAGNOSTIC_LOG_MAX_BYTES` to a positive byte count if you
  want a different ceiling; it is held between 1 MiB and 1 GiB, and an unusable
  value falls back to the default rather than turning rotation off, so a typo
  cannot bring the old behaviour back — whether you mean bytes and write MiB or
  the other way round. To
  turn the log off entirely, `DESKTOP_TOUCH_DIAGNOSTIC_LOG_DISABLE=1` still
  does that.

  **If you have been running this server for a while, check that file** — this
  release bounds future growth but does not delete what has already
  accumulated. Deleting `diagnostic.log` (and any `.1` / `.2` beside it) is
  safe; it is a diagnostic aid, not state the server needs.

## [1.16.0] - 2026-08-29 — Scrolling works on Tauri, Electron and other WebView apps, and one `amount` unit now means one wheel notch everywhere

- **BREAKING: `scroll(action='raw')` now moves 40x further for the same
  `amount`.** `amount` has always been documented as a count of mouse-wheel
  notches, and on windows that expose their scroll position it behaved that
  way. On every other window it did not: one unit was sending a fortieth of a
  notch, so the default `amount:3` moved about 7 pixels and looked like
  scrolling was broken. One unit is now one notch on every window.

  `amount` is now also capped at 1000 notches. Each notch is dispatched as real
  wheel input, so an unbounded value meant an unbounded amount of work; to reach
  a specific place in a long document, use `action='to_element'` or
  `action='smart'` rather than a very large `amount`. Requests larger than one
  wheel event can carry are split internally, which changes nothing you can
  observe except that very large scrolls now arrive in full.

  What to change: if you had compensated by passing a large number — `amount:150`
  to move a few screens — divide it by 40. To recalibrate, count screenfuls
  rather than lines: about ten notches move one screenful. Measured on this
  release, `amount:10` scrolled Notepad by one full window of text, and a
  WebView-based app moved about 100 pixels per notch — so `amount:3` (the
  default) is roughly a third of a screen. A saved `run_macro` recording that
  passes a `scroll` amount above the new 1000 ceiling will be rejected rather
  than run; re-record it or divide the value.

  `scroll(action='smart')` was affected by the same bug from the inside: it
  computed how far to scroll, then moved a fortieth of that, ran out of attempts
  and reported that it could not reach the target. It now converges.

- **Scrolling now works on apps built with Tauri, Electron, WebView2 and CEF.**
  These apps host their page inside nested child windows — often in a separate
  process — and the wheel was being delivered to the outer window, which ignores
  it. `scroll` returned success and nothing moved. It now finds the window that
  actually receives the wheel by walking down from the window you targeted, so
  no per-framework configuration is needed. The search never leaves the window
  you targeted, so an unrelated always-on-top overlay still cannot capture your
  scroll.

- **`scroll` can now tell you it worked on windows without a scrollbar.** Apps
  that draw their own scrollbar — most browser-based and custom-drawn apps —
  gave no way to check the result, so every call came back
  `verifyDelivery.status: "unverifiable"` whether the page had moved a full
  screen or not at all. When there is no other evidence, `scroll` now compares
  the window's pixels before and after and reports
  `status: "delivered"` with `reason: "pixel_delta_observed"` when they changed.
  Treat it as weaker evidence than a scrollbar reading: a window that animates on
  its own — a playing video, a spinner — repaints regardless of your scroll.
  Unchanged pixels still report `"unverifiable"`, because a page already at its
  end looks identical too.

  A related case is a web view embedded in a window that *does* have a scrollbar
  of its own — a page hosted inside a scrollable frame. Scrolling one of those
  used to come back as an outright failure (`ScrollNotDelivered`), because the
  frame's scrollbar had not moved even though the page had. `scroll` now
  compares the embedded view's own pixels and reports `"unverifiable"` instead
  of failing. Not `"delivered"`: an embedded view repaints for reasons that have
  nothing to do with your scroll, and turning that into a success would hide the
  case where the wheel really was swallowed.

## [1.15.1] - 2026-08-24 — The launcher stops hanging when GitHub is unreachable

- **The launcher no longer waits forever on an unreachable GitHub.** Starting
  the server begins by looking up the release that matches your installed
  package version, and nothing bounded that request or the download after it:
  against a connection that accepts but never answers, the launcher would wait
  indefinitely. Hosts that allow a plugin a fixed startup budget — 60 seconds is
  common — reported the server as failing to start on every cold start, even
  when the right release was already installed.

  Both the lookup and the download now give up after 15 seconds of silence. For
  the download that means 15 seconds with no bytes arriving, not a deadline for
  the whole transfer, so a large runtime still installs over a slow connection.
  Set `DESKTOP_TOUCH_MCP_FETCH_TIMEOUT_MS` to change the limit; a value that is
  not a positive number of milliseconds is now ignored with a warning instead of
  turning into an immediate abort.

- **New opt-in: start an already installed release when GitHub is unreachable.**
  With `DESKTOP_TOUCH_MCP_OFFLINE_FALLBACK=1`, a network failure no longer stops
  startup — the launcher runs the copy of your version that is already on disk,
  or, when that version was never installed, the newest older release that
  completed a verified install. It is off by default and changes nothing unless
  you set it.

  GitHub is always contacted first, so a reachable network still re-downloads
  and repairs a damaged install. Answers that are not network failures — a 404,
  the API rate limit, a mismatched integrity hash — still stop startup loudly
  rather than quietly starting an older version. Worth knowing before you turn
  it on: while it is set, a corrupted install of your current version is reused
  instead of being repaired.

  Thanks to @cloga for diagnosing the startup-timeout failure and contributing
  the first version of this fix.

## [1.15.0] - 2026-08-22 — A closed window stops catching clicks; keyboard writes need a destination

- **A window that closes stops catching your clicks.** When an app you had been
  working with went away, its last known rectangle stayed in the window cache
  and kept answering "the click at this point belongs to me" — with no expiry
  and nothing to remove it. Depending on where the point landed you would see
  clicks refused with "coordinates are outside the target window", or worse, a
  click quietly delivered to whatever now occupies that part of the screen.
  Restarting the server was the only thing that reliably cleared it, which is
  why reconnecting appeared to be the fix.

  Two things change. A cached window now stops being a click target once its
  entry ages past the cache lifetime, instead of never. And when a window that
  was already resolved stops reporting a position at all, its entry is dropped
  at that moment, and the click is refused with `Target window rect could not be
  read — the window may have closed` rather than being waved through unchecked.

  An expired entry means "check again", not "unreachable": when a click lands
  somewhere the cache cannot currently account for, the window list is re-read
  once and the click proceeds normally if the window is there. So a window that
  is open and simply has not been looked at for a while stays clickable, and a
  click that is refused has actually been checked rather than merely missing
  from a cache.

  A click that names a window is now refused when the point turns out to be
  inside a different application's window, and the response says which window is
  actually there. It used to be delivered to that other window and reported as a
  success, with the mismatch mentioned only in the server's own log. The same
  applies when the named window is not open at all — the click is refused and
  the response names the window that occupies the point, instead of quietly
  clicking it. A click whose point lands in another window of the SAME
  application still goes through — a dialog the application opened, but also a
  second window of it — so this refusal is about hitting a different program,
  not a different window. A browser window still matches its browser's name
  ("Google Chrome", "Microsoft Edge") even when the page title comes first.

  **What you may notice:** a click that used to land somewhere unintended now
  fails, and tells you either that the target window was replaced or which
  window your coordinates actually fall in. Take a fresh screenshot and carry
  on. A window that is open and has not moved, addressed by a title it still
  carries or by its handle, behaves exactly as before.

  **Not covered by this change:** the separate cache of screenshot-time window
  positions, used to correct coordinates when a window moves between the
  screenshot and the click. It keeps entries for 90 seconds and does not record
  which window they belong to, so a window that closes and reopens can still
  skew that correction until the entry expires. That one is a separate fix.

- **The diagnostic log now records how a terminal window relates to the server
  process itself.** When a write lands in a terminal, it is worth knowing
  whether that terminal is the one this server is running inside — the failure
  mode where a command is typed into your own session instead of the window you
  named. The log now answers that from data rather than from guesswork: at
  startup a `topology_snapshot` record notes the console window this process is
  attached to (if any), whether it owns a console host of its own, and the chain
  of processes it was launched from; then a `keyboard` or `terminal` write that
  resolves to a terminal window appends a `topology_relation` record saying who
  owns that window, whether that owner is the server process or one of its
  ancestors and how far up, and — for a classic console — whether the console
  host's parent is still alive. Records are written for every such destination,
  not only the suspicious ones, so ordinary use produces a usable baseline.
  Reads are not recorded, so a long `terminal(action='run')` does not bury the
  writes under its own polling.

  When a destination does turn out to be owned by this server's own process
  tree, the tool adds a non-blocking warning to its response where it reports
  warnings at all. **Nothing is refused and nothing is retargeted** — the check
  is deliberately imprecise (Windows Terminal hosts several unrelated windows in
  one process, so it can point at a window that is perfectly fine to write to),
  and it exists to measure how often the situation arises, not to guard against
  it. Turn the whole log off with `DESKTOP_TOUCH_DIAGNOSTIC_LOG_DISABLE=1`.

- **The diagnostic log now records how a `windowTitle` was resolved, and where
  the input actually went.** When a `windowTitle` matches more than one window,
  or matches none and a fallback picks a window by process name instead, the
  tool response has never said so — the keystrokes simply arrive somewhere else.
  Each resolution now appends a `resolve` record to the diagnostic log with the
  number of matching windows, the window that was chosen, the runners-up, and a
  flag when the process-name fallback fired; each input dispatch — `keyboard`,
  `terminal`, `scroll` and `desktop_act`'s background writes — appends a
  matching `dispatch_sink` record naming the channel used, the window it was
  addressed to, and the window that was in the foreground at that instant. The
  record is written immediately before the write leaves the process, so a call
  that is refused or fails first is not on record as having sent anything. Records from one tool call share a correlation id, so a
  resolution can be matched to the write it produced even when calls overlap.
  Behaviour is unchanged — nothing is refused or retargeted because of this —
  with one addition: `scroll` with a `windowTitle` that matches several windows
  now returns a `N windows match "…"; using the frontmost` warning on the
  response, the same wording other tools already use.

  **Window titles are hashed by default.** A title can carry a file name, a mail
  subject, or a browser page title, and the diagnostic log is on by default, so
  titles and queries are recorded as a short hash plus their length. Set
  `DESKTOP_TOUCH_RESOLVE_LOG_RAW=1` to record the text in clear alongside the
  hash — useful when reading your own log, and best left off otherwise. The log
  lives at `%USERPROFILE%\.desktop-touch-mcp\logs\diagnostic.log`; set
  `DESKTOP_TOUCH_DIAGNOSTIC_LOG_DISABLE=1` to turn the whole log off.

- **`keyboard` write actions (`type` / `press` / `sequence`) now require a
  destination.** Calls without `windowTitle` or `hwnd` used to land on whatever
  window happened to be foreground at that instant — including a window you had
  just clicked into yourself. They now stop with a typed
  `code:"DestinationRequired"` error and recovery suggestions **before any key is
  sent**, so a missing target costs one retry instead of stray characters in
  your own editor. Passing `hwnd` on its own is enough, even for a window with
  no title. Nothing changes for calls that already name a target, and
  `mouse_*` / `terminal` are unaffected. To deliberately type into the current
  foreground window, set `DESKTOP_TOUCH_REQUIRE_DESTINATION=0`: the stop becomes
  a warning on the response instead — never a silent pass. Setting
  `DESKTOP_TOUCH_AUTO_GUARD=0` still turns the whole guard layer off, this check
  included. A `windowTitle` that is empty or only spaces counts as no target at
  all. A window that has no title can be addressed by `hwnd`, but only while it
  is already the foreground window — keyboard focus and guarding cannot target a
  titleless window yet — and that call comes back with a warning saying the
  input was delivered unguarded.
- **The npm launcher no longer kills the runtime mid-startup when its own stdin
  is already closed at launch.** In closed-stdin environments — CI harnesses,
  one-shot checks like `npx … --help` with input redirected from an empty
  source, or clients that close stdin immediately — the launcher treated the
  end-of-input as a shutdown request and force-stopped the runtime after
  1 second. The runtime needs longer than that just to load its native
  components, so it was terminated before it could even parse its command
  line and the command exited with no output. The launcher now always
  allows the runtime a 10-second startup window measured from launch:
  end-of-input never forces a stop before that window has passed, and
  after it has passed the previous 1-second limit applies as before.
  Interactive use and normal MCP clients (which hold stdin open and shut
  down promptly when their input ends) are unaffected.

## [1.14.3] - 2026-07-30 — large payloads stopped paying a hidden quadratic tax

- **Large clipboard writes no longer stall for seconds.** Passing large text to
  the `clipboard` tool — or large arguments to any tool — paid a hidden cost in
  the internal call-telemetry layer: the argument summary was trimmed to its
  512-byte budget one character at a time, re-scanning the whole remaining text
  after every cut. That quadratic work added about 4 seconds to a
  100,000-character clipboard write and about 40 ms to every 10,000-character
  keyboard or terminal call. The trim now starts from a budget-sized prefix, so
  the overhead is effectively zero at every size: a 100,000-character clipboard
  write dropped from ~5.4 s to ~60 ms end to end. The cost had been there since
  the telemetry layer shipped — it only became visible once the native clipboard
  path made 100,000-character writes possible.
- **Waiting on a terminal command no longer spends a quarter of its time
  re-hashing unchanged output.** While `terminal(action='run')` waits for
  completion, it re-locates its output baseline every 200 ms by hashing
  candidate positions in the terminal text. On a well-filled terminal that
  re-location cost ~50 ms per poll — about a quarter of the wait went into
  re-scanning output that had not changed. The scan result is now cached per
  exact (output, baseline) pair: an idle poll tick costs microseconds, and a
  full re-scan runs only when the output actually changed — which is exactly
  when it is needed. The same cache serves keyboard delivery verification
  against large editor windows.
- **Very large internal replies parse in one pass.** A big reply crossing the
  helper-process pipe in many chunks (for example a large UI-automation tree)
  was re-scanned from the start on every chunk; reading the pipe buffer in a
  single pass took a 4 MB reply from ~70 ms to ~3 ms.

## [1.14.2] - 2026-07-30 — clipboard goes native: faster, and no more antivirus false positives

- **Clipboard operations no longer launch PowerShell — and no longer trip antivirus.**
  The `clipboard` tool and clipboard-based typing (`keyboard(action='type')` with
  `use_clipboard`, including the automatic promotion for non-ASCII text, and the
  terminal clipboard-paste path) now talk to the Windows clipboard natively. The old
  implementation spawned `powershell.exe` with an inline base64 decode — a pattern
  Windows Defender could flag as `Trojan:Win32/Commando.A!ml` and kill mid-operation,
  a false positive that aborted clipboard calls at random. The native path removes
  that pattern entirely and is dramatically faster: a `clipboard` write's typical
  latency drops from ~350 ms to ~4 ms, and its worst case from seconds of
  antivirus-scan latency to milliseconds. The `clipboard` tool also delivers its
  documented 100,000-character write limit now — its PowerShell path failed opaquely
  past roughly 12,000 characters. PowerShell remains only as a fallback on builds
  without the native addon; on those builds, `clipboard` writes above the fallback's
  real ~12,000-character limit report a clear
  `code:'ClipboardWriteTooLargeForFallback'` error instead of failing cryptically.
  Every response reports `backend:'native'|'powershell'` — the implementation that
  served the call.
- **Typing via clipboard now restores your clipboard faithfully — and says what it did.**
  Clipboard-based typing saves your clipboard, pastes the text, then puts your content
  back. Previously the save step mangled multi-line clipboard content (it came back
  with altered line structure), and the restore ran even when it could clobber
  something another application had just copied. The restore is now race-checked and
  byte-faithful, and the result reports what happened under `hints.clipboard` (on a
  failed call, the same block appears under the error's `context.clipboard`): whether
  your clipboard was put back (`restored`) and, when it was not, exactly why — the
  call never replaced your clipboard in the first place (`untouched`), another
  application wrote to the clipboard mid-call so restoring would have overwritten it
  (`restoreSkippedRace`), the saved content is larger than the fallback can put back
  (`restoreSkippedTooLarge`), the save itself failed so there was no snapshot to
  restore (`restoreUnavailable`), or the restore ran and failed
  (`restoreFailedReason` — the one case that can leave the clipboard empty). If
  none of these appear — a rare write or clipboard-timeout failure — assume the
  clipboard still holds the pasted text. Non-text clipboard formats
  that could not be preserved are listed in `skippedFormats`.

## [1.14.1] - 2026-07-28 — screenshots work on every monitor, not just the primary one

- **`screenshot(displayId=…)` and `screenshot(region=…)` now capture any monitor.**
  On a setup with a second monitor placed left of or above the primary, both failed
  outright with `screenshot failed: Error: x coordinate outside of display` — the
  capture library validated absolute coordinates against the primary monitor's size,
  so every other monitor was unreachable and negative desktop coordinates were
  rejected on principle. Screen capture now reads the whole desktop directly, so the
  coordinates `screenshot(detail='meta')` reports are the coordinates you can capture,
  negative ones included, and a region may span the seam between two monitors.
- **Three things that failed quietly on those monitors now work.** `scope_element`
  padded its capture region by clamping to `(0, 0)`, which on a left-hand monitor
  pulled the shot onto the primary one and returned a picture of somewhere else as if
  it were the element; `workspace_snapshot` dropped thumbnails for windows there; and
  `scroll(action='capture')` could not stitch a page on them. All three read through
  the same corrected path now.
- **A capture that cannot be taken says so.** A region that cannot be captured comes back
  as `RegionOutsideCapturableBounds`, whose message separates three cases: the region is
  on no monitor (stale coordinates — take a fresh screenshot), it overlaps a monitor but
  runs past the edge of the screen area (the coordinates are fine, the region is too big
  — ask for a smaller one or capture the window itself), or this server can only capture
  the primary monitor — and in that last case the message says whether capturing the window
  itself with `screenshot(windowTitle=…)` still works here, because whole-screen capture and
  single-window capture are separate parts of the module and a server can end up with one
  but not the other. Where it does not work, the message says to move the window onto the
  primary monitor or reinstall instead of sending you down a route that would fail again.
  A capture Windows refuses (locked
  screen, UAC prompt, disconnected remote-desktop session) comes back as
  `CaptureBackendFailed`. Both carry recovery steps, and both are recorded in the
  diagnostic log with the requested region — including on the paths that continue
  silently without an image, where previously nothing was written down at all.
- **Window captures no longer show leftover noise where nothing was drawn.** When a window
  hangs off the edge of the screen, or Windows draws only part of it, the areas the
  capture could not fill were left as whatever happened to be in memory — random coloured
  pixels rather than the empty margin you would expect. Those areas now come back black
  every time, so two captures of an unchanged window are identical. The warning that tells
  you an image came back blank depends on this, and it now fires when it should instead of
  being thrown off by the noise. (This applies to the normal capture path; it does not
  apply if you have set `DESKTOP_TOUCH_CAPTURE_BACKEND=nutjs`, described below, which uses
  the older path.)
- **New: `DESKTOP_TOUCH_CAPTURE_BACKEND`.** Set it to `nutjs` to force the previous
  capture path, which reads the primary monitor only. It exists for isolating a capture
  problem; leave it unset for normal use. The backend is chosen once at startup, so a
  change needs a server restart.
- Unchanged on purpose: `screenshot()` with no region is still the primary monitor with
  no origin offset. It was tempting to widen it to the whole desktop, but that would
  change the size, the coordinate origin and the token cost of every screenshot for
  everyone with more than one monitor. Ask for a `displayId` or a `region` to capture
  anything else.

## [1.14.0] - 2026-07-26 — the emergency stop guards the primary-monitor corner only, and never stops silently

- **The failsafe corner is now the top-left of the primary monitor only.** The trigger
  zone had no lower bound, so on multi-monitor setups with a monitor left of or above
  the primary, the zone silently expanded into a full-height/width band (or the whole
  monitor) — parking the cursor on a title bar could kill the server. Negative
  virtual-screen coordinates no longer trigger the stop. If the cursor dwells in an
  area that used to trigger it, a one-time notification explains where the real
  corner is.
- **The emergency stop only exits the server while a tool call is running.** When the
  server is idle it now stays up and refuses new tool calls until the cursor leaves the
  corner, instead of tearing down the whole MCP session (stdio cannot reconnect).
  Background credential autofill (`key_locker`) is cancelled before any of its dialogs
  open; it does not pick up again by itself, so move the cursor away from the corner
  and run the command again.
- **A stop is no longer silent.** Every trigger writes a diagnostic log entry with the
  cursor coordinates. A Windows balloon appears when the server exits, when a tool call
  is refused, and — in the rare case where the running call finished first and the exit
  was stood down — as a follow-up that corrects the earlier one. Arming the stop while
  nothing is running is recorded in the log only, so resting the cursor in the corner
  does not spam notifications.
- **Long balloon notifications no longer end mid-word.** Windows caps a balloon tip at 255
  characters of body and 63 of title, and silently drops everything past that — so a long
  `notification_show` message simply stopped, with no sign it had been cut. Over-long text is
  now shortened with a trailing "…" so you can tell something was left out, and the failsafe's
  own notifications were rewritten to fit.
- Docs: the failsafe was still described as "immediately terminate" from the pre-1.7.2
  era; README (en/ja), SECURITY.md and the MCP server instructions now describe the
  500ms dwell, the primary-monitor corner, and `DESKTOP_TOUCH_FAILSAFE_HOLD_MS`.

Nothing to configure: no new environment variables; defaults are unchanged
(10px corner, 500ms dwell).

## [1.13.1] - 2026-07-26 — failures now carry recovery advice you can actually find

### Changed

- **If you branch on the `code` field of a failure, some values changed.** The fixes
  below replace the generic `ToolError` with the specific code for that failure, so
  failures that used to arrive as `ToolError` now arrive as `ForegroundFlashRequiresTarget`,
  `ForegroundFlashUnsupported`, `ForegroundFlashFailed`, `TabDragBlocked`,
  `CrossWindowDragBlocked` or `WindowNotFound`. One existing code also changed:
  `keyboard` with `method:'background'` returns `WindowNotFound` instead of
  `BackgroundInputUnsupported` when the window title matched nothing. Detail fields
  that used to sit under `context.context` now sit directly under `context`.

### Fixed

- **Error responses now put recovery advice where it can be found.** Several failures
  used to come back as the generic code `ToolError` with no top-level `suggest` list,
  because their recovery hints had been written into the `context` detail object where
  nothing reads them. They now return their own typed codes with recovery steps in the
  top-level `suggest` field:
  - `ForegroundFlashRequiresTarget` — `method:'foreground_flash'` was called without a
    target window; pass `windowTitle` (or `hwnd`), or use `method:'foreground'` to type
    into whatever is already focused.
  - `ForegroundFlashUnsupported` — the target window cannot accept the flash-paste
    channel. `context.reason` says why (`chromium`, `uwp_sandboxed` or `class_unknown`);
    `method:'foreground'` is the usual fallback.
  - `ForegroundFlashFailed` — the flash-paste sequence did not complete.
    `context.reason` says where it stopped, and the suggestions are keyed to it, because
    the recoveries are mutually exclusive: a rejected input (a newline, or text over the
    paste threshold) needs different input rather than a retry, a clipboard failure needs
    `method:'foreground'`, contention usually clears on one retry, some reasons leave the
    target window in front so the window you were using has to be restored, and after
    `foreground_restore_failed` the paste had already been sent, so reading the target
    beats resending it. The error message now starts with `ForegroundFlashFailed:`
    followed by the reason — previously the bare reason string was the whole message.
  - `TabDragBlocked` / `CrossWindowDragBlocked` — the `mouse_drag` safety gates that
    stop accidental tab tear-offs and cross-window drags. Pass `allowTabDrag:true` /
    `allowCrossWindowDrag:true` when the drag is intentional.
- **Failures whose message is only their code name keep that code.** Some failures
  write only `WindowNotFound` (for example) as their message, and the classifier
  matched prose like "window not found", so those came back as the generic `ToolError`
  with no suggestions. Any code that has suggestions registered is now recognised in
  that compact form too.
- **A failure's declared code is no longer overridden by words in its detail.** When
  an error message names its code up front but the detail happens to contain a word
  the classifier scans for — for example `WindowNotFound: hwnd "timeout" is not a
  valid integer`, where "timeout" is the literal argument that was passed — the
  failure used to come back as `UiaTimeout` with wait-and-retry advice, which cannot
  fix a malformed argument. Any declared code that has suggestions registered now
  wins, so the suggestions match the actual failure.
- **Failure details are no longer double-nested.** In 22 failure responses across the
  `keyboard`, `terminal`, `clipboard` and `browser_eval` tools, detail fields that used
  to render as `context.context.<field>` (for example `context.context.sent`) now render
  flat as `context.<field>`, matching every other failure in the server.
- **`keyboard` with `method:'background'` now says so when the window doesn't exist.**
  When no window matched `windowTitle`, `keyboard:type` and `keyboard:press` returned
  `BackgroundInputUnsupported` — advice about apps that reject background input, which
  could never fix a wrong title. They now return `WindowNotFound`, whose suggestions
  (try a shorter partial title, run `desktop_discover`, focus the window first) actually
  apply. A window that exists but rejects background input still returns
  `BackgroundInputUnsupported`.

## [1.13.0] - 2026-07-25 — multi-monitor: acting on a window that isn't focused, and mouse input that reaches every monitor

### Fixed

- **`desktop_act` no longer refuses elements just because their window isn't the focused
  one.** For elements found visually (OCR / screen recognition — anything without an
  accessibility tree, such as remote-desktop sessions, games and canvas apps), the check
  that decides "is this still on screen?" compared the element against whatever window
  happened to be in the foreground. On a multi-monitor desktop that is usually a different
  window, so the action came back `ok:false` with `entity_outside_viewport` even though the
  element was plainly visible. The check now compares against the window the element was
  actually discovered in, and re-running `desktop_discover` is no longer needed to work
  around it.
- **A minimised or hidden window now reports why, instead of looking like a scrolling
  problem.** When the window an element came from is minimised or hidden, nothing is drawn
  at the coordinates it was found at. `desktop_act` returns the new reason
  `origin_window_not_visible`, whose recovery is `focus_window(windowTitle)` followed by
  `desktop_discover` — previously this surfaced as `entity_outside_viewport`, whose advice
  ("scroll it into view") could never succeed for a minimised window.

### Added

- **Mouse input now works on every monitor.** `mouse_click`, `mouse_drag`, `scroll`,
  `browser_click`, and the mouse route inside `desktop_act` can move the cursor to any
  connected monitor, including monitors placed left of or above the primary one. Previously
  the underlying input library silently pulled such a point into the primary monitor, so a
  click meant for a second monitor reported success while clicking whatever sat at the
  pulled-in position. Cursor movement now uses a built-in Windows input path that places the
  cursor exactly and confirms it arrived before clicking. Movement speed settings
  (`DESKTOP_TOUCH_MOUSE_SPEED`, the per-call `speed` parameter) are unchanged.

### Changed

- **A click that cannot be delivered now fails with a typed error instead of landing
  somewhere else.** `CoordinateOutsideReachableBounds` means the point is not on any
  monitor — usually coordinates that went stale because the window moved or closed, so
  re-running `desktop_discover` fixes it. The new `CursorPlacementBlocked` means the point
  was fine but the pointer could not be placed there: another app is holding the cursor
  (common in full-screen games), the session is not interactive right now (a disconnected or
  locked remote-desktop session), or a monitor was added or removed a moment ago. Nothing is
  clicked in either case, and `desktop_act` reports them as
  `reason:"coordinate_outside_reachable_bounds"` and `reason:"cursor_placement_blocked"`.
  **This is a behaviour change**: both cases previously reported success after clicking the
  wrong place. `click_element` invokes an element through the accessibility API without
  moving the cursor and is unaffected. On an installation running without its built-in
  Windows input module, mouse input falls back to the primary monitor only and the error
  message says so.

## [1.12.4] - 2026-07-22 — terminal: run accepts a pane handle, and clearer help when a pane handle is mistyped

### Added

- **`terminal({action:'run'})` now accepts a `paneId`, matching `read` and `send`.** You can run a
  command and wait for its output in one call against a Key Locker pane opened with
  `key_locker({action:'launch_console'})` — just pass the `paneId` it returned. `run` keeps
  targeting that exact pane for the whole call even if the command changes the window title (for
  example, an `ssh` login that renames the console to `user@host`), so a login flow no longer loses
  track of the pane partway through.

### Changed

- **`key_locker({action:'launch_console'})` now returns a short `hint` naming the field to use.**
  The result reminds you to drive the pane with the returned `paneId` (not its `windowTitle`) so
  credential autofill stays wired to the right pane.

### Fixed

- **A mistyped pane handle now gets an error that points the right way.** If you passed a
  launch_console *window title* (`dtm-locker-console-…`) where a `paneId` belongs, `terminal` used
  to reply with a generic "window not found" hint that steered you toward window-title search — the
  wrong direction. It now recognizes the mix-up and tells you to pass the `paneId` field (and warns
  that driving a locker pane by window title can leave credential autofill un-armed). Lost the
  paneId? Re-run `launch_console` to get it back.
- **A `run` against a Windows Terminal pane whose tab was closed now ends promptly.** Closing the
  tab while its host window stayed open could previously make the run wait out its full timeout
  before reporting the pane was gone; it now detects the closed pane and reports `window_closed`
  right away. An inactive (not closed) tab still just pauses until you switch back to it.

## [1.12.3] - 2026-07-18 — Key Locker: Windows Terminal autofill, and SSH autofill targets the exact endpoint

### Added

- **Key Locker can now autofill in a Windows Terminal tab, not just a separate console
  window.** `key_locker({action:'launch_console'})` now opens a new tab in your current Windows
  Terminal window by default and returns a `paneId` for it; drive your command into it with
  `terminal({action:'send', paneId})` exactly as before, and a bound credential is filled when
  the prompt appears — all in the terminal you already use, no extra window. If Windows Terminal
  is not installed, pass `host:'classic'` (the tool also suggests this in the
  `KeyLockerWtUnavailable` error) to open the previous dedicated classic console window instead.
  Autofill and terminal reads for a Windows Terminal tab operate while that tab is the **active**
  tab — switching to another tab safely pauses them (your credential is never typed into the
  wrong pane), and they resume when you switch back.

### Changed

- **A launched pane is now identified by the shell process it started, not by its window.** This
  makes autofill robust against Windows reusing a process id after the shell exits — the locker
  will not type a secret into an unrelated process that happened to inherit the old id. Existing
  classic-console `paneId`s are unchanged; a Windows Terminal tab uses a new self-describing
  `wt:…` handle. No action is needed on your part.

### Fixed

- **SSH credential autofill now honors options written *after* the destination — a security
  fix.** A command like `ssh user@host -p 2222` — with the port (or `-l user`, `-F file`, `-o …`)
  placed after the destination rather than before it — was parsed as if that option were not
  there. The locker then resolved the *wrong* endpoint (port 22 instead of 2222, or the default
  user instead of `-l someone`) and could match a credential you had saved for a **different**
  host, user, or port — then offer that secret at the prompt of the server you actually reached.
  Autofill now parses the command line the way OpenSSH itself does, honoring options wherever they
  appear, so a stored secret is only ever offered to the exact endpoint it was saved for. And when
  a command is ambiguous enough that its target cannot be determined with confidence, the locker
  now declines to autofill rather than guessing. No change is needed to your saved credentials.

## [1.12.2] - 2026-07-16 — Fix: garbled (mojibake) CJK / Japanese output in Key Locker consoles

### Fixed

- **The Key Locker console now decodes UTF-8 program output correctly.** On a system whose
  default console code page is not UTF-8 — for example a Japanese Windows install (code page
  932) — a command that prints UTF-8 text (a database CLI, `git`, or any modern tool) showed up
  as garbled characters (mojibake) in the console opened by
  `key_locker({action:'launch_console'})`, and `terminal({action:'read'})` returned that same
  garbled text — so the assistant could not read Japanese/CJK output either. The launched console
  now sets its output encoding to UTF-8 at startup, so UTF-8 output (including CJK / Japanese)
  both renders on screen and reads back correctly. This changes only how program output is
  decoded for display; credential autofill and all other behavior are unchanged.

## [1.12.1] - 2026-07-09 — Fix: the documented SSH-key-passphrase URI form was rejected

### Fixed

- **`key_locker` documented an SSH-key-passphrase binding URI the parser rejects.** The tool
  description and error hints showed `sshkey://SHA256:…`, but the URI grammar defines `sshkey`
  as an opaque form without `//` — so copying the documented example into
  `key_locker({action:'save'})` always failed with `MalformedUri`. All published strings now
  show the accepted form **`sshkey:SHA256:…`**, and the `MalformedUri` error hint now spells
  out the fix ("no `//` after the scheme") for anyone who types the old form. Behavior is
  unchanged — `ssh://`, `sudo://`, and `https-cred://` bindings were never affected, and
  previously saved bindings keep working.

### Docs

- The README now has a dedicated Key Locker section — the save → `launch_console` →
  `terminal send` flow with a copy-paste example, the security model, and the supported
  binding URI forms.

## [1.12.0] - 2026-07-08 — Key Locker: the terminal autofills your SSH / sudo passwords

### Added

- **Key Locker — save a credential once, and the terminal fills it in when a command
  prompts for it.** Running `ssh user@host` or `sudo …` normally stops at a hidden password
  prompt that an assistant can't safely type into. Key Locker stores your SSH key passphrases
  and sudo / login passwords encrypted on your machine (Windows DPAPI, current user) and fills
  them automatically when a bound command reaches its prompt — the secret is entered once into
  the locker's own secure dialog and is never shown to the assistant or sent over the wire.

  How to use it:
  - `key_locker({action:'save', uri:'ssh://user@host:22'})` opens a secure dialog to store the
    secret (the first save also shows a one-time enable confirmation). Supports `ssh://`,
    `sudo://host/user`, `https-cred://host`, and SSH key passphrases.
  - `key_locker({action:'launch_console'})` opens an autofill-capable console and returns its
    `paneId`; run your command into it with `terminal({action:'send', paneId, input:'ssh …'})`
    and the password is filled when the prompt appears.
  - Autofill only works in a console opened by `launch_console` (a pre-existing terminal is
    never touched). It's a classic Windows console you can also see and type into, so you can
    take over at any prompt.
  - `list` / `status` / `forget` / `set_policy` manage saved credentials; by default every
    autofill asks you to confirm (opt a binding out with `set_policy`).
  - Windows only. Disable the whole feature with `DESKTOP_TOUCH_DISABLE_KEY_LOCKER=1`. An `ssh`
    save needs the host key already in known_hosts (connect to the host once first).
- **Target a terminal by `paneId`.** `terminal` `read` / `send` now accept an optional `paneId`
  (the decimal window handle returned by `key_locker launch_console`) as an alternative to
  `windowTitle`. It targets that exact window even after its title changes — e.g. an `ssh` login
  that renames the window to `user@host` — so a follow-up `send`/`read` still reaches the same
  pane.

### Notes

- Key Locker's credential helper is an unsigned executable, so on some machines Windows
  SmartScreen or antivirus may show an "unknown publisher" warning the first time it runs. This
  is expected — the helper ships with desktop-touch-mcp and runs locally on your machine; you
  can allow it to proceed. Code signing is planned for a future release.

## [1.11.0] - 2026-06-28 — Screenshots cost a fraction of the tokens, capture real pixels from GPU-rendered & occluded windows, plus tools to manage the cache

### Added

- **GPU-rendered and occluded windows now capture real pixels instead of black.**
  Hardware-accelerated windows — Chrome / Edge, Electron apps (VS Code, Slack,
  Discord), and many WinUI / game windows — often came back as a black rectangle
  because the classic capture path can't read their GPU-composited surface, and
  the on-screen fallback can only grab a window that isn't covered by another.
  `screenshot` now adds a Windows.Graphics.Capture path that reads the same
  composited surface the desktop shows, so those windows (including ones sitting
  behind others) capture their actual contents. It's used automatically:
  `mode='background'` captures eligible visible windows through it, and a normal
  `screenshot` that comes back black is retried through it before any fallback —
  no new options to set. Minimized, hidden, and off-desktop windows keep using
  the existing path (they have no live composited surface to read). The on-disk
  cache and by-ref links are unchanged — this only changes *what* gets captured,
  not how the image is returned.
- **A clear signal when a window genuinely can't be captured.** If every capture
  method still returns an all-black frame — typical of DRM-protected video, a
  secure-desktop / UAC prompt, or a hardware-overlay surface — `screenshot` now
  says so explicitly (a `captureBlocked` hint plus a warning) instead of quietly
  handing back a black image as if it were the real window. The wording is
  deliberately careful: an all-black result can also just be a genuinely black
  window (a dark terminal, a letterboxed video), so it asks you to treat the
  image as unverified rather than asserting the content is protected.
- **By-ref screenshots (big token saving).** `screenshot` and the other visual
  results — Set-of-Mark (SoM) element overlays, diff-mode frames, scroll captures, workspace
  snapshots, and `desktop_act`'s changed-region crop — are now handed back as a
  cheap link, `screenshot://by-ref/{id}`, to an image saved on disk, instead of
  inlining the full picture into the conversation every time. The agent spends
  tokens on the pixels only when it actually opens the link, so routine
  "look, act, confirm" loops get much cheaper while the image stays one click
  away. Opening a link (resources/read) still returns the exact bytes as before.
- **Two new tools to see and tidy that on-disk cache (now 31 tools total):**
  - `screenshot_query` — list the screenshots already saved *without* re-reading
    any pixels: each capture's link, size, dimensions, timestamp, and tag, plus
    whole-cache totals. Filter by tag / window / time, page through results, and
    re-open a specific earlier shot. It never reveals a filesystem path.
  - `screenshot_gc` — reclaim space by retention policy (newest N, a byte budget,
    or an age). Defaults to a dry run that only lists what would go; a real delete
    needs both `dryRun:false` and `confirm:true`.
- **Safe to run several AIs/processes on one PC against the same cache.** Captures
  are stored as independent files with no shared index, so concurrent use can't
  corrupt the cache, and an "eviction floor" guarantees a link you were just
  handed survives long enough to open even if another process is busy capturing.

### Changed

- **The screenshot cache bounds itself automatically:** newest 200 captures,
  under 256 MB, trimmed oldest-first as new shots arrive. Tune or disable it with
  `DESKTOP_TOUCH_SCREENSHOT_MAX_COUNT` / `_MAX_BYTES` / `_MAX_AGE_MS` /
  `_AUTOPRUNE` / `_MIN_EVICT_AGE_MS`.

### Fixed

- **On locked-down machines** where the usual cache folder can't be created or
  written (e.g. corporate policy blocking new folders under your profile), the
  server now automatically falls back to a writable temporary folder instead of
  silently giving up on the disk cache and inlining every screenshot. Pin the
  location with `DESKTOP_TOUCH_SCREENSHOTS_DIR`.

### Removed

- **The long-deprecated `DESKTOP_TOUCH_ENABLE_FUKUWARAI_V2` opt-in flag is gone.**
  It hasn't had any effect since v0.17, when the discover-then-act tools
  (`desktop_discover` / `desktop_act`) became the default, and the server no
  longer prints a startup warning when it sees it. If it's still in your config
  you can safely delete it. To turn that tool surface off, the
  `DESKTOP_TOUCH_DISABLE_FUKUWARAI_V2=1` kill switch is unchanged.

### Thanks

- Huge thanks to [@licat2023](https://github.com/licat2023) — the ideas behind
  all three of this release's headline areas came from their proposals: returning
  screenshots by reference to save tokens, capturing GPU-rendered and occluded
  windows with Windows.Graphics.Capture, and the housekeeping that retired the
  dead `DESKTOP_TOUCH_ENABLE_FUKUWARAI_V2` flag. The shipped versions were built
  fresh for this release, but the ideas — and the push to tackle them — are
  theirs. 🙏

## [1.10.4] - 2026-06-15 — Updated bundled image library

### Changed

- **Updated the bundled image library (sharp) to 0.35.x.** `screenshot` and the
  other tools that return or process images use sharp to encode and resize the
  pictures they hand back. This release ships the newer sharp, which brings the
  latest upstream image-codec and security fixes for that step. There are no
  changes to any tool's options or behavior — screenshots look and work exactly
  as before. Routine maintenance updates to build-time tooling are included as
  well and have no effect on how the server runs.

## [1.10.3] - 2026-06-12 — OCR follows your system language, and first-run downloads are more reliable

### Fixed

- **The text recognition (OCR) used by `screenshot`, `terminal`, and `scroll`
  now follows your Windows display language instead of always assuming
  Japanese.** Previously these tools handed a hardcoded `ja` to the Windows OCR
  engine, so on an English — or any non-Japanese — system, reading on-screen or
  terminal text could mis-recognize characters or fail to find words that were
  clearly visible. The language is now detected from your OS preferred language
  on each call (for example `en`, `zh`, or `ja`), so OCR matches your actual
  desktop out of the box. You can still pin a specific language per call with the
  existing `ocrLanguage` (screenshot/terminal) or `language` (scroll) option, and
  it falls back to English only when the system locale can't be read.

- **First-run downloads are more reliable on shared or rate-limited networks.**
  The very first `npx -y @harusame64/desktop-touch-mcp` calls the GitHub Releases
  API to locate the Windows runtime zip. On a shared public IP — CI runners,
  office NAT, a busy network — the anonymous GitHub limit of 60 requests/hour
  could already be used up by other traffic, and the download would fail before
  it started. The launcher now sends a GitHub token when `GITHUB_TOKEN` or
  `GH_TOKEN` is present in your environment, raising the limit to 5,000
  requests/hour. No token is needed for ordinary use on a home connection.

### Added

- **New environment variable `DESKTOP_TOUCH_MCP_ALLOW_UNVERIFIED` (development
  only).** The published npm launcher always ships a real SHA256 and verifies the
  runtime zip before running it, so end users never need this. If you run the
  launcher straight from a source checkout — where the integrity hash is still a
  placeholder — set `DESKTOP_TOUCH_MCP_ALLOW_UNVERIFIED=1` to skip that
  verification. Without it, an unfinalized launcher now refuses to run an
  unverified runtime rather than starting one silently.

### Thanks

- Huge thanks to [@licat2023](https://github.com/licat2023) for contributing both
  the OCR system-language detection and the `GITHUB_TOKEN` / `GH_TOKEN` support
  for first-run downloads, and for suggesting the CI hardening that shipped
  alongside them. 🙏

## [1.10.2] - 2026-06-07 — `mouse_click` homing correction now works after a window moves

### Fixed

- **`mouse_click` now correctly re-aims at a window that moved since your last
  screenshot.** When you pass `windowTitle` (so the click can auto-focus and
  track the window), homing is meant to detect that the window shifted and offset
  your click coordinates by the same amount. A logic bug disabled this whenever a
  `windowTitle` was supplied: the window's pre-move position was overwritten
  before the offset was computed, so the correction collapsed to zero and the
  click landed at the stale coordinates. Now the screenshot-time position is
  preserved in a separate cache that focusing or docking the window can't clobber,
  so clicks land on target even if the window was moved, docked, or brought to the
  front between your screenshot and the click. This also covers the common flow of
  `screenshot(dotByDot=true, windowTitle=…)` → `mouse_click(…, windowTitle=…)`.

## [1.10.1] - 2026-06-06 — `browser_click` recovers from hidden duplicate elements

### Fixed

- **`browser_click` with a CSS selector now clicks the visible element when the
  page also has a hidden duplicate that matches the same selector.** On many
  single-page apps (Google Search Console, Material UI and similar React sites) a
  button can share its selector — often the same `aria-label` — with a hidden,
  zero-size copy that appears first in the DOM. Previously `browser_click` matched
  that hidden copy and failed with `Element has zero size (hidden or not
  rendered)`, forcing a fallback to scripting the click by hand. Now, when the
  first match is hidden/zero-size, `browser_click` automatically retargets to the
  visible, clickable element that matches the selector. If more than one visible
  element matches, it stops and returns the candidates so you can disambiguate —
  it never guesses. Behavior is unchanged whenever the first match is already
  visible. Pass `scrollIntoView: true` and the rescue will also scroll an
  off-screen visible match into view before clicking.

## [1.10.0] - 2026-06-06 — `desktop_act` can bundle a result preview on visual-only targets

### Added

- **`desktop_act` can now return a post-action `roiCapture` on visual-only
  targets** (experimental). When you act on a target the accessibility tree
  cannot describe — an Electron or PWA app, a game or other custom-drawn canvas,
  or a Remote Desktop window — a successful act can bundle a `roiCapture`:

  - `somImage` — a base64 PNG crop of just the region that changed (not the whole
    window), so you can *see* the result of your action;
  - `entities` — a lightweight, read-only preview of the labels/controls now
    visible in that region;
  - `roi` / `source` — where the crop came from.

  This lets an automation **confirm the result and find its next target in a
  single call**, instead of following every act with a separate `desktop_state`
  and `screenshot`. Control it with the new `returnCapture` option:
  `"on-change"` (the default for visual-only targets — attaches only when the
  screen actually changed), `"always"`, or `"never"`. The preview `entities`
  carry no lease — re-run `desktop_discover` to act on one. Structured targets
  (Chrome/Edge via the DevTools Protocol, accessibility-rich native windows)
  never receive a `roiCapture`; there, keep using `desktop_state` and
  `desktop_discover`, which are cheaper and exact.

## [1.9.2] - 2026-05-25 — Terminal send now runs commands in conhost PowerShell

### Fixed

- **`terminal` action=send into a conhost PowerShell window now actually runs the
  command.** Previously, sending to a classic console host (conhost — not Windows
  Terminal) running PowerShell would TYPE the command onto the prompt but never
  press Enter, leaving the line unexecuted with a stray `m` appended (the Enter
  was delivered as a character that the PowerShell line editor renders literally
  instead of accepting the line). The Enter is now sent as a real key press, so
  the command runs. bash and cmd were unaffected and keep working. This also fixes
  the related case where `terminal` action=run with `until:{mode:'exit'}` could
  time out against a local conhost PowerShell. Completes the conhost reliability
  work started in 1.9.1.

## [1.9.1] - 2026-05-25 — Reliable terminal send into classic console (conhost) windows

### Fixed

- **`terminal` action=send now delivers multi-line and long commands into conhost
  windows reliably.** When sending to a classic Windows console host (conhost —
  e.g. PowerShell, cmd, or an SSH session in the legacy console, not Windows
  Terminal) with the default `method:"auto"`, the text is now pasted in a single
  atomic operation instead of being typed character-by-character. This fixes two
  failures that hit interactive raw-mode sessions (`ssh -tt`, `vim`, a language
  REPL): characters were dropped from long or multi-line commands, and
  `method:"foreground"` (Ctrl+V) was silently ignored while the console was in
  raw/VT input mode. Credential prompts (password / passphrase / sudo) keep using
  the keystroke path so a secret is never placed on the clipboard, and an input
  ending in multiple blank lines (e.g. a REPL block terminator) keeps every
  trailing newline. If the native paste is unavailable the previous keystroke
  behaviour is used automatically — no configuration change required.

## [1.9.0] - 2026-05-24 — Browser tools can target by meaning (not just CSS selectors) and detect modal dialogs

### Added

- **`browser_click` now stops instead of clicking through a modal dialog.** When
  the element you target is covered by a real modal dialog blocking the page,
  `browser_click` (both `selector` and `by`/`pattern` modes) returns
  `code:'BrowserModalBlocking'` with `context.blockingElement` (`{name, role}`)
  rather than landing the click on the dialog's backdrop. The recovery is in the
  hint: dismiss the dialog (its close/cancel button, or send Escape via
  `keyboard`) and retry — or act on the dialog's own contents, which are not
  blocked. A plain navigation drawer is not treated as blocking (same detection
  as the `browser_overview` `modal:` section). Semantic (`by`/`pattern`) clicks
  already return the post-click `hints.verifyDelivery` observation, same as
  `selector` mode.

- **`browser_overview` now tells you when a real modal dialog is blocking the
  page.** Its output includes a `modal:` section: `isModal`, the blocking dialog's
  `blocker` (`name` + `role`) when there is one, and the `signals` it was judged
  on. It distinguishes a true modal (an `aria-modal` / `alertdialog` / native
  `showModal()` dialog, or a dialog backed by a page-locking backdrop) from a
  plain side **navigation drawer**, which is no longer mis-reported as a modal —
  the long-standing trap where a `[role="dialog"]` selector matches an open
  nav drawer. The section is always present (`isModal:false` when nothing is
  blocking), so it is a reliable signal to check before deciding a click was
  swallowed by an overlay.

- **`browser_fill` can target inputs by meaning, not just CSS selectors.** Like
  `browser_click`, you can now pass `by` + `pattern` instead of a `selector` to
  fill a field by what identifies it — most useful with `by:'ariaLabel'`
  (`browser_fill({by:'ariaLabel', pattern:'Email address', value:'a@b.com'})`).
  The server resolves to a **single** field and fills it through the same
  React/Vue-compatible path as selector mode (native setter + input/change
  events, with post-fill value verification). It refuses to guess: when several
  fields match it stops with `code:'BrowserAmbiguousTarget'` (candidate list +
  hints); when the match resolves to something that is not a fillable
  input/textarea/contenteditable it stops with `code:'BrowserNoActionableTarget'`.
  Optionally add `role` and `scope` to narrow. Provide EITHER `selector` OR
  `by`+`pattern` (not both); selector mode is unchanged.

- **`browser_click` can target elements by meaning, not just CSS selectors.**
  Instead of a `selector`, you can now pass `by` + `pattern` to click an element
  by what it *is* — handy for dynamic-class single-page apps where stable CSS
  selectors are hard to write:
  - `by:'text'` — visible text (`browser_click({by:'text', pattern:'Save'})`)
  - `by:'role'` — ARIA/implicit role (e.g. `pattern:'button'`)
  - `by:'ariaLabel'` — the accessible label
  - `by:'regex'` — a regular expression over the text

  The server resolves your description to a **single** clickable element. If the
  text you name sits inside a label or icon, it automatically clicks the real
  button around it (up to 3 levels up). It only clicks when the target is
  unambiguous and actually reachable — an element hidden behind an overlay,
  off-screen, or disabled (including via a disabled `<fieldset>`) is never
  clicked. When several elements match, it **stops** and returns
  `code:'BrowserAmbiguousTarget'` with a short candidate list and hints for
  narrowing down; when matches exist but none is clickable it returns
  `code:'BrowserNoActionableTarget'`. It never guesses between look-alikes.
  - Narrow further with `role` (`by:'text', pattern:'Save', role:'button'`) — the
    `role` is matched against the real clickable target, so it still works when the
    visible text sits inside a child element of the button (common in SPAs) — or a
    `scope` CSS container.
  - The existing `selector` mode is unchanged — pass either `selector` **or**
    `by`+`pattern`, not both.

- **`browser_click` can scroll an off-screen target into view for you.** Pass
  `scrollIntoView:true` and, when the element is outside the visible viewport,
  the click first scrolls it to the centre of the view and then clicks — instead
  of failing with `ElementNotInViewport` and asking you to scroll it in yourself
  with a separate `browser_eval`. The default stays `false`, so existing calls
  behave exactly as before.
  - `browser_click({selector:'#row-42 .open', scrollIntoView:true})`

### Changed

- **`browser_eval` now points you to `wait_until` when an eval times out.** A
  single `browser_eval` runs under the browser's per-command timeout (~15s), so a
  polling loop written *inside* an eval will always exhaust it. Two changes make
  that failure recoverable instead of confusing: the tool description now warns
  against in-page polling, and a timed-out eval returns a typed
  `BrowserEvalTimeout` whose hints point at the right waiting tool —
  `wait_until({condition:'element_matches'})` for a DOM element/text,
  `'url_matches'` for an SPA route change, or `'ready_state'` for page load —
  rather than a generic timeout error.

### Fixed

- **`browser_click` no longer mis-fires at the screen corner when the browser
  window is minimized.** A minimized Chrome/Edge window reports an off-screen
  position for its content, so `browser_click` could compute a click point the OS
  clamps to the top-left corner (0,0) — moving the cursor there and tripping the
  built-in safety stop, which closed the connection. `browser_click` now detects a
  minimized/off-screen window up front and stops with a typed
  `BrowserTargetMinimized` error (with a hint to restore the window and retry)
  instead of clicking. This applies to both the `selector` and the `by`+`pattern`
  paths. `browser_fill` is unaffected — it types into the page directly and works
  even when the window is minimized.

## [1.8.0] - 2026-05-23 — Terminal `run` can wait for a command to finish (exit code) + a `desktop_act` hint after typing into native fields

### Added

- **`terminal(action='run')` can now wait for a command to *finish* and report
  its exit code, via `until:{mode:'exit', shell:'bash'|'powershell'}`.** The
  other completion modes infer "done" heuristically — `quiet` waits for output
  to fall silent, `pattern` waits for a marker you embed in the command. Both
  struggle with the usual completion idiom (`some-task; echo DONE` + matching
  `DONE`): the marker also appears in the *echoed command line*, and for
  multi-line commands there is no reliable way to tell that echo apart from real
  output. `mode:'exit'` removes the guesswork — the server appends its own
  completion marker whose printed form differs from its typed form, so it can
  never match the echoed command (even for multi-line input) — and it returns
  the real process exit code in `completion.exitCode` with
  `completion.reason:'exited'`.

  How to use it:
  - `terminal({action:'run', windowTitle:'pwsh', input:'npm run build', until:{mode:'exit', shell:'powershell'}})`
    waits until the build finishes and returns `completion.exitCode` (0 on
    success, the process code otherwise).
  - Pass `shell` explicitly (`'bash'` or `'powershell'`). `shell:'auto'` detects
    the shell from the terminal window, but it cannot see a shell running *inside*
    SSH or WSL (the window still looks like its local host), so for remote/nested
    sessions pass the shell of the remote side — `auto` will otherwise warn and
    may pick the outer shell. A window whose process can't be identified at all
    (e.g. Windows Terminal) returns `ExitModeShellAmbiguous` so you pass `shell`
    explicitly.
  - `bash` and `powershell` are first-class; `cmd.exe` is not supported yet and
    returns `ExitModeShellUnsupported`. A command that ends mid-construct
    (unterminated quote, here-doc, `$(…)`, a trailing `\` or PowerShell backtick)
    is rejected up front with `ExitModeUnsafeInput` instead of hanging.

  Prefer `mode:'exit'` whenever you care about completion or exit status; keep
  `mode:'pattern'` for matching output that appears mid-run, and `mode:'quiet'`
  for short interactive commands.

- **`keyboard(action='type')` now points you to the lease-based `desktop_act`
  flow when the text went into a native UI field.** On a successful
  `keyboard:type` into a native UIA text input (an editable `Edit`/`Document`
  field), the response now carries an additive `advisory` with
  `preferredPath:'desktop_act'` and a ready-to-run example
  (`desktop_discover(...) → desktop_act(...)`). `desktop_act` adds the lease flow
  — lease verification, modal-blocking detection, attention diff — that a bare
  `keyboard:type` skips. The hint is suppressed for browser/web content and for
  UIA-blind targets (PWA / Electron / Canvas), where `keyboard` / `browser_*` is
  the right tool, so it only appears when `desktop_act` is genuinely the better
  path. Purely additive: responses are unchanged when no hint applies, and
  `server_status.counters.advisoryEmitted` reports how often it fires. (issue #352)

### Improved

- **Terminal `run` on classic console (conhost) windows delivers input faster
  and no longer disturbs your clipboard.** Sending a command in `exit` mode to a
  conhost-hosted shell now uses a native console paste instead of routing the
  text through the Windows clipboard. This removes clipboard contention (your
  copied content is left intact) and fixes characters being dropped from
  multi-line commands on conhost. (issue #386)

### Fixed

- **`terminal(action='run')` with `until:{mode:'pattern'}` now matches the
  command's actual output, not the echoed command line.** Previously, when the
  wait pattern also appeared in the command you sent — which is exactly the
  completion idiom the tool documents, e.g. `some-long-task; echo "DONE"` with
  `pattern:"DONE"` — the matcher matched the *echoed command line itself* and
  returned `completion.reason:"pattern_matched"` before the command had produced
  any output. Callers then had to follow every `run` with a separate
  `action:"read"`, defeating the purpose of `run` (send → wait → read in one
  call). The matcher now anchors past the echoed command, so a sentinel is
  matched only when the command genuinely prints it. Patterns that appear only
  in the output, and fast commands whose echo and output arrive together, are
  unaffected. This covers single-command idioms (`cmd; echo "DONE"`); multi-line
  commands retain the prior scanning behaviour and are unchanged. (issue #383)

- **`terminal(action='run')` with `until:{mode:'pattern'}` no longer has to hang
  until the hard timeout when a command finishes without ever printing the
  pattern.** A command whose final line has no trailing newline glues the marker
  to the next shell prompt with no line boundary (e.g. `printf X` →
  `Xuser@host:~$`), so an end-anchored pattern (`X\s*\n` or `X$`) can never match
  and the run waited the full `timeoutMs`. You can now pass an optional `quietMs`
  on the pattern spec — `until:{mode:'pattern', pattern, quietMs:1000}` — and the
  run completes with `completion.reason:'quiet'` (and no
  `completion.matchedPattern`; check its presence to tell a match from a settle)
  once output has been stable for that long without a match, instead of hanging.
  This is opt-in: omit `quietMs` to keep the default behaviour (wait for the
  pattern until `timeoutMs`, so long-running commands with mid-run silent gaps are
  unaffected). To detect genuine command completion — and get the exit code —
  prefer `until:{mode:'exit'}`. (issue #384)

## [1.7.2] - 2026-05-19 — Emergency-stop now requires a deliberate dwell (no more drive-by failsafe kills)

### Fixed

- **Moving the mouse cursor through the top-left corner no longer
  immediately kills the desktop-touch process.** The emergency-stop
  guard previously exited the server the instant `mouse.getPosition`
  returned a point within 10 px of `(0, 0)` — so any drive-by cursor
  movement during normal work (window drags ending at the screen edge,
  dock gestures, automated E2E tests that intentionally click at
  `(1, 1)` to test silent-fail behaviour, accidental mouse flicks)
  could exit the server with code `1` and disconnect the LLM session.
  Starting in this release the cursor must remain inside the 10 px
  corner radius **continuously** for `DESKTOP_TOUCH_FAILSAFE_HOLD_MS`
  milliseconds (default `500`) before the emergency stop fires.
  Drive-by movements reset the dwell timer; only a deliberate "park
  the cursor in the corner and wait" gesture still triggers the stop.

  This issue was diagnosed using the JSONL diagnostic log added in
  1.7.1 — `kind: "exit", trigger: "failsafe"` entries showed the
  pattern across dogfood sessions (issue #365).

  Tune the dwell threshold with `DESKTOP_TOUCH_FAILSAFE_HOLD_MS`:
  - `500` (default) — deliberate 500 ms hold required before stop
  - `0` — restores the original immediate-trigger semantics (escape
    hatch for callers who depended on it)
  - `2000` — longer hold, less prone to misfire on slow machines

  Sampling caveat: detection is poll-based (500 ms watcher + per-tool
  pre-checks). When two consecutive in-zone samples are separated by
  more than 1500 ms (3× the watcher tick), the dwell timer restarts
  on the assumption that the cursor may have left the zone during the
  unsampled gap. Cursor wiggles entirely within a sub-tick window
  remain undetectable without an OS-level mouse hook (out of scope).

## [1.7.1] - 2026-05-19 — Idle-aware CPU dormancy + diagnostic event log (sudden-death + fan-noise observability)

### Improved

- **PC fan no longer spins from desktop-touch when the LLM is silent.**
  Previously, the WinEvent sidecar process and the 50 ms perception event
  drain stayed active for the entire lifetime of the MCP server, even
  during long stretches when no tool call was happening. Background event
  volume from normal desktop use (focus changes, window movements, scrolls)
  kept the sidecar busy and visible as a sustained 30 % single-core CPU
  load — enough to spin up the fan on quiet laptops. desktop-touch-mcp now
  watches the time since the last incoming JSON-RPC request and, after
  60 seconds of silence with no in-flight tool calls, automatically stops
  the sidecar and the drain loop. The next tool call wakes them again on
  the spot. Net effect: tool latency unchanged when actively driving the
  PC, fan stays quiet during the long idle periods that dominate normal
  LLM sessions. Tune the idle threshold with
  `DESKTOP_TOUCH_PERCEPTION_IDLE_MS` (default `60000`) or disable the
  feature entirely with `DESKTOP_TOUCH_PERCEPTION_DORMANCY_DISABLE=1`.

- **`server_status` now returns a per-process health snapshot**
  (`health.uptimeSec`, `health.memory.{rssBytes,heapUsedBytes,heapTotalBytes}`,
  `health.cpu.{userUs,systemUs}` cumulative since startup,
  `health.shutdown.{pending,graceMs,inflightCount}`,
  `health.lastRpc.{receivedAt,method}`). Use this to confirm whether a
  desktop-touch process is healthy, when it last received an RPC, or
  whether stdin EOF has put it into the deferred-shutdown grace window
  (resolves issue #68 deferred-shutdown visibility). `engine.*` fields
  are unchanged.

### Added

- **Diagnostic event log at `%USERPROFILE%\.desktop-touch-mcp\logs\diagnostic.log`**
  (one JSON object per line). When something unexpected happens, you can
  now `grep` this file post-hoc instead of trying to catch the symptom
  live:
  - `exit` events at every shutdown path (`SIGINT` / `SIGTERM` /
    `disconnect` / stdin closed / EPIPE / grace expired / inflight
    drained / failsafe / `uncaughtException` / `unhandledRejection`) so
    "the MCP server disappeared without warning" is no longer a black
    box.
  - `uncaught` events for Node-level uncaught exceptions and unhandled
    Promise rejections that previously silently terminated the process.
    `throw null` / `throw undefined` / circular-object throws are
    normalized before logging so the handler itself is crash-safe.
  - `slow_tool` events for tool calls that exceed 1000 ms.
  - `cpu_spike` events when this process's CPU consumption exceeds the
    threshold during a sampling window. Tunable via
    `DESKTOP_TOUCH_CPU_WATCHDOG_THRESHOLD_PCT` (default `30`) and
    `DESKTOP_TOUCH_CPU_WATCHDOG_WINDOW_MS` (default `10000`).
  - `drain_oversize` events when the perception event drain backlog
    exceeds the threshold per cycle. Tunable via
    `DESKTOP_TOUCH_DRAIN_OVERSIZE_THRESHOLD` (default `100`).
  - `dormancy_transition` events when the perception runtime enters or
    exits its idle dormancy state (see Improved above).

  Disable the log entirely with `DESKTOP_TOUCH_DIAGNOSTIC_LOG_DISABLE=1`,
  or redirect it with `DESKTOP_TOUCH_DIAGNOSTIC_LOG_PATH=<path>`. Disable
  just the CPU watchdog (passive sampler, but `setInterval`-based) with
  `DESKTOP_TOUCH_CPU_WATCHDOG_DISABLE=1`.

### Fixed

- **Running the E2E suite no longer kills the host desktop-touch MCP
  server via the emergency-stop guard.** Three test cases were clicking
  at `(x: 1, y: 1)`, which is inside the 10 px failsafe radius — every
  poll of the running server's 500 ms failsafe interval observed the
  cursor at that position and exited the server with code `1`, leaving
  the user's Claude Code session disconnected mid-test. Coordinates
  moved to `(50, 50)` (still in the desktop top-left "no actionable
  target" zone, well outside the failsafe radius). The diagnostic event
  log added in this release is what made this symptom diagnosable in
  the first place (issue #365).

## [1.7.0] - 2026-05-19 — `desktop_act` race-free verification + first-class `keyboard` executor + ADR-020 SR-4 DXGI broker

### Improved

- **`desktop_act` visual-change verification is now race-free when other
  visual tools are active in the same session.** Previously, calling
  `desktop_act` while a browser tool (`browser_overview`, `browser_click`,
  etc.) or other visual / screenshot tool was running on the same monitor
  could cause Windows to refuse the second concurrent screen-capture
  subscription. When that happened, the `result.observation` field on
  `desktop_act` responses degraded to
  `source: "dxgi_dirty_rect_unavailable", motion: "indeterminate"` — the
  envelope still succeeded but no useful "did the pixels actually change"
  signal was attached. desktop-touch-mcp now mediates all screen-capture
  subscriptions through a single shared owner per monitor, so
  `desktop_act`'s post-touch verifier and the browser / visual tools
  transparently share one subscription instead of racing for it.
  Concurrent `desktop_act` + `browser_overview` (or any combination of
  visual tools) reliably produces `source: "dxgi_dirty_rect"` with a
  populated `residual` in `result.observation`. Existing degraded-source
  values (RDP / virtual-display environments still emit
  `dxgi_dirty_rect_unavailable` honestly) are unchanged.

- **`desktop_act` after `desktop_discover()` / `desktop_discover({
  windowTitle })` now populates `result.observation` on the typical
  discover flow.** Earlier, the post-touch visual verification only ran
  when the caller explicitly pinned the target HWND. The common discover
  flows — no-argument foreground discover, or a `windowTitle`-only hint
  — left `result.observation` absent on every `desktop_act` response, so
  callers could not tell from the envelope alone whether the click /
  type actually repainted the target window. The post-touch verifier now
  falls back to the focused-window HWND when the lease's session has no
  pinned HWND, matching what the rest of the touch pipeline already
  does. No behaviour change for callers that already pinned an HWND.
  Edge cases where `result.observation` is still honestly omitted: the
  lease's session was evicted between `touch()` succeeding and the
  verifier running (rare race), or no focused HWND can be resolved.

### Added

- **`keyboard` executor as a first-class advertised executor option.**
  When a text input exposes UIA `ValuePattern`, `entities[].capabilities.preferredExecutors` now lists `["uia", "keyboard"]` instead of `["uia"]`, so the LLM can opt to bypass UIA's name-filter requery and inject WM_CHAR directly via `keyboardTypeBg`. Useful for RichEdit / Document controls (e.g. Notepad's RichEditD2DPT) where UIA `setValue` fails because the entity's name/automationId cannot be re-found.

  The `keyboard` executor:
  - Sends WM_CHAR to the focused child of the target window (no focus-steal, same primitive as `terminal({action:'send'})`)
  - Returns `executor: "keyboard"` (bare string, no downgrade marker — internal UIA→keyboard recovery uses the same return shape, preserving the existing bare-string contract for the `desktop_act` text fallback)
  - **Fail-soft on unsupported windows**: Chromium / WT-XAML / UWP hosts surface `ok:false reason:"executor_failed"`, and the existing `desktop_act` `if_unexpected.try_next` recovery hint applies (typically suggesting `keyboard({action:'type', text, method:'foreground'})` which uses FG SendInput instead of background WM_CHAR injection)

  How to use: include `"keyboard"` in your tool call's intended executor preference, or rely on the `desktop_discover` advisory (`capabilities.preferredExecutors[1]` is now often `"keyboard"` for text inputs).

## [1.6.1] - 2026-05-17 — `desktop_act` reliability + observability sweep (Notepad type, lease TTL, modal classification, executor downgrade marker, cache marker storm)

### Fixed

- **`desktop_act` no longer reports a spurious `modal_appeared` after every
  click on Notepad and similar single-window apps.** Notepad's TitleBar /
  MenuBar / StatusBar elements all surface on UI Automation with
  `role: "unknown"`, and the post-touch diff classifier was treating any
  unknown-role element as a possible modal — so every click on the text
  area emitted `diff: ["modal_appeared", "entity_appeared"]` even though
  nothing modal had appeared. The pre-touch path already excluded these
  chrome control types via the
  [#297](https://github.com/Harusame64/desktop-touch-mcp/issues/297) fix,
  but the post-touch classifier had drifted out of sync; both predicates
  now share the same `NON_MODAL_CHROME_CONTROL_TYPES` filter via a single
  helper, so future chrome additions cannot regress one path without the
  other. Closes
  [#327 item D](https://github.com/Harusame64/desktop-touch-mcp/issues/327)
  and completes the #297 closure.

- **`desktop_act` lease no longer expires before normal Claude Code
  round-trips complete.** The `view: "action"` lease base was 5 seconds
  with small entity / payload bonuses, giving an effective 5-8 second
  TTL — shorter than the typical 10-30 second LLM reasoning round-trip.
  Every `desktop_discover → desktop_act` cycle risked `ok:false reason:
  "lease_expired"` with no recovery other than another full discover.
  The base TTL is now 15 seconds (still capped at 60 seconds and still
  scaled by `view` / `entityCount` / `payloadBytes`), bringing the
  action-view lower edge into the round-trip window. Closes
  [#327 item F](https://github.com/Harusame64/desktop-touch-mcp/issues/327).

- **`desktop_act({action:"type"})` against Notepad now actually types.**
  Notepad's main edit area exposes the UI Automation `ValuePattern`
  required for the typed-value path, but the internal PowerShell locator
  could not re-find the entity from the lease (the entity has no stable
  `name`), so every call returned `ok:false reason: "executor_failed"`.
  The type / `setValue` route now adds a background `WM_CHAR` injection
  rung that posts directly to the focused child of the target window via
  the same primitive `terminalSend` already uses. Notepad and
  RichEdit-style controls now type successfully on the fallback rung.
  Hosts that block background injection (Chromium, UWP, Windows Terminal
  XAML) still surface `executor_failed`, and the recovery hint added
  below points the LLM at
  `keyboard({action:"type", text, method:"foreground"})` which uses the
  OS input queue and bypasses the BG block. Closes
  [#327 item E](https://github.com/Harusame64/desktop-touch-mcp/issues/327).

- **`desktop_act` no longer pays a ~50 ms init cost on every back-to-back
  call when the DXGI dirty-rect subscription is unavailable.** When the
  Stage 5 observation cannot acquire a DXGI subscription for the target
  monitor (because vision-gpu's dirty-rect router already holds an
  exclusive subscription on the same output, or the host is on RDP /
  virtual display, etc.), the cache used to delete the entry on
  `invalidate()` so every subsequent call re-paid the ~50 ms factory
  init. Two new markers now keep the cache fast:
  - A 2-second `negative-backoff` marker is set on `invalidate()` after
    a `sub.next()` failure (e.g. `E_DUP_ACCESS_LOST` /
    `E_DUP_UNSUPPORTED`), so the immediate next call fast-paths in
    under 1 ms instead of re-initialising.
  - The longer-lived `unavailable` marker (for permanent-for-process
    failures like vision-gpu coexistence) now gets its own 60-second
    TTL, distinct from the 20-second subscription idle dispose, so the
    marker survives typical 10-30 second Claude Code round-trips.
  Real-world dogfood (Notepad chain-click) measured a 750× wallclock
  speedup on the back-to-back unavailable path (45 ms cold → 0.06 ms
  cached). Closes
  [#327 item B](https://github.com/Harusame64/desktop-touch-mcp/issues/327).

### Added

- **`desktop_act` response now surfaces a `downgrade` marker when a silent
  UIA → mouse fallback happens.** Previously a click on a UI Automation
  entity without `InvokePattern` would silently fall through to
  `mouseClick(entity.rect.center)` and return `executor: "mouse"` — the
  LLM saw `capabilities.preferredExecutors: ["uia"]` advertised but
  `executor: "mouse"` on the actual response, with no marker explaining
  the gap. The response now also includes
  `downgrade: { from: "uia", reason: "<underlying UIA error message>" }`
  so the LLM can distinguish "the advised executor was tried and failed"
  from "the advised executor was not the chosen route". Existing callers
  that ignore the field are unaffected (additive). Closes
  [#327 item C](https://github.com/Harusame64/desktop-touch-mcp/issues/327).

- **`desktop_act` `executor_failed` envelopes now carry a typed
  `if_unexpected` recovery hint.** The tool description has long
  advertised an `if_unexpected` field for executor failures, but the
  runtime envelope was missing it — the LLM had to recover from
  `reason: "executor_failed"` based on the description alone. The
  response now includes
  `if_unexpected: { most_likely_cause: "ExecutorFailed", try_next: [...] }`
  with four actionable hints derived from the fix paths the
  `desktop_act` ladder does not internalise: foreground keyboard send
  (bypasses BG-injection blocks like Chromium / WT-XAML), `mouse_click`
  by rect center (when UIA InvokePattern is missing), `click_element`
  by name / automationId (different UIA path), and re-running
  `desktop_discover` (stale locator). Closes
  [#327 item G](https://github.com/Harusame64/desktop-touch-mcp/issues/327).

- **`desktop_act` Stage 5 observation now reports a `cacheState`
  diagnostic.** Five values track which cache branch handled the
  observation: `hit-subscription` / `hit-unavailable` /
  `hit-negative-backoff` / `miss-init` / `miss-init-unavailable`. This
  is purely instrumentation — no contract change to the envelope — and
  lets log analysis distinguish a cold init from a fast-path marker hit
  without guessing from `totalElapsedMs`. Useful for verifying the
  cache markers described under "Fixed" above are engaging in
  production traffic.

## [1.6.0] - 2026-05-16 — Excel scroll fix + verifyDelivery.observation hint with chain-trust telemetry

### Added

- **`scroll(action:'raw', …)` now reports a richer `verifyDelivery.observation`
  hint** with multi-frame ring-buffer telemetry when the dispatcher's
  chain-trust path runs (Excel cell grid is the confirmed target; other
  MDI receivers fall through to Tier 1 UIA). When `observation.source`
  is `"temporal_ring_observation_only"`, the hint now also carries
  `ringTelemetry` with:
  - `finalChangedFraction` — block-level diff between the pre-dispatch
    frame and the first visually-stable post-dispatch frame. Values
    above `0` indicate the wheel produced a visible change; on Excel
    the idle baseline is `0.000` and a real 3-notch scroll measures
    `0.003–0.015`. The LLM caller can treat any non-zero value as
    "the action moved something on screen" without per-app threshold
    tuning.
  - `axis` + `stripCount` + `finalStripChangedFractions[]` +
    `stripsAboveNoise` — per-strip diff partitioned along the
    dispatch motion axis (horizontal strips for vertical scroll). A
    real scroll touches multiple strips; a caret blink or local UI
    animation touches one. The LLM caller can distinguish translation
    from local repaint from the strip-count shape rather than tuning
    a global threshold.
  - `stableReached` + `framesToStability` + `changedFractions[]` +
    `maxChangedFraction` — the polling diagnostics that tell the
    LLM caller whether visual stability was reached within the
    700 ms wall-clock budget, how many frames it took to stabilise,
    and the inter-frame deltas along the way. `stableReached: false`
    means the budget exhausted without reaching stability (e.g. a
    persistent UI animation in the captured region); the dispatcher
    still emits `delivered_via_postmessage` honestly with this
    diagnostic visible.

  All new fields are additive on the existing `verifyDelivery.observation`
  surface introduced earlier in this release. Existing callers that
  ignore the hint are unaffected.

- **`scroll(action:'raw', …)` now reports a `verifyDelivery.observation`
  hint** when the dispatcher's chain-trust path runs (Excel cell grid /
  Word document body / similar MDI receivers). The new hint tells the
  LLM caller whether the delivery was independently observed or trusted
  by the dispatcher without observation. Three values ship in this
  release:
  - `observation.source: "uia_scroll_percent"` with `motion: "translation"`
    — the dispatcher read the receiver's scroll-percent via the
    accessibility API before and after the wheel message, and the
    percent changed. This is the most confident "delivered" signal
    available for custom-painted receivers and applies when the
    target exposes a UI Automation `ScrollPattern`.
  - `observation.source: "uia_scroll_percent"` with `motion: "no_change"`
    — same observation channel, but the percent did NOT change (boundary
    case: the receiver got the wheel and decided not to scroll, for
    example because the document is already at the top). The dispatcher
    still reports `verifyDelivery.status: "delivered"` (matches Tier 1
    boundary semantics), but the `motion: "no_change"` hint lets the
    LLM caller distinguish "actually moved" from "reached the receiver
    but no-op."
  - `observation.source: "chain_trust_unverified"` with `motion:
    "indeterminate"` — the receiver does not expose a `ScrollPattern`
    for reads (the common case for Excel `NUIScrollbar` / Word MFC
    custom-paint surfaces), so the dispatcher trusts the documented
    receiver contract for custom-painted scroll surfaces without
    independent observation. This is the same delivery contract as
    before, now with an explicit "unverified at the observation layer"
    hint instead of a silent assumption.

  Existing callers that ignore the hint are unaffected. The field is
  optional and only attached when a chain-trust observation actually
  ran.

### Fixed

- **`scroll(action:'raw', windowTitle:'Book1 - Excel')` now actually scrolls
  the Excel cell grid.** Previously the call returned `ok:false code:'ScrollNotDelivered'`
  with `verifyDelivery.reason:'target_unreachable'` because `WM_MOUSEWHEEL`
  is delivered upward from a window to its parent, never downward to a
  child — and Excel's cell grid lives in a deep child window (`XLMAIN →
  XLDESK → EXCEL7`), not on the top-level frame. The scroll dispatcher
  now walks the known child-class chain for Excel and Word (`OpusApp →
  _WwF → _WwG`) and posts the wheel message to the actual grid leaf.
  Excel's scrollbar is custom-painted (`NUIScrollbar`, not a Win32
  `SB_VERT`), so the dispatcher trusts the documented receiver contract
  rather than requiring a Win32-observable scrollbar delta — the cell
  grid scrolls and `verifyDelivery.reason:'delivered_via_postmessage'`
  is reported even when `GetScrollInfo` cannot see the move. Apps not
  in the chain table are unaffected (behaviour is bit-equal to the
  previous release). This restores cursor-only Excel scroll calls that
  worked before the destination-explicit pipeline landed in v1.5.0.

## [1.5.1] - 2026-05-12 — `workspace_launch` App Paths registry resolution + concurrent `keyboard` crash fix

### Added

- **`workspace_launch` now resolves common app names from the Windows
  App Paths registry.** Calls like
  `workspace_launch({command:'excel.exe'})`,
  `workspace_launch({command:'winword.exe'})`, or
  `workspace_launch({command:'outlook.exe'})` previously failed with
  `SpawnFailed: Command "excel.exe" not found` because Node's `spawn`
  only searches `PATH`, not the App Paths key Windows itself uses for
  Win+R and the Explorer address bar. The launch path now consults
  `HKCU` then `HKLM` (incl. `WOW6432Node`) for an `App Paths\<exe>`
  entry, expands `%VAR%` tokens in REG_EXPAND_SZ values, and re-runs
  the existing security validation on the resolved path so a tampered
  registry entry cannot smuggle a blocked shell interpreter through.
  The successful result surfaces the resolution in `note`, e.g.
  `Resolved "excel.exe" → "C:\\...\\EXCEL.EXE" via App Paths registry`.
  The existing built-in path lookups (chrome / edge / brave / VS Code)
  still take priority and are unchanged. Fixes
  [#258](https://github.com/Harusame64/desktop-touch-mcp/issues/258).

### Fixed

- **Native keyboard input no longer crashes the MCP server when
  fired from concurrent tool calls.** Two `keyboard` tool calls in
  the same Claude turn (e.g. the menu chord `alt+i` then `m`),
  or a `keyboard` call racing a `scroll` PageDown / `terminal:send`
  keystroke fallback, could interleave inside the shared
  key-injection backend (libnut) and segfault the Node process.
  When that happened, the whole `mcp__desktop-touch__*` tool
  namespace vanished from the session and the CLI had to be
  restarted. Every keyboard injection path (`keyboard`, `scroll`
  arrow / page keys, `terminal:send` text + Enter) now drains
  through a single FIFO inside the engine layer, so the
  press/release window of one call always completes before the
  next begins. Sequential calls and `run_macro` batches behave
  exactly as before — only true cross-request concurrency is held
  back, and only when it would otherwise share the native input
  backend. Mouse / clipboard tools are unaffected. Fixes
  [#255](https://github.com/Harusame64/desktop-touch-mcp/issues/255).

## [1.5.0] - 2026-05-12 — New `excel` tool: author and run VBA macros against Excel via COM (no VBA Editor UI needed)

### Added

- **New `excel` tool — author and run VBA macros against a live Excel
  instance via COM late binding. The headline differentiator against
  `Claude for Excel` (which writes formulas but cannot run VBA).** The
  tool is a single dispatcher with two actions in v1.5.0:

  ```ts
  // Headline path: author a Sub, save into the managed Trusted Location,
  // and Application.Run it. The Sub name MUST appear in `code` as
  // `Sub <macroName>(...)` — checked by a regex pre-flight before any
  // COM call so a typo fails fast with VbaMacroNotFound.
  excel({
    action: "run_vba",
    code: 'Sub DesktopTouchAdHoc()\n  Range("A1").Value = "Hello"\nEnd Sub',
    macroName: "DesktopTouchAdHoc", // default; override to match your Sub
    visible: false,                  // true to surface the Excel window for demo recording
  })
  // → { ok: true, workbookPath: "...\\trusted-vba\\dt_vba_<ts>.xlsm",
  //     hints: { verifyDelivery: { status: "delivered", ... } } }

  // Preflight: read-only HKCU/HKLM AccessVBOM inspection so callers
  // can surface a clean remediation hint before the workflow.
  excel({ action: "check_access_vbom" })
  // → { ok: true, trusted: true|false, lockedByPolicy: false, scope: "hkcu"|"hklm-policy"|"default" }
  ```

  The bridge structurally bypasses the VBA Editor UI — no UIA tree walk,
  no menu navigation, no coordinate clicks. It uses
  `Excel.Application.VBE.VBProjects` COM, which is the same API
  UiPath / Power Automate Desktop use. Authoring works against in-memory
  workbooks; execution requires the workbook to live in a registered
  Trusted Location, which the setup CLI handles automatically (see
  Setup below).

- **CLI setup script `scripts/enable-access-vbom.mjs` — one-shot
  configuration of all three trust axes Excel needs:**
  HKCU `AccessVBOM = 1` (allow programmatic VBA project access),
  HKCU `VBAWarnings = 1` (allow macro execution from trusted files), and
  registration of `%LOCALAPPDATA%\desktop-touch-mcp\trusted-vba` as
  a Trusted Location so dynamically-authored workbooks can run macros
  without an `0x800a03ec` Trust Center block.

  ```powershell
  node scripts/enable-access-vbom.mjs
  # Flags: --check-only (read state, exit 1 if any axis missing),
  #        --skip-macros (set AccessVBOM only, leave VBAWarnings),
  #        --skip-trusted-location (don't register the managed directory).
  ```

  Idempotent: re-running detects existing matching registry entries
  (case-insensitive, trailing-slash tolerant, `%LOCALAPPDATA%` literal
  vs expanded path tolerant) and reports them without writing
  duplicates. If any of the four LocationN values fails partway
  through registration, the partial slot is rolled back so the next
  run starts clean.

  Excel caches all three trust values at process start, so **close any
  running Excel.exe before retrying** when the CLI reports a successful
  write but the tool still fails with a trust-related error.

- **12 new typed error codes for VBA-bridge failures, so LLMs can
  pattern-match recovery paths instead of parsing English prose:**
  `VbaAccessNotTrusted` (run the CLI), `VbaAccessLockedByPolicy`
  (contact IT), `ExcelNotInstalled`, `VbaModuleAuthoringFailed`,
  `VbaMacroExecutionFailed` (typically HRESULT `0x800a03ec` —
  workbook outside Trusted Location), `VbaMacroNotFound` (Sub name
  doesn't appear in `code`), `VbaUnsupportedArgumentType`,
  `VbaWorkbookProtected` (workbook-level VBA password set),
  `SessionNotFound`, `SessionIdExhausted` (practically unreachable),
  `VbaUnsupportedFileFormat` (v1 only accepts `.xlsm`),
  `VbaBridgeUnavailable` (non-Windows or pre-v1.5.0 build).

### Requirements

- Excel 365 / 2019 / 2021 / 2024 installed (other Office versions
  use a different registry path and are not supported in v1.5.0).
- Run `node scripts/enable-access-vbom.mjs` once on each machine before
  first use. The script writes to `HKCU` only — no admin rights needed.
- v1.5.0+ build of `@harusame64/desktop-touch-mcp` (the native addon
  must include the VBA bridge module).

### Limitations (v1.5.0 known)

- `eval_cell` and `refresh_query` action variants are deferred to a
  later v1.5.x release. The discriminator schema is designed so they
  can be added without breaking callers.
- Macro arguments accept only null / boolean / number / string in v1.
  Complex types pass `VbaUnsupportedArgumentType`; serialise into a
  worksheet cell from the macro side instead.
- `Application.Run` blocks the COM thread for the macro's full
  duration. Long-running macros freeze subsequent `excel` calls on
  the same MCP server until they return.

## [1.4.4] - 2026-05-11 — Window-targeted screenshots use PrintWindow by default (recovers RDP + GPU-composited captures)

### Changed

- **Window-targeted screenshots now use Win32 PrintWindow by default, which
  captures GPU-composited apps (Chrome, Electron, WinUI3) and content shown
  inside an RDP session that the legacy BitBlt path returned as black or
  empty.** This affects every `screenshot(detail='image', windowTitle=...)`
  / `screenshot(detail='image', hwnd=...)` call as well as
  `screenshot(diffMode=true)` layer captures. Fullscreen / `displayId`
  captures are unchanged and still use BitBlt.

  When PrintWindow returns no data at all (driver / DRM-protected surface)
  or an all-black + zero-variance frame, the capture falls back to a BitBlt
  of the window's on-screen rect automatically. The route used and the
  reason for any fallback are surfaced on the response so callers can spot
  ambiguous captures:

  ```jsonc
  {
    "hints": {
      "captureSource": "printwindow" | "bitblt-fallback",
      "captureFallbackReason": "printwindow-failed" | "printwindow-all-black",
      "warnings": ["…fixed-string explanation…"]
    }
  }
  ```

  A fallback warning means the on-screen pixels may include overlapping
  windows that happened to be in front of the target. If the target window
  is legitimately all-black (terminal, dark editor, video frame), pass
  `mode='background'` to force the PrintWindow result without the BitBlt
  fallback layer.

- **`mode='background'` is retained and unchanged.** It is no longer the
  only way to reach the PrintWindow path (it now matches the `mode='normal'`
  default for window-targeted captures) but it is still useful for
  explicit selection — for example to force PrintWindow over BitBlt
  fallback when the target window is legitimately black.

## [1.4.3] - 2026-05-11 — LLM UX: terminal `command` alias, IME observe/control, and string-boolean parameter coercion

### Added

- **`desktop_state.hints.imeOpen` — read IME ON/OFF on the focused window.**
  Wraps Imm32's `ImmGetDefaultIMEWnd` + `WM_IME_CONTROL`. `true` means the
  focused window's IME is in composition mode (Japanese / Chinese / Korean
  active); `false` means OFF or no IME associated (ASCII layout). The hint
  is omitted entirely on older addon builds that predate the bridge, so a
  missing field can be distinguished from "definitely off". (issue #245)

- **`keyboard({action:'type', forceImeOff:true})` — flip IME OFF for the
  duration of one type call, then restore.** Solves the silent
  romaji-conversion failure where an LLM types ASCII while the user's
  Japanese IME is active. Before the inner pipeline runs, the handler
  queries the target window's IME via Imm32; if currently ON, it flips
  OFF, records the original state, types, and restores the prior IME mode
  in `finally` regardless of how the inner call returns. Round-trip
  verified end-to-end on a live IME-ON terminal: `method: "keystroke"` for
  26 ASCII characters, IME restored to ON afterwards. (issue #245)

- **New typed error `ImeOnDuringType`.** Emitted by
  `keyboard({action:'type'})` when `forceKeystrokes:true` + `use_clipboard:false`
  meet an IME-ON target without `forceImeOff:true`. The handler refuses
  early so no characters are sent — recovery is lossless. Suggestions
  point to the three escape paths: `forceImeOff:true`, `use_clipboard:true`,
  or drop `forceKeystrokes` (default auto-clipboard handles non-ASCII
  transparently). (issue #245)

### Changed

- **`terminal({action:'run', command:'…'})` is now accepted as a
  deprecated alias of `input`.** Pre-Phase-4 callers (and LLMs that
  remember the older surface) frequently send `command:'…'` because it
  reads more naturally than `input`; the schema now accepts either, with
  the dispatcher normalising `command` → `input` before
  `terminalRunHandler` sees it. `input` wins if both are set. The
  `terminal_read` / `terminal_send` Phase 4 absorption is now mentioned
  in the tool description's leading sentence so a text search for the
  old names lands on this tool. (issue #245)

- **`terminal` `caveats` now spells out the BG path auto-engage rule.**
  BG auto-engages only when (a) target window class is
  `ConsoleWindowClass` (conhost: cmd / PowerShell / pwsh classic hosts)
  OR (b) `DTM_BG_AUTO=1` is set. Windows Terminal
  (`CASCADIA_HOSTING_WINDOW_CLASS`) is intentionally excluded
  (issue #173) — without this note, LLMs saw `windowChanged:true` on a
  WT target and assumed a bug. (issue #245)

### Fixed

- **All boolean tool parameters now accept the LLM-friendly string
  spellings `"true"` / `"false"`.** Anthropic Claude (and some other MCP
  clients) serialise tool arguments by spelling booleans as strings;
  raw `z.boolean()` then rejected the call with `expected boolean,
  received string`. `src/tools/_coerce.ts` already shipped a strict-safe
  `coercedBoolean()` (accepts `"true"`/`"false"` case-insensitively + 0/1;
  ambiguous strings like `"yes"` still reject so typos cannot silently
  flip flags), and 5 schema files had already adopted it. This release
  finishes the migration mechanically across the remaining 13 schema
  files — `keyboard.use_clipboard`, `forceImeOff`, `forceKeystrokes`,
  `replaceAll`, plus boolean fields on `terminal` / `mouse` / `browser`
  / `screenshot` / `scroll` / `window` / `window-dock` / `workspace` /
  `dock` / `macro` / `desktop-state` / `desktop-register`. Literal
  `true` / `false` continue to pass through unchanged. (issue #247)

- **`scroll.ts` `homing` parameter no longer uses unsafe coercion.**
  The previous `z.coerce.boolean()` treated the string `"false"` as
  truthy (because non-empty strings are truthy in JavaScript), silently
  flipping the flag. Replaced with the strict `coercedBoolean()` helper.
  Issue scope drift caught during the issue #247 migration sweep.

## [1.4.2] - 2026-05-10 — Background input to Windows Terminal, plus reliable delivery verification on Notepad

### Added

- **New `method: 'foreground_flash'` for `keyboard({action:'type'})` and `terminal({action:'send'})`.**
  Windows Terminal is built on WinUI/XAML and silently drops `WM_CHAR`
  messages, which is why `method: 'background'` refuses to send to it. The
  new `'foreground_flash'` channel offers an opt-in middle ground: it briefly
  steals foreground, pastes the text via the clipboard, and restores the
  previous foreground — typically completing in 50–200 ms.

  The clipboard is saved before the paste and restored afterwards. If a
  clipboard format cannot be preserved (e.g. images, metafiles), the
  response lists what was lost in `hints.clipboardSkippedFormats`. A
  `typingLeakRisk: true` hint warns that any keystrokes the user happens to
  type during the flash window will be sent to the foreground app instead
  of where the user expects. Set `block_keyboard_during_flash: true` (or
  the env var `DESKTOP_TOUCH_FOREGROUND_FLASH_BLOCK_KEYBOARD=1`) to
  suppress user keystrokes during the flash; this also blocks Alt+Tab and
  similar shortcuts, which is why it is off by default.

  Failure modes are reported via typed reasons:
  `input_contains_newline`, `input_exceeds_paste_warning_threshold`,
  `foreground_steal_denied`, `focus_wait_timeout`,
  `clipboard_lock_contention`, `foreground_restore_failed`,
  `wt_paste_warning_intercepted`, and `send_input_failed`.

  Inputs over 5 KiB (UTF-16) are rejected up-front because Windows Terminal
  pops a paste-warning dialog at that size; if the dialog appears anyway,
  it is auto-dismissed. `keyboard({action:'press', method:'foreground_flash'})`
  is rejected with `ForegroundFlashNotApplicableToKeyPress` because key
  combos cannot be expressed as a clipboard paste.

  This channel is opt-in only. `method: 'background'` continues to refuse
  Windows Terminal targets — the silent-fail guarantee from v1.3.2 is
  unchanged.

### Fixed

- **`keyboard({action:'type', method:'background'})` against Windows 11
  New Notepad now reports `delivered` instead of `unverifiable`.** The
  delivery read-back used UIA `TextPattern`, which Notepad's editor
  element does not support. v1.4.1 added a `ValuePattern` fallback, but
  the fallback was only reachable in narrow cases. The verification path
  now keeps a `ValuePattern` baseline in parallel and uses it whenever
  `TextPattern` returns nothing comparable, so the delivery status is
  reported correctly on Notepad and similar `ValuePattern`-only editors.

## [1.4.1] - 2026-05-09 — Typed `SpawnFailed` for launch errors, plus an early read-back path for Notepad

> **2026-05-10 update**: the Notepad delivery-verification fix below was reachable only in
> narrow cases on this release; v1.4.2 finishes the job. Other fixes in v1.4.1 are unaffected.

### Added

- **New typed error code `SpawnFailed` for process-launch tools.**
  `workspace_launch` (and `browser_open` when it spawns a new browser)
  used to surface a generic `ToolError` when the spawn was rejected
  (typically reported by Node.js as `ENOENT`, `EACCES`, `EPERM`, or
  similar). These now return `code: "SpawnFailed"` with targeted
  recovery hints (full path, permission, elevation, built-in command,
  Windows policy). Agents can branch on the typed code instead of
  pattern-matching the error string.

- **`ValuePattern` fallback for delivery verification on
  `keyboard({action:'type', method:'background'})`.** Windows 11 New
  Notepad's editor element does not expose `TextPattern`, so the
  post-send read-back used to return `verifyDelivery: 'unverifiable'`
  even when the text was actually delivered. The verification path now
  also captures a `ValuePattern.Value` baseline and uses it for a delta
  check. **Note**: this fallback required a follow-up fix in v1.4.2 to
  fire reliably on real targets.

### Changed

- **Launch-failure scenario doc updated** to use `chrome.exe` instead of
  `notepad.exe` as the single-instance example. Win11 New Notepad now
  spawns multiple instances, which made the doc misleading. No behaviour
  change.

## [1.4.0] - 2026-05-09 — Typed error codes, partial-failure reporting, and delivery verification on browser/terminal sends

### Added

- **`AutoGuardBlocked` typed error code.** When auto-guard refuses an
  action (ambiguous target, target not found, blocked by modal, browser
  not ready, identity changed, unsafe coordinates, etc.), the response
  now carries `code: "AutoGuardBlocked"` with a status enum and matching
  recovery hints, instead of a generic `ToolError` that callers had to
  parse out of the error string. Existing message-prefix matching
  (`error.message.startsWith("AutoGuardBlocked:")`) continues to work,
  so this is additive.

- **`run_macro` reports partial failures via top-level `warnings[]`.**
  When `stop_on_error: false`, the macro summary now includes a
  `warnings[]` array listing the steps whose nested tool returned
  `ok:false` (`{step, tool, code?, error}`). Previously you had to
  `JSON.parse` each step's `text[0]` to discover failures. The field is
  omitted when no step failed, so existing callers see no shape change.

- **DOM-level delivery verification for `browser_click` and
  `browser_fill`.**
  - `browser_click` installs a `MutationObserver` on the page before
    the click and inspects DOM mutations, URL changes, and
    `document.activeElement` shifts over a 500 ms window. If any signal
    is observed, `hints.verifyDelivery.status` is `"delivered"`. If none
    are observed (typical of an SPA button with no listener attached),
    the status is `"unverifiable"` so the caller knows the click reached
    the OS but had no visible effect. Iframe-scoped selectors return
    `"unverifiable"` with `reason: "iframe_context_mismatch"` because
    the top-frame observer cannot see them.
  - `browser_fill` reads the input's `value` back after dispatch and
    fails with `BrowserFillNotDelivered` if it does not match the
    requested value. Controlled inputs that transform the value
    (numeric-only filters, max-length truncation, format masks) are
    distinguished from outright rejection (`controlled_input_transform`
    vs `value_not_retained`) so the caller can treat the actual value
    as authoritative when appropriate.

- **`terminal({action:'send', method:'background'})` auto-detects
  hidden-input prompts.** When the prompt line ends with `password:`,
  `passphrase:`, `secret:`, `sudo`, `Password for ...`, or `> `, the
  post-send read-back is skipped and the response carries
  `hints.verifyDelivery.status = "unverifiable"`,
  `reason: "hidden_input_prompt"`, and a `fallback: "method:'foreground'"`
  hint. Previously these calls returned a false-positive
  `BackgroundInputNotDelivered` because the terminal does not echo the
  password. The pattern is end-anchored to avoid false matches in
  scrollback.

- **New typed codes `BrowserClickNotDelivered` and
  `BrowserFillNotDelivered`.** `BrowserFillNotDelivered` is returned
  when the read-back diff fails. `BrowserClickNotDelivered` is reserved
  for a future strict mode and is not thrown today — a click that
  reaches the OS is treated as a transport-layer success; observation
  drift is reported via the `verifyDelivery` hint instead.

### Changed

- **`run_macro` with `stop_on_error: true` now actually stops on
  nested failures.** Previously a step whose handler returned an
  `ok:false` envelope still counted as `ok:true` at the macro level
  (the handler did not throw), so the macro continued running and
  could corrupt state — for example, attempting `keyboard:type` after
  a `focus_window` step had already failed. The macro driver now
  inspects the inner envelope and propagates the failure correctly.

- **`terminal({action:'send', method:'background'})` and
  `keyboard({action:'type'/'press', method:'background'})` against
  Windows Terminal now fail with `BackgroundInputNotDelivered`**
  instead of `BackgroundInputUnsupported`. This aligns with the
  v1.3.2 fix (Windows Terminal silently drops `WM_CHAR`): an
  explicitly-requested BG send must hard-fail rather than appear to
  succeed via a mismatched suggest path. Other unsupported targets
  (Chromium, UWP sandboxed, unknown class) still return
  `BackgroundInputUnsupported` with the existing `browser_fill` hint.

- **Pre-release manual verification is now a release prerequisite.**
  The release checklist runs a four-step manual pass (smoke test,
  recently-fixed-feature paths, high-priority scenarios, lower-priority
  scenarios). The change reflects a v1.3 lesson where a regression that
  silently broke `terminal:send` on Windows Terminal escaped automated
  CI for ~11 days.

### Removed

- **Three dead typed codes — `LensBudgetExceeded`,
  `TerminalMarkerStale`, `MaxDepthExceeded` — removed from the
  dictionary.** No path in the current code produces them, so the
  entries are deleted to keep the typed-code surface honest. A CI
  check now blocks the same kind of drift from coming back.

## [1.3.2] - 2026-05-08 — Windows Terminal background-input regression fixed

A ~11-day regression: with Windows Terminal set as the default terminal
app, `terminal({action:'send'})` returned `ok:true` but no input was
actually delivered. Windows Terminal is built on WinUI/XAML and discards
`WM_CHAR` messages at its input pipeline; the OS-layer `PostMessage`
call still returned success, so the tool reported delivery. The E2E
suite skipped on the failure path, which is why CI never caught it.

### Fixed

- **Windows Terminal removed from the `WM_CHAR` fast-path.** The
  `CASCADIA_HOSTING_WINDOW_CLASS` window class and the
  `WindowsTerminal.exe` process name are now classified as not
  supporting BG injection (`reason:"wt_xaml_pipeline"`).
  `terminal({action:'send', method:'auto'})` and
  `keyboard({action:'type'/'press', method:'auto'})` automatically fall
  back to the foreground keystroke path on Windows Terminal targets.

- **BG send adds a post-send read-back delivery check.** After
  `WM_CHAR` is dispatched, the engine waits briefly, reads the target
  via UIA `TextPattern`, and diffs against the pre-send baseline. If
  the input string is not present, the call fails with
  `BackgroundInputNotDelivered` instead of returning `ok:true`. `Enter`
  is only sent after the delivery check passes.

- **Changelog correction for v1.1.0** — the original entry claimed
  Windows Terminal was on the BG fast-path; that auto-route was
  incorrect for the WinUI pipeline. Annotated inline.

### Changed

- **`terminal({action:'send'})` now uses the foreground path on
  Windows Terminal targets.** Callers that explicitly set
  `method:'background'` against Windows Terminal now receive
  `BackgroundInputNotDelivered` (previously they got an inaccurate
  `ok:true`). Switch to `method:'foreground'` or `method:'auto'`, or
  set conhost as the default terminal.

- **`terminal({action:'run'})` `completion.reason` enum gains
  `send_failed`.** Returned when the target window is alive but the
  send step itself failed (typical case: explicit `method:'background'`
  against a target that returns `BackgroundInputNotDelivered`).
  Previously the same situation was misclassified as
  `window_not_found`. `warnings[]` carries the underlying error code.

### Known limitations

- **`method:'background'` against echo-suppressed prompts produces a
  false-positive failure.** `sudo` / `ssh` password prompts and
  `Read-Host -AsSecureString` accept the keystrokes but do not echo
  them, so the read-back delivery check reports the call as failed
  even when delivery succeeded. The `BackgroundInputNotDelivered`
  suggest text calls this out and recommends `method:'foreground'`,
  which uses key events and does not rely on echo. Auto-detection
  shipped in v1.4.0.

## [1.3.1] - 2026-05-08 — Six tools were rejecting all input on v1.3.0; fixed

A patch release for a v1.3.0 regression: `keyboard`, `clipboard`,
`window_dock`, `scroll`, `terminal`, and `browser_eval` returned
`Invalid discriminated union option at index 0` for every call,
regardless of arguments. The `include` API and the cognitive memory
layers were unaffected; the other 22 tools worked as in v1.3.0.

### Fixed

- **Discriminated-union dispatch for the six tools above.** A
  Zod 4.3.6 → 4.4.3 bump just before v1.3.0 moved an internal field
  the envelope wrapper relied on. The wrapper got `undefined` from
  the old path and could not route any variant. The wrapper now reads
  both the new and old paths and throws explicitly if neither is
  present, so future silent breakage of the same shape will fail loudly.

- **Regression test added** that parses each of the six tools'
  registration schemas with valid input, alternate variants,
  `include:["envelope"]` opt-in, and invalid discriminator inputs.
  Existing unit tests had only exercised pre-wrap schemas, which is
  why the bug shipped.

### Migration

The only behaviour change from v1.3.0 → v1.3.1 is "the six broken tools
work again". `include` semantics, the `DESKTOP_TOUCH_MEMORY_PERSIST` /
`DESKTOP_TOUCH_MEMORY_REDACT_TITLES` env vars, and the persistent
storage path (`%USERPROFILE%\.desktop-touch-mcp\memory\`) are
identical to v1.3.0.

## [1.3.0] - 2026-05-07 — Cognitive memory keywords for `include`

Four new memory keywords were added to the `include` option, letting an
LLM caller pull "what I just did", "rich detail of recent calls",
"successful UI patterns for this window", and "successful repeated
workflows" into a response in a single call. **Existing calls are 100%
backwards-compatible**: `include` absent, `["raw"]`, `["envelope"]`,
and `["causal"]` behave exactly as in v1.2.1. The new keywords are
opt-in only.

Use cases:
- "Recap what I just did before running this macro" → `include: ["working:5"]`
- "Show me lease and timing detail of similar past calls before fixing this failure" → `include: ["episodic:3"]`
- "Hint at successful interaction patterns for this window" → `include: ["semantic:3"]`
- "Suggest workflows I have already run successfully" → `include: ["procedural:3"]`
- "Treat this call as sensitive — force redaction" → `include: ["semantic:3", "memory_strict"]`

### Added

- **`include: ["working:N"]`** — adds `current_state.recent_events` to
  the response: a compact summary of the most recent N tool calls
  (default 10, max 50), including in-flight calls. Each entry has a
  small fixed shape (tool call id, tool name, truncated args, ok flag,
  compound-boundary flag). Useful for "remind me what I just did".

- **`include: ["episodic:N"]`** — adds `tool_call_history.episodes`
  to the response: completed tool calls only, in rich form (default 5,
  max 100). Includes a lease-token summary, started/completed event
  ids, elapsed time, and longer-truncated args. Differs from
  `working:N` in that it is rich-form and skips in-flight calls.
  Useful for "show me how the similar successful call was timed
  before I fix this failure".

- **`include: ["semantic:K"]`** — adds `learned_ui_pattern.patterns`
  to the response: rule-based extractions of "in this window, this
  sequence of three or more tool calls all succeeded" (default 3,
  max 10). Patterns are fingerprinted, stored in an in-memory LRU
  (100 patterns), and optionally persisted as JSON.

- **`include: ["procedural:K"]`** — adds
  `successful_macros.suggestions` to the response: aggregated
  `run_macro` outcomes that have succeeded at least three times,
  never failed, and contain no destructive tools (default 3,
  max 10). Destructive tools (`mouse_click`, `keyboard`, `terminal`,
  `clipboard`, `browser_click`, `browser_fill`, `browser_eval`,
  `workspace_launch`, `notification_show`, etc.) are excluded by
  design — auto-suggesting destructive workflows is intentionally
  out of scope. Outcomes are stored in an in-memory LRU (100
  outcomes) with optional JSON persistence.

- **Per-call security tier — `include: ["memory_strict|balanced|open"]`.**
  Adds `security_tier_active` to the response. The active tier is the
  combination of an operator-controlled ceiling (env vars) and the
  per-call request:
  - `memory_strict` — redaction ON, persistence flag hidden,
    procedural suggestions OFF (forces maximum security regardless of env).
  - `memory_balanced` (default) — follows env defaults.
  - `memory_open` — maximum exposure within the env ceiling.

  **Security floor**: an LLM cannot exceed the env ceiling. If the
  operator set `redact ON` or `persist OFF`, `memory_open` cannot
  override that. Only the strict direction can exceed env.

- **Optional JSON persistence (env opt-in).** Set
  `DESKTOP_TOUCH_MEMORY_PERSIST=1` to store learned patterns and
  macro outcomes under `%USERPROFILE%\.desktop-touch-mcp\memory\`
  (`ui-patterns.json`, `macro-outcomes.json`). Writes are atomic
  (temp file + rename), loaded on startup, debounced 5 s during
  runtime, and flushed on shutdown. Set
  `DESKTOP_TOUCH_MEMORY_REDACT_TITLES=1` to hash window titles
  before they are stored (irreversible). Tool names are not redacted.

### Compatibility

- All existing calls are unchanged — `include` absent, `["raw"]`,
  `["envelope"]`, and `["causal"]` produce the same responses as
  v1.2.1.
- Persistence and redaction default OFF. With both env vars unset,
  no data is persisted and nothing is hashed.

### Caveats

- **Persistence storage is global, not per-session.** If multiple
  LLM clients share the same Windows user profile, learned patterns
  from one client may appear in suggestions for another. Filtering
  exposes only safe patterns, but if you need stronger isolation,
  leave persistence env vars off, or call with
  `include: ["memory_strict"]` to suppress per-call exposure.
- **Destructive macros are not auto-suggested.** Macros containing
  destructive tools are excluded from `procedural:K` even if they
  succeeded multiple times.
- **Once a pattern has been recorded for a window, repeated successes
  do not increment its frequency count.** This is a side-effect of
  the cursor-based extraction and rarely matters for the typical
  "complete a macro, then query once" usage.

## [1.2.1] - 2026-05-03 — Optional `include` for envelope and causal metadata (fully backwards-compatible)

All 28 tools gained an optional `include` argument that lets the caller
request structured metadata (envelope) and a causal trace linking to the
previous tool call. **If `include` is not passed, responses are
byte-identical to v1.1.x** — existing settings, macros, and tool calls
need no changes.

Note: v1.2.0 was tagged but the release workflow failed (it referenced
the deleted `koffi` runtime dependency), so v1.2.0 has no npm tarball
and no GitHub Release zip. `@harusame64/desktop-touch-mcp@1.2.0` returns
404 on npm; users on v1.1.x should upgrade directly to v1.2.1, which is
feature-equivalent to the intended v1.2.0 plus the release-workflow fix.

### Added

- **`include` argument on all 28 tools.** Pass `include: ["envelope"]`
  to wrap the response in `{ _version, data, as_of, confidence }`, so
  the caller knows when the data was observed and how confident the
  engine was. `include` absent or `include: ["raw"]` returns the
  unwrapped legacy shape.

- **`desktop_state({ include: ["causal"] })` for causal tracing.**
  The response gains `your_last_action` (which tool you most recently
  called) and `events` (UI changes that occurred afterwards). This
  removes the need to diff screenshots or repeat `desktop_state` calls
  to determine "did my click take effect" or "did clicking that button
  open a dialog". Other read tools accept `include: ["causal"]` for
  forward compatibility but do not yet emit causal fields.

- **`run_macro` records macro boundaries in the causal log.** A macro
  of N steps writes N + 1 entries: one for the macro as a whole and
  one per step. `desktop_state({ include: ["causal"] })` can therefore
  distinguish "the previous action was a macro" from "the previous
  action was step K within a macro". Caveat: the causal log is a small
  ring buffer, so macros over ~8 steps may evict the earliest steps
  before they are queried.

### Fixed

- **Release workflow no longer references the removed `koffi`
  dependency.** v1.2.0 was tagged but never published because the
  release workflow tried to copy `koffi` (deleted in v1.0) into the
  release bundle and crashed during `npm install`. v1.2.1 restores the
  runtime dependency list to what `package.json` actually declares
  (`@modelcontextprotocol/sdk`, `@nut-tree-fork/nut-js`, `sharp`, `ws`,
  `zod`).

## [1.1.3] - 2026-04-28 — `browser_launch` killExisting + `scroll(action='read')` + stub catalog fixes

Two v1.1 enhancements ship together with a stub-catalog generator fix that
exposes nested `z.object` schemas to non-Windows tool discovery. Both new
features are gated behind explicit args (`killExisting:true` / `action:'read'`)
so existing callers are unaffected.

- **feat(browser): add `killExisting` option to `browser_launch` (#22, #70).**
  When true, terminate existing `chrome.exe` / `msedge.exe` / `brave.exe`
  before spawning with `--remote-debugging-port`. Resolves the case where
  a Chromium instance is already running without CDP and `browser_launch`
  silently inherits into the existing profile, leaving the port closed.
  `taskkill.exe` is invoked by absolute `%SystemRoot%\System32\taskkill.exe`
  path to defeat PATH-hijack (Codex P1). The return JSON gains `killed: string[]`
  on both `alreadyRunning` and freshly-launched paths.
- **feat(scroll): add `action='read'` for OCR + dedupe long-doc reading (#25, #71).**
  Scrolls a window page-by-page, OCRs each viewport, deduplicates overlapping
  lines, and returns the stitched text in one MCP call. OCR is bound to the
  resolved hwnd (no title-based lookup drift); scroll keys are dispatched via
  `postKeyComboToHwnd` gated by `canInjectAtTarget` so foreground changes do
  not redirect the keystroke. Falls back to nut-js global keyboard with
  re-focus on Chromium / WebView2 hosts where PostMessage is silently dropped.
  Dedupe window is bounded by the current frame length so `scrollKey:'ArrowDown'`
  (line-by-line, near-full-viewport overlap) works correctly. OCR language is
  auto-detected from the OS locale (BCP-47 primary tag passed verbatim — no
  hardcoded allowlist). Capture / OCR failures surface as a structured
  ToolResult (`ok:false` on first page, `ok:true` + `stoppedReason:"ocr_failed"` +
  partial text on later pages) instead of escaping as a tool execution error.
- **fix(stub-catalog): expand nested `z.object` schemas recursively (#71).**
  `scripts/generate-stub-tool-catalog.mjs` previously collapsed every nested
  `z.object(...)` field to an opaque `{type:'object'}`, hiding the inner
  property contract from non-Windows clients. The generator now recurses into
  the inner shape so `browser_open.launch` (`browser` / `userDataDir` / `url` /
  `waitMs` / `killExisting`), `mouse_click.origin` (`x` / `y`), and
  `screenshot.region` (`x` / `y` / `width` / `height`) all appear in
  `STUB_TOOL_CATALOG` with full property contracts. `z.record` / `z.union` /
  `z.discriminatedUnion` stay opaque (their shape is not a fixed property map).

## [1.1.2] - 2026-04-28 — stdio server defers shutdown while tool calls are in flight

Bug fix: when the MCP client closed its stdin write-end while a long-running
tool call (`terminal(action='run')`, `wait_until`, large UIA polls) was still
running, the stdio server immediately called `process.exit(0)` and the in-flight
response was lost — the client saw `MCP error -32000: Connection closed` and
retried the call from scratch. The server now defers shutdown until the
in-flight JSON-RPC requests drain (60s safety timeout), so the response is
delivered before the process exits. HTTP transport (`--http`) was unaffected.

- **fix(server): defer shutdown while tool calls are in flight (#68).**
  `process.stdin.on('end')` and `process.stdout.on('error')` now go through a
  new `requestShutdown()` path that waits for `inflightIds` (a transport-level
  JSON-RPC request id set tracked via wrapped `transport.onmessage` /
  `transport.send`) to reach zero before calling `shutdown()`. Explicit
  `SIGINT` / `SIGTERM` / `disconnect` still terminate immediately. JSON-RPC
  ids are stored with their original type (`Set<string | number>`) so a
  spec-compliant client sending both numeric and string ids in the same
  session is not undercounted (Codex P2). The wrap forwards all SDK
  options/extra args via rest-spread for forward compatibility. Closes #68.
- **chore(repro): remove unused `t0` in `tests/repros/stdin-eof-shutdown.repro.mjs`
  (CodeQL `js/unused-local-variable` #104).**

## [1.1.1] - 2026-04-28 — `modal_blocking` response surfaces blocker identity

`desktop_act` now tells the LLM *which* modal to dismiss when a touch is
blocked, closing a one-syscall gap surfaced by Haiku 4.5 during a 3-model
dogfood run on Outlook PWA. Backwards-compatible patch — the new field is
optional and engines that cannot identify the blocker still return
`modal_blocking` without it.

- **feat(desktop_act): include `blockingElement` in `modal_blocking` response (#63).**
  When a `desktop_act` call fails with `reason: "modal_blocking"`, the response now
  carries `blockingElement: { name, role, automationId? }` identifying the offending
  modal. The LLM can dismiss it directly via `click_element(name=blockingElement.name)`
  without taking an extra screenshot to figure out what to close. The session-aware
  default predicate is shared between `isModalBlocking` and the new `findBlockingModal`
  hook so the pair cannot diverge. When the caller overrides exactly one of the pair,
  the other is derived from the override (Codex P1) — `blockingElement` is omitted
  rather than surfacing an entity unrelated to the actual blocking predicate. Closes
  #63 (Haiku 4.5 dogfood feedback from 3-model comparison run on Outlook PWA).

## [1.1.0] - 2026-04-27 — Focus Leash System (Phase A + B)

Stray-write defense for keyboard automation when the user changes
foreground mid-stream. Two layers landed in this minor: terminal-class
windows auto-route through HWND-targeted WM_CHAR (foreground-independent),
and non-terminal SendInput sends are chunked with a per-chunk foreground
guard that aborts and returns `typed`/`remaining` for resumable retry.
Backwards-compatible — explicit `method` values, `DTM_BG_AUTO=1`, and the
clipboard path are unchanged.

- **feat(keyboard): Focus Leash Phase B — per-chunk foreground guard for
  non-terminal apps.** When `keyboard(action:'type')` targets a non-terminal
  window via the foreground keystroke path, the send is now split into chunks
  (default 8 chars; override via `DTM_LEASH_CHUNK_SIZE` env, range 1-1024) and
  the target's foreground state is verified between chunks via
  `checkForegroundOnce` (a no-settle variant of `detectFocusLoss`). If the user
  grabs focus mid-stream, the call aborts with `FocusLostDuringType` and the
  response includes `context.typed` (chars delivered) plus `context.remaining`
  (unsent tail) so the caller can re-focus and resume. New `abortOnFocusLoss`
  param (default true when `windowTitle` is set) disables the leash when set
  to false. Clipboard path (atomic Ctrl+V) and BG path (HWND-targeted
  WM_CHAR — Phase A) are unaffected.
  - Modifier release safety valve: on abort or unexpected exception inside
    the chunked send, explicit KeyUp is emitted for L/R Ctrl/Alt/Shift so a
    leaked modifier cannot leave the user's session with a stuck-down
    Shift/Ctrl/Alt (defense-in-depth — KeyUp is idempotent at the OS level).
  - Chunk boundaries are code-point-aware (`Array.from`) so non-BMP
    characters (emoji etc.) never get bisected between chunks; resume
    semantics (`typed` / `remaining`) stay coherent in UTF-16 code units.

- **feat(keyboard, terminal): Focus Leash Phase A — terminal-class auto-route to WM_CHAR.**
  When `keyboard(action, method:'auto')` or `terminal(action:'send', method:'auto')`
  targets a known terminal window (`CASCADIA_HOSTING_WINDOW_CLASS` for Windows
  Terminal / `ConsoleWindowClass` for cmd/PowerShell/conhost), the engine now
  automatically uses HWND-targeted PostMessage delivery instead of the foreground
  keystroke path. Keystrokes intended for a terminal can no longer be diverted to
  other windows when the user grabs focus mid-stream. Existing `DTM_BG_AUTO=1`
  env flag continues to enable BG input globally for non-terminal apps; other
  apps still default to the foreground path.
  - **2026-05-08 correction (issue #173):** the `CASCADIA_HOSTING_WINDOW_CLASS`
    half of this claim was wrong. Windows Terminal is built on WinUI/XAML and
    consumes input via `KeyEventArgs`; `PostMessage(WM_CHAR)` is queued at the
    OS layer but `TerminalControl` never reads it, so input is silently dropped.
    The auto-route quietly broke `terminal(action:'send')` for any user whose
    default terminal app was Windows Terminal, while CI (which runs under
    conhost) saw green. Fixed in v1.3.2 — WT is removed from the BG fast-path
    and a post-send UIA read-back surfaces `BackgroundInputNotDelivered` if the
    BG path is still requested explicitly.

## [1.0.5] - 2026-04-27 — Security and stability patch

Bundle of correctness fixes found after `v1.0.4`, plus a guard rail to prevent
stdio regressions from coming back.

- **fix(image_processing):** prevent `u64` underflow in the Sauvola integral-image
  sum. Large ROIs could underflow the running difference and corrupt the
  thresholded output.
- **fix(browser):** correct the `\s+` regex escape in a CDP-injected template
  literal. Whitespace matching in selector-injection paths now behaves as
  intended.
- **fix(action-guard):** replace a dead null/undefined check with `pid === 0`
  (CodeQL #103). Removes unreachable code flagged by static analysis.
- **fix(launcher-test):** skip the stdio shutdown test when the sha256 manifest
  is `PENDING`. The check ran on the release commit before CI populated the
  hash and produced a false failure.
- **chore(lint):** add an ESLint rule that guards the MCP stdio JSON-RPC stream
  (#61). Catches future `console.log` / direct `stdout` writes that would
  re-introduce the v1.0.4 issue.

## [1.0.4] - 2026-04-27 — stdio JSON-RPC stream fix (Issue #60)

Some MCP clients run the launcher with `console.debug` mapped to `stdout`,
which corrupted the JSON-RPC framing on the stdio transport (Issue #60).
All `console.debug` calls in the runtime are replaced with `console.error`
so stdout remains exclusively MCP protocol traffic.

Documentation cleanup shipped alongside the fix:

- README rewritten to match the v1.0.x positioning (28 tools, World-Graph
  default-on).
- Tool count corrected from 56 to 28 in `package.json` and `glama.json`.
- Site navigation standardized across pages; v1.0 milestone article added.

## [1.0.3] - 2026-04-26 — Release infrastructure fix

The v1.0.0 tag built the GitHub Release zip successfully but the `npm-publish`
job failed because `npm publish --ignore-scripts` still triggered the
`prepare: tsc` lifecycle and `node_modules` was missing on the ubuntu-latest
runner — TypeScript could not resolve `@types/node`, the MCP SDK, or zod.

Add an explicit `npm ci` step in `release.yml` so the prepare lifecycle has
the dev dependencies it needs. v1.0.1 contains no functional changes from
v1.0.0; the surface, lease hardening, security fixes, and CI Rust coverage
are identical.

## [1.0.0] - 2026-04-26 — Tool Surface Reduction (Phase 1+2+3+4) + V2 World-Graph default-on + lease hardening

### Highlights

- **65 → 28 public tools.** Tool Surface Reduction Phase 1 (naming redesign), Phase 2 (family-merge dispatchers), Phase 3 (browser rearrangement), Phase 4 (privatize / absorb) all shipped. The MCP catalogue is 26 stub-catalog entries plus 2 dynamic v2 World-Graph tools (`desktop_discover` / `desktop_act`).
- **Anti-Fukuwarai v2 (World-Graph) is the default surface.** `desktop_discover` issues entity leases; `desktop_act` consumes them. Kill switch `DESKTOP_TOUCH_DISABLE_FUKUWARAI_V2=1` exposes a v1 fallback tool set (`get_windows` / `get_ui_elements` / `set_element_value`) for troubleshooting only.
- **Lease hardening.** Payload-size aware TTL with a soft-expiry advisory (`response.softExpiresAtMs` ≈ 60 % of the TTL window) tells the LLM when to refresh proactively; cap raised to 60 s for large explore + payload combos. Session eviction is now wired into a `.unref`'d 30 s timer so long-running processes don't leak.
- **Security audit pass.** CWE-94 in CDP `cdpFill` fixed (raw selector interpolation → JSON.stringify), HTTP CORS narrowed from `*` to a localhost-origin allowlist with proper `Vary: Origin`, native vision-backend Mutex poison handled.
- **CI gains Rust regression coverage.** windows-latest CI now runs the napi-rs build (`build:rs:debug`) on every PR, so any drift in the FFI shape / `build.rs` / Cargo features fails fast.
- **Two new browser DX wins.** `wait_until(url_matches)` waits on `location.href`; `browser_get_dom` now attaches a body-structure hint to ElementNotFound errors so the LLM gets an alternative-selector starting point.

### Breaking Changes — Phase 1 (Naming Redesign, 10 tools)

This phase renames 10 tools with **no aliases**.

| Old name | New name | Notes |
|---|---|---|
| `get_context` | `desktop_state` | Read-only desktop observation (returns `attention` field) |
| `desktop_see` | `desktop_discover` | Lease-emitting entity discovery |
| `desktop_touch` | `desktop_act` | Lease-consuming entity action (returns `attention` field) |
| `engine_status` | `server_status` | MCP server status diagnostic |
| `browser_connect` | `browser_open` | CDP connect + list tabs |
| `browser_click_element` | `browser_click` | Find + click via CSS selector |
| `browser_fill_input` | `browser_fill` | Fill controlled inputs via CDP |
| `browser_get_form` | `browser_form` | Inspect form fields |
| `browser_get_interactive` | `browser_overview` | List all interactive elements |
| `browser_find_element` | `browser_locate` | CSS selector → screen coords |

### Breaking Changes — Phase 2 (Family Merge, 13 tools → 5 dispatchers)

This phase merges 13 tools into 5 family dispatchers via discriminated `action` parameter.

| Old name | New invocation |
|---|---|
| `keyboard_type({text})` | `keyboard({action:"type", text})` |
| `keyboard_press({keys})` | `keyboard({action:"press", keys})` |
| `clipboard_read()` | `clipboard({action:"read"})` |
| `clipboard_write({text})` | `clipboard({action:"write", text})` |
| `pin_window({title, duration_ms?})` | `window_dock({action:"pin", title, duration_ms?})` |
| `unpin_window({title})` | `window_dock({action:"unpin", title})` |
| `dock_window({title, corner, ...})` | `window_dock({action:"dock", title, corner, ...})` |
| `scroll({direction, amount, ...})` | `scroll({action:"raw", direction, amount, ...})` |
| `scroll_to_element({...})` | `scroll({action:"to_element", ...})` |
| `smart_scroll({...})` | `scroll({action:"smart", ...})` |
| `scroll_capture({...})` | `scroll({action:"capture", ...})` |
| `terminal_read({windowTitle, ...})` | `terminal({action:"read", windowTitle, ...})` |
| `terminal_send({windowTitle, input, ...})` | `terminal({action:"send", windowTitle, input, ...})` |

**New `terminal({action:"run", ...})` workflow** — sends input, waits, and reads in one call. Returns `completion={reason, ...}` with reasons: `quiet | pattern_matched | timeout | window_closed | window_not_found`.

```js
terminal({action:"run", windowTitle:"PowerShell", input:"npm test",
          until:{mode:"pattern", pattern:"npm test:"}, timeoutMs:30000})
// → {output, completion:{reason:"pattern_matched", elapsedMs, matchedPattern}}
```

### Breaking Changes — Phase 3 (Browser Rearrangement, 4 tools absorbed/privatized)

This phase reorganizes the browser CDP family from 13 → 9 tools by absorbing
two pairs of related tools into discriminated unions and privatizing one.

| Old call | New call |
|---|---|
| `browser_launch({})` | `browser_open({launch:{}})` |
| `browser_launch({browser, port, userDataDir, url, waitMs})` | `browser_open({port, launch:{browser, userDataDir, url, waitMs}})` |
| `browser_open({port})` (connect-only) | `browser_open({port})` (unchanged — `launch` is optional) |
| `browser_eval({expression})` | `browser_eval({action:"js", expression})` |
| `browser_eval({expression, withPerception})` | `browser_eval({action:"js", expression, withPerception})` |
| `browser_get_dom({selector, maxLength})` | `browser_eval({action:"dom", selector, maxLength})` |
| `browser_get_app_state({selectors, maxBytes})` | `browser_eval({action:"appState", selectors, maxBytes})` |
| `browser_disconnect({port})` | (removed — process exit auto-cleanup) |

Notes:
- `browser_open({launch:{}})` is **idempotent**: when a CDP endpoint is already
  live on the target port, the spawn step is skipped and connect proceeds.
  Pass `launch:{}` to use defaults (chrome → edge → brave auto-resolution,
  `C:\tmp\cdp` profile, no initial URL); omit `launch` entirely for pure connect.
- `browser_eval({action:'dom'|'appState'})` is wrapped with `withPostState` so
  all three actions (`js` / `dom` / `appState`) attach `post.perception` when
  guards run. Previously only `browser_eval` did.
- `browser_eval({expression})` (without `action`) now fails validation —
  callers must supply `action:'js'`.
- `browser_open({launch:{...}})` returns the connect payload (`tabs[].active`).
  The former `browser_launch` extras (`alreadyRunning`, `launched.{browser,path}`)
  are dropped from the LLM-facing response; spawn state can be inferred from
  whether tabs[] returns immediately vs after a short delay.

### Breaking Changes — Phase 4 (Privatize / Absorb, 20 tools)

The largest reduction phase — 20 tools either privatized (entry-point removed,
internal handlers retained for tests / future facades) or absorbed into the
World-Graph core (desktop_state / desktop_discover / desktop_act) plus the
unified screenshot tool.

#### Privatized (10 — handler retained as internal export)

| Old call | New path |
|---|---|
| `events_subscribe` / `events_poll` / `events_unsubscribe` / `events_list` | Use `wait_until` for one-shot waits (`condition='window_appears'`/`'terminal_output_contains'`/`'element_matches'`/`'focus_changes'`). Multi-event monitoring removed; revive via facade in a later phase if dogfood shows it's needed. |
| `perception_register` / `perception_read` / `perception_forget` / `perception_list` | Auto Perception (v0.12+) attaches `attention` to `desktop_state` / `desktop_act` responses automatically. Action tools auto-guard when given `windowTitle`. |
| `get_history` | Debug-only tool — removed from public surface. |
| `mouse_move` | Hover-trigger UIs are rare; use `mouse_click` for click targets. |

#### Absorbed into `screenshot` (3)

| Old call | New call |
|---|---|
| `screenshot_background({windowTitle})` | `screenshot({windowTitle, mode:'background'})` |
| `screenshot_ocr({windowTitle, language})` | `screenshot({windowTitle, detail:'ocr', ocrLanguage})` |
| `scope_element({windowTitle, name, automationId, ...})` | Discover element bounds via `desktop_discover`, then `screenshot({windowTitle, region:{x,y,width,height}})`. The UIA child-tree return value is no longer surfaced — `desktop_discover` already exposes that structure. |

#### Absorbed into `desktop_act` (1)

| Old call | New call |
|---|---|
| `set_element_value({windowTitle, value, name, automationId})` | `desktop_act({action:'setValue', lease, text:value})`. Lease comes from `desktop_discover`. UIA ValuePattern path or CDP fill path selected automatically based on entity source. |

#### Absorbed into `desktop_state` response fields (4)

| Old call | New call |
|---|---|
| `get_active_window()` | `desktop_state().focusedWindow` (always returned) |
| `get_cursor_position()` | `desktop_state({includeCursor:true}).cursor` |
| `get_document_state({port,tabId})` | `desktop_state({includeDocument:true,port?,tabId?}).document` |
| `get_screen_info()` | `desktop_state({includeScreen:true}).screen` |

#### Absorbed into `desktop_discover` response fields (2)

| Old call | New call |
|---|---|
| `get_ui_elements({windowTitle, ...})` | `desktop_discover({target:{windowTitle}}).entities[]` (`entityId` / `label` / `role` / `confidence` / `sources` / `primaryAction` / `lease`; `rect` only when `debug:true`) |
| `get_windows()` | `desktop_discover().windows[]` (`zOrder` / `title` / `hwnd` / `region` / `isActive` / `isMinimized` / `isMaximized` / `processName`) |

The legacy `get_windows.isOnCurrentDesktop` virtual-desktop flag is **not**
included in `desktop_discover.windows[]` because it requires an async
PowerShell call. Callers needing virtual-desktop awareness can keep using
the internal `getWindowsHandler` (still exported for tests / facades).
Other action tools (`screenshot`, `mouse_click`, `keyboard`, …) accept
`hwnd` strings directly from `windows[].hwnd` for exact-handle workflows.

#### `run_macro` DSL TOOL_REGISTRY migrated to v1.0.0 names

The pre-Phase-1 compatibility layer in `run_macro` was retired. The macro DSL
now accepts only the v1.0.0 dispatcher names — for example
`{tool:'keyboard', params:{action:'type', text:'hello'}}` instead of
`{tool:'keyboard_type', params:{text:'hello'}}`. Macros built for v0.x must
be rewritten alongside direct tool calls.

#### v2 kill-switch fallback (Codex PR #41 round 6)

Anti-Fukuwarai v2 (`desktop_discover` / `desktop_act`) is on by default since
v0.17. Phase 4 absorbs `get_ui_elements` / `get_windows` /
`set_element_value` into v2's response fields and dispatcher actions; to
keep `DESKTOP_TOUCH_DISABLE_FUKUWARAI_V2=1` deployments capability-complete,
those three V1 tools are **re-published as fallback** when the kill switch
is set:

```
DESKTOP_TOUCH_DISABLE_FUKUWARAI_V2=1
  → desktop_discover / desktop_act       NOT registered
  → get_windows / get_ui_elements / set_element_value  registered (V1 fallback)
```

The descriptions are prefixed with `[V1 fallback — registered only when ...]`
so the LLM sees they are a fallback layer, not the primary surface. The
`run_macro` DSL mirrors the same gate: in v2 mode the fallback entries
short-circuit with a `"v2 mode use ..."` hint instead of executing.

Other Phase 4 privatizations have non-v2 replacements (`desktop_state.include*`
flags / `screenshot` dispatcher / `wait_until` / `mouse_click`) and stay
private regardless of the kill switch.

### Tool Count

- Phase 1 + Phase 2 + Phase 3 + Phase 4 combined: **65 → 28 public tools** (about 57% reduction; matches plan §13 target of 27 ± 1).
- Stub catalog: **26 entries** (v2 `desktop_discover` / `desktop_act` are dynamic, registered at startup, not in static catalog → 26 + 2 = 28 public surface).

### Phase 4 Outstanding (deferred to Phase 5)

- Pre-existing test-isolation flakiness in `tests/unit/registry-lru.test.ts` (Phase 3 §3.3) — unrelated to Phase 4, vitest `vi.mock` leak issue. Tracked for Phase 5.
- Pre-existing E2E flakiness in `tests/e2e/context-consistency.test.ts` C3 (Save-As dialog detection on Win11 MSStore Notepad) and `tests/e2e/rich-narration-edge.test.ts` B1 (Chromium narrate:rich) — Phase 5 dogfood will verify.
- `browser_disconnect` / `mouse_move` facade revival decision — Phase 5 dogfood will confirm whether the privatized capability is missed.
- MCP server instructions text (`src/server-windows.ts`) extension for the new screenshot mode/detail/region values and desktop_state include* flags — deferred to Phase 5 dogfood judgement to avoid preemptive surface bloat.
- Performance / token-cost release notes generation via the refreshed `scripts/measure-tools-list-tokens.ts`.

### Changed

- `src/server-windows.ts` instructions text updated for Phase 1 + Phase 2 naming + Phase 4 WindowNotFound recovery.
- `src/stub-tool-catalog.ts` regenerated (26 entries after Phase 4).
- All LLM-visible strings (description / suggest / error.message / engine layer literal types / `failWith` tool labels) updated:
  - `_errors.ts` SUGGESTS for `WindowNotFound` / `ElementNotFound` / `InvokePatternNotSupported` / `TerminalWindowNotFound` rewritten to point at `desktop_discover` / `desktop_act({action:'setValue'})` / `screenshot({region})` / `terminal({action:'send'})`.
  - `_errors.ts` `BrowserNotConnected.suggest` → `browser_open({launch:{}})` (Phase 3).
  - `_errors.ts` `GuardFailed` / `LensNotFound` / `LensBudgetExceeded` rewritten away from privatized perception_* tools.
  - `engine/perception/guards.ts` (10) + `resource-model.ts` (2) `suggestedAction` → `desktop_state` (was: `perception_read`).
  - `desktop-state.ts` description: declares which former `get_*` tools are absorbed via `include*` flags.
  - `desktop-register.ts` (`desktop_discover` description): V1 fallback list `get_ui_elements` → `click_element`.
  - `screenshot.ts` `failWith` tags inside `screenshotBgHandler` / `screenshotOcrHandler` re-attribute to `"screenshot"` (the public dispatcher name).
  - `keyboard.ts` / `mouse.ts` / `dock.ts` / `window-dock.ts` / `workspace.ts` / `screenshot.ts` schema descriptions: hwnd hints "from `get_windows`" → "from `desktop_discover`"; monitor hints "from `get_screen_info`" → "from `desktop_state({includeScreen:true})`".
  - `browser.ts` `failWith` calls re-attribute internal handlers to their public dispatcher names (`browser_get_dom` / `browser_get_app_state` → `browser_eval`; `browser_launch` → `browser_open`).
- `README.md`, `README.ja.md`, `docs/system-overview.md`, `docs/tool-surface-reduction-plan.md`, `docs/tool-surface-known-issues.md` updated for Phase 4.
- `.gitignore` strengthened: `.vitest-out*.txt` / `.vitest-out*.json` wildcards (Phase 2 §2.6 follow-up).
- `scripts/measure-tools-list-tokens.ts` Tier sets refreshed for the v1.0.0 surface.
- Comment-only references to pre-Phase-1/2/3 names in `src/engine/` and `src/tools/` polished to current dispatcher names (16+ touchpoints across uia-bridge, vision-gpu, world-graph, layer-buffer, ocr-bridge, desktop-executor, desktop-providers, desktop, server-windows, utils/launch).

### Pre-v1.0 carry-over: `browser_eval` IIFE wrapping (rolled into the v1.0 series)

The notes below were queued under [Unreleased] before v1.0 and were folded
into the v1.0 release sequence; preserved here for historical context.

#### Added
- **`browser_eval` snippets are automatically wrapped in an async IIFE
  before evaluation.** This prevents `const` / `let` redeclaration
  errors when calling `browser_eval` multiple times in the same tab
  with the same variable names.
- Expression-shaped snippets preserve their return value without an
  explicit `return`.
- Statement-shaped snippets still preserve completion values (e.g.
  `const x = 1; x` returns `1`). On pages whose CSP blocks `unsafe-eval`,
  the wrapper falls back to a plain IIFE block so the snippet still
  runs (the completion value may be lost, but no error is thrown).
- Snippets that are already wrapped in an IIFE pass through unchanged.

#### Changed
- The `browser_eval` schema description documents the IIFE wrapping
  behaviour and notes that `window.*` / `globalThis.*` should be used
  when state must persist across calls.

#### Breaking Changes
- **Variable declarations no longer persist across `browser_eval`
  calls.** Previously, `var` declarations evaluated in the same CDP
  session were visible in subsequent calls; they are now scoped to
  each individual snippet. Migrate persistent state to
  `window.myVar = …` or `globalThis.myVar = …`.

## [0.14.0] - 2026-04-18 — Background Input (WM_CHAR) + SetValue Chain + Terminal BG Fast-Path

### Added
- **Background input engine** (`src/engine/bg-input.ts`): WM_CHAR/WM_KEYDOWN injection via
  `PostMessageW` — delivers keystrokes to a target HWND without changing the foreground window.
  Works for standard Win32 controls, Windows Terminal, conhost, cmd, and PowerShell.
  Chromium (Chrome/Edge/Electron) and UWP sandboxed apps are automatically excluded.
- **`keyboard_type` / `keyboard_press`**: new `method:"auto"|"background"|"foreground"` parameter.
  `"background"` injects via WM_CHAR without bringing the window to front.
  `"auto"` selects BG when `DTM_BG_AUTO=1` and the target supports injection, else foreground.
- **`terminal_send`**: new `method` + `chunkSize` parameters. BG mode sends in 100-char chunks
  to avoid queue saturation. Windows Terminal and conhost are fast-pathed as always-supported.
  Duplicate Enter is suppressed when input already ends with CR/LF.
- **`set_element_value` channel chain**: ValuePattern → TextPattern2 → keyboard fallback.
  Enabled via `DTM_SET_VALUE_CHAIN=1` (default off for safety). Uses `TryGetCurrentPattern`
  for locale-independent TextPattern2 detection.
- New error codes: `BackgroundInputUnsupported`, `BackgroundInputIncomplete`,
  `SetValueAllChannelsFailed`.

### Fixed
- **Modal false-positive** (`Windows 入力エクスペリエンス` IME window detected as modal):
  Added `SYSTEM_RESIDENT_CLASSES` blocklist; `WS_EX_TOPMOST` demoted from standalone modal
  trigger to confidence booster (+0.03). Fixes `safe.keyboardTarget` guard always blocking
  with lensId on Japanese Windows.
- **Tab-strip drag detection** (`mouse_drag`): horizontal drags starting in the title-bar area
  of tabbed apps (Notepad, Terminal, Chrome, VS Code, etc.) are now blocked by default with
  `TabDragBlocked` error. Pass `allowTabDrag:true` to rearrange or detach tabs intentionally.
- **`getFocusedChildHwnd`**: guard `targetThread === 0` and `attached=false` before calling
  `GetFocus()` — prevents reading caller-thread focus when `AttachThreadInput` fails.

### Changed
- Default mouse movement speed increased from 1500 → 3000 px/sec.
  Override with `DESKTOP_TOUCH_MOUSE_SPEED` env var or per-call `speed` parameter.

### Feature Flags (default OFF — zero impact on existing users)
- `DTM_BG_AUTO=1`: enables automatic BG channel selection for `keyboard_type` / `keyboard_press`
  / `terminal_send` when `method:"auto"` and the target supports WM_CHAR injection.
- `DTM_SET_VALUE_CHAIN=1`: enables TextPattern2 + keyboard fallback in `set_element_value`.

### Compatibility
- 56 tools unchanged (no additions or removals).
- All new parameters are optional with backward-compatible defaults.
- `DTM_BG_AUTO=0` and `DTM_SET_VALUE_CHAIN=0` (both default) preserve all existing behavior.

## [0.13.1] - 2026-04-18 — CodeQL fixes + MCP Registry listing

### Fixed
- `browser_click_element`: removed `JSON.stringify(selector)` from `suggest` hint string to eliminate
  CWE-94 code-injection false-positive flagged by CodeQL (alerts #67/#68). The hint is now a
  generic fixed string instead of an interpolated selector value.
- `_action-guard.ts`: removed duplicate `consumeFix` from local `import` statement (alert #69).
  It is still re-exported for callers via `export { ... } from`.

### Chore
- Removed unused `vi` import from `browser-ready-policies.test.ts` (alert #70).
- Removed unused `forgetLens`, `readLens`, `refreshWin32Fluents`, `buildWindowIdentity` from
  `registry-lru.test.ts` (alerts #71-73).
- Added `server.json` MCP Registry manifest for future listing on `registry.modelcontextprotocol.io`.
- Added `mcpName` field to `package.json` per MCP Registry requirements.

### Compatibility
- No behavior change. All existing tool APIs unchanged.

---

## [0.13.0] - 2026-04-18 — v3 Auto-Perception Final Closure

### Added (Phase D — Target-Identity Timeline)
- **Semantic target-scoped event timeline** with 13 event kinds: `target_bound`,
  `action_attempted`, `action_succeeded`, `action_blocked`, `title_changed`,
  `rect_changed`, `foreground_changed`, `navigation`, `modal_appeared`,
  `modal_dismissed`, `identity_changed`, `target_closed`, `compacted`.
  Retention: per-target ring (32), global cap (256), session-scoped.
  Events older than 15 minutes are automatically compacted into summary entries.
- `get_history` now includes a compact `recentTargetKeys` array (3 most recent
  target keys; does not include event bodies — prevents history bloat).
- `perception_read(lensId)` now includes `recentEvents` (up to 10 events) for
  the lens's target, each containing `tsMs`, `semantic`, `summary`, optional
  `tool` and `result` fields.
- MCP resources `perception://target/{targetKey}/timeline` and
  `perception://targets/recent` behind the existing
  `DESKTOP_TOUCH_PERCEPTION_RESOURCES=1` flag, with push notifications on new
  events (per-URI 300ms debounce). Client disconnect cleans up listeners via
  `server.onclose`.
- Sensor-sourced timeline events (`title_changed`, `rect_changed`,
  `foreground_changed`, `navigation`, `modal_appeared`, `modal_dismissed`,
  `identity_changed`) emitted from native WinEvent / CDP fluent changes
  (200ms leading-edge debounce per (targetKey, semantic) pair; action/post
  events are never debounced to preserve failure traces).

### Added (Phase G — SuggestedFix full tool coverage)
- `keyboard_type({ fixId })`, `click_element({ fixId })`,
  `browser_click_element({ fixId })` now accept one-shot `fixId` approvals
  (15s TTL). `SuggestedFix.tool` union widened to all 4 tools specified
  in v3 §7.1: `"mouse_click" | "keyboard_type" | "browser_click_element" |
  "click_element"`.
- `fixId` approval includes target-fingerprint revalidation (window: `pid +
  processStartTimeMs` via Win32; browser tab: deferred to subsequent guard).
  Returns `FixTargetMismatch` if the target process changed.
- SuggestedFix emission extended to keyboard identity drift, UIA identity
  change, and browser tab readiness drift.

### Added (Phase I — `mouse_drag` endpoint guard)
- `mouse_drag` now guards **both** start and end coordinates. Cross-window
  drags (including dragging to the desktop/wallpaper) are blocked by default.
  Pass `allowCrossWindowDrag: true` to opt in for deliberate cross-window or
  desktop-range-selection drags.

### Added (Phase J — `browser_eval` structured response)
- `browser_eval({ withPerception: true })` returns structured JSON
  `{ ok, result, post }` with `post.perception` attached. Default `false`
  preserves the raw-text return for backwards compatibility. Circular
  references, functions, and BigInt in eval results are handled safely via
  `WeakSet`-based serialization.

### Changed (Phase E — Manual Lens LRU)
- Manual lens eviction is now **LRU (touch-on-use)** instead of FIFO.
  `evaluatePreToolGuards`, `buildEnvelopeFor`, and `readLens` promote the
  accessed lens to most-recently-used. `listLenses`, `getLens`, sensor loops,
  and resource reads do not touch. MAX=16 unchanged.

### Changed (Phase F — Browser readiness action-sensitive policies)
- `browser_click_element`: `readyState !== "complete"` is now a **pass-with-note**
  when the target selector is already in-viewport (policy `selectorInViewport`).
- `browser_navigate`: `readyState === "interactive"` passes with a warn note
  (policy `navigationGate` — navigation-in-progress is acceptable for pre-nav
  guard).
- `browser_eval`: strict block on `readyState !== "complete"` retained (default
  policy `strict`). Use `withPerception: true` to receive a structured response
  with guard status.

### Chore (Phase H — Code Scanning cleanup)
- Removed 1 trivial conditional and 6 unused local variables / imports flagged
  by GitHub Code Scanning (CodeQL). No behavior change.

### Compatibility
- Existing `lensId` workflows unchanged.
- Existing `post.perception` shape unchanged.
- New optional fields `recentEvents`, `recentTargetKeys` are additive.
- `browser_eval` default return is unchanged (raw text); structured mode is
  opt-in via `withPerception: true`.
- `mouse_drag` cross-window/desktop drags are now blocked by default (new
  behavior). Pass `allowCrossWindowDrag: true` for prior behavior. In-window
  drags are unaffected.
- `DESKTOP_TOUCH_AUTO_GUARD=0` rollback path unchanged.

---

## [0.12.0] - 2026-04-17

### Added (Auto Perception)
- **Auto guard for action tools**: `mouse_click`, `mouse_drag`, `keyboard_type`,
  `keyboard_press`, `click_element`, `set_element_value`, `browser_click_element`,
  `browser_navigate` now auto-guard using `windowTitle` / `tabId` / `port`
  without requiring `perception_register`.
- `post.perception` is now attached on both success **and failure** responses so
  LLMs can recover from guard blocks without taking another screenshot.
- **HotTargetCache**: hidden short-term target cache (6 slots, idle TTL 90s, hard
  TTL 10 min, bad TTL 15s) for repeated actions on the same window/tab.
  Improves guard performance on consecutive actions; does not consume manual lens
  budget (16 slots).
- **SuggestedFix + `mouse_click({ fixId })`**: one-shot recovery approval when a
  guard detects recoverable coordinate drift or identity change. `fixId` TTL is
  15s. The server revalidates the target fingerprint before executing.
- Environment variable `DESKTOP_TOUCH_AUTO_GUARD=0` to disable all auto-guard
  behavior and revert to v0.11.12 semantics.

### Fixed
- **`mouse_click` guard now evaluates the FINAL click coordinate** (after
  `origin`/`scale` conversion and homing), not the stale input coordinate.
  Previously the guard could silently pass a click whose final screen coordinate
  was outside the lens rect. Manual `lensId` users may see new `GuardFailed`
  errors for cases that were previously silently passing — this is intentional;
  verify the click is actually where you intend.

### Changed
- Tool descriptions for 8 action tools now prefer `windowTitle`/`tabId`
  arguments over explicit `lensId`. `perception_register` is now advertised
  as an advanced/debug API.
- `post.perception` type widened to `PerceptionEnvelope | AutoGuardEnvelope`
  (discriminated by `kind`: `"manual"` vs `"auto"`).

### Compatibility
- Existing `lensId`-based workflows continue to work unchanged.
- `perception_register` / `perception_read` / `perception_forget` /
  `perception_list` API is unchanged.
- `DESKTOP_TOUCH_AUTO_GUARD=0` restores v0.11.12 behavior exactly.
