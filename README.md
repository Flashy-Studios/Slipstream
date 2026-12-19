# Slipstream

Slipstream is a reusable Node.js HTTP(S) proxy engine. It is a library/server component, not a hosted proxy website.

## Status

The repository currently contains the URL/HTML/JavaScript processing core and the Node HTTP server. The browser runtime and service-worker integration are not implemented. Consequently, this version is **not a complete browser proxy** and should not be described as compatible with all websites.

## Requirements

- Node.js 18 or newer
- No runtime npm dependencies

## Run the tests

```sh
npm test
```

The test suite runs the core tests with Node's internal test oracle enabled, then runs the local end-to-end suite against mock upstream servers. It does not contact public websites and is not a real-browser compatibility test.

## Run locally

```sh
npm start
```

By default the server listens on `127.0.0.1:8080`. Set `PORT` and `HOST` to change the bind address.

## Server options

```js
const { createProxy } = require('./server');

const server = createProxy({
  allowPrivate: false,
  cacheBytes: 64 * 1024 * 1024,
  maxRewriteBytes: 16 * 1024 * 1024,
  timeout: 30_000
});

server.listen(8080, '127.0.0.1');
```

- `allowPrivate`: allow connections to private and local IP ranges. Keep this disabled unless a tightly controlled test environment requires it.
- `cacheBytes`: memory budget for the rewritten-JavaScript cache.
- `maxRewriteBytes`: maximum JavaScript response size eligible for rewriting.
- `timeout`: upstream request timeout in milliseconds.

## Deployment security

The proxy can make requests to arbitrary public HTTP(S) destinations. That is a powerful capability and can be abused if exposed as an unauthenticated public endpoint.

**Do not expose this server directly to the public internet.** Put it behind an authenticated application gateway or reverse proxy, enforce per-user quotas and request limits there, and monitor outbound traffic. Keep private-address blocking enabled. Do not use it to evade network, account, or content access controls.

## Current limitations

- `client.js` and `sw.js` are not present, so browser-side interception and navigation are not implemented.
- The JavaScript rewriter is heuristic and is not a complete JavaScript parser.
- The current tests use mock local upstreams; no browser compatibility matrix exists.
- Performance measurements in the changelog are local microbenchmarks, not apples-to-apples comparisons with other proxy engines.

## Project files

- `core.js` — URL codec, HTML rewriting, JavaScript tokenization/rewriting, cookie and storage helpers.
- `server.js` — Node HTTP server, upstream transport, response handling, compression, cache, and WebSocket tunnel.
- `test.js` — core tests.
- `e2e.js` — local end-to-end tests.
- `CHANGELOG.md` — implementation history and known gaps.
