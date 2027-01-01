# Changelog

## 0.1.4

- Keep request timeouts and external `AbortSignal` listeners active through response body reads and SSE streams (`jobs.events()`).
- Reject invalid `toleranceSec` / `nowSec` values (`NaN`, negative, or non-finite) in `verifyWebhookSignature` with `WebhookSignatureError` instead of bypassing replay checks (`0` remains the explicit opt-out).
- Enforce HTTPS for `baseUrl` (allowing plain `http://` only for loopback hosts `localhost`, `127.0.0.1`, `[::1]`) and validate resource IDs before path interpolation.
- Add optional API key TTL (`expires_in_sec`, `expires_at`) and `token_hint` fields to key and usage types.
- Make `build_time` and `go_version` optional on `HealthResponse` to match the public `/healthz` payload.

## 0.1.3

- Automatically compute and sign exact `content_length` on `uploads.upload()`.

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
