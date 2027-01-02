# Release Process

This project uses a hybrid distribution model:

- npm publishes a lightweight launcher package: `@harusame64/desktop-touch-mcp`
- GitHub Releases publish the real runtime zips: `desktop-touch-mcp-windows.zip`, and since the Mac port
  `desktop-touch-mcp-macos-arm64.zip` (Apple Silicon, "macOS preview"; release.yml `macos-release`
  builds it after the Windows zip)

Users run:

```bash
npx -y @harusame64/desktop-touch-mcp
```

On first run, the npm launcher resolves the runtime by npm package version.
For package `X.Y.Z`, it fetches GitHub Release tag `vX.Y.Z`, verifies the zip for
its platform (`desktop-touch-mcp-windows.zip` on Windows, `desktop-touch-mcp-macos-arm64.zip` on an
Apple Silicon Mac) against that zip's own SHA256, then extracts it under
`%USERPROFILE%\.desktop-touch-mcp` (`~/.desktop-touch-mcp` on macOS) and starts `dist/index.js`.

## Safety Rules

- Do not commit npm tokens, OTPs, recovery codes, or `.npmrc`.
- Keep release documentation in git. It should describe commands and flow only, not secrets.
- Publish GitHub Release assets before publishing the matching npm version.
- Never move an existing release tag. If a tag already exists, publish a new patch version.
- Prefer `npm deprecate` over `npm unpublish` for bad published versions.

## Local Pre-Merge Testing

`npm run test:capture` is the canonical pre-merge test runner, and it is the only place the unit
SUITE runs: the windows-latest unit step was removed in `4b1a5155` — what remains in
`.github/workflows/ci.yml` is the NOTE explaining why, not a commented-out step.

**Corrected 2026-09-15 (#662):** two unit FILES do now run in CI —
`tests/unit/the-wire-spelling-of-a-widened-field.test.ts` and
`tests/unit/flatten-union-schema.test.ts`, as `npm run check:wire-pins` in the separate
`wire-schema-pins` job on ubuntu-latest, because a pin nobody executes is not a pin and because
what they check — the shape of a JSON document built from zod at module scope — has no platform.
They are NOT import-hermetic: the tools they import load nut-js, which dlopens libX11/libXtst, so
that job installs those libs explicitly. Anything added to `check:wire-pins` inherits that, not a
hermeticity it does not have. The macOS job also runs a few files by name: the `mac-*` and
`launcher-*` cells, the description caps, the release-lock check, and the pins on shipped
descriptions, advice and the PowerShell element reads. The suite has over 550 files. A green CI still
says nothing about the suite, and nothing about any cell that needs the native addon or Windows.

**Always rebuild the Rust native addon first** if any file under `src/*.rs` or
`Cargo.toml` has changed since the last build:

```bash
npm run build:rs:debug   # ~30s, debug build, fastest
# or
npm run build:rs         # release build, slower but matches CI artifact
```

The compiled binary lives at `desktop-touch-engine.win32-x64-msvc.node` (gitignored).
A stale binary causes preprocess / vision_backend tests to fail or panic with
errors that look like real test failures (e.g. "scale must be 1, 2, or 3" when the
source already supports 1..4). Check timestamps if confused:

```bash
ls -la desktop-touch-engine.win32-x64-msvc.node
git log -1 --format=%cd -- 'src/*.rs' 'src/**/*.rs' Cargo.toml
```

If the binary is older than the latest Rust commit, rebuild before running tests.

## Version Checklist

Update:

- `package.json` / `package-lock.json`
- `src/version.ts`
- `CHANGELOG.md` — add a new entry at the top for `X.Y.Z`. Match the existing
  patch-style format (`## [X.Y.Z] - YYYY-MM-DD — short title`, then a short
  paragraph or bullet list of fixes). **If an `## [Unreleased]` section exists,
  fold its bullets into the new `X.Y.Z` entry (give it a user-facing title) and
  delete the `[Unreleased]` heading — never ship an orphan `[Unreleased]`
  section.** Stage it with the other version files in Phase 3.

They should all match the release version, for example `0.11.4`.

**Write the CHANGELOG's dependency lines from what the zip ships, against the previous release's tag**, not from
the PRs merged since. Dependency PRs merge between releases, so "from" in one PR is often a version no release
shipped (2.4.6: #1139 bumped ws from 8.23.2, but 2.4.5 shipped 8.23.0, and sharp and semver had changed in
earlier PRs). List every shipped package whose version changed:

```bash
git show vPREV:release/package-lock.json > prev-release-lock.json
node -e 'const o=require(process.argv[1]).packages,n=require(process.argv[2]).packages;for(const k of [...new Set([...Object.keys(o),...Object.keys(n)])].sort()){const a=o[k]?.version,b=n[k]?.version;if(k&&a!==b)console.log(k,a,"->",b)}' "$PWD/prev-release-lock.json" "$PWD/release/package-lock.json"
```

Use:

```bash
npm version 0.11.4 --no-git-tag-version
```

`src/version.ts` and `bin/launcher.js` `PACKAGE_VERSION` are **automatically updated** by the `version` lifecycle hook
(`scripts/sync-version.mjs`). No manual edit needed.

`bin/launcher.js` `RELEASE_MANIFEST.tagName` must be updated manually.
`RELEASE_MANIFEST.sha256` is set to `"PENDING"` and **automatically updated by CI** (`npm-publish` job in `release.yml`).

`npm run check:launcher-manifest` will **fail** while sha256 is `"PENDING"`. That is expected and intentional —
it prevents accidental local `npm publish` before the automated job runs.

To sync manually without bumping:

```bash
npm run sync-version
```

## Preflight

Run:

```bash
node --check bin/launcher.js
npm run check:launcher-manifest
npm run lint            # stale eslint-disable directives are errors, so CI would fail on them
npm run build
npm publish --dry-run
```

`npm run lint` is here so the guard is local: `.githooks/pre-push` blocks only
direct pushes to `main` and commit messages carrying a Claude session id — it
does not lint, so lint otherwise runs for the first time in CI.

The release flow's direct pushes to `main` still need `DESKTOP_TOUCH_ALLOW_MAIN_PUSH=1`
for the branch guard. The session-id check is a different matter: the flow below
makes a `Prepare release X.Y.Z` commit and pushes it, so there IS a commit to
scan — it passes because that message is clean, not because there is nothing to
look at. `DESKTOP_TOUCH_ALLOW_MAIN_PUSH=1` does not cover it, so a release commit
that somehow kept a session line — `commit-msg` skipped, or the hook path not
installed — is refused like any other.

### Dogfood Pass (Required, v1.3 lesson)

Automated tests + doc audits cannot catch every silent-success / contract
drift — `run_macro({stop_on_error:true})` was returning step-level
`ok:true` even when an inner step's envelope was `ok:false`, silently
running destructive subsequent steps. The bug existed since the v1.0.0
era and survived every Phase 5 / Phase 6 production-fix audit because no
automated test exercised the inner-failure halt path. Phase 6 dogfood
(real-world manual scenario execution, post-PR-A/B closure) caught it
end-to-end (`docs/llm-audit/phase6-dogfood-findings.md` §F1).

Going forward, each release MUST execute the dogfood scenarios in
`docs/llm-audit/dogfood-scenarios/` before `npm publish`:

1. **Step 1 smoke test** (~5 min): MCP rebuild + reload, confirm
   `tools/list` description text reflects the latest code, sanity-check
   one error-path emission.
2. **Step 2 Phase-5-fix path verification** (~20 min): exercise every
   real-world recovery path that Phase 5 / Phase 6 fixes touched (E1
   typeViaClipboard, E3 mouse_drag ForegroundRestricted, E4
   scroll:to_element ElementNotFound, AutoGuardBlocked emission).
3. **Step 3 Tier-1 north-star verification** (~30-60 min): keyboard /
   mouse / terminal / clipboard / scroll silent-success contract
   scenarios.
4. **Step 4 Tier-2 carry-over** (~15 min): workspace_launch / run_macro
   / notification_show / browser_form error path scenarios.

Document any new finding in `docs/llm-audit/phase{N}-dogfood-findings.md`,
fix P1 (north-star violation) before release, defer P2/P3 to a follow-up
release with explicit carry-over note.

The `run_macro` F1 / F2 fix (PR #229) is the canonical case study: a P1
silent-success drift discovered post-Phase-6-closure, fixed before
v1.4.0 release. Every future release should treat dogfood as a release
gate, not an optional polish step.

#### Narrowing the scope (user decision, per release)

The four steps above are the default. The scope may be narrowed **only** when the
release's diff is shown to be confined to one tool's path — demonstrate it from the
diff itself (`git show --stat`, then confirm the shared-module hunks do not reach
other dispatch paths), not from the PR title. The narrowed pass must still exercise
that tool end-to-end on a real app, and the decision is the user's, not the agent's.

Record every narrowing here so the exceptions stay visible:

- **v1.16.0 (2026-08-29)** — scroll-only pass. The release carried one functional
  change (PR #590); its hunks in the shared modules were confined to the wheel
  dispatch (`postWheelToHwnd` / `dispatchScrollWheel` / wheel encoding), a comment-only
  edit in `_errors.ts`, and a type-level field declaration in `layer-buffer.ts`.
  Executed: Step 1 smoke, plus `action='raw'` and `action='smart'` against a Tauri app
  and Notepad with before/after screenshots. That pass is what caught the wrong
  "one notch = one line of text" figure in the CHANGELOG and the shipped `scroll`
  tool description — a narrowed dogfood still earns its place.
- **v2.3.0 (2026-10-12)** — no dogfood pass; smoke only (build, HTTP 6/6, npx). This is NOT a
  diff-confined narrowing: the release carries everything merged since 2.2.0 (the macOS preview,
  the background-reading change, the tool-schema descriptions, `key_locker` `fill_once`). The user
  decided to release on what had been measured and patch the next day if needed. What was measured:
  the fill_once real-machine cells F1–F11 on cddb1152. Not run: E1–E3, the echo-off read added
  just before release (ac897c30); a misread fails closed (`echo_on`, nothing typed).
  The release run's `npm-publish` job went red although the publish succeeded: `npm publish`
  printed `+ @harusame64/desktop-touch-mcp@2.3.0` at 14:24:25Z, but the registry first served
  2.3.0 at about 14:28:50Z. **Verify npm publish** polls for 2 minutes (12 × 10 s), so it gave up
  first. A red Verify step is therefore not proof that nothing was published: check
  `npm view @harusame64/desktop-touch-mcp@X.Y.Z version` for several minutes before cutting a patch.
  (Since 2026-10-28, after 2.3.4 went red the same way: the check is its own job, `npm-verify`, which waits up
  to 10 minutes for both the version and the `latest` tag, and can be re-run alone without re-running the publish.)
- **v2.3.1 (2026-10-13)** — a dogfood pass by win2 on 94c7aea2 (#816):
  - D0: version, HTTP 6/6, npx from the packed tarball.
  - D1: the key locker exits with the server — hard kill and graceful stop, 3/3 each.
  - D2: `press_outcome_unknown` — one press per run.
  - D3: the WinForms combo refusal.
  - D4: regressions, 3/3 each.

  D3 found that the advice could not be followed as written: its keyboard steps named no window. That was fixed in #817, and D3 was rerun literally on both roads, 3/3 each. #812's passphrase cells P1–P5 ran on 4fafa9e4, and the key-locker code has not changed since. On the handle road, the advised `mouse_click` was blocked by the Dell EAWorkWindow overlay guard on win2's machine (internal #202; at the time of this pass not yet fixed, then fixed by #818 and folded into 2.3.1, below). Side finding, not a regression: on the launcher's 404 path, Node 24 exits 127 with a libuv assertion (internal #290).
  Before the tag, #818 (guarded clicks under click-through overlays, internal #202) and #819 (a click on a list, tree or grid item selects it, internal #233) were folded into the unpublished 2.3.1. The user kept it a patch. A final win2 dogfood ran from a clean build of 0bc6a703 (code = main 39765f80, native addon 0cd6cc4e), on #820:
  - F0: version, HTTP 6/6, npx.
  - F1: #818 under a stand-in overlay.
  - F2: #819 on Explorer, DataGridView and LISTBOX.
  - F3: the combo refusal, with its advice copied literally.
  - F4: a hard kill with the locker dialog open.
  - F5: regressions, 3/3.

  All passed.

- **v2.3.2 (2026-10-24)** — the full four-step pass by win2 on a6183dbf (#842), not narrowed. The diff
  spans browser_click, desktop_act writes, discover and the keyboard hint. Build: a clean worktree, `npm ci`,
  `npm run build:rs` (GNU release, built on win2, not the CI addon; sha256 C3D61D9B…845A), `npm run build`.
  Record: internal `docs/llm-audit/v2.3.2-dogfood-findings.md` (branch `dev/v232-dogfood`, 2c702ef7).
  - Preflight and Step 1: HTTP 6/6 on 23848 with `version: 2.3.2`, 32 tools. `publish --dry-run`: 5 files.
    npx from the packed tarball stops at the PENDING manifest, as expected before the tag.
  - Steps 2–4: the 2.2.0 scripts. Every cell gave the 2.2.0 answer. The known terminal P3
    (`BaselineMarkerLost`) moved from `until:pattern` to `until:quiet`; the terminal code is not in this
    diff. Not run, as in 2.2.0: E3 (needs UAC) and the mouse 3.1 coordinate cells.
  - D1 browser_click: restored 100 %, zoom 125 %, two same-title windows overlapping (the one behind
    named), and both maximized (the one behind named): all hit the centre at 0/0. The maximized window
    stayed maximized.
  - D2: `{hwnd:'-1', windowTitle}` read the window, with `target_hwnd_unparseable`; `{hwnd:'-1'}` alone
    → InvalidArgs.
  - D3: the #824 WinForms combo writes; the #822 "Name" / "Display Name" write changed only "Name" on
    .NET 10 WinForms and WPF.
  - D4: the key locker exits with the server (hard kill and graceful, with an ssh stand-in). #818 was run
    under the real Dell EAWorkWindow overlay. #819 on an Explorer row: click selects, invoke opens.
  - No P1, no regression. P3s: `server_status` has no version field; the value route row still says
    `addressedElementBy:"name_substring"` for a write that found the field by exact name and rect.
- **v2.3.3 (2026-10-26)** — narrowed to the launcher, by the user's decision. The diff since 2.3.2 is confined to
  `bin/launcher.js` (#849, release-cache pruning): `git diff v2.3.2 v2.3.3 -- src/` is empty, so every tool runs the
  2.3.2 runtime. The launcher change itself ran on win2's machine on #849 (W1–W4 and a control: a release held by a
  running process refused the rename with EBUSY and stayed intact; prune ~2.2 s after spawn, not blocking
  initialize; download-* by pid; running/ marks). Planned for this release: before the tag, a build of the release
  head with HTTP 6/6 reporting 2.3.3 and npx from the packed tarball stopping at the PENDING manifest; after
  publish, a real `npx` of 2.3.3 on Windows (win2) and macOS (mac), with the old releases in the cache cleaned up.
  Results:
  - Pre-tag (win2, 19af51a7, the CI addon of 2.3.2): HTTP 6/6 with `version: 2.3.3`, 32 tools; `publish --dry-run`
    5 files; npx from the packed tarball stopped at the PENDING manifest (and at the 404 for the missing tag with
    ALLOW_UNVERIFIED=1, exit 1, not 127).
  - Post-publish, macOS (mac, real cache): v2.3.0 and v2.3.2 before; installed v2.3.3, removed v2.3.0, kept v2.3.2.
  - Post-publish, Windows (win2, real cache): 50 versions v0.15.5…v2.3.2 plus `dev-local`, 6.68 GB, with three
    servers running from v2.3.1 (started by pre-#848 launchers, so no running/ marks). Installed v2.3.3 in 109 s;
    v2.3.1 refused the rename (EBUSY) and was kept; initialize answered at 110 s; the prune removed 48 releases in
    about 87 s after the spawn while the server answered; `dev-local`, v2.3.1, v2.3.2, v2.3.3 remained (0.72 GB);
    both legacy download-* folders were removed; no .trash-* left; the v2.3.1 servers kept running untouched.
- **v2.3.4 (2026-10-28)** — an urgent patch for public #859, narrowed by the user's decision. Every runtime fix in it
  (#854, #855, #856, #857, #858, #863) already ran on win2's machine on its own PR. Planned: one build of the release
  head (native addon included), then:
  - D0: version, HTTP 6/6 reporting 2.3.4, `publish --dry-run`, and npx from the packed tarball stopping at the
    PENDING manifest.
  - D1: #859, the reporter's `repro-stderr.cjs` 3 times (exits on its own, no uncaught loop), plus the in-flight
    cell (a 3 s `wait_until` answers on stdout before the exit).
  - D2: one cell each from #856 (2^32 + H refused), #857 (a hidden Settings frame by its handle answers
    `window_frozen`) and #858 (`@active` types into the shown window with the same page minimised).
  - D3: the usual regressions, 3/3.
  Results (win2, 18b284d4, a clean worktree, `npm ci` + `build:rs` (GNU release, sha256 18C165BF…0E13) + `build`):
  - D0: HTTP 6/6 on 23848, `version: 2.3.4`, 32 tools. `publish --dry-run`: 5 files. npx from the packed tarball
    (`npx --yes --package file:<tgz> desktop-touch-mcp --help`) stopped at the PENDING manifest, exit 1. The bare
    `npx --yes <tgz> --help` form printed nothing and exited 0 twice without installing anything, so it is not a check.
  - D1: three runs exited on their own, code 0, 98–108 ms after stderr closed, with 0 `uncaught` lines and one `exit`
    line (`stderr broken pipe (EPIPE) — parent exited`). In-flight: the `wait_until` answer reached stdout 2,764 ms
    after the cut, and the process exited 15 ms later (`inflight drained after grace`).
  - D2: #856 2^32 + H → InvalidArgs, decimal H read. #857 the hidden Settings frame by handle → `window_frozen` in
    93 ms; `windows[]` marks the frame and its content `isCloaked` + `isFrozen`. #858 `@active` typed only into the
    shown Edge with the same page minimised in Chrome (resolvers n=1).
  - D3: a WinForms TextBox and DropDownList setValue, a text editor type and Calculator invoke, 3/3 each, all through
    UIA. The DropDownList write does not fire SelectedIndexChanged; the same is true of 2.3.3.
  - No P1, no regression.
  Post-publish (tag v2.3.4 = 210d2316; npm latest 2.3.4; the CI's "Verify npm publish" step was red from registry lag
  while the publish step succeeded, and the published launcher's sha256 entries matched both zips):
  - macOS (mac, real cache): `npx -y …@2.3.4 --help` installed v2.3.4 and printed the macOS-preview usage; the prune
    removed v2.3.2 and kept v2.3.3 and v2.3.4.
  - Windows (win2, real cache, cwd %TEMP%): `--help` installed v2.3.4 in 110 s (sha256 020a4d6f…, not pending);
    releases went from dev-local, v2.3.2, v2.3.3 to dev-local, v2.3.3, v2.3.4. Because `--help` ends the runtime at
    once, the launcher exited while removing v2.3.2 and left a partial `.trash-v2.3.2-*`; the next start swept it,
    as `pruneCache` is built to. initialize over npx stdio answered in 3 s with `desktop-touch 2.3.4` and 32 tools;
    stdin EOF exited with code 0. Three v2.3.3 servers kept their pids throughout.
  - MCP Registry: published 2.3.4 from mac (`mcp-publisher` 1.8.4, GitHub device login relayed to the user);
    latest = 2.3.4, active.
- **v2.4.0 (2026-10-30)** — narrowed by the user's decision (the middle of three scopes offered). Each of the
  eleven runtime PRs in it (#868–#878) ran on win2's machine before it merged, but #873 and #874 change how every
  keystroke text is typed, so Step 3 is kept. Planned: one build of the release head (native addon included), then:
  - D0: version, HTTP 6/6 reporting 2.4.0, `publish --dry-run`, and npx from the packed tarball stopping at the
    PENDING manifest.
  - D1: one cell from each PR — #868 an `ambiguous_target` refusal naming the minimised window; #869 `browser_click`
    behind another app's window names `forceFocus`, and `forceFocus: true` clicks; #870 a maximized window stays
    maximized after `focus_window`; #871 a `browser_*` call without `tabId` uses the page, not the browser's own
    pages (if a sign-in or consent dialog can be brought up; otherwise say it was not run); #872 `browser_click` on
    a tab its window is not showing → `BrowserPointCovered`, `coveredBy: "tab"`; #873 a keystroke `"a b"` with the
    focus on a button → `FocusedControlTakesNoText`, and Calculator still takes `12+3=`; #874 two lines into a
    text editor and into PowerShell, each one break, run in order; #875 `window_dock` of a window with a minimum
    width → `sizeDiffers`, on screen; #876 `focus_window` with `chromeTabUrlContains` and the title from before the
    switch; #877 a field inside an `aria-modal` panel is written, one outside it refused; #878 a handle-aimed click
    on a web text area → `FocusedTextField`.
  - D2: Step 3 — the keyboard, mouse, terminal, clipboard and scroll scenarios in internal
    `docs/llm-audit/dogfood-scenarios/`. Steps 2 and 4 are not run.
  - D3: the usual regressions, 3/3.
  Results (win2, 15b328e6, a clean worktree, `npm ci` + `build:rs` (GNU release, sha256 cb1d5765…469c6b) + `build`):
  - D0: HTTP 6/6 on 23848, `version: 2.4.0`, 32 tools. `publish --dry-run`: 5 files. npx from the packed tarball
    stopped at the PENDING manifest, exit 1.
  - D1: #868 refused (`AutoGuardBlocked`; the text names the minimised window's handle, the one on screen and
    `@active`), nothing typed. #869 a TopMost window over the button → `BrowserPointCovered` naming `forceFocus`;
    with it, the click went through from behind Notepad. #870 the maximized window stayed zoomed. #871 not run (no
    sign-in or consent dialog could be brought up). #872 `coveredBy: "tab"` naming both tabs; nothing pressed, no
    switch. #873 `"a b"` on a button → `FocusedControlTakesNoText` (Button), no click or key reached the page;
    Calculator took `12+3=` (15). #874 Notepad one break; a web text area saw a, Enter, b with no Control;
    PowerShell (conhost, foreground) ran both lines in order. #875 a 700×500 minimum → placed on screen,
    `sizeDiffers: ["width","height"]`. #876 the old title found the window, `activatedTab` S308. #877 the field in
    the panel written, the one outside refused with `modal_blocking` and left empty. #878 the handle-aimed click put
    the focus in the text area, 2/2 (the code `FocusedTextField` is internal and not in the reply); with the browser
    behind another window it is `aim_route_failed`, as the CHANGELOG says.
  - D2: keyboard and terminal cells side by side with 2.3.4: every answer the same, so #873/#874 changed no
    existing cell. Not run: k2.5, the Windows Terminal cell of k2.2, t1.3 and mouse 3.2 (administrator windows),
    clipboard 5.2/5.3 (no clipboard manager or DLP). Found, the same on 2.3.4 (not regressions, filed separately):
    a keystroke `\n` sent by the default route to a conhost window goes as `wm_char` and arrives as "m" with
    `ok: true`; `scroll` capture of a 40-section page answered `ok: true` with one frame although the page scrolled.
  - D3: WinForms TextBox and DropDownList setValue, Notepad type, Calculator invoke, 3/3 each, all through UIA.
  - No P1, no regression.
  Before the tag, a codex fact check of the notes found four statements the code contradicts (the refused typing is
  `keyboard` `type` only; `focus_window` tries the windows the title names first; an oversized docked window keeps
  only its top-left corner in the work area; two same-place browser windows still bring the tab forward); they were
  corrected and a second check found none.
  Post-publish (tag v2.4.0 = d7ac170d; npm latest 2.4.0; every release job green, Verify included; the published
  launcher's sha256 entries matched both zips):
  - macOS (mac, real cache): `npx -y …@2.4.0 --help` installed v2.4.0 and printed the macOS-preview usage; the
    prune removed v2.3.3 and kept v2.3.4.
  - Windows (win2, real cache, cwd %TEMP%): `--help` installed v2.4.0 in 117 s (sha256 ae967eb9…, not pending).
    initialize over npx stdio answered in 3.0 s with `desktop-touch 2.4.0` and 32 tools; stdin EOF exited 0. Three
    v2.3.4 servers and two launchers kept their pids. v2.3.3 was not pruned: a stale `running/` mark of it names
    a pid Windows has since given to another program, and the mark is tested by pid alone (internal #327).
  - MCP Registry: published 2.4.0 from mac (`mcp-publisher` 1.8.4, GitHub device login relayed to the user);
    latest = 2.4.0, active.
- **v2.4.4 (2026-11-28)**: the full pass, as for 2.3.2. Release head eccd8261 at first, then ce2abb83 after #1055.
  - D0 on eccd8261:
    - `test:capture` failed 51 cells in 16 files, against 52 in 17 for v2.4.3 (`--no-file-parallelism`). The one
      2.4.4-only failure (terminal-console-paste-load L1) passed 4/4 when rerun alone on both versions.
    - HTTP 6/6 reporting 2.4.4, 32 tools.
    - `publish --dry-run`: 5 files, 39.4 kB.
    - npx from the packed tarball stopped at the PENDING manifest (exit 1).
  - D1: the 2.2.0 script gave the same answers as 2.3.2, except two changes the CHANGELOG names: `browser_fill`
    by ariaLabel now writes, and `browser_form` with Chrome stopped answers `BrowserNotConnected`.
  - D2 a–f, 3/3 each, all as expected:
    - a: CDP press with another window in front.
    - b: `BrowserPointCovered`.
    - c: native select by name.
    - d: background-tab by-axis.
    - e: `TargetClipped`.
    - f: per-row button names and `query`.
  - e was first run on a row outside the window. That row answers `below` (the clip check runs only for `in-view`),
    so it was rerun on a row inside the window, with v2.4.3 as a positive control (`ok: true`, `in-view`). The
    `below` answer for a box that cannot scroll is the same on v2.4.3 (#1053).
  - a took 5.7 s per press, where v2.4.3 took 113 ms but pressed the covering window. Three spikes found the cause
    (#1054): Chrome holds a CDP `mouseMoved` for about 5 s on a page it does not draw (window covered, minimized,
    or a background tab). #1055 sends a no-button `mouseReleased` right after the move, which brings the move
    through. The release changes nothing a page can see.
  - #1055 on win2 (17e85f13):
    - Presses took 0.69–0.86 s covered, minimized and in a background tab, against 5.7–5.9 s before. A shown page
      was unchanged (0.61–0.68 s).
    - Hover menus: 18/18.
    - The release fired no events, did not end a held press, and D2 a–f matched 2.4.4.
  - Not taken for #1054:
    - Not waiting for the move: two review rounds found new edges in telling hover changes from the click's.
    - Focus emulation: tells the page it is visible and focused.
  - Post-publish (tag v2.4.4 = f609eab6; npm latest 2.4.4; every release job green):
    - macOS (mac, real cache): `--help` installed v2.4.4 and printed the macOS-preview usage. The prune removed
      v2.3.4 and kept v2.4.0. The addon had no quarantine attribute, and `smoke-macos.mjs` listed 4 tools.
    - Windows (win2, real cache, cwd %TEMP%): `--help` installed v2.4.4 in 111 s (sha256 not pending).
      initialize over npx stdio answered in 3.8 s with `desktop-touch 2.4.4` and 32 tools, and stdin EOF exited 0
      in 46 ms. v2.4.0 was pruned. Ten v2.4.3 processes kept their pids.
    - MCP Registry: published 2.4.4 from mac (`mcp-publisher` 1.8.21, GitHub device login relayed to the user).
      latest = 2.4.4, active.
- **v2.4.5 (2026-12-02)**: the full pass on release head 896c800f (the CHANGELOG-only fixes after it were not rerun).
  - D0:
    - `test:capture` failed 51 cells in 16 files, the same count as v2.4.4 (`--no-file-parallelism`). One failure
      was gone, and one fuzz cell timed out. That cell timed out on v2.4.4 too on the same machine, so it was
      machine load.
    - HTTP 6/6 reporting 2.4.5, 32 tools.
    - `publish --dry-run`: 5 files, 40.0 kB.
    - npx from the packed tarball stopped at the PENDING manifest.
  - D1: 65 of the 68 steps of the 2.2.0 script gave the same answers as v2.4.4. The other 3 differed only in the
    fixture's class hash.
  - D2, 3/3 each, all as the CHANGELOG says, with the truth read outside the MCP:
    - `mouse_click({text})`: a whole label; `TextNotFound`, then `{captureId, element}`; `TextNotUnique`, then `nth`.
    - `{captureId, x, y}` after a window move (`windowMoved`, the same window pixel) and after a content change
      (`atPoint.changed`).
    - SoM element clicks.
    - `wait_until` `file_contains` (including a shorter in-place rewrite) and `process_exited`.
    - `DESKTOP_TOUCH_OCR_LANG` with `en-US` and with a value that is not a language tag.
    - `WindowMinimized`.
    - The key hold (about 100 ms by default, 15 ms with `holdMs:0`).
    - Smart scroll's `TargetOutOfView`, `OverflowHiddenAncestor` and sticky band.
  - D3: WinForms setValue, Notepad type, Calculator invoke, 3/3 each.
  - No P1 or P2. Two CHANGELOG wording points (`lastLook.why`, bands at least half their box) were fixed before the
    tag.
  - Before the tag, the CHANGELOG went through /code-review, two codex reviews and two agy reads. Eight statements
    the code contradicted or overstated were corrected. One code defect was left for later (`terminal(action:'run')`
    drops `ocr_language_config_ignored`).
  - Post-publish (tag v2.4.5 = 9b053869; npm latest 2.4.5; every release job green):
    - macOS (mac, real cache): `--help` installed v2.4.5 in about 10 s. The prune removed v2.4.0, the addon had no
      quarantine attribute, and `smoke-macos.mjs` listed 4 tools.
    - Windows (win2, real cache, cwd %TEMP%): `--help` installed v2.4.5 in about 102 s (sha256 not pending).
      initialize over npx stdio answered in 3.7 s with `desktop-touch 2.4.5` and 32 tools, and stdin EOF exited 0
      in 48 ms. v2.4.4 was pruned, and v2.4.3 was kept while four of its servers ran (same pids). The published
      launcher's sha256 entries matched both zips.
    - MCP Registry: published 2.4.5 from mac (`mcp-publisher` 1.8.21, GitHub device login relayed to the user,
      after two device codes timed out). latest = 2.4.5, active.
- **v2.4.6 (2026-12-21)**: narrowed by the user's decision. Against v2.4.5's `release/package-lock.json`, the zip
  changes ws 8.23.0 → 8.23.4 (two high-severity DoS advisories; #1122, #1129, #1139), @modelcontextprotocol/sdk
  1.32.2 → 1.32.3 (#1139), sharp 0.35.5 → 0.35.6 with its `@img/*` packages (#1122), and the semver under `execa`
  5.7.2 → 5.7.3 (#1131). It also carries two runtime fixes (#1114 `terminal run`, #1115 `mouse_click` by text).
  Outside docs, the site and tests, `git diff v2.4.5 8bebb3f7` (before the version bump) touches only `src/tools/mouse.ts`, `src/tools/terminal.ts`, the
  two package manifests and their locks, and `server.json`; no Rust changed since 2.4.5. The pass had no screenshot
  cell for the sharp update; D1 #1114 read its window by OCR (3/3), which goes through the image pipeline. The
  passing D1 #1115 runs were refused before any reading. Build: a sandbox of main 8bebb3f7 plus the version bump, `npm ci` + `build:rs` (GNU release,
  sha256 bdcbdd5a…0921) + `build`. v2.4.5's build was the control. Truth was read outside the MCP.
  - D0: HTTP 6/6 on 23848 with `version: 2.4.6`, 32 tools. `publish --dry-run`: 5 files, 40.0 kB. npx from the
    packed tarball stopped at the PENDING manifest, exit 1.
  - D1 ws: a throwaway Chrome on a page served by the harness, 3/3. `browser_navigate`, `browser_click`,
    `browser_fill` and `browser_eval` all answered, and the harness server logged the click and the filled value.
    An earlier set of three answered `BrowserPointCovered` for the click (the context was not logged), while fill and
    eval went through. A single 2.4.5 run answered `ok: true` for the click with no click logged by the server. The
    browser code did not change in this release.
  - D1 #1115: a window on desktop 2 and one with the same title here, with an unrelated window in front. 2.4.6 refused
    `mouse_click({windowTitle, text})` with `WindowOnOtherDesktop`, `sameTitleOnScreen: true`, 3/3. The control 2.4.5
    answered `false`. By `hwnd`, both answered `false`. The desktop did not switch, and neither window was clicked.
    The harness first left the window just moved away as the active window. The off-desktop check then did not run
    (it runs only when the active window is not the target), and the call read that window by OCR. 2.4.5 does the
    same. This case is not in this release's diff.
  - D1 #1114: `terminal(action:'run')` with `readOptions.source:'ocr'` on a conhost PowerShell, with
    `DESKTOP_TOUCH_OCR_LANG='not a tag'`. 2.4.6 passed on `ocr_language_config_ignored` in `warnings`, 3/3. 2.4.5 did
    not. With the variable unset, there was no such warning. Every run also answered `ok: false` with
    `BaselineMarkerLost` (output empty) although the command ran (its witness file was written); 2.4.5 does the same.
  - D3: WinForms setValue, Notepad type, Calculator invoke, 3/3 each.
  - No P1 or regression.
  - Before the tag, Opus, codex and agy reviewed the release diff. Opus found that the CHANGELOG gave ws as
    "from 8.23.2", the version in #1139, while 2.4.5 shipped 8.23.0, and that the sharp and semver updates were
    missing. The entry was rewritten from the shipped-lock diff, and the checklist step above was added. agy found
    two wording points (the libvips version, and that the #1115 runs were refused before reading). codex found
    nothing. agy needs a read rule in its settings to run headless.
  - Post-publish (tag v2.4.6 = c83f302c; npm latest 2.4.6; every release job green, Verify included):
    - Both zips carry ws 8.23.4, @modelcontextprotocol/sdk 1.32.3, sharp 0.35.6 and the semver under `execa` at
      5.7.3, with `SERVER_VERSION` 2.4.6.
    - Windows (win2, real cache, cwd %TEMP%): `--help` installed v2.4.6 in 96 s and printed `v2.4.6`, exit 0.
      initialize over npx stdio answered in 2.3 s with `desktop-touch 2.4.6` and 32 tools, and stdin EOF exited 0
      in 42 ms. v2.4.3 was pruned (its `.trash-*` was swept at the next start); dev-local, v2.4.5 and v2.4.6 remain.
    - macOS: not run for this release.
    - MCP Registry: published 2.4.6 from win2 (`mcp-publisher` 1.8.41, GitHub device login by the user).
      latest = 2.4.6, active.

### HTTP Transport Verification (Required)

Before publishing, verify HTTP mode works correctly by running the built server locally:

> **⚠️ Use a non-default port (`23848`+) when a desktop-touch MCP server is
> already running in this machine's Claude Code / Claude Desktop session.**
> That session-owned server holds the default `23847`, and our `Start-Process`
> below silently fails to bind. The test then connects to the **old** server
> still listening on `23847` and reports `[PASS] Health endpoint OK (version: <OLD>)`.
> Always confirm the version line in test 1 matches the version you just
> bumped — a 6/6 PASS against an old build is a release-blocker.
>
> Quick free-port check before each run:
>
> ```powershell
> Get-NetTCPConnection -LocalPort 23848 -State Listen -ErrorAction SilentlyContinue
> # No output = port is free, safe to use.
> ```

```powershell
# Start HTTP server in background (use 23848 to dodge the session-owned 23847)
$proc = Start-Process node -ArgumentList "dist/index.js","--http","--port","23848" -PassThru -WindowStyle Hidden
Start-Sleep 3

# Run all HTTP tests (6 checks: health, initialize, notification, tools/list, error handling, CORS)
pwsh -File scripts/test-http-mcp.ps1 -Port 23848 -UseExisting

# Stop the server
Stop-Process -Id $proc.Id -Force
```

Expected: **ALL TESTS PASSED** (6/6) **AND** `[PASS] Health endpoint OK (version: X.Y.Z)`
matches the version you just bumped.

If tests fail, **or the version line shows the previous release**, do NOT proceed
to `git tag` or `npm publish`.

Expected npm dry-run characteristics:

- package name: `@harusame64/desktop-touch-mcp`
- public access
- tarball contains only the lightweight npm package files:
  - `LICENSE`
  - `README.md`
  - `README.ja.md`
  - `bin/launcher.js`
  - `package.json`

The npm package should not install native runtime dependencies. Those belong in the GitHub Release zip.

## HTTP Connection Test (Optional)

Verify HTTP mode works correctly before release:

```powershell
# Build first
npm run build

# Run HTTP connection test
.\scripts\test-http-mcp.ps1
```

Expected output:

```text
[PASS] Server started (version: X.Y.Z, PID: XXXX)
[PASS] Health endpoint OK
[PASS] Initialize response OK
[PASS] initialized notification accepted
[PASS] Tools list retrieved: 56 tools
[PASS] Invalid method correctly rejected
[PASS] CORS headers present
=== ALL TESTS PASSED ===
```

If connecting to an already-running server:

```powershell
.\scripts\test-http-mcp.ps1 -UseExisting
```

## Commit And Push

Commit the release changes:

```bash
git add package.json package-lock.json src/version.ts CHANGELOG.md .github/workflows/release.yml bin/launcher.js scripts/check-launcher-manifest.mjs README.md README.ja.md docs/release-process.md
git commit -m "Prepare release 0.11.4"
git push origin HEAD:main
```

If there are no changes in some listed files, `git add` simply ignores them.

## GitHub Release Zip

Check that the tag does not already exist:

```bash
git tag --list v0.11.4
git ls-remote --tags origin v0.11.4
```

Create and push the tag:

```bash
git tag v0.11.4
git push origin v0.11.4
```

This triggers `.github/workflows/release.yml`.

Confirm the release asset exists:

```bash
gh release view v0.11.4 --json tagName,assets,url
```

The release must include:

```text
desktop-touch-mcp-windows.zip
desktop-touch-mcp-macos-arm64.zip
```

`RELEASE_MANIFEST.sha256` holds one entry per zip, and the `npm-publish` job (which waits for both
zip jobs) downloads each zip, checks its contents and sets its entry with
`node scripts/update-sha.mjs <asset> <sha256>`. The manual route below is for when that job cannot
run; do it once per zip.

After the zip is available, compute SHA256 and update `bin/launcher.js` `RELEASE_MANIFEST.sha256`:

```powershell
$v = "0.11.4"
$url = "https://github.com/Harusame64/desktop-touch-mcp/releases/download/v$v/desktop-touch-mcp-windows.zip"
$out = "desktop-touch-mcp-windows-v$v.zip"
Invoke-WebRequest -Uri $url -OutFile $out
Get-FileHash -Algorithm SHA256 $out | Select-Object -ExpandProperty Hash
Remove-Item $out -Force
```

Then set:

- `RELEASE_MANIFEST.tagName = "v0.11.4"`
- each `RELEASE_MANIFEST.sha256["<asset>.zip"] = "<hash>"` (`node scripts/update-sha.mjs <asset>.zip <hash>`)

Re-run preflight:

```bash
npm run check:launcher-manifest
node --check bin/launcher.js
npm run build
npm publish --dry-run
```

If GitHub API rate limits interfere, open:

```text
https://github.com/Harusame64/desktop-touch-mcp/releases/tag/v0.11.4
```

and confirm the asset appears on the page.

## npm Publish

Make sure the CLI is logged in:

```bash
npm whoami
```

Expected:

```text
harusame64
```

Publish:

```bash
npm publish
```

The package has `publishConfig.access = "public"`, so `--access public` is not required.

If npm asks for 2FA, complete the browser or OTP authentication. Do not paste OTPs into logs or docs.

### 2FA / Browser Auth Notes

When publishing from an agent-run shell, npm may mask the browser auth URL as `***`.
If that happens, run `npm publish` in the visible PowerShell window instead. The terminal UI
shows the full `https://www.npmjs.com/auth/cli/...` URL and can complete the browser flow.

Useful checks:

- `npm whoami` only proves the account is logged in; `npm publish` can still require one-time auth.
- Wait for `+ @harusame64/desktop-touch-mcp@X.Y.Z` before assuming publish succeeded.
- After publish, verify `npm view @harusame64/desktop-touch-mcp version dist-tags.latest dependencies`.
- `dependencies` should not be printed for the npm launcher package.

Verify:

```bash
npm view @harusame64/desktop-touch-mcp version dist-tags.latest dependencies
```

Expected:

```text
version = '0.11.4'
dist-tags.latest = '0.11.4'
```

No `dependencies` should be printed for the npm package.

## Smoke Test

Use a clean npm cache and a clean launcher cache so the test proves first-run download works.

PowerShell setup:

```powershell
$root = (Resolve-Path .).Path
foreach ($name in "_smoke-run", "_smoke-npm-cache", "_smoke-npx-cache") {
  $p = Join-Path $root $name
  if (Test-Path -LiteralPath $p) {
    Remove-Item -LiteralPath $p -Recurse -Force
  }
}
$tmp = Join-Path $root "_smoke-run"
$cache = Join-Path $root "_smoke-npm-cache"
$mcpHome = Join-Path $root "_smoke-npx-cache"
New-Item -ItemType Directory -Path $tmp, $cache, $mcpHome -Force | Out-Null
Push-Location $tmp
npm --cache $cache init -y | Out-Null
Pop-Location
```

Run the controlled MCP initialize test:

```powershell
@'
const { spawn, execFileSync } = require("node:child_process");
const path = require("node:path");

const root = process.cwd();
const cache = path.join(root, "_smoke-npm-cache");
const home = path.join(root, "_smoke-npx-cache");
const cmd = `npx --cache ${cache} -y @harusame64/desktop-touch-mcp`;

const child = spawn("cmd.exe", ["/d", "/s", "/c", cmd], {
  cwd: path.join(root, "_smoke-run"),
  env: { ...process.env, DESKTOP_TOUCH_MCP_HOME: home },
  stdio: ["pipe", "pipe", "pipe"],
});

let stdout = "";
let stderr = "";
let finished = false;

function killTree() {
  try {
    execFileSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } catch {}
}

function done(code) {
  if (finished) return;
  finished = true;
  clearTimeout(timer);
  killTree();
  console.log("DONE=" + code);
  console.log("STDERR_START");
  console.log(stderr.slice(0, 2000));
  console.log("STDERR_END");
  console.log("STDOUT_START");
  console.log(stdout.slice(0, 1200));
  console.log("STDOUT_END");
}

const timer = setTimeout(() => done("timeout"), 180000);
child.stderr.on("data", d => { stderr += d.toString(); });
child.stdout.on("data", d => {
  stdout += d.toString();
  if (stdout.includes('"id":1')) done("response");
});
child.on("error", e => done("error:" + e.message));
child.on("exit", code => done("exit:" + code));

const body = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "smoke", version: "0.0.0" },
  },
});

child.stdin.write(body + "\n");
child.stdin.end();
'@ | node -
```

Expected stderr:

```text
[desktop-touch-mcp] Downloading desktop-touch-mcp-windows.zip from vX.Y.Z
[desktop-touch-mcp] Installed vX.Y.Z ...
[desktop-touch] MCP server running (stdio)
```

Expected stdout includes:

```json
"serverInfo":{"name":"desktop-touch","version":"X.Y.Z"}
```

## macOS npx Smoke Test (Mac port)

On an Apple Silicon Mac, after npm publish, from a directory outside the source tree:

```bash
rm -rf ~/.desktop-touch-mcp/releases/vX.Y.Z
cd /tmp && npx -y @harusame64/desktop-touch-mcp@X.Y.Z --help
```

Expected: `[desktop-touch-mcp] Downloading desktop-touch-mcp-macos-arm64.zip from vX.Y.Z`, then
`desktop-touch-mcp vX.Y.Z (macOS preview)` and exit 0. Then the MCP smoke against the installed
release: copy `scripts/smoke-macos.mjs` into `~/.desktop-touch-mcp/releases/vX.Y.Z/` and run
`node smoke.mjs` there — four tools, and `desktop_state` reads (or answers `PermissionRequired` on a
Mac without the grant). The addon must carry no `com.apple.quarantine` attribute
(`xattr ~/.desktop-touch-mcp/releases/vX.Y.Z/desktop-touch-engine.darwin-arm64.node` prints nothing):
a quarantined, un-notarized addon is refused by Gatekeeper.

## npx Download & HTTP Smoke Test

After `npm publish`, verify that the full npx → GitHub Release → extract → launch pipeline works
and the HTTP transport responds correctly. This catches zip packaging bugs (missing node_modules,
wrong version, etc.) that the stdio smoke test above cannot detect.

```bash
# 1. Clear release cache for this version
rm -rf "$USERPROFILE/.desktop-touch-mcp/releases/vX.Y.Z"
npm cache clean --force

# 2. Download via npx and verify --help output (download + SHA + extraction + arg forwarding)
#    ⚠️ Run this from a cwd OUTSIDE the project source dir first
#    (PowerShell: `cd $env:TEMP`  |  bash: `cd /tmp`).
#    The project's own package.json has name=@harusame64/desktop-touch-mcp; once its
#    version equals the just-published X.Y.Z, running npx from the project root makes
#    npx resolve the LOCAL (uninstalled) package instead of the registry one and fail
#    with "'desktop-touch-mcp' is not recognized as an internal or external command".
#    That is a false negative (wrong cwd), NOT a release bug — re-run from a temp dir.
#    (`npx @...@<older-version>` works from the project root because the local version
#    no longer satisfies the spec, which is why a 1.7.2 cross-check can mislead.)
#    (`--help` exits on its own — `src/server-windows.ts` handles it before the
#    stdio transport starts, so unlike a normal launch the process does not sit
#    waiting for input. Whether stdin is OPEN at launch is a separate question —
#    see the caveat below.)
#    ⚠️ Closed-stdin caveat: launchers up to and including 1.14.3 treat stdin EOF
#    as a shutdown request and SIGTERM the runtime after 1s — racing the ~1.3s
#    native-addon load. In a closed-stdin environment (CI harness, `< NUL`,
#    agent shells with stdin on the null device) those versions die mid-startup
#    with exit 1 and no stdout: that is this race, NOT a release bug. When
#    smoking such a version, hold stdin open, e.g.:
#      bash:  (sleep 8; echo) | npx -y @harusame64/desktop-touch-mcp@X.Y.Z --help
#      pwsh:  & { Start-Sleep -Seconds 8; '' } | npx -y @harusame64/desktop-touch-mcp@X.Y.Z --help
#    Releases after 1.14.3 always give the runtime a 10s startup window from
#    launch before a stdin EOF can force a stop, so a plain closed-stdin --help works.
npx -y @harusame64/desktop-touch-mcp@X.Y.Z --help
# Expected (measured on v1.13.0): the launcher prints
#   [desktop-touch-mcp] Downloading desktop-touch-mcp-windows.zip from vX.Y.Z
#   [desktop-touch-mcp] Installed vX.Y.Z to ...
# then the SERVER prints its own usage and exits 0:
#   desktop-touch-mcp vX.Y.Z
#   Usage: desktop-touch-mcp [options]
#   Options:  --http / --port <port> / -h, --help
# Check the printed version equals X.Y.Z. Silence, or a version mismatch, is a
# REGRESSION: it means the launcher stopped forwarding arguments, the wrong release
# was extracted, or the runtime died before parsing flags.
# So this step proves download + SHA verification + extraction + argument forwarding
# + the runtime starting far enough to parse flags.
# What this step does NOT prove is that the server answers MCP requests; for that,
# run the stdio initialize / tools-list smoke test in the "Smoke Test" section above.

# 3. Verify installed files
RELEASE_DIR="$USERPROFILE/.desktop-touch-mcp/releases/vX.Y.Z"
cat "$RELEASE_DIR/dist/version.js"
# Expected: export const SERVER_VERSION = "X.Y.Z";

# Verify runtime dependencies are present
for pkg in "@modelcontextprotocol/sdk" "@nut-tree-fork/nut-js" "sharp" "ws" "zod"; do
  test -d "$RELEASE_DIR/node_modules/$pkg" && echo "OK: $pkg" || echo "MISSING: $pkg"
done

# 4. Start HTTP server and test endpoints (run in separate PowerShell window)
cd "$RELEASE_DIR" && node dist/index.js --http

# From another terminal:
# Health check
curl -s http://127.0.0.1:23847/health
# Expected: {"status":"ok","name":"desktop-touch-mcp","version":"X.Y.Z"}

# MCP initialize
curl -s -w "\nHTTP_STATUS: %{http_code}\n" -X POST http://127.0.0.1:23847/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}'
# Expected: HTTP_STATUS: 200, body contains "serverInfo":{"name":"desktop-touch","version":"X.Y.Z"}

# MCP tools/list
curl -s -w "\nHTTP_STATUS: %{http_code}\n" -X POST http://127.0.0.1:23847/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
# Expected: HTTP_STATUS: 200, 56 tools listed

# 5. Stop test server (from PowerShell)
# Get-NetTCPConnection -LocalPort 23847 | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }
```

**Important**: Run the HTTP server in a **separate PowerShell window**, not in the Claude terminal.
Killing node.exe from the Claude terminal may terminate the parent process.

## MCP Registry Publish

After `npm publish` and smoke test pass, publish to `registry.modelcontextprotocol.io`.

### Prerequisites

Download the `mcp-publisher` binary once (Go binary, not npm):

```powershell
Invoke-WebRequest -Uri "https://github.com/modelcontextprotocol/registry/releases/latest/download/mcp-publisher_windows_amd64.tar.gz" -OutFile "mcp-publisher.tar.gz" -UseBasicParsing
tar xf mcp-publisher.tar.gz mcp-publisher.exe
Remove-Item mcp-publisher.tar.gz
.\mcp-publisher.exe --version
```

Binary can be kept in the project root (it is gitignored via `.gitignore` unless added explicitly).

### Update `server.json`

Before publishing, update the version numbers in `server.json`:

```json
{
  "version": "X.Y.Z",
  "packages": [{ "version": "X.Y.Z", ... }]
}
```

Key format rules (learned from v0.13.1):
- `"version"` must be at **top level** (not nested in `version_detail`)
- `"environmentVariables"` is **camelCase** (not `environment_variables`)
- Each env var needs: `name`, `description`, `isRequired`, `format`, `isSecret`
- `description` must be **≤ 100 characters**
- Package needs `"transport": { "type": "stdio" }`

### Validate

```powershell
.\mcp-publisher.exe validate
# Expected: ✅ server.json is valid
```

### Login (GitHub OAuth device flow — first time or token expired)

```powershell
.\mcp-publisher.exe login github
# Opens device flow: go to https://github.com/login/device and enter the code shown
```

If `publish` returns `401` with an expired Registry JWT, rerun the login command above.
When working through the visible PowerShell window, read the device URL and code from the
terminal output, authorize in the browser, and wait for:

```text
Successfully authenticated!
✓ Successfully logged in
```

#### Agent guidance — DO NOT run `login github` in a background bash

The auth token is written to `%USERPROFILE%\.mcp-publisher\` (or equivalent) on disk and
**shared across all sessions on this machine**. So when an agent (Claude Code etc.) sees
`publish` fail with `401 expired token`, the correct path is *not* to start its own
device-flow login in a background bash. Doing so produces a device code visible only in
the agent's tool output, requires the user to copy it into a browser, and starts a
polling loop that competes with whatever the user is already doing.

The reliable paths are, in priority order:

1. **`!` prefix** — tell the user: "type `! .\mcp-publisher.exe login github` in the
   prompt." The `!` prefix runs the command in the user's session so the device URL and
   code appear directly in their terminal, no copy-paste from chat.
2. **Separate PowerShell window** — ask the user to run `.\mcp-publisher.exe login github`
   in their own visible PS window and tell you when authentication completes. The token
   lands on disk; your next `.\mcp-publisher.exe publish` from the agent shell uses it.

If you have **already** started a background `login github` in your shell when the user
informs you they logged in elsewhere, that background process is now waiting for a device
code that will never be entered. Stop it (`TaskStop` / kill the background task) and call
`publish` directly — it will succeed because the disk token is already valid.

The same rule applies to any other interactive auth flow on this project (npm 2FA prompts,
gcloud auth login, etc.): never run interactive auth in a background shell where the
prompt cannot be seen by the human in real time.

### Publish

```powershell
.\mcp-publisher.exe publish
# Expected:
# ✓ Successfully published
# ✓ Server io.github.Harusame64/desktop-touch-mcp version X.Y.Z
```

Verify at: `https://registry.modelcontextprotocol.io/servers/io.github.Harusame64/desktop-touch-mcp`

## Operational Notes

### The release zip's dependencies: `release/` (since internal #348, 2026-11-11)

Both zips install their runtime dependencies with `npm ci` from the committed
`release/package.json` + `release/package-lock.json` (`release.yml` "Install
production dependencies", `scripts/build-release-macos.mjs`). That lock pins
every version the zip ships, and `release/package.json` carries the root's
top-level `overrides`, so an override now reaches the zip. Both builds then run
`npm audit --omit=dev --audit-level=high` on that tree and stop on a high or
critical advisory.

- **Why a separate lock:** the npm package is only the launcher, so the runtime
  packages are `devDependencies` at the root. Dependabot scores them
  "development" there and an `npm audit --omit=dev` of the root skips them. In
  `release/` they are production, and Dependabot watches that folder too.
- **Keep the two in step:** `tests/unit/release-lock-matches-the-root.test.ts`
  (run in CI's macOS job) fails when a runtime package's locked version or range
  differs between `release/` and the root, or when the top-level `overrides`
  differ, and when any package the release lock ships is at another version than
  the root lock's. Change the root first (the usual install), then run
  `node scripts/sync-release-lock.mjs`: it regenerates `release/package-lock.json`
  from the root lock, so every shipped package is at the version the tests run.
  A Dependabot PR on `/release` alone is therefore red; apply its bump at the root
  and run the script.
- **Nested overrides** (the `eslint` / `@typescript-eslint` ones) are dev-only
  and stay at the root.

Before #348 (up to and including v2.4.x), the step synthesised a `package.json`
with only `name`, `version`, `type` and `dependencies`, dropping the root
`overrides`, and ran `npm install --no-package-lock`, so every range resolved
fresh on release day. The measurements below are from that time (checked
2026-08-04).

For the three `ip-address` advisories the `overrides` entry guards against —
GHSA-v2v4-37r5-5v8g (`<= 10.1.0`), GHSA-22jq-vg5j-6vgg (`10.1.1`–`10.2.0`) and
GHSA-4xrf-jv44-h6hh (`10.1.1`–`10.2.1`):

| | `express-rate-limit` | `ip-address` |
|---|---|---|
| lockfile, as of PR #568 (what we test) | 8.6.1, declaring `^10.2.0` | 10.4.0 — above the `^10.2.2` floor set by `overrides` |
| **v1.14.3** zip, as built 2026-07-30 | 8.6.1, declaring `^10.2.0` | 10.3.1 |

The zip row is a snapshot of one build, not a standing fact: `ip-address@10.4.0`
published 2026-07-31, so the next zip resolves forward to 10.4.0 on its own.
**Re-measure it per release rather than reading this row.** (The earlier v1.13.1
measurement read 8.3.2 / 10.1.1 in the lockfile against 8.6.0 / 10.3.1 in the
zip. PR #568 closed that split by moving the lockfile to 8.6.1, so both columns
now agree on the dependent.)

No exposure in that build: the shipped 10.3.1 is newer than every patched
version (10.1.1, 10.2.1, 10.2.2). But that is luck — the range resolved forward
past the advisories on its own, not because the override reached the zip. Had
`express-rate-limit` still resolved low, the zip would have shipped
GHSA-v2v4-37r5-5v8g: 8.2.2 through 8.5.0 pin `ip-address` to exactly 10.1.0, and
8.2.1 — still inside the SDK's `^8.2.1` — pins 10.0.1, both inside that
advisory's range.

**Do not remove the `overrides` entry because `express-rate-limit` now declares
a compatible range.** `^10.2.0` still admits 10.2.0 and 10.2.1, both inside the
affected range of GHSA-4xrf-jv44-h6hh; `"ip-address": "^10.2.2"` is the floor
that keeps those two out. Before #348 it reached only the tree we test and CI,
not the zip; since #348 `release/package.json` carries it to the zip as well.
`package.json` is JSON and cannot carry the comment, so this is where that
rationale lives.

**When you fix a runtime-dependency advisory with `overrides`, verify the fix in
the built zip, not just in `npm ls`.** Check **every** installed copy, not the
hoisted one: npm nests a second copy under a dependent whenever versions
conflict, which is exactly the shape an incomplete override leaves behind. The
v1.13.1 zip contains 114 nested `node_modules` entries (`body-parser/node_modules/content-type`,
`execa/node_modules/semver`, …), so reading a single path can certify a release
while a vulnerable nested copy ships beside it.

```bash
# Do this for desktop-touch-mcp-macos-arm64.zip too: it carries its own node_modules.
curl -sL -o rel.zip "https://github.com/Harusame64/desktop-touch-mcp/releases/download/vX.Y.Z/desktop-touch-mcp-windows.zip"

# Every copy of <pkg>, hoisted and nested. For a scoped package pass the full
# name, e.g. @modelcontextprotocol/sdk.
for p in $(unzip -Z1 rel.zip | grep -E "(^|/)node_modules/<pkg>/package\.json$"); do
  printf '%s -> ' "$p"
  unzip -p rel.zip "$p" | grep -m1 '"version"'
done
```

Expect one line per installed copy, and check the version on each. No output at
all means the package is not in the zip — confirm that is what you expected
rather than reading it as a pass.

Dev-only advisories (anything reached through `devDependencies`, e.g. `postcss`
via `vitest` → `vite`) never enter the zip and are unaffected by this gap.

The dev-only `minimatch` overrides (GHSA-g3hv-75wg-m249, Dependabot alert #85,
added 2026-11-09) are scoped to the two parents that pull it:
`"eslint": { "minimatch": "^11.0.25" }` (which also covers `@eslint/config-array`
under it) and `"@typescript-eslint/typescript-estree": { "minimatch": "^11.0.25" }`.
The floor has been raised three times since: to 11.0.9 on 2026-12-02 for
GHSA-cf2h-pxjq-68xw (11.0.0 through 11.0.6, Dependabot alert #102, #1111),
to 11.0.10 on 2026-12-07 for GHSA-3924-r96c-gp9w (11.0.6 through 11.0.9,
Dependabot alert #103, #1122), and to 11.0.25 on 2027-01-02 for
GHSA-p9q2-3w37-w9wr, GHSA-2mvf-44v5-7m6v and GHSA-49wm-jrhm-7jr8 (11.0.0 through
11.0.24 between them, Dependabot alerts #108, #109 and #110; the 11.0.25 floor also
covers the auto-dismissed #111 and #113).
**Do not rely on Dependabot to move `minimatch`.** With both nested entries present,
its `npm update minimatch` does not move every copy (measured 2027-01-02, npm 11.19.0;
with only one of the two entries, or one top-level entry, it does). From one shared
copy nothing moved and the job failed with `NpmNoChangeError`; from three nested
copies, the one under `typescript-estree` stayed behind, so a Dependabot PR can look
complete and leave an affected copy. Raise both floors by hand, then delete the locked
copies before installing. Without the delete, `npm install` also leaves the
`typescript-estree` copy behind and still exits 0:

```bash
# Git Bash, from the repo root, after raising both floors in package.json
node -e 'const fs=require("fs"),f="package-lock.json",l=JSON.parse(fs.readFileSync(f,"utf8"));for(const k in l.packages)if(k.endsWith("node_modules/minimatch"))delete l.packages[k];fs.writeFileSync(f,JSON.stringify(l,null,2)+"\n")'
npm install --package-lock-only --ignore-scripts
npm ls minimatch --all --package-lock-only   # must exit 0; "invalid" marks a copy left behind
```

`tests/unit/release-lock-matches-the-root.test.ts` (CI's macOS job) fails when a locked
copy is below a nested override's floor, so a partial bump turns red once the floor is
raised. It cannot know that a floor is too low: a Dependabot PR moves the lock and not
the floor, so raise the floor in the same PR.
They are nested rather than global, because minimatch 11 removed `makeRe`, `AST`
and some options: a future tool that wants `minimatch@^3` or `^9` keeps its own
major. **Remove both entries** when eslint, `@eslint/config-array` and
`@typescript-eslint/typescript-estree` declare a `minimatch` range whose floor is at or above the override's floor
(their own `^11.0.5` / `^11.0.1` still admit affected versions). Check with
`npm ls minimatch --all --package-lock-only` that no path resolves below 11.0.25.

There is no `js-yaml` override (removed 2027-01-02). It pinned `^4.3.2` while the
root also lists `js-yaml` directly, so every weekly Dependabot run that tried
js-yaml 5 failed with `EOVERRIDE`, and it forced 4.x on `@napi-rs/cli`, which
declares `^5.5.0`. The direct `js-yaml` devDependency is the floor for
our own use: `^4.3.3`, for GHSA-2xrw-5p2q-h55j (in 4.x, 4.0.0 through 4.3.2).

### Other notes

- `docs/release-process.md` is tracked in git. An older note here claimed it was
  local-only and gitignored; that stopped being true and the claim is removed.
- `npm version X.Y.Z --no-git-tag-version` can update `package.json`, `package-lock.json`,
  `src/version.ts`, and `bin/launcher.js` even if the lifecycle `git add` fails with an index permission error.
  Check the file contents after a failed version command before retrying or editing.
- `bin/launcher.js` in `main` always shows every `RELEASE_MANIFEST.sha256` entry as `"PENDING"` after a release commit. This is intentional.
  The CI `npm-publish` job updates the hash in its working-tree only before publishing. The published npm
  tarball contains the correct SHA256; `main` does not need a second commit.
- `npm run check:launcher-manifest` fails while any sha256 entry is `"PENDING"`. That is expected and prevents
  accidental local `npm publish`.
- If the `npm-publish` job fails after zip is uploaded: do NOT re-push the same tag. Create a new patch
  version (vX.Y.Z+1) and go through the full flow again. **Exception — `macos-release` failed, so
  `npm-publish` was skipped (nothing was published):** use "Re-run failed jobs" on that run; when
  `macos-release` passes, `npm-publish` runs. Do not cut a patch version for it.
- `gh` may be unusable if its stored token is expired, and unauthenticated GitHub API calls can hit rate limits.
  In that case, monitor the Actions and Release pages in the browser.
- A direct asset URL can return `404` while the workflow is still running or before upload completes.
  The CI job retries for up to 5 minutes (30 × 10s). If it still fails, check the Actions log.
- Always run a clean-cache npx smoke test after npm publish. The important proof is that the public npm
  launcher downloads `vX.Y.Z`, verifies the SHA, extracts the zip, and prints `desktop-touch-mcp vX.Y.Z`.

---

## Deprecating Bad Versions

If a bad npm version was published, keep `latest` on the corrected version and deprecate the bad one:

```bash
npm deprecate @harusame64/desktop-touch-mcp@0.11.2 "Broken npx launcher packaging. Use 0.11.4 or later."
npm deprecate @harusame64/desktop-touch-mcp@0.11.3 "Superseded by 0.11.4 with corrected server version metadata."
```

Verify:

```bash
npm view @harusame64/desktop-touch-mcp@0.11.2 deprecated version
npm view @harusame64/desktop-touch-mcp@0.11.3 deprecated version
npm view @harusame64/desktop-touch-mcp@0.11.4 deprecated version
```

## Cleanup

Remove smoke-test directories:

```powershell
$root = (Resolve-Path .).Path
foreach ($name in "_smoke-run", "_smoke-npm-cache", "_smoke-npx-cache") {
  $p = Join-Path $root $name
  if (Test-Path -LiteralPath $p) {
    Remove-Item -LiteralPath $p -Recurse -Force
  }
}
```

---

## Release Phase Checklist (Automated via CI)

This checklist summarises the execution order after npm Trusted Publishing + SHA256 auto-update automation.
Phases 4, 5, 6 are now handled by the `npm-publish` job in `release.yml`. Manual steps: Phase 1, 2, 3, 7.

### How automation works

```
tag push
  → windows-release job: build the Windows zip (~4 min)
  → macos-release job (after windows-release): build the macOS zip, smoke its contents, upload
  → npm-publish job (after both):
      download each zip → compute its SHA256 → update its launcher.js entry (working-tree only)
      → check:launcher-manifest → build → npm publish --provenance (OIDC, no 2FA)
      → verify npm view
```

**Note**: `bin/launcher.js` in the `main` branch retains every sha256 entry as `"PENDING"` after the tag push.
This is intentional. The correct SHA256s are embedded in the npm package tarball by CI.
To inspect the published SHA256: `npm pack @harusame64/desktop-touch-mcp --dry-run` and read bin/launcher.js.

**Prerequisite (one-time)**: Trusted Publisher must be configured on npmjs.com.
See "npm Trusted Publisher Setup" section below.

### Phase 1 — Version bump + build

- `npm version X.Y.Z --no-git-tag-version`
  → auto-updates: `package.json`, `package-lock.json`, `src/version.ts`, `bin/launcher.js` PACKAGE_VERSION, `RELEASE_MANIFEST.tagName`, and every `RELEASE_MANIFEST.sha256` entry (reset to `"PENDING"`)
  → No manual edits to `bin/launcher.js` needed.
- Add a new `CHANGELOG.md` entry for `X.Y.Z` (see "Version Checklist" above); fold any `## [Unreleased]` section into it.
- `node --check bin/launcher.js`
- `npm run build`
- `node scripts/extract-changelog-section.mjs X.Y.Z` — must exit 0 and print the section.
  CI builds the GitHub release body with this exact command after the tag push. If it
  fails there the whole `windows-release` job fails, and since a tag must never be
  moved, the only way forward is a fresh patch version.

**Done when**: build passes; `package.json`, `src/version.ts`, and `bin/launcher.js` tagName all show the new version; every sha256 entry shows `"PENDING"`; `CHANGELOG.md` has the new entry at the top.

### Phase 2 — HTTP transport verification

> **Use port `23848` (not `23847`)** when a desktop-touch MCP server is already
> running in your Claude Code / Claude Desktop session — that server holds
> `23847`, our `Start-Process` silently fails to bind, and the test then
> connects to the **old** server, reporting a 6/6 PASS against the previous
> release. Always check the version line in test 1.

- Confirm port free: `Get-NetTCPConnection -LocalPort 23848 -State Listen -ErrorAction SilentlyContinue` (no output = free)
- Start server: `$proc = Start-Process node -ArgumentList "dist/index.js","--http","--port","23848" -PassThru -WindowStyle Hidden; Start-Sleep 3`
- Run tests: `pwsh -File scripts/test-http-mcp.ps1 -Port 23848 -UseExisting`
- Stop: `Stop-Process -Id $proc.Id -Force`

**Done when**: **ALL TESTS PASSED (6/6)** **AND** `[PASS] Health endpoint OK (version: X.Y.Z)`
shows the version you just bumped (not the previous release). Do not proceed
if any test fails or the version line is stale.

### Phase 3 — Commit, tag, push

- Stage: `git add package.json package-lock.json src/version.ts bin/launcher.js CHANGELOG.md`
- Commit: `git commit -m "Prepare release X.Y.Z"`
- Push: `git push origin HEAD:main`
- Verify no existing tag: `git tag --list vX.Y.Z` and `git ls-remote --tags origin vX.Y.Z`
- Create tag: `git tag vX.Y.Z && git push origin vX.Y.Z`

**Done when**: tag exists on origin; GitHub Actions `release.yml` starts running both jobs automatically.

### Phase 4–6 — Automated by CI

Monitor at: `https://github.com/Harusame64/desktop-touch-mcp/actions`

The `npm-publish` job (runs after `windows-release` **and `macos-release`** — a failed macOS job
holds the npm release for everyone, Windows included; see the next paragraphs):
1. Downloads each zip with a retry loop (handles GitHub asset eventual consistency)
2. Verifies `dist/index.js` is present in each zip (and the darwin addon in the macOS zip)
3. Computes each zip's SHA256 and sets its entry in `bin/launcher.js` in working-tree
4. Runs `check:launcher-manifest` and `build`
5. Runs `npm publish --provenance` (OIDC Trusted Publishing — no 2FA required)
6. Verifies the published version with `npm view`

**Done when**: all three jobs show green; `npm view @harusame64/desktop-touch-mcp dist-tags.latest` returns X.Y.Z.

If the `npm-publish` job fails after zip is built: create a new patch version (vX.Y.Z+1).
Do NOT re-push the same tag.

If **`macos-release`** fails (e.g. the AX smoke on the runner flakes), `npm-publish` is skipped and
nothing was published: the GitHub release carries the Windows zip only and every user stays on the
previous npm version. Use "Re-run failed jobs" on the same run; once `macos-release` passes,
`npm-publish` runs. Do not cut a patch version for this.

If `windows-release` fails at **Build release notes from CHANGELOG**, `CHANGELOG.md` has no
`## [X.Y.Z]` section for the tag (or its heading is malformed). Nothing was published — the
release is not created and `npm-publish` never runs, because it needs `windows-release`. Fix
the CHANGELOG and cut vX.Y.Z+1; do not re-push the tag. The step runs before the Rust and
npm build steps, so this failure costs seconds rather than the whole build.

### Phase 7 — Smoke test + MCP Registry

- Optional: clear caches and run npx smoke test (see "Smoke Test" section above)
- Update `server.json` version to X.Y.Z
- `.\mcp-publisher.exe validate`
- `.\mcp-publisher.exe publish` (run `.\mcp-publisher.exe login github` first if JWT expired)

**Done when**: MCP Registry shows the new version.

---

## npm Trusted Publisher Setup (One-Time)

Required before the `npm-publish` CI job can publish without 2FA.

1. Login at `https://www.npmjs.com` → package `@harusame64/desktop-touch-mcp` → Settings
2. Under "Publishing access" → "Trusted Publishers" → "Add a publisher"
3. Configure:
   - Publisher: **GitHub Actions**
   - Repository owner: `Harusame64`
   - Repository name: `desktop-touch-mcp`
   - Workflow filename: `release.yml`
   - Environment: *(leave blank)*
4. Save

Without this, `npm publish --provenance` in CI will still prompt for OTP and the job will hang.
