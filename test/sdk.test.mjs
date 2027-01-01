import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";

import {
  Runform,
  RunformError,
  WebhookSignatureError,
  isRunformError,
  parseWebhookSignatureHeader,
  signWebhookPayload,
  verifyWebhookSignature,
  constructWebhookEvent,
} from "../dist/index.js";

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) {
        chunks.push(chunk);
      }
      const rawBody = Buffer.concat(chunks);
      await handler(req, res, rawBody);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test("public discovery endpoints require no apiKey and auth endpoints fail fast", async () => {
  const mock = await startMockServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ service: "runform-api", status: "ok", version: "2026.1230.14", commit: "abc", build_time: "2026-12-30T00:00:00Z", go_version: "go1.27.5" }));
      return;
    }
    if (req.url === "/v1/ops") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ops: [{ name: "browser.render_pdf", category: "browser" }] }));
      return;
    }
    if (req.url === "/v1/recipes") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ recipes: [{ name: "doc.prep", default_tier: "standard" }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const client = new Runform({ baseUrl: mock.baseUrl });
    const health = await client.health();
    assert.equal(health.version, "2026.1230.14");

    const ops = await client.ops();
    assert.equal(ops[0].name, "browser.render_pdf");

    const recipes = await client.recipes();
    assert.equal(recipes[0].name, "doc.prep");

    await assert.rejects(
      () => client.usage(),
      (err) => isRunformError(err) && err.status === 401 && err.code === "INVALID_API_KEY",
    );
  } finally {
    await mock.close();
  }
});

test("jobs.submit retries 503 only with Idempotency-Key and surfaces structured RunformError", async () => {
  let idempHits = 0;
  let nonIdempHits = 0;

  const mock = await startMockServer((req, res, rawBody) => {
    assert.equal(req.headers.authorization, "Bearer runform_live_test");
    const parsed = rawBody.length ? JSON.parse(rawBody.toString("utf8")) : {};

    if (req.url === "/v1/jobs" && req.headers["idempotency-key"] === "retry-me") {
      idempHits++;
      if (idempHits === 1) {
        res.writeHead(503, { "Content-Type": "application/json", "Retry-After": "0" });
        res.end(JSON.stringify({ error: { code: "INFRA_DB_UNAVAILABLE", message: "transient", retryable: true } }));
        return;
      }
      assert.equal(parsed.region, "us-east");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "job_retried", status: "succeeded", region: "us-east", lane: "priority", tier: "standard", tier_vcpus: 2, timeout_sec: 60, created_at: "2026-12-30T00:00:00Z", billing: { reserved_vcpu_sec: 120, billed_vcpu_sec: 2.0 } }));
      return;
    }

    if (req.url === "/v1/jobs") {
      nonIdempHits++;
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        error: {
          code: "KEY_DAILY_CAP_EXCEEDED",
          message: "Daily cap exceeded",
          retryable: true,
          field: "timeout_sec",
          constraints: { remaining_vcpu_sec: 40, max_affordable_timeout_sec: 20 },
          remediation: "Set timeout_sec <= 20.",
        },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const client = new Runform({
      apiKey: "runform_live_test",
      baseUrl: mock.baseUrl,
      region: "us-east",
      maxRetries: 2,
    });

    const job = await client.jobs.submit(
      { inputs: { a: { inline_text: "hi" } }, steps: [{ id: "p", op: "file.inspect", input: "$inputs.a" }] },
      { idempotencyKey: "retry-me" },
    );
    assert.equal(job.id, "job_retried");
    assert.equal(idempHits, 2);

    await assert.rejects(
      () => client.jobs.submit({ inputs: { a: { inline_text: "hi" } }, steps: [{ id: "p", op: "file.inspect", input: "$inputs.a" }] }),
      (err) => {
        assert.ok(err instanceof RunformError);
        assert.equal(err.status, 429);
        assert.equal(err.code, "KEY_DAILY_CAP_EXCEEDED");
        assert.equal(err.field, "timeout_sec");
        assert.equal(err.constraints?.max_affordable_timeout_sec, 20);
        assert.equal(err.remediation, "Set timeout_sec <= 20.");
        return true;
      },
    );
    assert.equal(nonIdempHits, 1, "non-idempotent POST must never auto-retry");
  } finally {
    await mock.close();
  }
});

test("jobs.run polls 202 until terminal and jobs.events streams SSE", async () => {
  let polls = 0;

  const mock = await startMockServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/jobs") {
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "job_poll_1", status: "running", region: "us-east", lane: "standard", tier: "standard", tier_vcpus: 2, timeout_sec: 60, created_at: "2026-12-30T00:00:00Z", billing: { reserved_vcpu_sec: 120 } }));
      return;
    }
    if (req.method === "GET" && req.url === "/v1/jobs/job_poll_1") {
      polls++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: "job_poll_1",
        status: polls >= 2 ? "succeeded" : "running",
        region: "us-east",
        lane: "standard",
        tier: "standard",
        tier_vcpus: 2,
        timeout_sec: 60,
        created_at: "2026-12-30T00:00:00Z",
        billing: { reserved_vcpu_sec: 120, billed_vcpu_sec: polls >= 2 ? 4.2 : undefined },
      }));
      return;
    }
    if (req.method === "GET" && req.url === "/v1/jobs/job_poll_1/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write(": ping\n\n");
      res.write('event: step.started\ndata: {"step_id":"pdf","op":"browser.render_pdf"}\n\n');
      res.write('event: job.completed\ndata: {"id":"job_poll_1","status":"succeeded","billing":{"reserved_vcpu_sec":120,"billed_vcpu_sec":4.2}}\n\n');
      res.end();
      return;
    }
    if (req.method === "GET" && req.url === "/v1/jobs?idempotency_key=ik-42") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "job_poll_1", status: "succeeded", billing: { reserved_vcpu_sec: 120 } }));
      return;
    }
    if (req.method === "GET" && req.url === "/v1/jobs?limit=5&status=succeeded") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jobs: [{ id: "job_poll_1", status: "succeeded", billing: { reserved_vcpu_sec: 120 } }] }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/jobs/job_poll_1/cancel") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "job_poll_1", status: "cancelled", billing: { reserved_vcpu_sec: 120, billed_vcpu_sec: 0 } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const client = new Runform({ apiKey: "runform_live_test", baseUrl: mock.baseUrl });
    const done = await client.jobs.run(
      { inputs: { a: { inline_text: "hello" } }, steps: [{ id: "p", op: "file.inspect", input: "$inputs.a" }] },
      { pollIntervalMs: 15, maxWaitMs: 5_000 },
    );
    assert.equal(done.status, "succeeded");
    assert.equal(polls, 2);

    const byKey = await client.jobs.getByIdempotencyKey("ik-42");
    assert.equal(byKey.id, "job_poll_1");

    const listed = await client.jobs.list({ limit: 5, status: "succeeded" });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, "job_poll_1");

    const cancelled = await client.jobs.cancel("job_poll_1");
    assert.equal(cancelled.status, "cancelled");

    const events = [];
    for await (const ev of client.jobs.events("job_poll_1")) {
      events.push(ev);
    }
    assert.equal(events.length, 2);
    assert.equal(events[0].event, "step.started");
    assert.equal(events[0].data.step_id, "pdf");
    assert.equal(events[1].event, "job.completed");
    assert.equal(events[1].data.status, "succeeded");
  } finally {
    await mock.close();
  }
});

test("uploads.upload presigns with exact content_length and PUTs raw bytes cleanly", async () => {
  const presignBodies = [];
  const putReceipts = [];

  const mock = await startMockServer((req, res, rawBody) => {
    if (req.method === "POST" && req.url === "/v1/uploads/presign") {
      const body = JSON.parse(rawBody.toString("utf8"));
      presignBodies.push(body);
      const id = `upl_${presignBodies.length}`;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        upload_id: id,
        put_url: `${mock.baseUrl}/r2-put/${id}`,
        expires_at: "2026-12-30T01:00:00Z",
        max_bytes: body.max_bytes ?? 1024,
      }));
      return;
    }
    if (req.method === "PUT" && req.url?.startsWith("/r2-put/")) {
      putReceipts.push({
        url: req.url,
        bytes: rawBody,
        contentType: req.headers["content-type"],
        contentLength: req.headers["content-length"],
      });
      res.writeHead(200);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const client = new Runform({ apiKey: "runform_agent_test", baseUrl: mock.baseUrl });

    // 1. Uint8Array payload signs exact content_length=5 and sends matching Content-Length header.
    const payload = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);
    const uploaded = await client.uploads.upload(payload, {
      filename: "report.pdf",
      contentType: "application/pdf",
    });
    assert.equal(uploaded.uploadId, "upl_1");
    assert.equal(uploaded.sizeBytes, 5);
    assert.equal(presignBodies[0].filename, "report.pdf");
    assert.equal(presignBodies[0].content_type, "application/pdf");
    assert.equal(presignBodies[0].content_length, 5);
    assert.equal(presignBodies[0].max_bytes, 5);
    assert.equal(putReceipts[0].contentType, "application/pdf");
    assert.equal(putReceipts[0].contentLength, "5");
    assert.deepEqual(Array.from(putReceipts[0].bytes), [0x25, 0x50, 0x44, 0x46, 0x2d]);

    // 2. Multi-byte UTF-8 string uses exact UTF-8 byte length (not JS string .length).
    const utf8Text = "café 🚀";
    const expectedUtf8Bytes = new TextEncoder().encode(utf8Text).byteLength;
    assert.notEqual(expectedUtf8Bytes, utf8Text.length);
    const uploadedText = await client.uploads.upload(utf8Text, {
      filename: "note.txt",
      contentType: "text/plain; charset=utf-8",
    });
    assert.equal(uploadedText.sizeBytes, expectedUtf8Bytes);
    assert.equal(presignBodies[1].content_length, expectedUtf8Bytes);
    assert.equal(putReceipts[1].contentLength, String(expectedUtf8Bytes));
    assert.equal(putReceipts[1].bytes.toString("utf8"), utf8Text);

    // 3. Empty 0-byte upload omits content_length (API requires content_length >= 1 when set).
    const uploadedEmpty = await client.uploads.upload(new Uint8Array(0), {
      filename: "empty.bin",
    });
    assert.equal(uploadedEmpty.sizeBytes, 0);
    assert.equal(presignBodies[2].content_length, undefined);
    assert.equal(presignBodies[2].max_bytes, 1);
  } finally {
    await mock.close();
  }
});

test("ergonomic helpers and management endpoints send expected payloads", async () => {
  const captured = [];

  const mock = await startMockServer((req, res, rawBody) => {
    const body = rawBody.length ? JSON.parse(rawBody.toString("utf8")) : undefined;
    captured.push({ method: req.method, url: req.url, body });

    if (req.method === "POST" && req.url === "/v1/jobs") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "job_ok", status: "succeeded", billing: { reserved_vcpu_sec: 120, billed_vcpu_sec: 1.0 } }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/validate") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ valid: true, resolved_region: "us-east", resolved_tier: "standard", tier_vcpus: 2, resolved_timeout_sec: 60, max_hold_vcpu_sec: 120, estimated_vcpu_sec_range: [2, 10] }));
      return;
    }
    if (req.method === "GET" && req.url === "/v1/connections") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ connections: [{ id: "conn_1", name: "r2", provider: "r2", bucket: "b", allowed_prefix: "out/", created_at: "2026-12-30T00:00:00Z" }] }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/connections") {
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "conn_1", name: "r2", provider: "r2", bucket: "b", allowed_prefix: "out/", created_at: "2026-12-30T00:00:00Z" }));
      return;
    }
    if (req.method === "DELETE" && req.url === "/v1/connections/conn_1") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "POST" && req.url === "/v1/keys") {
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ key: { id: "key_1", name: "agent", key_prefix: "runform_agent_", allowed_storage_prefixes: [], allow_external_egress: false, max_job_timeout_sec: 300, created_at: "2026-12-30T00:00:00Z" }, token: "runform_agent_secret" }));
      return;
    }
    if (req.method === "GET" && req.url === "/v1/keys") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ keys: [] }));
      return;
    }
    if (req.method === "DELETE" && req.url === "/v1/keys/key_1") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "POST" && req.url === "/v1/webhooks/secret/rotate") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ webhook_secret: "whsec_new", rotated_at: "2026-12-30T00:00:00Z" }));
      return;
    }
    if (req.method === "GET" && req.url === "/v1/webhooks/deliveries?limit=10") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ deliveries: [{ id: "dlv_1", job_id: "job_ok", event_type: "job.succeeded", target_url: "https://example.com/hook", status: "delivered", attempt_count: 1, created_at: "2026-12-30T00:00:00Z" }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const client = new Runform({ apiKey: "runform_live_test", baseUrl: mock.baseUrl });

    await client.prepDocument({ uploadId: "upl_doc" }, { max_pages: 10, image_format: "webp" });
    await client.prepMedia({ url: "https://example.com/pod.mp3" }, { mode: "audio", format: "opus" });
    await client.renderPdf("<h1>Hello</h1>", { paper_format: "A4" });
    await client.screenshot("https://example.com/", { format: "webp", full_page: true });
    await client.inspect({ uploadId: "upl_vid" });

    const val = await client.validate({ steps: [{ id: "s", op: "browser.screenshot", params: { url: "https://example.com/" } }] });
    assert.equal(val.valid, true);

    const conn = await client.connections.create({ name: "r2", provider: "r2", bucket: "b", access_key_id: "ak", secret_access_key: "sk" });
    assert.equal(conn.id, "conn_1");
    assert.equal((await client.connections.list()).length, 1);
    await client.connections.delete("conn_1");

    const createdKey = await client.keys.create({ name: "agent", allowed_ops: ["doc.prep"] });
    assert.equal(createdKey.token, "runform_agent_secret");
    assert.deepEqual(await client.keys.list(), []);
    await client.keys.delete("key_1");

    const rotated = await client.webhooks.rotateSecret();
    assert.equal(rotated.webhook_secret, "whsec_new");
    const deliveries = await client.webhooks.listDeliveries({ limit: 10 });
    assert.equal(deliveries[0].status, "delivered");

    // Verify helper payloads
    assert.equal(captured[0].body.recipe.name, "doc.prep");
    assert.equal(captured[0].body.inputs.doc.upload_id, "upl_doc");
    assert.equal(captured[1].body.recipe.name, "audio.prep");
    assert.equal(captured[2].body.steps[0].op, "browser.render_pdf");
    assert.equal(captured[2].body.inputs.page.inline_text, "<h1>Hello</h1>");
    assert.equal(captured[3].body.steps[0].op, "browser.screenshot");
    assert.equal(captured[3].body.steps[0].params.url, "https://example.com/");
    assert.equal(captured[3].body.inputs, undefined);
    assert.equal(captured[4].body.steps[0].op, "file.inspect");
  } finally {
    await mock.close();
  }
});

test("Web Crypto webhook signature verification matches Go HMAC-SHA256 contract exactly", async () => {
  const secret = "whsec_live_test_secret_123";
  const ts = 1700000000;
  const rawBody = JSON.stringify({
    id: "dlv_01TEST",
    event: "job.succeeded",
    created_at: "2026-12-30T00:00:00Z",
    job: { id: "job_01TEST", status: "succeeded", billing: { reserved_vcpu_sec: 120, billed_vcpu_sec: 2.0 } },
  });

  // Independent Node crypto reference matching Go's api.SignWebhookPayload ("<t>.<body>").
  const expectedHex = crypto
    .createHmac("sha256", secret)
    .update(`${ts}.${rawBody}`)
    .digest("hex");

  const sigHeader = await signWebhookPayload(secret, rawBody, ts);
  assert.equal(sigHeader, `t=${ts},v1=${expectedHex}`);

  const parsed = parseWebhookSignatureHeader(sigHeader);
  assert.deepEqual(parsed, { timestamp: ts, signatures: [expectedHex] });

  // Valid within 5-minute window
  assert.equal(await verifyWebhookSignature(rawBody, sigHeader, secret, { nowSec: ts + 60 }), true);

  // Uint8Array body supported
  assert.equal(await verifyWebhookSignature(new TextEncoder().encode(rawBody), sigHeader, secret, { nowSec: ts + 10 }), true);

  // Multiple v1 signatures (key rotation)
  assert.equal(await verifyWebhookSignature(rawBody, `t=${ts},v1=deadbeef,v1=${expectedHex}`, secret, { nowSec: ts }), true);

  // Tampered body, wrong secret, expired timestamp, malformed header
  assert.equal(await verifyWebhookSignature(rawBody + " ", sigHeader, secret, { nowSec: ts }), false);
  assert.equal(await verifyWebhookSignature(rawBody, sigHeader, "whsec_wrong", { nowSec: ts }), false);
  assert.equal(await verifyWebhookSignature(rawBody, sigHeader, secret, { nowSec: ts + 301 }), false);
  assert.equal(await verifyWebhookSignature(rawBody, sigHeader, secret, { nowSec: ts + 301, toleranceSec: 0 }), true);
  assert.equal(await verifyWebhookSignature(rawBody, "invalid-header", secret, { nowSec: ts }), false);

  // constructWebhookEvent parses valid payloads and throws WebhookSignatureError on failure
  const ev = await constructWebhookEvent(rawBody, sigHeader, secret, { nowSec: ts + 5 });
  assert.equal(ev.id, "dlv_01TEST");
  assert.equal(ev.job.id, "job_01TEST");

  await assert.rejects(
    () => constructWebhookEvent(rawBody, sigHeader, "whsec_wrong", { nowSec: ts }),
    (err) => err instanceof WebhookSignatureError,
  );
});

test("security regressions: body timeout/AbortSignal, invalid webhook tolerance, HTTPS baseUrl, and path ID validation", async () => {
  // F17: NaN, negative, and infinite toleranceSec must throw instead of silently disabling replay checks.
  const secret = "whsec_sec_test";
  const oldTs = Math.floor(Date.now() / 1000) - 3600 * 24;
  const body = '{"id":"dlv_old"}';
  const oldSig = await signWebhookPayload(secret, body, oldTs);
  for (const badTol of [Number.NaN, -1, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    await assert.rejects(
      () => verifyWebhookSignature(body, oldSig, secret, { toleranceSec: badTol }),
      (err) => err instanceof WebhookSignatureError,
    );
  }

  // Non-localhost http:// baseUrl is rejected; localhost / 127.0.0.1 http:// remains permitted.
  assert.throws(
    () => new Runform({ apiKey: "runform_live_test", baseUrl: "http://api.example.test" }),
    (err) => err instanceof RunformError && err.code === "INSECURE_BASE_URL",
  );
  assert.doesNotThrow(() => new Runform({ apiKey: "runform_live_test", baseUrl: "http://localhost:8080" }));
  assert.doesNotThrow(() => new Runform({ apiKey: "runform_live_test", baseUrl: "http://127.0.0.1:8080" }));

  // Path-traversal IDs are rejected before issuing a request.
  let fetchCalled = false;
  const safeClient = new Runform({
    apiKey: "runform_live_test",
    fetch: async () => {
      fetchCalled = true;
      return new Response("{}");
    },
  });
  for (const badId of ["..", ".", "", "job_1/../x", "a/b", "a\\b"]) {
    await assert.rejects(() => safeClient.jobs.cancel(badId), (err) => err instanceof RunformError && err.code === "INVALID_ARGUMENT");
    await assert.rejects(() => safeClient.jobs.get(badId), (err) => err instanceof RunformError && err.code === "INVALID_ARGUMENT");
    await assert.rejects(() => safeClient.keys.delete(badId), (err) => err instanceof RunformError && err.code === "INVALID_ARGUMENT");
    await assert.rejects(() => safeClient.connections.delete(badId), (err) => err instanceof RunformError && err.code === "INVALID_ARGUMENT");
  }
  assert.equal(fetchCalled, false);

  // F16: timeoutMs and caller AbortSignal remain active after response headers arrive.
  const hangingServer = http.createServer((req, res) => {
    if (req.url === "/v1/usage") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write("{");
      return;
    }
    if (req.url === "/v1/jobs/job_hang/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": ping\n\n");
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => hangingServer.listen(0, "127.0.0.1", resolve));
  const port = hangingServer.address().port;
  try {
    const timedClient = new Runform({
      apiKey: "runform_live_test",
      baseUrl: `http://127.0.0.1:${port}`,
      timeoutMs: 150,
      maxRetries: 0,
    });
    const t0 = Date.now();
    await assert.rejects(() => timedClient.usage());
    assert.ok(Date.now() - t0 < 1500, "stalled body read must abort on timeoutMs");

    // External AbortSignal aborts an open SSE stream.
    const ac = new AbortController();
    setTimeout(() => ac.abort(new DOMException("stop", "AbortError")), 120);
    await assert.rejects(async () => {
      for await (const _ev of timedClient.jobs.events("job_hang", { signal: ac.signal })) {
        // wait until aborted
      }
    });
  } finally {
    hangingServer.closeAllConnections();
    await new Promise((resolve) => hangingServer.close(resolve));
  }
});
