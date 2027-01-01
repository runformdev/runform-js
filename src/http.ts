import { RunformError } from "./errors.js";
import type { APIErrorPayload, JobEvent } from "./types.js";

export interface HttpClientConfig {
  baseUrl: string;
  apiKey?: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
  maxRetries: number;
  userAgent: string;
}

export interface RequestOptions {
  method: string;
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
  query?: Record<string, string | number | undefined>;
  requireAuth?: boolean;
  idempotencyKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function validateBaseUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new RunformError(400, {
      code: "INVALID_BASE_URL",
      message: "Invalid Runform baseUrl.",
      field: "baseUrl",
      retryable: false,
    });
  }
  if (parsed.protocol === "https:") {
    return raw.replace(/\/+$/, "");
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
  if (parsed.protocol === "http:" && isLoopback) {
    return raw.replace(/\/+$/, "");
  }
  throw new RunformError(400, {
    code: "INSECURE_BASE_URL",
    message: "Runform baseUrl must use https:// (plain http:// is only allowed for localhost/loopback).",
    field: "baseUrl",
    retryable: false,
  });
}

function buildUrl(baseUrl: string, path: string, query?: Record<string, string | number | undefined>): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  const url = new URL(`${cleanBase}${cleanPath}`);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== "") {
        url.searchParams.set(k, String(v));
      }
    }
  }
  return url.toString();
}

export function combineSignals(timeoutMs: number, external?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      controller.abort(new DOMException(`Request timed out after ${timeoutMs}ms`, "TimeoutError"));
    }, timeoutMs);
  }

  const onExternalAbort = () => {
    controller.abort(external?.reason ?? new DOMException("Aborted", "AbortError"));
  };
  if (external) {
    if (external.aborted) {
      onExternalAbort();
    } else {
      external.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer !== undefined) clearTimeout(timer);
      if (external) external.removeEventListener("abort", onExternalAbort);
    },
  };
}

function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, 30_000);
  }
  const dateMs = Date.parse(headerValue);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta >= 0) return Math.min(delta, 30_000);
  }
  return undefined;
}

export async function parseErrorResponse(resp: Response, signal?: AbortSignal): Promise<RunformError> {
  const text = await resp.text().catch((err) => {
    if (signal?.aborted) {
      throw signal.reason ?? err;
    }
    return "";
  });
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  if (text) {
    try {
      const parsed = JSON.parse(text) as { error?: APIErrorPayload };
      if (parsed && parsed.error && typeof parsed.error.code === "string") {
        return new RunformError(resp.status, parsed.error);
      }
    } catch {
      // Fall through to generic status error below.
    }
  }
  return new RunformError(resp.status, {
    code: resp.status === 401 ? "INVALID_API_KEY" : `HTTP_${resp.status}`,
    message: text.trim() || resp.statusText || `HTTP ${resp.status}`,
    retryable: RETRYABLE_STATUSES.has(resp.status),
  });
}

export class HttpClient {
  readonly cfg: HttpClientConfig;

  constructor(cfg: HttpClientConfig) {
    this.cfg = {
      ...cfg,
      baseUrl: validateBaseUrl(cfg.baseUrl),
    };
  }

  async requestWithCleanup(opts: RequestOptions): Promise<{ resp: Response; cleanup: () => void }> {
    const requireAuth = opts.requireAuth ?? true;
    if (requireAuth && !this.cfg.apiKey) {
      throw new RunformError(401, {
        code: "INVALID_API_KEY",
        message: "Runform apiKey is required for authenticated endpoints.",
        retryable: false,
        remediation: "Pass apiKey to new Runform({ apiKey }) or set RUNFORM_API_KEY.",
      });
    }

    const url = buildUrl(this.cfg.baseUrl, opts.path, opts.query);
    const headers = new Headers(opts.headers);
    if (this.cfg.apiKey && requireAuth) {
      headers.set("Authorization", `Bearer ${this.cfg.apiKey}`);
    }
    if (opts.idempotencyKey) {
      headers.set("Idempotency-Key", opts.idempotencyKey);
    }
    if (this.cfg.userAgent && !headers.has("User-Agent")) {
      headers.set("User-Agent", this.cfg.userAgent);
    }

    let bodyStr: string | undefined;
    if (opts.body !== undefined) {
      headers.set("Content-Type", "application/json");
      bodyStr = JSON.stringify(opts.body);
    }

    // Only auto-retry safe methods (GET/HEAD) or explicit Idempotency-Key writes.
    const upperMethod = opts.method.toUpperCase();
    const canRetry = upperMethod === "GET" || upperMethod === "HEAD" || Boolean(opts.idempotencyKey);
    const maxAttempts = canRetry ? Math.max(1, this.cfg.maxRetries + 1) : 1;

    let lastErr: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const { signal, cleanup } = combineSignals(opts.timeoutMs ?? this.cfg.timeoutMs, opts.signal);
      try {
        const resp = await this.cfg.fetchImpl(url, {
          method: upperMethod,
          headers,
          body: bodyStr,
          signal,
        });

        if (resp.ok) {
          // Keep timeout & external AbortSignal active until the caller finishes consuming the body.
          return { resp, cleanup };
        }

        const err = await parseErrorResponse(resp, signal);
        cleanup();

        const shouldRetry =
          attempt + 1 < maxAttempts &&
          (RETRYABLE_STATUSES.has(resp.status) || err.retryable);
        if (!shouldRetry) {
          throw err;
        }

        const retryAfter = parseRetryAfterMs(resp.headers.get("Retry-After"));
        const backoff = retryAfter ?? Math.min(250 * 2 ** attempt + Math.floor(Math.random() * 100), 5_000);
        await sleep(backoff, opts.signal);
        lastErr = err;
      } catch (err) {
        cleanup();
        if (err instanceof RunformError || opts.signal?.aborted) {
          throw err;
        }
        lastErr = err;
        if (attempt + 1 >= maxAttempts) {
          throw err;
        }
        const backoff = Math.min(250 * 2 ** attempt + Math.floor(Math.random() * 100), 5_000);
        await sleep(backoff, opts.signal);
      }
    }

    throw lastErr;
  }

  async requestRaw(opts: RequestOptions): Promise<Response> {
    const { resp, cleanup } = await this.requestWithCleanup(opts);
    cleanup();
    return resp;
  }

  async requestJSON<T>(opts: RequestOptions): Promise<T> {
    const { resp, cleanup } = await this.requestWithCleanup(opts);
    try {
      if (resp.status === 204) {
        await resp.body?.cancel().catch(() => {});
        return undefined as T;
      }
      return (await resp.json()) as T;
    } finally {
      cleanup();
    }
  }
}

/**
 * Parses a standard text/event-stream response body into typed Runform JobEvents.
 * Uses only Web Streams + TextDecoder so it runs cleanly in Node 20+, Workers, Deno, and Bun.
 */
export async function* parseSSEStream(body: ReadableStream<Uint8Array>): AsyncGenerator<JobEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let currentEvent = "message";
  let dataLines: string[] = [];

  const flushFrame = (): JobEvent | undefined => {
    if (dataLines.length === 0) {
      currentEvent = "message";
      return undefined;
    }
    const rawData = dataLines.join("\n");
    const eventName = currentEvent;
    currentEvent = "message";
    dataLines = [];
    try {
      const parsed = JSON.parse(rawData) as Record<string, unknown>;
      return { event: eventName, data: parsed } as JobEvent;
    } catch {
      return { event: eventName, data: { raw: rawData } };
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        let line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        if (line.endsWith("\r")) {
          line = line.slice(0, -1);
        }

        if (line === "") {
          const frame = flushFrame();
          if (frame) yield frame;
        } else if (line.startsWith(":")) {
          // SSE comment / keepalive ping (`: ping`)
        } else if (line.startsWith("event:")) {
          currentEvent = line.slice(6).trim() || "message";
        } else if (line.startsWith("data:")) {
          const val = line.slice(5);
          dataLines.push(val.startsWith(" ") ? val.slice(1) : val);
        }

        newlineIdx = buffer.indexOf("\n");
      }
    }

    buffer += decoder.decode();
    if (buffer.length > 0) {
      const line = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
      if (line.startsWith("data:")) {
        const val = line.slice(5);
        dataLines.push(val.startsWith(" ") ? val.slice(1) : val);
      }
    }
    const trailing = flushFrame();
    if (trailing) yield trailing;
  } finally {
    reader.releaseLock();
  }
}
