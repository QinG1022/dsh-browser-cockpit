# Browser E2E checks

These scripts launch a real Chrome (or Edge) in a temporary profile and exercise
the boundaries that unit tests cannot cover:

- `security.mjs`: URL normalization, loopback parsing, CSS locators, CDP close,
  cookie scope, redaction, and main-frame navigation blocking (script and 302).
- `sessions.mjs`: per-conversation tab ownership, upload roots, and download
  path containment/collision handling. It also checks reconnects and dialog ownership.
- `self-preview.mjs`: Harness self-page state, suppression of recursive previews,
  and full-size screenshots after a preview request.

Requirements: Node.js >= 22 and Chrome or Edge installed. Set
`DSH_BROWSER_PATH` when the executable is not in a standard location. The tests
use only loopback HTTP servers and temporary directories; no external network is
needed.

```sh
npm run test:e2e
```

CI runs the same command on Ubuntu with the preinstalled Google Chrome.
