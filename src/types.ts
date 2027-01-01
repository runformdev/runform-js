/** Compute region supported by Runform. */
export type Region = "us-east" | "eu-central" | (string & {});

/** Compute tier for sandbox execution. */
export type ComputeTier = "auto" | "standard" | "heavy";

/** Resolved non-auto compute tier. */
export type ResolvedTier = "standard" | "heavy";

/** Scheduling queue lane derived from organization plan tier. */
export type QueueLane = "priority" | "standard" | "free";

/** Organization billing plan tier. */
export type PlanTier = "hobby" | "builder" | "scale";

/** Lifecycle status of a Runform job. */
export type JobStatus =
  | "pending_dispatch"
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "timed_out"
  | "cancelled";

/** Terminal job statuses. */
export type TerminalJobStatus = "succeeded" | "failed" | "timed_out" | "cancelled";

/** Supported Runform DAG operations. */
export type OpName =
  | "file.inspect"
  | "archive.extract"
  | "doc.to_pdf"
  | "pdf.extract_text"
  | "pdf.rasterize"
  | "pdf.merge"
  | "pdf.split"
  | "doc.prep"
  | "audio.prep"
  | "video.prep"
  | "video.transcode"
  | "video.clip"
  | "video.keyframes"
  | "audio.extract"
  | "audio.normalize"
  | "audio.silence_split"
  | "browser.render_pdf"
  | "browser.screenshot"
  | (string & {});

/** High-level multimodal prep recipes. */
export type RecipeName = "doc.prep" | "audio.prep" | "video.prep" | (string & {});

/** Named input source for a pipeline job. Provide exactly one of url, upload_id, inline_text, or inline_base64. */
export interface InputSpec {
  url?: string;
  upload_id?: string;
  inline_text?: string;
  inline_base64?: string;
  filename?: string;
  source_duration_sec?: number;
}

/** Single step in a static acyclic pipeline DAG. */
export interface StepSpec {
  id: string;
  op: OpName;
  input?: string;
  inputs?: string[];
  params?: Record<string, unknown>;
  advanced?: Record<string, unknown>;
}

/** Composite recipe invocation. */
export interface RecipeSpec {
  name: RecipeName;
  params?: Record<string, unknown>;
}

/** Destination types supported for job outputs. */
export type OutputDestinationType =
  | "presigned_put"
  | "presigned_put_batch"
  | "s3_prefix"
  | "ephemeral"
  | "inline";

/** Output delivery configuration. */
export interface OutputDestination {
  type: OutputDestinationType;
  url?: string;
  pack?: "zip" | "tar";
  urls?: string[];
  connection_id?: string;
  prefix?: string;
  ttl_sec?: number;
  max_bytes?: number;
  purge_on_read?: boolean;
}

/** Mapping from a step output reference (`$steps.<id>.output` or `.outputs`) to a destination. */
export interface OutputSpec {
  from: string;
  destination: OutputDestination;
}

/** Optional signed webhook notification target (public HTTPS port 443). */
export interface WebhookSpec {
  url: string;
}

/** Top-level request payload for POST /v1/jobs and POST /v1/validate. */
export interface JobRequest {
  region?: Region;
  tier?: ComputeTier;
  timeout_sec?: number;
  wait?: number;
  cancel_on_disconnect?: boolean;
  inputs?: Record<string, InputSpec>;
  steps?: StepSpec[];
  recipe?: RecipeSpec;
  outputs?: Record<string, OutputSpec>;
  output_defaults?: OutputDestination;
  webhook?: WebhookSpec;
}

/** Self-healing machine-actionable error payload returned by Runform APIs. */
export interface APIErrorPayload {
  code: string;
  message: string;
  retryable: boolean;
  step_id?: string;
  field?: string;
  received?: unknown;
  allowed_values?: string[];
  constraints?: Record<string, unknown>;
  remediation?: string;
  docs_url?: string;
}

/** Response from POST /v1/validate. */
export interface ValidationResult {
  valid: boolean;
  resolved_region: Region;
  resolved_tier: ResolvedTier;
  tier_vcpus: number;
  resolved_timeout_sec: number;
  max_hold_vcpu_sec: number;
  estimated_vcpu_sec_range: [number, number];
  max_affordable_timeout_sec?: number;
  max_affordable_source_duration_sec?: number;
  warnings?: string[];
  errors?: APIErrorPayload[];
}

/** Per-step execution summary inside a completed JobView. */
export interface StepSummary {
  id: string;
  op: OpName;
  status: string;
  wall_ms: number;
  warnings?: string[];
}

/** Rendered artifact or hydrated inline text output. */
export interface OutputArtifact {
  kind: "artifact" | "inline";
  filename?: string;
  mime_type: string;
  size_bytes: number;
  sha256?: string;
  destination: OutputDestinationType | (string & {});
  expires_at?: string;
  download_url?: string;
  content?: string;
  expired?: boolean;
}

/** Billing and timing telemetry for a job. */
export interface JobBilling {
  reserved_vcpu_sec: number;
  billed_vcpu_sec?: number;
  refunded_vcpu_sec?: number;
  wall_ms?: number;
}

/** Compact job representation returned by REST v1 endpoints and webhook envelopes. */
export interface JobView {
  id: string;
  status: JobStatus;
  region: Region;
  lane: QueueLane;
  tier: ResolvedTier;
  tier_vcpus: number;
  timeout_sec: number;
  created_at: string;
  started_at?: string;
  finished_at?: string;
  poll_url?: string;
  events_url?: string;
  steps?: StepSummary[];
  outputs?: Record<string, OutputArtifact | OutputArtifact[]>;
  warnings?: string[];
  billing: JobBilling;
  error?: APIErrorPayload;
}

/** Live Server-Sent Event emitted by GET /v1/jobs/{job_id}/events. */
export type JobEvent =
  | { event: "job.completed"; data: JobView }
  | { event: string; data: Record<string, unknown> };

/** Request body for POST /v1/uploads/presign. */
export interface PresignUploadRequest {
  filename: string;
  content_type?: string;
  max_bytes?: number;
  /** Optional exact byte length; when set, signed into the presigned PUT URL so storage rejects mismatched sizes. */
  content_length?: number;
}

/** Response from POST /v1/uploads/presign. */
export interface PresignUploadResponse {
  upload_id: string;
  put_url: string;
  expires_at: string;
  max_bytes: number;
}

/** Binary or text payload accepted by runform.uploads.upload(). */
export type UploadData = Uint8Array | ArrayBuffer | Blob | string;

/** Result returned by the high-level runform.uploads.upload() helper. */
export interface UploadResult {
  uploadId: string;
  expiresAt: string;
  filename: string;
  sizeBytes: number;
}

/** Scoped BYO storage prefix grant attached to an API key. */
export interface AllowedStoragePrefix {
  connection_id: string;
  prefix: string;
}

/** Response from GET /v1/usage. */
export interface UsageResponse {
  org_id: string;
  plan_tier: PlanTier;
  api_key_id: string;
  key_prefix: string;
  /** First 4 characters of the random token body after key_prefix (omitted for older keys). */
  token_hint?: string;
  active_jobs: number;
  max_concurrency: number;
  org_active_jobs: number;
  org_max_concurrency: number;
  max_job_timeout_sec: number;
  overage_enabled: boolean;
  hourly_used_vcpu_sec: number;
  daily_used_vcpu_sec: number;
  monthly_used_vcpu_sec: number;
  org_monthly_used_vcpu_sec: number;
  remaining_hourly_vcpu_sec?: number;
  remaining_daily_vcpu_sec?: number;
  remaining_monthly_vcpu_sec?: number;
  remaining_org_monthly_vcpu_sec?: number;
  allowed_ops?: string[];
  allowed_storage_prefixes?: AllowedStoragePrefix[];
  allow_external_egress: boolean;
  /** Optional RFC 3339 expiration timestamp for time-limited keys (omitted for non-expiring keys). */
  expires_at?: string;
}

/** Request body for POST /v1/connections. */
export interface CreateConnectionRequest {
  name: string;
  provider: "s3" | "r2" | "gcs" | (string & {});
  bucket: string;
  region?: string;
  endpoint_url?: string;
  allowed_prefix?: string;
  access_key_id: string;
  secret_access_key: string;
  session_token?: string;
}

/** Redacted storage connection returned by /v1/connections. */
export interface StorageConnection {
  id: string;
  name: string;
  provider: string;
  bucket: string;
  region?: string;
  endpoint_url?: string;
  allowed_prefix: string;
  created_at: string;
}

/** Request body for POST /v1/keys. */
export interface CreateKeyRequest {
  name: string;
  key_prefix?: "runform_agent_" | "runform_live_";
  allowed_ops?: OpName[];
  allowed_storage_prefixes?: AllowedStoragePrefix[];
  allow_external_egress?: boolean;
  max_concurrency?: number;
  max_job_timeout_sec?: number;
  hourly_cap_vcpu_sec?: number;
  daily_cap_vcpu_sec?: number;
  monthly_cap_vcpu_sec?: number;
  /** Optional key lifetime in seconds (60 seconds to 365 days). Omit for a non-expiring key. */
  expires_in_sec?: number;
}

/** API key metadata returned by /v1/keys. */
export interface KeySummary {
  id: string;
  name: string;
  key_prefix: string;
  /** First 4 characters of the random token body after key_prefix (e.g. `"aB3x"` for `"runform_live_aB3x…"`). */
  token_hint?: string;
  allowed_ops?: string[];
  allowed_storage_prefixes: AllowedStoragePrefix[];
  allow_external_egress: boolean;
  max_concurrency?: number;
  max_job_timeout_sec: number;
  /** Hourly cap in deci-seconds (10 ds = 1.0 vCPU-sec). */
  hourly_cap_vcpu_ds?: number;
  /** Daily cap in deci-seconds (10 ds = 1.0 vCPU-sec). */
  daily_cap_vcpu_ds?: number;
  /** Monthly cap in deci-seconds (10 ds = 1.0 vCPU-sec). */
  monthly_cap_vcpu_ds?: number;
  /** Optional RFC 3339 expiration timestamp (omitted for non-expiring keys). */
  expires_at?: string;
  created_at: string;
}

/** Response from POST /v1/keys (token is shown once). */
export interface CreateKeyResponse {
  key: KeySummary;
  token: string;
}

/** Response from POST /v1/webhooks/secret/rotate. */
export interface RotateWebhookSecretResponse {
  webhook_secret: string;
  rotated_at: string;
}

/** Webhook event names emitted on terminal job transitions. */
export type WebhookEventType =
  | "job.succeeded"
  | "job.failed"
  | "job.timed_out"
  | "job.cancelled"
  | (string & {});

/** Delivery record returned by GET /v1/webhooks/deliveries. */
export interface WebhookDelivery {
  id: string;
  job_id: string;
  event_type: WebhookEventType;
  target_url: string;
  status: "pending" | "delivered" | "failed" | (string & {});
  attempt_count: number;
  last_http_status?: number;
  last_error?: string;
  delivered_at?: string;
  created_at: string;
}

/** Signed JSON body POSTed to customer webhook endpoints. */
export interface WebhookEnvelope {
  id: string;
  event: WebhookEventType;
  created_at: string;
  job: JobView;
}

/** Operation catalog entry returned by GET /v1/ops. */
export interface OpInfo {
  name: OpName;
  category: string;
  engine: string;
  summary: string;
  default_tier: ResolvedTier;
  multi_output: boolean;
  multi_input: boolean;
  needs_egress_optional?: boolean;
  milestone: string;
  params_summary: string;
  allowed_params?: string[];
}

/** Recipe catalog entry returned by GET /v1/recipes. */
export interface RecipeInfo {
  name: RecipeName;
  summary: string;
  default_tier: ResolvedTier;
  timeout_formula: string;
}

/** Health response from GET /healthz. */
export interface HealthResponse {
  service: string;
  status: string;
  version: string;
  commit: string;
  /** Present only on internal/operator status endpoints; omitted on public /healthz. */
  build_time?: string;
  /** Present only on internal/operator status endpoints; omitted on public /healthz. */
  go_version?: string;
}

/** Browser viewport dimensions for Chromium operations. */
export interface BrowserViewport {
  width?: number;
  height?: number;
  device_scale_factor?: number;
}

/** Browser PDF page margins (e.g. `"12mm"`, `"0.5in"`, `"1cm"`, `"16px"` or inches number). */
export interface BrowserMargins {
  top?: string | number;
  right?: string | number;
  bottom?: string | number;
  left?: string | number;
}

/** Typed parameters for runform.prepDocument() (`doc.prep`). */
export interface PrepDocumentParams {
  max_files?: number;
  max_pages?: number;
  render_pages?: boolean;
  image_format?: "png" | "jpeg" | "webp";
  vision_preset?: "compact_768px" | "balanced_1024px" | "high_1536px";
  extract_format?: "markdown" | "text";
  unpack_archives?: boolean;
}

/** Typed parameters for runform.prepMedia() (`audio.prep` / `video.prep`). */
export interface PrepMediaParams {
  mode?: "audio" | "video";
  max_chunk_mb?: number;
  format?: "opus" | "mp3" | "jpeg" | "webp";
  target_lufs?: number;
  scene_threshold?: number;
  max_frames?: number;
  max_width_px?: number;
  include_audio?: boolean;
  audio_format?: "opus" | "mp3";
  emit_timestamps_json?: boolean;
  source_duration_sec?: number;
}

/** Typed parameters for runform.renderPdf() (`browser.render_pdf`). */
export interface RenderPdfParams {
  paper_format?: "A4" | "Letter" | "Legal" | "Tabloid" | "A3" | "A5";
  landscape?: boolean;
  margins?: BrowserMargins;
  print_background?: boolean;
  scale?: number;
  prefer_css_page_size?: boolean;
  viewport?: BrowserViewport;
  wait_until?: "load" | "domcontentloaded" | "networkidle";
  wait_ms?: number;
  allow_external_assets?: boolean;
}

/** Typed parameters for runform.screenshot() (`browser.screenshot`). */
export interface ScreenshotParams {
  viewport?: BrowserViewport;
  full_page?: boolean;
  format?: "png" | "jpeg" | "webp";
  quality?: number;
  wait_until?: "load" | "domcontentloaded" | "networkidle";
  wait_ms?: number;
  allow_external_assets?: boolean;
}

/** Ergonomic input helper accepted by prepDocument / prepMedia / inspect / renderPdf / screenshot. */
export type SourceInput =
  | InputSpec
  | { uploadId: string; filename?: string; sourceDurationSec?: number }
  | { inlineText: string; filename?: string }
  | { inlineBase64: string; filename?: string };
