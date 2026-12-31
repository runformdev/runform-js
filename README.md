# `@runform/sdk`

Official zero-dependency TypeScript/JavaScript SDK for [Runform](https://runform.dev) — composable, hardware-isolated heavy-binary pipelines (`FFmpeg`, `LibreOffice`, `Poppler`, `cwebp`, and headless `Chromium`) for serverless apps and autonomous AI agents.

- **Zero runtime dependencies** — uses standard `fetch`, Web Streams, and Web Crypto (`crypto.subtle`)
- **Works everywhere** — Node.js 20+, Cloudflare Workers, Vercel Edge, Deno, and Bun
- **Dual ESM & CJS** with complete TypeScript definitions
- **Built-in helpers** — 1-line presigned file uploads, sync-or-poll `jobs.run()`, SSE streaming `jobs.events()`, and constant-time HMAC-SHA256 webhook verification

## Install

```bash
npm install @runform/sdk
```

## Quickstart

```ts
import { Runform } from "@runform/sdk";

const runform = new Runform({
  apiKey: process.env.RUNFORM_API_KEY!,
});

// 1. Render offline HTML to PDF inside a single-use Chromium microVM
const pdfJob = await runform.renderPdf("<h1>Invoice #1042</h1><p>Paid in full.</p>", {
  paper_format: "A4",
  print_background: true,
});
console.log(pdfJob.outputs?.pdf);

// 2. Capture a WebP screenshot of a public HTTPS page (SSRF-hardened egress)
const shotJob = await runform.screenshot("https://example.com/", {
  format: "webp",
  viewport: { width: 1280, height: 720 },
});
console.log(shotJob.outputs?.screenshot);
```

## Upload a Local File & Run `doc.prep`

Works even on fail-closed `runform_agent_` keys with `allow_external_egress: false`:

```ts
import { readFile } from "node:fs/promises";
import { Runform } from "@runform/sdk";

const runform = new Runform({ apiKey: process.env.RUNFORM_API_KEY! });

// Presigns and PUTs bytes directly to ephemeral staging storage
const file = await readFile("./proposal.docx");
const uploaded = await runform.uploads.upload(file, {
  filename: "proposal.docx",
  contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
});

// Converts DOCX -> PDF -> structured Markdown + vision-calibrated WebP pages
const job = await runform.prepDocument(
  { uploadId: uploaded.uploadId },
  { max_pages: 20, image_format: "webp", vision_preset: "balanced_1024px" },
  { idempotencyKey: `doc-prep-${uploaded.uploadId}` },
);

console.log(job.status, job.billing, job.outputs);
```

## Composable Multi-Step DAGs & SSE Streaming

```ts
// Free dry-run validation before spending quota
const check = await runform.validate({
  inputs: { video: { url: "https://cdn.example.com/demo.mp4", source_duration_sec: 120 } },
  steps: [
    { id: "clip", op: "video.clip", input: "$inputs.video", params: { start_sec: 10, end_sec: 40 } },
    { id: "audio", op: "audio.extract", input: "$steps.clip.output", params: { format: "opus" } },
  ],
  outputs: {
    clip: { from: "$steps.clip.output", destination: { type: "ephemeral" } },
    audio: { from: "$steps.audio.output", destination: { type: "ephemeral" } },
  },
});

if (!check.valid) {
  throw new Error(check.errors?.[0]?.remediation ?? "Invalid pipeline");
}

const submitted = await runform.jobs.submit(
  {
    wait: 0,
    inputs: { video: { url: "https://cdn.example.com/demo.mp4", source_duration_sec: 120 } },
    steps: [
      { id: "clip", op: "video.clip", input: "$inputs.video", params: { start_sec: 10, end_sec: 40 } },
      { id: "audio", op: "audio.extract", input: "$steps.clip.output", params: { format: "opus" } },
    ],
    outputs: {
      clip: { from: "$steps.clip.output", destination: { type: "ephemeral" } },
      audio: { from: "$steps.audio.output", destination: { type: "ephemeral" } },
    },
  },
  { idempotencyKey: "demo-clip-1" },
);

for await (const event of runform.jobs.events(submitted.id)) {
  console.log(event.event, event.data);
}
```

## Verify Signed Webhooks (Node.js & Cloudflare Workers)

Uses Web Crypto (`crypto.subtle`) with constant-time comparison and a 5-minute replay tolerance window:

```ts
import { constructWebhookEvent, WebhookSignatureError } from "@runform/sdk";

export default {
  async fetch(request: Request, env: { RUNFORM_WEBHOOK_SECRET: string }) {
    const rawBody = await request.text();
    const sig = request.headers.get("X-Runform-Signature") ?? "";

    try {
      const event = await constructWebhookEvent(rawBody, sig, env.RUNFORM_WEBHOOK_SECRET);
      console.log(`Received ${event.event} for job ${event.job.id}`);
      return new Response("ok", { status: 200 });
    } catch (err) {
      if (err instanceof WebhookSignatureError) {
        return new Response("invalid signature", { status: 401 });
      }
      throw err;
    }
  },
};
```

## Structured Self-Healing Errors

```ts
import { isRunformError } from "@runform/sdk";

try {
  await runform.jobs.run(request, { idempotencyKey: "job-1" });
} catch (err) {
  if (isRunformError(err)) {
    console.error(err.code, err.field, err.constraints, err.remediation);
  }
}
```

## API & Discovery Resources

- **Documentation:** `https://docs.runform.dev`
- **OpenAPI 3.1 Spec:** `https://api.runform.dev/openapi.yaml`
- **Operations & Recipes Catalogs:** `https://api.runform.dev/v1/ops`, `https://api.runform.dev/v1/recipes`
- **LLM Discovery:** `https://api.runform.dev/llms.txt`, `https://api.runform.dev/llms-full.txt`
- **Stateless Remote MCP (2026-07-28 + 2025-11-25):** `POST https://mcp.runform.dev/mcp`

## License

MIT
