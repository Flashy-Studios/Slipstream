# Slipstream

Slipstream is a reusable Node.js HTTP(S) proxy engine. It is a library/server component, not a hosted proxy website.

## Status

The repository now includes a first browser runtime and service worker alongside the URL/HTML/JavaScript core and Node HTTP server. This is an initial integration milestone, not proof of universal browser or website compatibility.

## Architecture

Slipstream currently exposes a URL-addressed web-proxy endpoint: the destination URL is encoded in the request path (for example, ` /~https:example.com/ `). The Node.js HTTP server makes the upstream HTTP(S) request and relays the response. HTML and JavaScript may be transformed by the core; other response bodies are streamed through.

WebSocket connections use the same Node.js HTTP server and listening port. The server handles the HTTP `Upgrade: websocket` handshake, opens the upstream connection, relays the 101 response, and pipes bytes in both directions. A separate WebSocket server is not required for this tunnel architecture. WSS uses the HTTPS transport to the upstream.

This is not a conventional host-mapped reverse proxy (where an operator maps an incoming hostname or path prefix to a configured upstream application). The browser integration is intentionally scoped to requests made through the Slipstream origin; unrelated cross-origin browser requests are not automatically intercepted.

## Requirements

- Node.js 18 or newer
- No runtime npm dependencies

## Run the tests

```sh
npm test
```

The test suite runs the core tests, page-runtime and service-worker smoke tests in a mocked browser environment, then runs the local end-to-end suite against mock upstream servers. It does not contact public websites and is not a real-browser compatibility test.

## Run locally

```sh
npm start
```

By default the CLI listens on `127.0.0.1:8080`. Set `PORT` to change the port. CLI mode intentionally refuses non-loopback binds.

### Browser smoke test

1. Start the local server with `npm start`.
2. Open `http://127.0.0.1:8080/~https:example.com/` in a browser that supports service workers.
3. On first visit, Slipstream displays a setup page, registers its service worker, and reloads the proxied URL.

Service workers require a secure context. Browsers treat loopback addresses such as `127.0.0.1` and `localhost` as secure contexts for local development. A non-local deployment must use HTTPS and must enforce authentication with `authorize` or an authenticated gateway.

This is a smoke-test path for an operator-controlled deployment. It is not a method for bypassing network, account, or content access restrictions.

## Server options

```js
const { createProxy } = require('./server');

const server = createProxy({
  allowPrivate: false,
  cacheBytes: 64 * 1024 * 1024,
  maxRewriteBytes: 16 * 1024 * 1024,
  timeout: 30_000,
  maxSockets: 256,
  maxFreeSockets: 32,
  authorize(req) {
    // Verify an application-managed session or credential here.
    return req.headers['x-sl-proxy-key'] === process.env.SLIPSTREAM_TOKEN;
  }
});

server.listen(8080, '127.0.0.1');
```

- `allowPrivate`: allow connections to private and local IP ranges. Keep this disabled unless a tightly controlled test environment requires it.
- `cacheBytes`: memory budget for the rewritten-JavaScript cache.
- `maxRewriteBytes`: maximum JavaScript response size eligible for rewriting.
- `timeout`: upstream socket inactivity timeout in milliseconds.
- `maxSockets` / `maxFreeSockets`: per-protocol keep-alive agent connection limits.
- `authorize`: optional synchronous callback. It must return exactly `true` for an allowed request; exceptions and other return values deny access. It applies to proxy requests and WebSocket upgrades. The `x-sl-proxy-key` header is reserved for proxy authentication and is not sent upstream.

## Deployment security

The proxy can make requests to arbitrary public HTTP(S) destinations. That is a powerful capability and can be abused if exposed as an unauthenticated public endpoint.

**Do not expose this server directly to the public internet without authentication.** Use `authorize` or an authenticated application gateway, enforce per-user quotas and request limits, and monitor outbound traffic. Keep private-address blocking enabled. The standalone CLI binds only to loopback; network deployments should create and configure the server programmatically. Do not use it to evade network, account, or content access controls.

## Browser integration status

- `client.js` provides the virtual Location shim, site-partitioned Web Storage, upstream cookie access, and URL mapping for fetch, XHR, WebSocket, History API, `window.open`, and `sendBeacon`. Relative programmatic URLs resolve against the proxied `document.baseURI`.
- `sw.js` handles same-origin requests within its registration scope, resolves root-relative requests from the controlled page even without a Referer, and stores the simplified cookie jar in IndexedDB.
- `server.js` serves `/sl/core.js` for the service worker to import. The HTML bootstrap registers `/sl/sw.js` at the origin root.
- Browser behavior still needs real-browser testing. In particular, this first version does not transparently intercept unrelated cross-origin requests, does not rewrite every resource-bearing HTML/CSS construct, and does not guarantee compatibility with every website.

## Current limitations

- The JavaScript and CSS rewriters are heuristic, not full parsers. Complex applications may use syntax or resource types that are not handled.
- The proxy uses a shared browser origin for path-addressed upstream sites. Storage and cookies are partitioned, but full browser same-origin isolation, origin checks, `postMessage` semantics, and every cross-origin API are not emulated. Do not use this initial build for sensitive multi-user browsing.
- Worker and service-worker-heavy sites, some module graphs, browser APIs, and authentication flows may require additional compatibility work.
- Cookie behavior is simplified and does not implement the complete browser cookie policy.
- Automated tests run against Node and mocked browser objects. A real-browser compatibility matrix has not been run; the optional WebSocket end-to-end test is skipped when its mock `ws` package is unavailable.
- Performance measurements in the changelog are local microbenchmarks, not apples-to-apples comparisons with other proxy engines.

## Project files

- `core.js` — URL codec, HTML rewriting, JavaScript tokenization/rewriting, cookie and storage helpers.
- `server.js` — Node HTTP server, upstream transport, response handling, compression, cache, and WebSocket tunnel.
- `client.js` — page-side virtual Location, storage partitioning, and History API integration.
- `sw.js` — same-origin service-worker request mapping and cookie persistence.
- `test.js` — core tests.
- `e2e.js` — local end-to-end tests.
- `CHANGELOG.md` — implementation history and known gaps.
