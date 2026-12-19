# Slipstream Changelog

Project development history and handoff notes. Entries are organized by date, with the newest entry last.
Entry format: what changed, which file, why, and what is still unverified or unfinished.

## Project brief
- Goal: a web proxy (not a website/frontend) that is faster, more efficient and cheaper to run than
  Scramjet (MercuryWorkshop/scramjet) and Ultraviolet (titaniumnetwork-dev/ultraviolet).
- Both references are service-worker based rewriting proxies. Ultraviolet is the older one and is succeeded by Scramjet.
- Design thesis (NOT yet benchmarked, treat as hypotheses until measured):
  1. Rewrite as little as possible: only HTML navigation attributes and `location` references in JS.
     Subresources (img/script/link/css) are mapped by the service worker, never rewritten in the markup.
  2. No AST parse and no WASM: a single-pass tokenizer for JS.
  3. Streaming HTML rewriting on latin1 byte strings, so there is no charset decode/encode pass.
  4. Plain string-splice URL codec: no XOR or base64 per URL.
  5. Shared server-side cache for rewritten JS, so cost drops with repeat traffic.
- Environment notes: Node v22.23.5, acorn 8.16.0 is available through `--expose-internals` and is used as a test oracle.
  No headless browser binary was found. Playwright python package exists but no browsers. Network from the sandbox is disabled.

## 2026-12-19

### Added: `core.js` (first draft, deleted the same session)
- Path-based codec `/~/https://host/path`, a regex-skipping JS rewriter with shadowing heuristics.
- Deleted and replaced, see next entry. Never tested.

### Added: `core.js` (v2, current)
Isomorphic module (service worker, page and Node), no dependencies. Exports:
`P, decode, encode, siteOf, s2b, b2s, htmlRewriter, scanJS, rewriteJS, Jar, fresh, makeStore, makeLocation`.
- URL codec: `/~https:host/path?q` maps to `https://host/path?q`. The site is ONE path segment.
  Why changed from v1: nginx-style slash merging breaks `https://`, and `../` could climb into the prefix.
- `htmlRewriter`: streaming (`write()` / `end()`), rewrites a/area/form/iframe/frame/base/meta-refresh,
  strips SRI, CSP, X-Frame-Options and referrer metas, injects a `head` string after `<meta charset>` or before the first real tag,
  and runs a JS callback over inline `<script>` bodies. Raw-text elements (script/style/textarea/title) are handled.
- `scanJS` / `rewriteJS`: tokenizer, no AST. Two rewrites only:
  `x.location` becomes `x.__sl`, and bare `location.`, `location[`, `location?.` become `__ssW(location)...`.
  Skips strings, comments, regex literals and template literals.
- `Jar`: simplified RFC 6265 cookie jar. NOT implemented: SameSite, public-suffix list.
- `fresh`: cache-policy helper for the server's shared cache of rewritten JS.
- `makeStore`: per-site localStorage/sessionStorage partition, since all proxied sites share one origin.
- `makeLocation`: virtual `location` object driven by an `env` callbacks object.

### Known gaps in `core.js` v2 (as of this entry)
- `__sl` (Object.prototype accessor), `__ssW` and the head-injected client script do not exist yet. They belong in `client.js`.
- No service worker, no server, no WebSocket handling, no `Set-Cookie` plumbing yet.
- The JS tokenizer is heuristic. Division-versus-regex and `{` block-versus-object detection can misfire. Needs the acorn test below.
- Nothing in this project has been run or benchmarked yet.

### Added: memory note
- Recorded in the assistant's memory that the user wants every change logged here. No project files affected.

### Added: `test.js` (run with `node --expose-internals test.js`)
- Covers: URL codec roundtrip, HTML rewriter (expected output, plus chunk-split invariance for every 2-way split and 200 random multi-way splits),
  cookie jar, cache policy, and a JS-rewriter check against an acorn AST oracle on 11 real files (about 21 MB: jQuery, React DOM, Mermaid, ZenUML, Playwright bundles, MkDocs Material).
- Oracle definition: every `MemberExpression` whose non-computed property is `location`, or whose object is the bare identifier `location`.
- Result at this point: 65 passed, 0 failed. Oracle found 207 expected edits, 207 produced, 0 missed, 0 spurious. All rewritten files still parse.
- Measured (single run, this sandbox): `scanJS` about 97 MB/s versus `acorn.parse` about 7 MB/s on the same files.
  This only compares against acorn. It is NOT a comparison with Scramjet or Ultraviolet, whose rewriters were not run. The speed thesis is still unproven.

### Fixed: test mistakes (no change to `core.js`)
- `a.b\n/location.x/g` is division in JS (acorn confirms `BinaryExpression /`), so the rewriter was right and the expectation was wrong. Added a true regex-after-`;` case.
- Cookie tests assumed a cookie set from `/x/y` had path `/`. Per RFC 6265 its default path is `/x`. Domain test cookie now uses `Path=/`.
- A deletion `Set-Cookie` with a different path must not delete the cookie. The old Max-Age test had been passing by accident. Both cases are now tested.
- Removed a meaningless always-passing "sanity" assertion.

### Known limits found by design review (not yet tested or fixed)
- A bare `location` passed around as a value, e.g. `foo(location)`, is not rewritten, so the real Location leaks to that callee. `x.location` and `location.prop` are covered.
- The tokenizer's regex-versus-division and block-versus-object decisions are heuristic. The corpus gave zero errors, but corpus coverage is not proof.

### Added: `server.js` (zero dependencies, Node >= 18; `node server.js [port]`, env `PORT`, `HOST`, `ALLOW_PRIVATE=1`)
Exports `createProxy(opts)`, `isPrivate`, `LRU`. `createProxy` returns an `http.Server` (not listening) with `.slStats`, `.slCache`, `.slBundleName`.
Options: `allowPrivate=false`, `cacheBytes=64MB`, `maxRewriteBytes=16MB`, `timeout=30000`, `dir`, `blockedPorts=[25,465,587]`.
- **Stateless by design.** No sessions. The client's cookie jar sends `x-sl-cookie` (becomes upstream `Cookie`); upstream `Set-Cookie` is removed and returned as `x-sl-sc` (JSON array of raw strings).
  WebSocket cookies cannot use headers, so the client passes `?__slc=<cookie>`, which the server strips before connecting upstream.
- **Routes:** `/~<proto>:<host>/...` proxy (the real URL is decoded from the path); `/sl/c.<hash>.js` the client bundle (core.js + client.js if present),
  precompressed once at startup (br 11, gzip 9), immutable; `/sl/sw.js` (404 until sw.js is written); everything else 404 "slipstream". There is no website or UI.
- **Bootstrap:** a GET navigation to a proxied URL without the `x-sl` header (sent only by our service worker) returns a tiny page that registers `/sl/sw.js` and reloads. It has a 3-try guard.
- **Only HTML and JS are transformed.** All other types are raw byte pipes (no decompress, validators, `Range`, 206, 304, 204 and content-length preserved).
  - HTML: decompress, latin1 byte-string `htmlRewriter`, recompress. Streaming with per-chunk sync flush, so first bytes reach the client before upstream finishes. UTF-16 is passed through untouched.
  - JS: buffered (the tokenizer needs the whole file), `rewriteJS`, weak ETag = sha1(rewritten body) + `-r1` (`REWRITER` constant; bump it when rewriter output changes).
    Over `maxRewriteBytes`: relayed unmodified with `x-sl-warn: js-not-rewritten`.
- **Shared JS cache** (byte-budget LRU, rewritten body stored once, br/gzip variants compressed lazily once at level 6 and reused). Stored only if `fresh()` allows it, no `Set-Cookie`, GET, no Range, no Authorization,
  and either no cookie was sent or `Cache-Control` has `public`, `immutable` or `s-maxage`. Stale entries are revalidated upstream with the original validators. A browser reload (`max-age=0`/`no-cache`) forces revalidation. Client `If-None-Match` is answered 304 locally.
- **Request headers:** denylist (hop-by-hop, `cookie`, `accept-encoding`, `sec-fetch-*`, `x-sl*`, `x-forwarded-*`, `cf-*`, `via`, `forwarded`, `x-real-ip`). `referer` and `origin` are decoded to the real site. `accept-encoding` is reduced to gzip/br/deflate.
- **Response headers dropped:** `set-cookie`, CSP (+report-only, legacy forms), `x-frame-options`, HSTS, key pinning, COOP/COEP/CORP, `report-to`, `reporting-endpoints`, `nel`, `alt-svc`, `link` (costs preload hints), `permissions-policy`, `origin-agent-cluster`, `clear-site-data`.
  `Location` and `Refresh` are re-encoded. Redirects are never followed server-side, so the client re-enters the proxy and cookie handling per hop.
- **SSRF guard:** literal IPs are checked up front, and hostnames are checked at connect time through a custom `lookup`, which defeats DNS rebinding. Blocks loopback, RFC1918, CGNAT, link-local, multicast, reserved, IPv6 ULA/link-local,
  IPv4-mapped, NAT64 and 6to4. Ports 25/465/587 blocked by default.
- **WebSocket:** raw socket tunnel (no frame parsing, so permessage-deflate passes through untouched). `Origin` is set to the real origin, and 101 headers are relayed.
- Upstream keep-alive agents (256 sockets). Errors map to 403 (blocked), 502 (upstream error), 504 (timeout). The upstream request is destroyed when the client disconnects.

### Fixed: `LRU.grow` in `server.js` (before its first run)
- The first draft contained a nonsensical size-accounting expression. Replaced with: entries remember their key, `grow()` only counts entries still cached, then evicts to budget.

### Added: `e2e.js` (run with `node e2e.js`; mock upstream and proxy on localhost; no network needed)
118 assertions covering: bootstrap page, bundle serving, HTML rewrite and header stripping, cookie transport through `x-sl-sc` (including `Expires` with a comma), UTF-8 byte preservation, HEAD, streaming (first byte arrives
before upstream finishes), request-header hygiene (nothing proxy-specific leaks upstream), JS cache (hit, 304, revalidation, cookie/public/private rules), passthrough (binary identity, Range, 304, 204),
redirects, over-cap JS, upstream timeout and refusal, SSRF blocks (10 address forms plus a DNS name), `isPrivate` table, LRU accounting, and WebSocket cookie/origin/relay.
The WebSocket test uses the `ws` package from `/opt/npm-tools` only as the mock upstream and is skipped if absent.

### Measured (this sandbox, loopback, single process; mock upstream + proxy + test client share one core)
- Rewriter alone, 5.5 MB HTML with inline scripts: 48 MB/s with 150-byte chunks, 55 to 70 MB/s with 4 to 64 KB chunks, 32 MB/s as one single write.
- Through the whole proxy with ~64 KB upstream chunks: 27 to 28 MB/s (three runs). An earlier 10 to 12 MB/s reading came from the mock emitting 40,000 tiny writes, so it was a test artifact.
- No number here is a comparison with Scramjet or Ultraviolet. Neither was run (sandbox has no network and no browser).

### Fixed: test mistakes (no change to server behavior)
- The first LRU test used 300-byte entries, but entries over a quarter of the budget are intentionally never cached. Rewritten with 200-byte entries plus an explicit case for the quarter rule.
- The throughput route is now realistic (64 KB writes).

### Current state and what is NOT done
- Present and tested in Node: `core.js`, `server.js`, `test.js` (65 assertions), `e2e.js` (118 assertions).
- **Missing, so nothing works in a browser yet:**
  - `client.js` (page runtime): must define `Object.prototype.__sl` (accessor returning the real value, or the virtual Location for `window`/`document`), a global `__ssW(v)` that returns the virtual Location when `v` is the real Location,
    `makeLocation`/`makeStore` wiring, hooks for `fetch`, XHR, `WebSocket`, `history.pushState/replaceState`, `window.open`, `postMessage` origin checks, `document.cookie`, `navigator.sendBeacon`, `Worker`/`SharedWorker` URLs, form submit, `new URL(location)` defaults,
    and blocking `navigator.serviceWorker.register` from proxied sites.
  - `sw.js` (service worker): intercept every fetch in scope; add `x-sl: 1` and `x-sl-cookie` from the jar; map root-relative requests (using `request.referrer` to find the site) and escaped cross-origin absolute URLs to `/~proto:host/...`;
    read `x-sl-sc` into the jar (persist in IndexedDB); fix `../` that climbs out of a site prefix.
  - No browser exists in this sandbox, so those two files can only be written, not run, here. Treat them as unverified until tested in a real browser.
- No access control: a public deployment is an open proxy. Add auth or rate limiting before exposing it (not built).
- JS rewriting blocks the event loop (about 10 ms per MB at the measured speed); a `worker_threads` pool is the obvious fix for very large scripts.
- `deflate` is assumed zlib-wrapped. Scripts served with a non-JS content type are not rewritten. No HTTP/2 or HTTP/3 upstream.
- Open question to settle by measurement: whether the shared JS cache and server-side rewriting beat a pure client-side-rewrite design on total cost. The thesis is plausible but unproven.

### Decision: project name is "Slipstream" (chosen by the user; no renames needed)
- Alternatives offered and not chosen: Photon, Infrared, Glidepath, Skimmer.
- Name is already baked in as: the `Slip` global in `core.js`, `/sl/` routes, `x-sl-*` headers, and `__sl` / `__ssW` / `__ssL` helper names. Keep these as they are.
- Name-collision check (one web search, no direct npm registry lookup): no web proxy called Slipstream was found, but the name is in use nearby.
  Most relevant: "Slipstream" is a QUIC-based DNS tunnel transport used by censorship-circumvention tools (slipgate, SlipNet, slipstream-rust-deploy).
  Others: a deprecated cloud-management product "SlipStream", Brandwatch's `slipstream-actions`, a `Slipstream-Remote` project, and a VS Code extension named Slipstream.
- Recommendation recorded: keep "Slipstream" as the project name, but use a distinguishing repo/package name (for example `slipstream-web-proxy`) and check npm availability before publishing.


### Repository cleanup: filename normalization
- Renamed `Core.js` to `core.js`, `Server.js` to `server.js`, and `Test.js` to `test.js`.
- Renamed `Changelog.md` to `CHANGELOG.md` to use the conventional all-caps changelog filename.
- Kept `e2e.js` and `README.md` unchanged.
- The lowercase JavaScript filenames now match the existing `require('./core.js')` and `require('./server.js')` references, avoiding case-sensitive path failures on Linux.
- File contents were preserved during the renames. Runtime tests have not been rerun as part of this repository cleanup.


### Improved: cache isolation, conditional requests, and deployment controls
- Updated the shared JavaScript cache policy: only `Vary: Accept-Encoding` is supported. `Vary: Origin` and every other request-header variation are now excluded from shared caching to prevent cross-origin representation reuse.
- Added standards-aware `If-None-Match` matching for weak entity tags, comma-separated validator lists, and the wildcard `*`.
- Added an optional synchronous `authorize(req)` callback to `createProxy()`. It protects both ordinary proxy requests and WebSocket upgrades, fails closed when it throws or returns anything other than `true`, and increments `slStats.denied`.
- Added configurable upstream agent pool sizes and HTTP server keep-alive/header/request timeout settings.
- Restricted direct CLI mode to loopback addresses. Network deployments should embed `createProxy()` and provide an authorization callback before exposing the listener.
- Added unit and mock-upstream integration tests for cache variation, ETag lists/wildcards, and authorization on both HTTP and WebSocket requests.
- Validation status: CI is configured to run `npm test` on Node 18, 20, and 22. Browser compatibility remains unverified; `client.js` and `sw.js` are still absent.


### Added: project metadata, usage guide, and CI baseline
- Added `package.json` with CommonJS package metadata, the Node.js 18+ engine requirement, and `start` / `test` scripts.
- Added a GitHub Actions matrix to run the existing unit and local mock-upstream end-to-end suites on Node.js 18, 20, and 22.
- Replaced the placeholder README with setup instructions, the current architecture and known limitations, and deployment security guidance.
- Validation: the initial CI runs for the package scripts, README, and workflow completed successfully.

### Hardened: WebSocket upgrade validation and architecture documentation
- `server.js`: validate the HTTP GET/WebSocket Upgrade handshake before opening an upstream connection.
- `server.js`: apply the configured blocked-port policy to WebSocket destinations as well as ordinary HTTP(S) requests.
- `e2e.js`: add a regression test proving a blocked destination port is rejected on a WebSocket upgrade.
- `README.md`: document the request flow, clarify that HTTP and WebSocket traffic share one Node.js listener, and distinguish the current URL-addressed web-proxy design from a conventional host-mapped reverse proxy.
- Validation: changes are committed to `main`; GitHub Actions must execute the updated regression suite before this patch can be called tested. No real-browser compatibility claim is made.


### Added: initial browser runtime and service worker integration
- Added `client.js`: creates the virtual Location shim used by the existing JavaScript rewriter, partitions local/session storage by proxied site origin, and maps History API URLs back into the Slipstream URL format.
- Added `sw.js`: registers request handling for the Slipstream origin, maps root-relative requests against the current proxied page, attaches the proxy marker and site cookie jar, and persists the simplified jar in IndexedDB.
- `server.js`: serves the shared `core.js` module at `/sl/core.js` so the service worker can import the same URL codec and cookie implementation.
- `e2e.js`: verifies the service-worker script, shared core endpoint, and page runtime bundle are served.
- `README.md`: documents the new browser integration and its boundaries.
- Validation: repository-level browser behavior remains unverified because the current test suite has no real browser. This milestone does not claim universal website compatibility; unrelated cross-origin requests and several browser APIs/resource types remain unsupported.


### Follow-up fixes: browser request construction and storage installation
- `client.js`: install site-partitioned Storage views with configurable Window properties instead of assigning to browser-defined read-only accessors.
- `sw.js`: construct fetches explicitly with a same-origin mode so navigation requests can be forwarded, and buffer non-GET/HEAD request bodies before forwarding.
- `server.js`: precompress the shared core asset once at startup instead of recompressing it on each request.
- Validation: changes are committed; a real-browser test is still required. No browser compatibility or universal-site support is claimed.


### Browser integration hardening: resource routing, cookies, redirects, and validation
- `core.js`: URL-encode common resource-bearing HTML attributes (including image, media, script, stylesheet, form, SVG, and object references), resolve relative URLs against the active document base, rewrite `srcset`, inline styles, style blocks, CSS `url()`, and CSS `@import`; honor the first valid `base href`. Secure-cookie handling now treats WSS as a secure transport.
- `server.js`: rewrite `text/css` responses under the existing rewrite-size limit, update CSS rewrite statistics/ETags, precompress the shared core asset once at startup, make the first-run bootstrap resilient when storage/document body access is restricted, and derive WebSocket Origin from the originating proxied page when available.
- `client.js`: provide a virtual location, per-upstream-origin Web Storage and page-cookie view, and URL mapping for `fetch`, XHR, WebSocket, History API, `window.open`, `sendBeacon`, and Worker URL construction. Proxied pages cannot replace the Slipstream service-worker registration.
- `sw.js`: resolve same-origin root-relative requests with the controlled client's URL when Referer is absent; persist the cookie jar in IndexedDB; synchronize only matching page cookies; validate page-origin cookie writes; manually process redirects so each hop recalculates the applicable cookie header; remove internal `x-sl-sc` metadata before returning responses to page scripts.
- Tests: expanded `test.js` and `e2e.js` for resource attributes, `srcset`, CSS, and base URLs; added `client.test.js` and `sw.test.js` mock-browser regression suites; added both to `npm test`.
- Documentation: added the local browser smoke-test URL and described the remaining compatibility and origin-isolation limitations.
- Validation: GitHub Actions passed on Node.js 18, 20, and 22. The run reported 71 core assertions, 19 page-runtime assertions, 11 service-worker assertions, and 135 end-to-end assertions, all passing. The optional WebSocket end-to-end test was skipped because the `ws` mock dependency was not available in the runner. No real-browser compatibility claim is made.


### Follow-up: programmatic URL resolution
- `client.js`: resolve relative programmatic request URLs against the decoded upstream `document.baseURI`, and distinguish explicit `/~` proxy URLs from relative path names that happen to resolve under the proxy URL path.
- `client.test.js`: add a regression test for `fetch('relative.json')` on a page with an upstream `<base href>`.
- Validation: latest GitHub Actions run passed all three Node.js matrix versions (18, 20, 22): 71 core, 19 client runtime, 11 service worker, and 135 end-to-end assertions; 0 failures. The optional WebSocket integration test remains skipped in CI because its mock `ws` dependency is unavailable.


### Added: Slipstream-branded Chromium-inspired browser interface
- `browser.html`: added a New Tab entry page served at `/`, `/browser`, and the service-worker-safe internal route `/sl/browser`.
- `browser-ui.js`: added the Slipstream-branded browser shell, tab strip, address/search bar, navigation controls, New Tab shortcuts, bookmarks, site-scoped history, theme/search settings, keyboard shortcuts, and a custom right-click menu.
- Developer features: added a page-source panel backed by the server's `x-sl-view-source` raw-response path, plus a lightweight DOM/CSS inspector with element picking, DOM outline, attributes, and selected computed styles.
- Extensions: added a local app-extension manager for user-authored CSS/JavaScript snippets scoped to matching hostnames. These are Slipstream page snippets, not Chrome Web Store extensions.
- `server.js`: serve the browser page and UI assets, inject the Slipstream toolbar into proxied HTML, bypass response rewriting and rewritten-asset caching for source-view requests.
- JavaScript/WebAssembly: added a UI capability panel that reports what the host browser supports; kept JavaScript processing within the existing rewrite pipeline and added an end-to-end test proving `application/wasm` module bytes and MIME type pass through unchanged.
- Tests: added root/new-tab/browser-ui route checks, toolbar-injection and raw-source checks, WebAssembly pass-through coverage, and `node --check browser-ui.js` to `npm test`.
- Documentation: documented the browser-style interface and clearly stated limitations around native Chrome tabs, Chrome extensions, DevTools, profile storage isolation, and browser-controlled WebAssembly proposals.
- Validation: GitHub Actions passed on Node.js 18, 20, and 22: 71 core, 19 page-runtime, 11 service-worker, and 145 end-to-end assertions (246 total), 0 failures. The optional WebSocket end-to-end test was skipped because the mock `ws` package was unavailable.

### Fixed: browser tab creation, switching, and shared profile state
- `client.js`: capture the proxy origin's native profile storage before installing per-site Web Storage views, then expose a narrow `sl:browser:`-key-only bridge for the Slipstream UI.
- `browser-ui.js`: use the shared browser profile store and unpartitioned per-window tab ID; make New Tab create a distinct tab record, tab selection update the active ID before navigation, and closing the active tab select a neighbor or create a replacement.
- Regression coverage: `client.test.js` verifies browser profile data and the active tab ID survive site partition changes while ordinary site keys remain blocked from the bridge; `e2e.js` checks the shared-storage and tab lifecycle hooks are served.
- Chromium reference reviewed: `TabStripModel` separates adding tab contents from changing the active selection. Slipstream applies that state separation without copying Chromium source.
- `browser-ui.js`: activating the already-active tab is a no-op, and the current upstream URL retains its fragment when tab records are updated.
- Follow-up review correction: the fallback URL-matching regular expression uses the correct single escaped slash; `node --check browser-ui.js` passed in CI.
- Validation: GitHub Actions run [#50549005328](https://github.com/Flashy-Studios/Slipstream/actions/runs/50549005328) passed on Node.js 18, 20, and 22: 71 core, 27 client, 11 service-worker, and 147 end-to-end assertions (256 total), 0 failures. The suite does not automate real-browser clicks, so visual/native interaction still needs a manual browser smoke test.

### Added: standalone Slipstream settings center
- Added `settings.html`, `settings.css`, and `settings.js`: a responsive settings page reached from the three-dot menu, organized into Proxy, Search engine, Appearance, Privacy and data, and About Slipstream sections. The layout follows the Chrome Settings reference structure supplied for this task, without copying Chromium's internal WebUI assets or implementation.
- Proxy preferences include Slipstream, Scramjet, Ultraviolet, and Auto. This build currently has only the Slipstream adapter; the UI clearly reports that the other choices are preferences only until their adapters exist. Auto currently resolves to the only connected engine rather than claiming to benchmark unavailable engines.
- Search defaults to DuckDuckGo and includes Google, Bing, Yahoo, Brave Search, Ecosia, Startpage, and user-added HTTPS search URL templates using `{searchTerms}`.
- `browser-ui.js`: the three-dot menu and home shortcut now open the standalone settings route; search inputs use the selected built-in or custom provider.
- `server.js`: serves the settings page and its JavaScript/CSS assets at service-worker-safe `/sl/settings*` routes, with `/settings` as a direct page alias.
- `e2e.js`: added route and content checks for the settings page, script, stylesheet, custom provider controls, and menu integration. `package.json`: adds a syntax check for `settings.js`.
- Validation: GitHub Actions run [#50549955318](https://github.com/Flashy-Studios/Slipstream/actions/runs/50549955318) passed on Node.js 18, 20, and 22: 71 core, 27 client, 11 service-worker, and 155 end-to-end assertions (264 total), 0 failures. The suite validates route delivery and settings wiring; visual browser interactions still need a manual smoke test.

### Documentation follow-up: search workspace and profile storage
- `README.md`: describe Slipstream as a self-hosted search-and-proxy interface and correct the profile-storage note: Slipstream settings/tab metadata are shared within the browser profile namespace, while upstream sites' own Web Storage remains site-partitioned.
- `browser.html`: set the homepage title to `Slipstream Search`.
- `e2e.js`: also verify the direct `/settings` alias.
- Validation: GitHub Actions run [#50550052598](https://github.com/Flashy-Studios/Slipstream/actions/runs/50550052598) passed on Node.js 18, 20, and 22: 71 core, 27 client, 11 service-worker, and 156 end-to-end assertions (265 total), 0 failures. This run includes the direct `/settings` alias check.

### Fixed: keep navigation inside Slipstream and reduce repeat overhead
- `browser-ui.js`: search/address submissions, tabs, Settings, back/forward/reload, history, and bookmarks now use a persistent in-page viewer. The top-level Slipstream homepage URL stays fixed for these actions.
- `settings.js` / `settings.css`: embedded Settings returns to the previous view through a same-origin message.
- `core.js`: force link, area, form, and form-control targets to `_self`, keeping standard `_blank`, `_parent`, and `_top` targets in the active viewer.
- `client.js`: route `window.open()` into the active viewer and notify the shell when proxied pages use History API navigation.
- `server.js`: stop reinjecting the full browser UI into every proxied HTML response; only the page runtime is injected. Extend freshness-aware transformed-asset caching to CSS as well as JavaScript, keeping existing privacy, cookie, authorization, and range safeguards.
- Regression coverage: `test.js` checks navigation targets; `client.test.js` checks SPA history notifications and popup routing; `e2e.js` checks the in-page shell, embedded Settings, and no duplicate UI injection.
- Validation: the first GitHub Actions run caught an inaccurate fake-History test fixture; the fixture correction is included in the follow-up commit. No like-for-like Scramjet benchmark has been run, so no speedup ratio is claimed.

### Test fixture correction: SPA History API notifications
- `client.test.js`: fake `pushState` / `replaceState` now update the mock Location like a browser, so the parent-frame URL notification assertion checks the transitioned URL.
- Validation: GitHub Actions run [#50552643358](https://github.com/Flashy-Studios/Slipstream/actions/runs/50552643358) passed on Node.js 18, 20, and 22: 72 core, 31 client, 11 service-worker, and 159 end-to-end assertions (273 total), 0 failures.
