import type { APIErrorPayload } from "./types.js";

/**
 * Structured error thrown when a Runform API request fails.
 * Exposes self-healing diagnostics (`code`, `retryable`, `field`, `constraints`, `remediation`).
 */
export class RunformError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly stepId?: string;
  readonly field?: string;
  readonly received?: unknown;
  readonly allowedValues?: string[];
  readonly constraints?: Record<string, unknown>;
  readonly remediation?: string;
  readonly docsUrl?: string;

  constructor(status: number, payload: APIErrorPayload) {
    super(payload.message || `Runform API error (${status})`);
    this.name = "RunformError";
    this.status = status;
    this.code = payload.code || "UNKNOWN_ERROR";
    this.retryable = Boolean(payload.retryable);
    this.stepId = payload.step_id;
    this.field = payload.field;
    this.received = payload.received;
    this.allowedValues = payload.allowed_values;
    this.constraints = payload.constraints;
    this.remediation = payload.remediation;
    this.docsUrl = payload.docs_url;
  }
}

/** Type guard for RunformError instances. */
export function isRunformError(err: unknown): err is RunformError {
  return err instanceof RunformError;
}

/** Error thrown when `constructWebhookEvent` rejects an invalid or expired signature. */
export class WebhookSignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookSignatureError";
  }
}
