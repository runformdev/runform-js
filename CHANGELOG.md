# Changelog

## 0.1.2

- Add `runform.jobs.list({ limit?, status? })` for `GET /v1/jobs` scoped job listing.

## 0.1.1

- Move `--provenance` flag exclusively to CI Trusted Publishing (`publish.yml`) so local dry-runs work without OIDC provider errors, and verify npm OIDC provenance publishing.

## 0.1.0

Initial public release of `@runform/sdk`:

- Zero-dependency TypeScript/JavaScript client for Node.js 20+, Cloudflare Workers, Vercel Edge, Deno, and Bun.
- Full coverage of Runform REST v1 (`validate`, `jobs`, `uploads`, `usage`, `connections`, `keys`, `webhooks`, `ops`, `recipes`, `health`).
- High-level helpers: `prepDocument()`, `prepMedia()`, `renderPdf()`, `screenshot()`, `inspect()`, and 1-line `uploads.upload()`.
- Standard Web Streams SSE iterator (`jobs.events()`) and automatic sync-or-poll (`jobs.run()`).
- Web Crypto constant-time HMAC-SHA256 webhook verification (`verifyWebhookSignature`, `constructWebhookEvent`).
- Structured `RunformError` diagnostics and safe idempotent retries.
