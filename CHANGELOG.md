# Changelog

All notable changes to `dsh-browser-cockpit` are recorded here. The format is
based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the
project follows semantic versioning.

## [1.7.8] - 2026-12-05

### Changed

- The left Browser panel shows one card per conversation with an open browser. The current browser gets the main card, and other conversations scroll in a separate column.
- Opening a card shows a read-only preview without switching the agent's active browser. Activity records open beside the preview, and the empty state sends users back to the conversation to ask the agent to open a page.
- The conversation sidebar scales the live frame with its width and lets users expand activity rows for details and screenshots.

### Fixed

- Keep overview cards within their column, preserve the preview aspect ratio, and remove excess space beneath the preview footer.

## [1.7.7] - 2026-12-04

### Fixed

- Keep popup tabs and immediate JavaScript dialogs with the conversation that opened them.
- Restore page identity, routes, dialogs, and console access after reconnecting or switching conversations.
- Keep the redirected application path after Harness sign-in and redact tokens in navigation errors and activity records.
- Require the panel origin hint to match the request origin and report all ignored short secret names.

## [1.7.6] - 2026-12-03

### Added

- A startup warning names configured secrets that were ignored because their
  value is shorter than four characters; values are never logged.

### Changed

- A manual JavaScript dialog now belongs to the conversation whose page opened
  it: it survives switching to another conversation and back, and can still be
  answered with `browser_handle_dialog`. Closing a conversation releases the
  dialog waiters its frozen page was holding.
- `browser_route` rules are scoped to the conversation that added them:
  `listRoutes`/`removeRoute` only see that conversation's rules, and a page only
  uses routes owned by its own conversation.
- `browser_upload_file` now defaults to the Host working directory (the DSH
  workspace/project directory) plus the downloads directory when `uploadRoots`
  is not configured. A rejected path reports the allowed roots.
- Screenshot files get a four-character random suffix, so concurrent captures in
  the same millisecond no longer overwrite each other. Pruning only matches
  `shot-*.png` and only deletes regular files.
- README documents the default upload roots and the two separate secret
  thresholds (4 characters for configured values, 8 for automatic Harness token
  registration).

### Fixed

- Panel POST bodies now answer `400` for invalid JSON and `413` for bodies over
  64 KiB; a 413 is written before the remaining upload is drained, so the panel
  receives the status instead of losing the connection.
- When the panel origin cannot be determined (`getOrigin()` fails), expected
  origins are derived from the validated loopback `Host` header instead of
  accepting any `Origin`.

## [1.7.5] - 2026-11-30

### Fixed

- A blocked third-party iframe no longer navigates the whole page to
  `about:blank`. Only the main document can trigger a page-level block; child
  frame documents are failed locally.
- Panel source checks now run before the request origin is registered, so a
  rejected cross-site, forged-Host, or forwarded request cannot mark a local
  origin as the Harness UI.
- The Harness sign-in address is rewritten from the requested URL, so the
  process token is no longer kept in the address bar after login.
- Download names are checked against existing files on disk as well as the
  in-memory set, preventing overwrite after a restart.
- A self (Harness) card no longer requests its preview frame, removing expected
  503 noise and error-count inflation; live mode no longer polls the separate
  preview endpoint alongside the stream.
- Preview failures now use a dedicated message instead of “No page errors”.

## [1.7.4] - 2026-11-30

### Fixed

- Panel preview captures now use the full page surface instead of a clipped and
  scaled screenshot. A later `browser_screenshot` therefore keeps the complete
  1440×900 viewport instead of drawing a 1280×800 page in the corner.
- A conversation whose active tab is the DSH UI is now shown as a non-previewable
  “Harness page” card instead of disappearing from the overview. The panel skips
  its live stream/frame requests, so switching to the DSH tab no longer adds 409
  noise or hides the conversation.

## [1.7.3] - 2026-11-30

### Fixed

- Screenshots use the layout viewport and `window.innerWidth/innerHeight`, so a
  zoomed or proxy-served page no longer renders at half size inside a full
  canvas.
- Panel previews register the browser origin reported by the current page. A
  local reverse proxy or alternate localhost port can no longer make the
  overview recursively capture the DSH UI.
- The `+` button opens the conversation picker again when more than one
  conversation exists, even if the current conversation already has a page.
- Copy-address reports success/failure; clipboard denial falls back to the
  selection-based copy path before showing an error.
- Preview failures now keep the failed state instead of using a stale closure.

## [1.7.2] - 2026-11-30

### Fixed

- Download finalization now retries when Chrome reports completion before the
  `allowAndName` temp file is visible on Linux, so reported paths exist instead
  of ending in `failed`.
- CI E2E no longer assumes Chrome resolves `*.localhost` on the runner; the
  `.localhost` rule is covered by the unit test, while browser navigation uses
  loopback `localhost`.
- Failed E2E checks emit a GitHub annotation and the CI job writes the E2E log
  to the step summary for future triage.

## [1.7.1] - 2026-11-30

### Fixed

- Tabs now keep a separate owner map per conversation, so a second tab in the
  same conversation no longer steals ownership from the first one; closing the
  current tab keeps the sibling manageable and preserves console capture.
- Console follow-up lines now use the last entry sequence as their cursor, so
  an action no longer repeats old console messages.
- Downloads are written with Chrome's `allowAndName` behavior and renamed after
  completion, so the reported `(1)` path exists and collisions are real.
- Document requests are rejected at the Fetch request stage and `browser_open`
  fails quickly when a redirect or script works around the navigation policy.
- Storage-state export reads only the current browser context's cookies; path
  containment resolves symlinked targets as well as roots.
- `.localhost` subdomains are accepted as loopback, and tab summaries show the
  last eight characters of the conversation id.

### Added

- E2E coverage for same-conversation multi-tab ownership, console after tab
  close, real download paths and scoped storage-state export.

## [1.7.0] - 2026-11-30

### Added

- Committed browser E2E suites (`dev-check/e2e/security.mjs`,
  `dev-check/e2e/sessions.mjs`) covering navigation blocking, redaction,
  per-conversation tabs, upload roots and download containment.
- A Chromium GitHub Actions job plus `npm run test:e2e`.
- Pure-function tests for path containment and download naming
  (`dev-check/path-unit.mjs`), alongside the existing security and locator tests.
- `CHANGELOG.md` and package metadata for the public repository.

### Changed

- Moved path helpers to `lib/paths.js` so they can be tested without launching
  Chrome.
- Replaced the temporary regression docs with a committed E2E README.

### Removed

- The superseded `BrowserPanel` component and its only activity-row helper
  (about 370 lines of dead client code).

## [1.6.4] - 2026-11-29

### Fixed

- Panel routes now reject non-loopback callers, forwarded headers and
  cross-site requests consistently for GET and POST.
- `browser_tabs` is scoped to the current conversation; other conversations'
  pages cannot be selected or closed.
- Uploads, storage-state files and downloads are constrained to configured
  roots; download names are sanitized and collisions get a numeric suffix.

## [1.6.3] - 2026-11-29

### Fixed

- Enforced the navigation allowlist on every committed main-frame navigation,
  including redirects, script navigation and popup targets.
- Exact loopback parsing (`127.evil.com` is no longer treated as loopback).
- `normalizeUrl('localhost:3000')` now becomes an HTTP URL.
- Bare CSS selectors containing `=` work again.
- Tool results and activity strings are scrubbed of configured secrets and the
  Harness authentication token.
- Cookie listing no longer falls back to every browser cookie on non-HTTP pages.
- `CdpConnection.close()` now closes its WebSocket.

## [1.6.2] - 2026-11-28

### Fixed

- The right-side browser tab now distinguishes “no page yet” from “another
  conversation owns the page”.

## [1.6.1] - 2026-11-28

### Fixed

- The wide panel's “new browser” button can open the picker when no page is
  active, instead of reporting that no conversation is available.

### Added

- Conversation picker backed by `/plugin/browser-control/sessions`.
- Grouped network rows and per-action icons in the activity rail.

## [1.6.0] - 2026-11-28

### Added

- Two-state cockpit: a grid of every session with an open browser, and a
  single-session preview with an activity rail.
- Per-session console/error retention in the grid.
- Read-only preview route (`/session/frame.jpg`) that never steals the active
  page.

## [1.5.0] - 2026-11-27

### Added

- One isolated browser context per conversation (shared Chrome process).
- Wide-panel overview grid with live previews.
- Per-session `browser_close` and `browser_tabs` ownership.

### Fixed

- Download behavior inside isolated browser contexts.
- Initial context-state synchronization for direct `open()`/`reload()` calls.

## [1.4.0] - 2026-11-27

### Added

- Actionable `Next:` hints for common tool failures.
- Bounded `browser_eval` output and explicit truncation markers.

### Changed

- Added `npm run check`, `npm test` and a CI workflow.

## [1.3.0] - 2026-11-27

### Added

- SSE screencast stream with JPEG fallback.
- Shared client feed (one state poll and one activity poll).
- Per-session pages, reconnect after a dropped DevTools socket, and navigation
  allowlisting.
- Same-origin iframe/open-shadow targeting, storage-state export/import, and
  domain-scoped secrets.

## [1.2.0] - 2026-11-27

### Added

- Snapshot boxes/depth, role/text/label/testid locators, and deterministic
  `browser_assert`.
- Network list/detail, computed CSS, element screenshots, emulation and
  lightweight performance metrics.

## [1.1.0] - 2026-11-27

### Added

- Form fill/select/upload, tabs, navigation wait modes and crash recovery.
- JavaScript dialog handling and higher-fidelity mouse/keyboard input.

## [1.0.0] - 2026-11-26

### Added

- Initial DSH browser Cockpit: Chrome control tools, live panel, right-side tab,
  composer pill and activity timeline.
