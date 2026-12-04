# Browser cockpit

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

**A live Chrome cockpit for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) agents.**
The agent pilots a real browser; you watch the same page — and every step it takes — right beside the conversation.

[中文说明](README.zh.md) · [Architecture](docs/architecture.svg)

## Why

Agents are good at reading source code and bad at seeing a running interface. This plugin gives the agent its own Chrome page to open, read, click, type in, resize, and screenshot, and it gives you a cockpit for that page: live frames in the right sidebar, a per-step activity log with thumbnails, and a compact "what is it doing now" pill above the composer. No more copying screenshots back and forth.

## What you get

- **29 browser tools** for the agent: open, tabs, snapshot, wait, handle dialog, click, hover, drag, type, fill form, select, upload, key, scroll, eval, console, assert, network, styles, emulate, performance, screenshot, resize, close, highlight, route, cookies, storage, download.
- **Debug depth**: request list/detail with redacted credentials, computed and matched CSS, single-element screenshots, device/network emulation, and lightweight LCP/CLS/INP/long-task timings.
- **Page control**: highlight an element for a human, mock or fail network requests, inspect cookies and local/session storage, collect downloads, and close an idle browser automatically.
- **Stable targeting**: snapshot boxes, depth limits, and locators such as `role=button[name="Save"]`, `text=Save`, `label=Email`, `testid=search`, plus deterministic `browser_assert` checks.
- **Actionable failures**: a failed tool call ends with a `Next:` suggestion — fresh snapshot for stale refs, a narrower locator, `allowFileUrls`/`allowedHosts`, a dialog handler, a timeout change, or `browser_console`/`browser_network` for the cause.
- **Bounded output**: snapshot line/node caps, a 6k-character default for `browser_eval`, truncated network bodies, and console/eval markers instead of dumping huge values into the conversation.
- **Live view** in the right sidebar, side by side with the conversation, streamed over SSE with a JPEG polling fallback; frames are coalesced to about 8 fps so a static page cannot flood the Host.
- **Agent-first overview**: one card per open browser, with the most recently active browser as the lead card. Other sessions sit in a height-matched column with their own scroll; titles, URLs, and status stay pinned on top of the frame. A live agent badge marks the session the Agent is driving right now and disappears when the step finishes.
- **Per-session isolation**: each conversation gets its own Chrome browser context — cookies, localStorage and cache are separate, so two accounts can be tested at once without logging each other out. The right tab and pill still show only this session.
- **Read-only detail**: selecting a card opens a read-only preview that can always return to the overview; activity records expand inside the panel on demand, and the detail view never lists other browsers. The preview refreshes, but it never switches the Agent's active page or task.
- **Per-session console**: each context keeps its own console errors even while another conversation is active, so card badges and the toolbar error count stay real instead of showing the active page's errors everywhere.
- **Activity log** — every action with its time, duration, result, page, new page errors; screenshot rows carry an 84×53 thumbnail, other rows a type icon, consecutive network reads collapse into “Network × N”, and rows are grouped by relative time. Rows are informational; replay is intentionally not part of this release.
- **Auto-open**: the right tab appears on the agent's first browser action in a session; close it and a status pill takes over.
- **Status pill** above the composer: `Agent now: click “Save”` / `Just now: screenshot` with a thumbnail and a *View* button.
- **Session-aware**: the tab and pill show only this session; an inactive page is never shown as live. The left panel is the agent-first cross-session overview.
- **Real input**: clicks and typing are browser-level events, so React state, focus, validation, and hover behave like a person.
- **Local only**: dedicated Chrome profile, loopback-only panel routes, no telemetry, no external services.

## How it works

![Architecture](docs/architecture.svg)

The Host half runs a dedicated Chrome and exposes `browser_*` tools plus loopback JSON routes (`state`, `activity`, `frame.jpg`, `stream`, `thumb`, `action`, `sessions`, `overview`, `overview/frame.jpg`, `overview/stream`, `overview/action`, and `session/frame.jpg`). The Client half is a small React panel backed by one shared feed: it registers the left-sidebar entry, the right-sidebar tab, the session-header icon, and the composer pill. The left cockpit is agent-first: an overview of every session with an open browser (lead card plus a scrollable column for the others), a read-only detail with on-demand activity, and an empty state that sends you back to the conversation. Opening the left cockpit collapses the host right sidebar. The right tab shows the current session's page and activity. Screenshots from tools become durable attachments, so the agent sees the image in the conversation.

## Requirements

- DeepSeek Harness `0.2.2-rc.x` (the release that ships the client slot and sidebar-tab APIs used here).
- The DSH Web GUI (the right-sidebar tab and the pill live there).
- Node.js 22+ for the Host half (DSH Desktop already bundles Node 24).
- Chrome, Edge, or Brave.

## Install

1. Clone this repository:

   ```bash
   git clone https://github.com/QinG1022/dsh-browser-cockpit.git
   ```

2. In DSH open **Plugins → Add plugin**, choose **local directory**, and pick the cloned folder.  
   Or ask the agent to install the bundle from the folder's absolute path (`plugin_manager install_bundle`).
3. Open **Browser** in the left sidebar, or ask the agent to open a URL.
4. If the sidebar entry does not appear, refresh the DSH window once.

```text
Plugins → Add plugin → local directory → <this repository>
```

The package is not published to npm (`"private": true`); install it from the directory.

## Quick start

```bash
# in your project
pnpm dev          # your dev server prints its URL, e.g. http://localhost:5173
```

Then tell the agent:

> Open the URL your dev server printed (for example `http://localhost:5173`) and check the login page. If the submit button is misaligned, fix it.

`3000`, `5173`, and `8080` are only examples. Use the HTTP(S) port printed by your local dev server. Loopback hosts work by default. For another host, add it to `allowedHosts`. The cockpit remembers the last address you opened.

The right tab opens with the live page; the agent reads the outline, clicks, types, and returns with a screenshot and console errors. You can close the tab and keep talking — the pill above the composer keeps you posted.

## The cockpit

| Surface | What it shows |
|---|---|
| **Left sidebar → Browser** | Agent-first cockpit. The lead card shows the most recently active browser; other open browsers sit in a height-matched, independently scrolling column. The status marks the session the Agent is driving right now. Selecting a card opens a read-only preview with an activity panel that expands on demand; the detail view always offers a way back to the overview. There is no manual new-browser button, no live switch, and no way to change the Agent's active page from this panel. Opening it collapses the right sidebar. |
| **Right sidebar → Browser tab** | The current session's read-only live frame scales with the sidebar width while leaving room for activity below. Select an activity row to see its details and any captured thumbnail. The status bar identifies when another session is active or when no browser is open. |
| **Session header icon** | One click to reveal the right tab. |
| **Composer pill** | Appears when the right tab is not visible: `Agent now: …` / `Just now: …`, a thumbnail, and *View*. Auto-opens the tab when the agent starts working. |

Closing the right tab is remembered for that session, so it will not pop open again; the pill takes over. Opening the tab manually (header icon, *View*, or the panel link) re-enables auto-open.

## Agent tools

| Tool | Purpose |
|---|---|
| `browser_open` | Open a URL and return the page outline, visible text, and a screenshot. Starts Chrome on first use; `waitUntil` and `timeoutMs` control the navigation wait. |
| `browser_snapshot` | Re-read the page: refs with control state, visible text, screenshot; `interactiveOnly` for a compact action list, `boxes` for viewport coordinates, `depth`/`maxNodes` to bound the tree. |
| `browser_click` | Click an element by ref/selector, or a viewport point by x/y; left/right/middle buttons and 1–3 clicks. |
| `browser_hover` | Move the mouse over an element to open menus or tooltips. |
| `browser_drag` | Drag from one element to another with the left mouse button. |
| `browser_type` | Focus a field, replace or append its content, optionally press Enter. Pass `secret` instead of `text` to type a configured secret only on its allowed domains. |
| `browser_fill_form` | Fill several text fields in one call from a JSON field list. |
| `browser_select` | Choose a native `<select>` option by value, label, or index. |
| `browser_upload_file` | Set files on a file input from absolute paths inside `uploadRoots`; when unset, the defaults are the current conversation's DSH workspace/project directory and the downloads directory. A rejected path lists the allowed roots. |
| `browser_tabs` | List, open, switch, and close pages owned by the current conversation; another session's page cannot be selected or closed. |
| `browser_key` | Send a key or chord (`Enter`, `Tab`, `Control+A`, …). |
| `browser_wait_for` | Wait for visible text, a selector, a URL, or network idle before acting. |
| `browser_handle_dialog` | Answer a waiting JavaScript alert/confirm/prompt when `dialogBehavior` is `manual`. |
| `browser_scroll` | Scroll the page or bring an element into view. |
| `browser_highlight` | Draw a labeled overlay around an element so a human can see what the agent means; `durationMs: 0` keeps it, and `clear: true` removes every overlay. |
| `browser_eval` | Evaluate JavaScript in the page and return the JSON value. |
| `browser_console` | Recent console messages, uncaught errors, and failed requests, with source URL, line, column, and stack. Repeats of the same message within two seconds are collapsed. |
| `browser_assert` | Deterministic checks: text visible/hidden, element visible/hidden, value, checked, URL, title, or element count. Returns `PASS`/`FAIL` with expected and actual values; a false check is a normal result, not a tool error. |
| `browser_network` | List requests (status, type, duration, size, URL) and inspect one request's redacted headers and bounded response body. |
| `browser_route` | Mock, delay, or fail matching HTTP requests; list and clear routes. |
| `browser_cookies` | List, set, and delete cookies for the current page or a URL; values matching configured secrets are redacted. |
| `browser_storage` | List, get, set, remove, or clear local/session storage values, or export/import a private storage-state file (cookies + localStorage). |
| `browser_download` | List downloads triggered by the page and wait for one to complete, with its saved path. |
| `browser_styles` | Read computed styles and matched CSS rules for one element, with an optional property filter. |
| `browser_emulate` | Emulate color scheme, reduced motion, mobile/touch, CPU slowdown, offline/slow networks, timezone, and geolocation; `clear` restores normal. |
| `browser_performance` | Lightweight LCP, CLS, approximate INP, long tasks, navigation timing, resource count, and Chrome runtime metrics. Metrics Chrome cannot measure on the page are reported as “not measured”, never as zero. |
| `browser_screenshot` | Capture the viewport, the whole page, or one element by target/ref/selector. |
| `browser_resize` | Change the viewport size (320–3840 × 240–2160). |
| `browser_close` | Close this conversation's browser page. Other conversations keep their contexts; the next browser tool here starts a fresh page. |

## Configuration

Values can be set on the plugin's bundle row (a matching row override replaces its whole `config`):

```yaml
- id: browser-cockpit
  name: 'dsh-browser-cockpit'
  config:
    browserPath: 'C:\Program Files\Google\Chrome\Application\chrome.exe'
    headless: false      # show the Chrome window
    width: 1440
    height: 900
    profileDir: 'C:\Users\you\.dsh\browser-control\profile'
    idleTimeoutMs: 300000
    downloadDir: 'C:\Users\you\.dsh\browser-control\downloads'
    storageStateDir: 'C:\Users\you\.dsh\browser-control\state'
    # Optional; defaults to this conversation's DSH workspace/project directory + downloadDir
    uploadRoots: ['D:\work\my-project', 'C:\Users\you\.dsh\browser-control\downloads']
    storageStateRoots: ['C:\Users\you\.dsh\browser-control\state']
    allowedHosts: 'localhost,127.0.0.1,dev.example.com'
    allowFileUrls: false
    secrets:
      apiToken:
        value: 'sk-your-test-token'
        domains: ['localhost', '127.0.0.1']
```

| Option | Default | Meaning |
|---|---|---|
| `browserPath` | auto-detect | Chrome/Edge/Brave executable. |
| `headless` | `true` | `false` shows the browser window instead of hiding it. |
| `width`, `height` | `1440`, `900` | Initial viewport. |
| `profileDir` | `~/.dsh/browser-control/profile` | Persistent Chrome profile. |
| `dialogBehavior` | `dismiss` | JavaScript alert/confirm/prompt handling: `dismiss`, `accept`, or `manual`. `beforeunload` is always accepted. |
| `followNewTabs` | `true` | Switch to a new tab opened by the current page. |
| `idleTimeoutMs` | `300000` | Close the browser after this much inactivity; `0` disables. Clamped to 0–24 hours. |
| `downloadDir` | `~/.dsh/browser-control/downloads` | Where page downloads are saved. |
| `storageStateDir` | `~/.dsh/browser-control/state` | Where `browser_storage export` writes private JSON state files. |
| `uploadRoots` | current conversation's DSH workspace/project directory + `downloadDir` | Local directories `browser_upload_file` may read from. Paths are realpath-checked; a rejected upload error lists the allowed roots. Resolved through the Host `workingDirectory` service; if that service is unavailable, uploads fall back to the Host process working directory plus `downloadDir`. |
| `storageStateRoots` | `[storageStateDir]` | Directories `browser_storage export/import` may read or write. |
| `allowedHosts` | loopback only | Extra HTTP hosts the browser may navigate to, comma-separated or as an array; supports `*.example.com`. Loopback is always allowed. |
| `allowFileUrls` | `false` | Permit `file://` navigation. Keep it off unless the workflow needs local files. |
| `secrets` | `[]` | Strings or `{ value, domains? }` records. Values are replaced with `[redacted]` in tool text, activity details, console/network output, cookies, and storage. With `domains`, `browser_type` may use the secret only on those hosts. Configured values shorter than 4 characters are ignored at startup (their names are logged once, never the values); Harness sign-in tokens are registered automatically only when at least 8 characters long. |

Environment fallbacks: `DSH_BROWSER_PATH` and `DSH_BROWSER_PROFILE`.

## Security and privacy

- The controlled Chrome uses **its own profile**; it does not read cookies from your everyday browser. That profile is persistent, so logins you perform there survive restarts.
- Panel routes are served by the local Harness web server only (`127.0.0.1`). Every route, read or write, rejects non-loopback `Host` headers, non-loopback socket peers, `X-Forwarded-For`/`Forwarded` requests, and any `Sec-Fetch-Site` other than `same-origin`/`none` (403); a mismatched `Origin` is also refused. There is no panel token: remote exposure is unsupported, so do not put the Harness port behind a network forwarder. Panel action JSON bodies are capped at 64 KiB: malformed JSON is answered with 400 and an oversized body with 413 (the status is sent before the upload is drained).
- Opening the Harness URL itself signs the controlled Chrome in with the process token, then removes the token from the address bar; the token is not written to the activity log.
- The agent can run arbitrary JavaScript in the controlled page (`browser_eval`). Main-frame navigation is limited to HTTP(S) on loopback or `allowedHosts`; `file://` is denied unless `allowFileUrls: true`. The policy is checked again on every committed main frame, so a 302 redirect, script navigation, meta refresh, or page-opened tab cannot escape the allowlist; a blocked page is replaced with `about:blank` and the state carries `navigation blocked: <url>`. Use it only for pages you intend to inspect.
- Network headers are redacted for `authorization`, `cookie`, `set-cookie`, `proxy-authorization`, and API-key/token headers; bodies are bounded and returned only when you ask for them. Other request data still comes from the page you opened, so treat it as sensitive.
- `secrets` values are replaced with `[redacted]` in console output, network URLs/bodies, cookies, storage, every successful tool result (including `browser_eval`, snapshots, waits, and assertions), and activity details. Harness sign-in token values are registered automatically before any tool runs. Configured secrets shorter than 4 characters are ignored at startup with a warning that names them (values are never logged); the 8-character minimum applies separately to automatic Harness sign-in token registration. Add the test tokens you care about; redaction is literal string replacement, not format detection. A secret with `domains` can be typed with `browser_type` only on those hosts.
- Cookies and storage belong to the controlled Chrome profile. `browser_cookies`/`browser_storage` can read and modify them for any page the agent opens, so only point the browser at sites you trust it with. On a non-HTTP page, `browser_cookies` returns an empty list rather than falling back to every cookie in the profile.
- `browser_storage export` writes a private JSON file containing raw cookies and localStorage; it returns the path and counts, not the values. Import only files you created, and delete them when done. Uploads and state files are restricted to `uploadRoots` / `storageStateRoots`; paths outside those roots are refused even if they exist. When `uploadRoots` is not configured, uploads default to the current conversation's DSH workspace/project directory plus `downloadDir`, and a refused path error lists the allowed roots.
- `browser_route` mocks run in-process: they intercept HTTP(S) requests from the controlled page but do not proxy traffic, and no mock data leaves this machine. Downloads are written to `downloadDir`.
- No telemetry, no external requests beyond the pages you ask it to open.
- Activity history and thumbnails live in Host memory (60 entries, 30 thumbnails) and are lost when the Host plugin reloads or the app restarts. Screenshots on disk live under the OS temp directory (`dsh-browser-control`), get a four-character random suffix so concurrent captures do not overwrite each other, and only `shot-*.png` regular files are pruned to the newest 40. Downloads remain in `downloadDir` until you delete them.

## Limitations

- One shared Chrome process, up to six isolated browser contexts. Each conversation's context has separate cookies, localStorage, and cache, but a Chrome process crash affects all of them. The overview grid shows only conversations with an open browser; closing one card disposes that context without touching the others.
- The grid captures each session at full viewport size (quality 52) on activity change or every six seconds, and the single view polls a full-size preview every 1.5s; the browser scales the image down in CSS. Only the active page has the full right-tab SSE stream. A conversation whose current tab is the Harness UI gets a non-previewable “Harness page” card, and its stream/frame requests are skipped to avoid recursive capture. More than six contexts are refused.
- The left cockpit is read-only by design: navigation, clicks and typing stay in the right tab or agent tools. The panel only previews and never switches the agent's active page or task.
- Each session keeps its own console ring (400 entries, newest three errors on its card). Errors clear on that session's main-frame navigation or when its context closes, not when another conversation becomes active.
- Network capture is per current page, in memory, capped at 300 requests; bodies are read on demand and binary bodies are decoded as text, which may be lossy.
- Route mocks apply to the controlled browser (including subresources) while enabled; they are not a system proxy and do not affect other apps. Route rules survive tab switches but are not persisted across restarts. Rules are scoped to the conversation that added them: another conversation's page never sees them, and closing a conversation drops its routes.
- Cookies and storage calls act on the current context's origin unless a URL is given; each session has its own context, so two sessions can hold different accounts without logging each other out. Storage-state export covers cookies plus the current origin's localStorage.
- Downloads are collected from the controlled page with Chrome's download events; a canceled download keeps a record but has no file. Filenames are reduced to a safe basename and collision-suffixed, so a page cannot overwrite an earlier download or escape `downloadDir`.
- Idle cleanup closes the whole browser after `idleTimeoutMs` of no tool calls; the next call starts fresh contexts. Set `0` if you need it to stay up between long gaps.
- `secrets` redaction is literal and global within this browser session; rotate a leaked test token rather than relying on redaction alone.
- Snapshot refs are valid for the snapshot that produced them; re-snapshot after navigation or large DOM changes. Locator strings (`role=`, `text=`, `label=`, `testid=`) are more stable than refs across small updates.
- `browser_assert` polls until the timeout (3 seconds by default); it deliberately returns `FAIL` for a false condition rather than throwing.
- New tabs opened by the current page are followed by default; set `followNewTabs: false` to stay put.
- Same-origin iframe and open-shadow-DOM elements are included in snapshots and targeting. Cross-origin/OOPIF iframes and closed shadow roots are not inspectable.
- CSS inspection covers the element's computed style and matched rules; it does not walk into closed shadow DOM or pseudo-element internals.
- Performance numbers are browser-reported and approximate; INP needs real interaction and LCP needs a load, so read them after the page settles. LCP/CLS/INP/long tasks now come from buffered PerformanceObservers; if the page or browser cannot supply them, the field is `null` and the text reads “not measured”.
- Drag is a mouse-button drag; native HTML5 drag-and-drop may not fire drag events.
- Chrome's native `<select>` popups and OS dialogs are outside the page and cannot be driven. JavaScript alert/confirm/prompt are handled: dismissed by default, accepted with `dialogBehavior: accept`, or answered with `browser_handle_dialog` under `manual`.
- The right tab only renders in the conversation view; opening the left cockpit also collapses the right column. The pill and the left panel's empty state bring you back to the conversation.
- The activity feed is shared by the whole process; the left cockpit shows one card per browsing session, and the tab and pill show only actions attributed to the current session. Panel/CLI actions carry no session id and appear only in the left cockpit.
- The right tab appears automatically once per session; a session where you closed it stays quiet.
- Screenshots are capped at 1600 px on the long side for the agent and 480 px for activity thumbnails.
- If the DevTools socket drops but Chrome is still running, the next tool call reconnects to the same page; if the page crashed, a fresh `about:blank` page is used.

## Development

```text
index.js            Host plugin: one BrowserSession, tools, routes
client.js           Client plugin: sidebar entry, panel, right tab, header icon, pill
lib/browser.js      BrowserSession facade: composes the behaviour modules and keeps the public exports
lib/browser-session.js  Per-instance state and construction for BrowserSession
lib/session/        Behaviour split by responsibility: state, navigation, inspection, interaction, input, display, data, network, lifecycle, events, dom
lib/locators.js     Target locator parsing and page-side role/text matching
lib/paths.js        Path containment and safe download names
lib/security.js     Loopback host parsing shared by routes and navigation policy
lib/cdp.js          Minimal WebSocket CDP transport (Node's built-in WebSocket)
lib/tools.js        Agent tool definitions + activity instrumentation
lib/routes.js       Loopback routes (state, frame, stream, activity, thumb, action, sessions, overview, overview/stream, overview/action, session/frame.jpg)
lib/activity.js     In-memory activity log and thumbnails
lib/targets.js      URL normalization and one-time Harness sign-in
docs/               Architecture artwork
```

- No build step and no npm dependencies.
- `npm run check` validates syntax for the Host, client, and every `lib/` module.
- `npm test` validates the 29 tool schemas, the actionable-error rules, security/path helpers, token-free address rewriting, the panel's loopback/same-origin policy, and renders the left panel once in a React stand-in to catch broken component references.
- `npm run test:e2e` launches a real Chrome in a temporary profile. It covers navigation blocking, blocked iframes, redaction and token cleanup (`security.mjs`), per-conversation tabs, dialogs and route scoping, upload roots and download containment (`sessions.mjs`), and self-page preview safety (`self-preview.mjs`). Set `DSH_BROWSER_PATH` when Chrome is not in a standard location.
- GitHub Actions runs `npm run check` and `npm test` on Node 22, plus the E2E job on Ubuntu Chrome. See `dev-check/e2e/README.md`.
- `npm run lab` serves a standalone mock of the panel API and renders the real `client.js` in a normal Chrome tab. It includes three demo sessions and a per-session error badge, so you can inspect the grid, single view, rail and preview without loading the Harness UI inside the controlled browser.
- The broader development-only scratch scripts are not committed; they also exercise snapshots, forms, dialogs, frames, reconnect and crash recovery.
- After editing **Host** files, uninstall and reinstall the bundle (the Loader keeps the previous module generation otherwise). After editing **Client** files, refresh the DSH window. Profile metadata changes need a restart.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `no Chrome or Edge executable was found` | Install Chrome/Edge, or set `browserPath`. |
| Upload rejected: `... must stay inside an allowed local directory` | The error lists the allowed roots. Pass a path under one of them, or rely on the default (current conversation's DSH workspace/project directory + `downloadDir`). |
| `the browser exited immediately` | A leftover controlled Chrome held the profile. Recent versions adopt it and keep its page; if that fails, close Chrome processes using this profile or set a different `profileDir`. |
| `timed out waiting for the browser debugging port` | Close leftover Chrome windows that use this profile. |
| Sidebar entry missing after install | Refresh the DSH window once. |
| Right tab does not open automatically | The tab was closed in this session (by design); use the header icon or the pill's *View*. |
| Blank or 401 page when opening the Harness URL | Reopen the URL from the cockpit panel; the plugin signs in automatically. |

## Contributing

Open an [issue](https://github.com/QinG1022/dsh-browser-cockpit/issues) or a pull request. Please keep the plugin local-only (no telemetry, no external calls), localize visible strings in both `client.js` dictionaries, and verify the affected surface without capturing anyone's private DSH window.

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for the release history.

## License

[MIT](LICENSE)

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
