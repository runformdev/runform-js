import { RunformError } from "./errors.js";
import { combineSignals, HttpClient, parseErrorResponse, parseSSEStream, sleep } from "./http.js";
import { constructWebhookEvent, verifyWebhookSignature } from "./webhooks.js";
import type {
  ComputeTier,
  CreateConnectionRequest,
  CreateKeyRequest,
  CreateKeyResponse,
  HealthResponse,
  InputSpec,
  JobEvent,
  JobRequest,
  JobStatus,
  JobView,
  KeySummary,
  OpInfo,
  OutputDestination,
  OutputSpec,
  PrepDocumentParams,
  PrepMediaParams,
  PresignUploadRequest,
  PresignUploadResponse,
  RecipeInfo,
  Region,
  RenderPdfParams,
  RotateWebhookSecretResponse,
  ScreenshotParams,
  SourceInput,
  StorageConnection,
  UploadData,
  UploadResult,
  UsageResponse,
  ValidationResult,
  WebhookDelivery,
  WebhookSpec,
} from "./types.js";

const DEFAULT_BASE_URL = "https://api.runform.dev";
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_RETRIES = 2;
const SDK_USER_AGENT = "@runform/sdk/0.1.4";

const TERMINAL_STATUSES = new Set<JobStatus>(["succeeded", "failed", "timed_out", "cancelled"]);
const SAFE_RESOURCE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function validatePathId(id: string, label: string): string {
  if (
    typeof id !== "string" ||
    !id ||
    id === "." ||
    id === ".." ||
    id.includes("..") ||
    !SAFE_RESOURCE_ID_RE.test(id)
  ) {
    throw new RunformError(400, {
      code: "INVALID_ARGUMENT",
      message: `Invalid ${label}: must be a single path-safe identifier.`,
      field: label,
      retryable: false,
    });
  }
  return id;
}

export function isTerminalJobStatus(status: JobStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

export interface RunformOptions {
  /** Bearer API key (`runform_live_*`, `runform_agent_*`, or `runform_oauth_*`). */
  apiKey?: string;
  /** Override base API URL (default: `https://api.runform.dev`). */
  baseUrl?: string;
  /** Default compute region applied when `region` is omitted in job requests. */
  region?: Region;
  /** Per-request HTTP timeout in milliseconds (default: 60000). */
  timeoutMs?: number;
  /** Max retries for safe transient network / 429 / 5xx errors (default: 2). */
  maxRetries?: number;
  /** Custom Fetch API implementation (defaults to `globalThis.fetch`). */
  fetch?: typeof fetch;
}

export interface RequestCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface SubmitJobOptions extends RequestCallOptions {
  /** Optional 24-hour per-key Idempotency-Key header (up to 128 chars). */
  idempotencyKey?: string;
}

export interface RunJobOptions extends SubmitJobOptions {
  /** Sync wait window sent on POST /v1/jobs (0..30s, default: 30). */
  wait?: number;
  /** Polling interval in milliseconds after a 202 Accepted response (default: 1000). */
  pollIntervalMs?: number;
  /** Total client wait budget in milliseconds before timing out (default: 300000 = 5m). */
  maxWaitMs?: number;
}

export interface HelperJobOptions extends RunJobOptions {
  region?: Region;
  tier?: ComputeTier;
  timeoutSec?: number;
  outputs?: Record<string, OutputSpec>;
  outputDefaults?: OutputDestination;
  webhook?: WebhookSpec;
}

export interface ListJobsParams {
  /** Maximum number of recent jobs to return (1..100, default 20). */
  limit?: number;
  /** Optional job status filter. */
  status?: JobStatus;
}

export interface UploadFileOptions extends RequestCallOptions {
  filename: string;
  contentType?: string;
  maxBytes?: number;
}

function normalizeSourceInput(src: SourceInput): InputSpec {
  if ("uploadId" in src && typeof src.uploadId === "string") {
    return {
      upload_id: src.uploadId,
      filename: src.filename,
      source_duration_sec: src.sourceDurationSec,
    };
  }
  if ("inlineText" in src && typeof src.inlineText === "string") {
    return {
      inline_text: src.inlineText,
      filename: src.filename,
    };
  }
  if ("inlineBase64" in src && typeof src.inlineBase64 === "string") {
    return {
      inline_base64: src.inlineBase64,
      filename: src.filename,
    };
  }
  return src as InputSpec;
}

export class JobsResource {
  private readonly http: HttpClient;
  private readonly defaultRegion?: Region;

  constructor(http: HttpClient, defaultRegion?: Region) {
    this.http = http;
    this.defaultRegion = defaultRegion;
  }

  /** Submit a pipeline DAG or recipe (`POST /v1/jobs`). */
  async submit(req: JobRequest, opts: SubmitJobOptions = {}): Promise<JobView> {
    const payload: JobRequest = {
      ...req,
      region: req.region ?? this.defaultRegion,
    };
    return this.http.requestJSON<JobView>({
      method: "POST",
      path: "/v1/jobs",
      body: payload,
      idempotencyKey: opts.idempotencyKey,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs ?? Math.max(this.http.cfg.timeoutMs, ((payload.wait ?? 0) + 15) * 1000),
    });
  }

  /**
   * Submit a job with sync `wait` (default 30s) and automatically poll until it reaches
   * a terminal state (`succeeded`, `failed`, `timed_out`, or `cancelled`).
   */
  async run(req: JobRequest, opts: RunJobOptions = {}): Promise<JobView> {
    const wait = opts.wait ?? req.wait ?? 30;
    const pollIntervalMs = opts.pollIntervalMs ?? 1_000;
    const maxWaitMs = opts.maxWaitMs ?? 300_000;
    const deadline = Date.now() + maxWaitMs;

    let job = await this.submit({ ...req, wait }, opts);
    while (!isTerminalJobStatus(job.status)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new RunformError(504, {
          code: "CLIENT_WAIT_TIMEOUT",
          message: `Job ${job.id} did not reach a terminal status within ${maxWaitMs}ms (last status: ${job.status}).`,
          retryable: true,
          remediation: `Poll runform.jobs.get("${job.id}") or increase maxWaitMs.`,
        });
      }
      await sleep(Math.min(pollIntervalMs, remaining), opts.signal);
      job = await this.get(job.id, { signal: opts.signal });
    }
    return job;
  }

  /** Fetch current status, outputs, and billing for a job (`GET /v1/jobs/{job_id}`). */
  async get(jobId: string, opts: RequestCallOptions = {}): Promise<JobView> {
    const safeId = validatePathId(jobId, "jobId");
    return this.http.requestJSON<JobView>({
      method: "GET",
      path: `/v1/jobs/${encodeURIComponent(safeId)}`,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
    });
  }

  /**
   * List recent jobs ordered newest-first (`GET /v1/jobs`).
   * Scoped to the caller's own key for `runform_agent_`/`runform_oauth_` keys, or org-wide for `runform_live_`.
   */
  async list(params: ListJobsParams = {}, opts: RequestCallOptions = {}): Promise<JobView[]> {
    const res = await this.http.requestJSON<{ jobs: JobView[] | null }>({
      method: "GET",
      path: "/v1/jobs",
      query: {
        limit: params.limit,
        status: params.status,
      },
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
    });
    return res.jobs ?? [];
  }

  /** Look up a job submitted within the last 24 hours by its `Idempotency-Key` (`GET /v1/jobs?idempotency_key=...`). */
  async getByIdempotencyKey(idempotencyKey: string, opts: RequestCallOptions = {}): Promise<JobView> {
    return this.http.requestJSON<JobView>({
      method: "GET",
      path: "/v1/jobs",
      query: { idempotency_key: idempotencyKey },
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
    });
  }

  /** Cancel a queued or running job (`POST /v1/jobs/{job_id}/cancel`). */
  async cancel(jobId: string, opts: RequestCallOptions = {}): Promise<JobView> {
    const safeId = validatePathId(jobId, "jobId");
    return this.http.requestJSON<JobView>({
      method: "POST",
      path: `/v1/jobs/${encodeURIComponent(safeId)}/cancel`,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
    });
  }

  /** Stream live step updates and completion via Server-Sent Events (`GET /v1/jobs/{job_id}/events`). */
  async *events(jobId: string, opts: RequestCallOptions = {}): AsyncGenerator<JobEvent> {
    const safeId = validatePathId(jobId, "jobId");
    const { resp, cleanup } = await this.http.requestWithCleanup({
      method: "GET",
      path: `/v1/jobs/${encodeURIComponent(safeId)}/events`,
      headers: { Accept: "text/event-stream" },
      signal: opts.signal,
      // Disable short default request timeout for long-lived SSE streams unless explicitly set.
      timeoutMs: opts.timeoutMs ?? 0,
    });
    if (!resp.body) {
      cleanup();
      return;
    }
    try {
      yield* parseSSEStream(resp.body);
    } finally {
      cleanup();
    }
  }
}

export class UploadsResource {
  private readonly http: HttpClient;

  constructor(http: HttpClient) {
    this.http = http;
  }

  /** Mint a 15-minute presigned PUT URL for staging a local file (`POST /v1/uploads/presign`). */
  async presign(req: PresignUploadRequest, opts: RequestCallOptions = {}): Promise<PresignUploadResponse> {
    return this.http.requestJSON<PresignUploadResponse>({
      method: "POST",
      path: "/v1/uploads/presign",
      body: req,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
    });
  }

  /**
   * Presigns an ephemeral upload URL (signing exact `content_length` when non-empty) and PUTs
   * `data` directly to Runform staging storage, returning the ready-to-use `uploadId`.
   */
  async upload(data: UploadData, opts: UploadFileOptions): Promise<UploadResult> {
    const body: BodyInit =
      typeof data === "string"
        ? new TextEncoder().encode(data)
        : data instanceof Uint8Array
          ? new Uint8Array(data)
          : data;
    const sizeBytes =
      body instanceof Uint8Array
        ? body.byteLength
        : body instanceof ArrayBuffer
          ? body.byteLength
          : (body as Blob).size;
    const contentType = opts.contentType || (data instanceof Blob && data.type ? data.type : "application/octet-stream");
    const presigned = await this.presign(
      {
        filename: opts.filename,
        content_type: contentType,
        max_bytes: opts.maxBytes ?? Math.max(sizeBytes, 1),
        ...(sizeBytes > 0 ? { content_length: sizeBytes } : {}),
      },
      opts,
    );

    const headers = new Headers();
    if (contentType) {
      headers.set("Content-Type", contentType);
    }

    const { signal, cleanup } = combineSignals(opts.timeoutMs ?? 0, opts.signal);
    try {
      const putResp = await this.http.cfg.fetchImpl(presigned.put_url, {
        method: "PUT",
        headers,
        body,
        signal,
      });
      if (!putResp.ok) {
        throw await parseErrorResponse(putResp, signal);
      }
    } finally {
      cleanup();
    }

    return {
      uploadId: presigned.upload_id,
      expiresAt: presigned.expires_at,
      filename: opts.filename,
      sizeBytes,
    };
  }
}

export class ConnectionsResource {
  private readonly http: HttpClient;

  constructor(http: HttpClient) {
    this.http = http;
  }

  /** Register a BYO S3/R2/GCS storage connection (`POST /v1/connections`, `runform_live_` only). */
  async create(req: CreateConnectionRequest, opts: RequestCallOptions = {}): Promise<StorageConnection> {
    return this.http.requestJSON<StorageConnection>({
      method: "POST",
      path: "/v1/connections",
      body: req,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
    });
  }

  /** List active org storage connections (`GET /v1/connections`, `runform_live_` only). */
  async list(opts: RequestCallOptions = {}): Promise<StorageConnection[]> {
    const res = await this.http.requestJSON<{ connections: StorageConnection[] | null }>({
      method: "GET",
      path: "/v1/connections",
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
    });
    return res.connections ?? [];
  }

  /** Revoke a storage connection (`DELETE /v1/connections/{conn_id}`, `runform_live_` only). */
  async delete(connectionId: string, opts: RequestCallOptions = {}): Promise<void> {
    const safeId = validatePathId(connectionId, "connectionId");
    await this.http.requestJSON<void>({
      method: "DELETE",
      path: `/v1/connections/${encodeURIComponent(safeId)}`,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
    });
  }
}

export class KeysResource {
  private readonly http: HttpClient;

  constructor(http: HttpClient) {
    this.http = http;
  }

  /** Create a scoped agent or live API key (`POST /v1/keys`, `runform_live_` only). */
  async create(req: CreateKeyRequest, opts: RequestCallOptions = {}): Promise<CreateKeyResponse> {
    return this.http.requestJSON<CreateKeyResponse>({
      method: "POST",
      path: "/v1/keys",
      body: req,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
    });
  }

  /** List active org API keys (`GET /v1/keys`, `runform_live_` only). */
  async list(opts: RequestCallOptions = {}): Promise<KeySummary[]> {
    const res = await this.http.requestJSON<{ keys: KeySummary[] | null }>({
      method: "GET",
      path: "/v1/keys",
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
    });
    return res.keys ?? [];
  }

  /** Revoke an API key (`DELETE /v1/keys/{key_id}`, `runform_live_` only). */
  async delete(keyId: string, opts: RequestCallOptions = {}): Promise<void> {
    const safeId = validatePathId(keyId, "keyId");
    await this.http.requestJSON<void>({
      method: "DELETE",
      path: `/v1/keys/${encodeURIComponent(safeId)}`,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
    });
  }
}

export class WebhooksResource {
  private readonly http: HttpClient;
  readonly verifySignature = verifyWebhookSignature;
  readonly constructEvent = constructWebhookEvent;

  constructor(http: HttpClient) {
    this.http = http;
  }

  /** Rotate the org HMAC-SHA256 webhook signing secret (`POST /v1/webhooks/secret/rotate`, `runform_live_` only). */
  async rotateSecret(opts: RequestCallOptions = {}): Promise<RotateWebhookSecretResponse> {
    return this.http.requestJSON<RotateWebhookSecretResponse>({
      method: "POST",
      path: "/v1/webhooks/secret/rotate",
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
    });
  }

  /** List recent webhook deliveries (`GET /v1/webhooks/deliveries`, `runform_live_` only). */
  async listDeliveries(
    params: { limit?: number } = {},
    opts: RequestCallOptions = {},
  ): Promise<WebhookDelivery[]> {
    const res = await this.http.requestJSON<{ deliveries: WebhookDelivery[] | null }>({
      method: "GET",
      path: "/v1/webhooks/deliveries",
      query: { limit: params.limit },
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
    });
    return res.deliveries ?? [];
  }
}

/**
 * Official Runform REST v1 client.
 * Zero runtime dependencies — works in Node 20+, Cloudflare Workers, Vercel Edge, Deno, and Bun.
 */
export class Runform {
  private readonly http: HttpClient;
  private readonly defaultRegion?: Region;

  readonly jobs: JobsResource;
  readonly uploads: UploadsResource;
  readonly connections: ConnectionsResource;
  readonly keys: KeysResource;
  readonly webhooks: WebhooksResource;

  constructor(options: RunformOptions = {}) {
    const fetchImpl = options.fetch ?? globalThis.fetch?.bind(globalThis);
    if (!fetchImpl) {
      throw new Error("Runform SDK requires a global Fetch API implementation or options.fetch.");
    }
    this.defaultRegion = options.region;
    this.http = new HttpClient({
      baseUrl: options.baseUrl ?? DEFAULT_BASE_URL,
      apiKey: options.apiKey,
      fetchImpl,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxRetries: options.maxRetries ?? DEFAULT_MAX_RETRIES,
      userAgent: SDK_USER_AGENT,
    });

    this.jobs = new JobsResource(this.http, this.defaultRegion);
    this.uploads = new UploadsResource(this.http);
    this.connections = new ConnectionsResource(this.http);
    this.keys = new KeysResource(this.http);
    this.webhooks = new WebhooksResource(this.http);
  }

  /** Dry-run validate a DAG or recipe without reserving credits (`POST /v1/validate`). */
  async validate(req: JobRequest, opts: RequestCallOptions = {}): Promise<ValidationResult> {
    const payload: JobRequest = {
      ...req,
      region: req.region ?? this.defaultRegion,
    };
    return this.http.requestJSON<ValidationResult>({
      method: "POST",
      path: "/v1/validate",
      body: payload,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
    });
  }

  /** Inspect remaining caps, concurrency headroom, and key permissions (`GET /v1/usage`). */
  async usage(opts: RequestCallOptions = {}): Promise<UsageResponse> {
    return this.http.requestJSON<UsageResponse>({
      method: "GET",
      path: "/v1/usage",
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
    });
  }

  /** Fetch the live catalog of supported DAG operations (`GET /v1/ops`, public). */
  async ops(opts: RequestCallOptions = {}): Promise<OpInfo[]> {
    const res = await this.http.requestJSON<{ ops: OpInfo[] }>({
      method: "GET",
      path: "/v1/ops",
      requireAuth: false,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
    });
    return res.ops;
  }

  /** Fetch the live catalog of composite recipes (`GET /v1/recipes`, public). */
  async recipes(opts: RequestCallOptions = {}): Promise<RecipeInfo[]> {
    const res = await this.http.requestJSON<{ recipes: RecipeInfo[] }>({
      method: "GET",
      path: "/v1/recipes",
      requireAuth: false,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
    });
    return res.recipes;
  }

  /** Check service health and deployed CalVer build metadata (`GET /healthz`, public). */
  async health(opts: RequestCallOptions = {}): Promise<HealthResponse> {
    return this.http.requestJSON<HealthResponse>({
      method: "GET",
      path: "/healthz",
      requireAuth: false,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
    });
  }

  /**
   * High-level helper for `doc.prep`: converts Office/PDF/ZIP inputs into structured Markdown
   * and vision-calibrated page images.
   */
  async prepDocument(
    source: SourceInput,
    params: PrepDocumentParams = {},
    opts: HelperJobOptions = {},
  ): Promise<JobView> {
    return this.jobs.run(
      {
        region: opts.region,
        tier: opts.tier,
        timeout_sec: opts.timeoutSec,
        inputs: { doc: normalizeSourceInput(source) },
        recipe: {
          name: "doc.prep",
          params: params as Record<string, unknown>,
        },
        output_defaults: opts.outputDefaults,
        webhook: opts.webhook,
      },
      opts,
    );
  }

  /**
   * High-level helper for `audio.prep` (default) or `video.prep`: normalizes and silence-splits
   * speech audio or extracts scene-change video keyframes.
   */
  async prepMedia(
    source: SourceInput,
    params: PrepMediaParams = {},
    opts: HelperJobOptions = {},
  ): Promise<JobView> {
    const { mode = "audio", ...recipeParams } = params;
    return this.jobs.run(
      {
        region: opts.region,
        tier: opts.tier,
        timeout_sec: opts.timeoutSec,
        inputs: { media: normalizeSourceInput(source) },
        recipe: {
          name: mode === "video" ? "video.prep" : "audio.prep",
          params: recipeParams as Record<string, unknown>,
        },
        output_defaults: opts.outputDefaults,
        webhook: opts.webhook,
      },
      opts,
    );
  }

  /**
   * High-level helper for `browser.render_pdf`: renders either an HTML string/input (offline by default)
   * or a public HTTPS URL (`{ url }`) to a paginated PDF inside a headless Chromium microVM.
   */
  async renderPdf(
    sourceOrUrl: string | { url: string } | SourceInput,
    params: RenderPdfParams = {},
    opts: HelperJobOptions = {},
  ): Promise<JobView> {
    const isDirectUrl =
      typeof sourceOrUrl === "object" &&
      "url" in sourceOrUrl &&
      typeof sourceOrUrl.url === "string" &&
      !("upload_id" in sourceOrUrl) &&
      !("uploadId" in sourceOrUrl) &&
      !("inline_text" in sourceOrUrl) &&
      !("inlineText" in sourceOrUrl) &&
      !("inline_base64" in sourceOrUrl) &&
      !("inlineBase64" in sourceOrUrl);

    const stepParams: Record<string, unknown> = { ...params };
    let inputs: Record<string, InputSpec> | undefined;
    let stepInput: string | undefined;

    if (typeof sourceOrUrl === "string") {
      inputs = { page: { inline_text: sourceOrUrl, filename: "index.html" } };
      stepInput = "$inputs.page";
    } else if (isDirectUrl) {
      stepParams.url = (sourceOrUrl as { url: string }).url;
    } else {
      inputs = { page: normalizeSourceInput(sourceOrUrl as SourceInput) };
      stepInput = "$inputs.page";
    }

    return this.jobs.run(
      {
        region: opts.region,
        tier: opts.tier,
        timeout_sec: opts.timeoutSec,
        inputs,
        steps: [
          {
            id: "pdf",
            op: "browser.render_pdf",
            input: stepInput,
            params: stepParams,
          },
        ],
        outputs: opts.outputs ?? {
          pdf: {
            from: "$steps.pdf.output",
            destination: opts.outputDefaults ?? { type: "ephemeral" },
          },
        },
        webhook: opts.webhook,
      },
      opts,
    );
  }

  /**
   * High-level helper for `browser.screenshot`: captures a PNG/JPEG/WebP screenshot of a public
   * HTTPS URL (`{ url }` or `"https://..."`) or an HTML input inside a headless Chromium microVM.
   */
  async screenshot(
    sourceOrUrl: string | { url: string } | SourceInput,
    params: ScreenshotParams = {},
    opts: HelperJobOptions = {},
  ): Promise<JobView> {
    const stepParams: Record<string, unknown> = { ...params };
    let inputs: Record<string, InputSpec> | undefined;
    let stepInput: string | undefined;

    if (typeof sourceOrUrl === "string") {
      if (/^https?:\/\//i.test(sourceOrUrl.trim())) {
        stepParams.url = sourceOrUrl.trim();
      } else {
        inputs = { page: { inline_text: sourceOrUrl, filename: "index.html" } };
        stepInput = "$inputs.page";
      }
    } else if (
      "url" in sourceOrUrl &&
      typeof sourceOrUrl.url === "string" &&
      !("upload_id" in sourceOrUrl) &&
      !("uploadId" in sourceOrUrl) &&
      !("inline_text" in sourceOrUrl) &&
      !("inlineText" in sourceOrUrl) &&
      !("inline_base64" in sourceOrUrl) &&
      !("inlineBase64" in sourceOrUrl)
    ) {
      stepParams.url = sourceOrUrl.url;
    } else {
      inputs = { page: normalizeSourceInput(sourceOrUrl as SourceInput) };
      stepInput = "$inputs.page";
    }

    return this.jobs.run(
      {
        region: opts.region,
        tier: opts.tier,
        timeout_sec: opts.timeoutSec,
        inputs,
        steps: [
          {
            id: "shot",
            op: "browser.screenshot",
            input: stepInput,
            params: stepParams,
          },
        ],
        outputs: opts.outputs ?? {
          screenshot: {
            from: "$steps.shot.output",
            destination: opts.outputDefaults ?? { type: "ephemeral" },
          },
        },
        webhook: opts.webhook,
      },
      opts,
    );
  }

  /** High-level helper for `file.inspect`: fast metadata probe (MIME, duration, codecs, PDF pages). */
  async inspect(source: SourceInput, opts: HelperJobOptions = {}): Promise<JobView> {
    return this.jobs.run(
      {
        region: opts.region,
        tier: opts.tier,
        timeout_sec: opts.timeoutSec,
        inputs: { file: normalizeSourceInput(source) },
        steps: [
          {
            id: "probe",
            op: "file.inspect",
            input: "$inputs.file",
          },
        ],
        outputs: opts.outputs ?? {
          metadata: {
            from: "$steps.probe.output",
            destination: opts.outputDefaults ?? { type: "inline" },
          },
        },
        webhook: opts.webhook,
      },
      opts,
    );
  }
}
