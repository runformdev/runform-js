import { WebhookSignatureError } from "./errors.js";
import type { WebhookEnvelope } from "./types.js";

export const DEFAULT_WEBHOOK_TOLERANCE_SEC = 300;

export interface ParsedWebhookSignature {
  timestamp: number;
  signatures: string[];
}

export interface VerifyWebhookOptions {
  /** Maximum allowed timestamp skew in seconds (default: 300 = 5 minutes). Set 0 to disable timestamp check. */
  toleranceSec?: number;
  /** Override current Unix epoch seconds (useful in unit tests). */
  nowSec?: number;
}

const textEncoder = new TextEncoder();

function toBytes(input: string | Uint8Array | ArrayBuffer): Uint8Array {
  if (typeof input === "string") {
    return textEncoder.encode(input);
  }
  if (input instanceof Uint8Array) {
    return input;
  }
  return new Uint8Array(input);
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

async function computeHmacSha256(secret: string, timestamp: number, body: Uint8Array): Promise<Uint8Array> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new WebhookSignatureError("Web Crypto API (crypto.subtle) is unavailable in this runtime.");
  }
  const keyBytes = textEncoder.encode(secret);
  const key = await subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const prefix = textEncoder.encode(`${timestamp}.`);
  const payload = new Uint8Array(prefix.length + body.length);
  payload.set(prefix, 0);
  payload.set(body, prefix.length);

  const mac = await subtle.sign("HMAC", key, payload);
  return new Uint8Array(mac);
}

/**
 * Parses an `X-Runform-Signature` header (`t=<unix>,v1=<hex>`).
 * Returns `null` if the header is missing a valid timestamp or `v1` signature.
 */
export function parseWebhookSignatureHeader(header: string): ParsedWebhookSignature | null {
  if (!header || typeof header !== "string") return null;
  let timestamp: number | undefined;
  const signatures: string[] = [];

  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (!val) continue;

    if (key === "t") {
      if (!/^\d+$/.test(val)) return null;
      const parsed = Number(val);
      if (!Number.isSafeInteger(parsed)) return null;
      timestamp = parsed;
    } else if (key === "v1") {
      signatures.push(val);
    }
  }

  if (timestamp === undefined || signatures.length === 0) {
    return null;
  }
  return { timestamp, signatures };
}

/**
 * Computes an `X-Runform-Signature` header value (`t=<unix>,v1=<hex>`) using Web Crypto.
 * Useful for testing local webhook handlers against Runform's exact signing scheme.
 */
export async function signWebhookPayload(
  secret: string,
  rawBody: string | Uint8Array | ArrayBuffer,
  timestampSec: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  const mac = await computeHmacSha256(secret, timestampSec, toBytes(rawBody));
  return `t=${timestampSec},v1=${bytesToHex(mac)}`;
}

/**
 * Verifies a Runform `X-Runform-Signature` header in constant time using Web Crypto.
 * Works identically across Node 20+, Cloudflare Workers, Vercel Edge, Deno, and Bun.
 */
export async function verifyWebhookSignature(
  rawBody: string | Uint8Array | ArrayBuffer,
  signatureHeader: string,
  secret: string,
  opts: VerifyWebhookOptions = {},
): Promise<boolean> {
  const toleranceSec = opts.toleranceSec ?? DEFAULT_WEBHOOK_TOLERANCE_SEC;
  if (typeof toleranceSec !== "number" || !Number.isFinite(toleranceSec) || toleranceSec < 0) {
    throw new WebhookSignatureError(
      "Invalid toleranceSec: must be a finite non-negative number (or 0 to explicitly disable timestamp checks).",
    );
  }
  if (!secret || !signatureHeader) return false;
  const parsed = parseWebhookSignatureHeader(signatureHeader);
  if (!parsed) return false;

  if (toleranceSec > 0) {
    const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
    if (typeof nowSec !== "number" || !Number.isFinite(nowSec)) {
      throw new WebhookSignatureError("Invalid nowSec: must be a finite Unix timestamp in seconds.");
    }
    if (Math.abs(nowSec - parsed.timestamp) > toleranceSec) {
      return false;
    }
  }

  const expected = await computeHmacSha256(secret, parsed.timestamp, toBytes(rawBody));
  for (const sigHex of parsed.signatures) {
    const got = hexToBytes(sigHex);
    if (got && timingSafeEqual(expected, got)) {
      return true;
    }
  }
  return false;
}

/**
 * Verifies the `X-Runform-Signature` header and parses the raw webhook body into a typed `WebhookEnvelope`.
 * Throws `WebhookSignatureError` if the signature is missing, expired, tampered, or invalid JSON.
 */
export async function constructWebhookEvent(
  rawBody: string | Uint8Array | ArrayBuffer,
  signatureHeader: string,
  secret: string,
  opts: VerifyWebhookOptions = {},
): Promise<WebhookEnvelope> {
  const ok = await verifyWebhookSignature(rawBody, signatureHeader, secret, opts);
  if (!ok) {
    throw new WebhookSignatureError("Invalid or expired X-Runform-Signature header.");
  }
  const text = typeof rawBody === "string" ? rawBody : new TextDecoder("utf-8").decode(toBytes(rawBody));
  try {
    return JSON.parse(text) as WebhookEnvelope;
  } catch (err) {
    throw new WebhookSignatureError(`Invalid webhook JSON payload: ${(err as Error).message}`);
  }
}
