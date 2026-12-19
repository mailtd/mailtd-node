import { parseApiError } from "./errors.ts";
import type {
  FetchLike,
  MailTDOptions,
  RequestOptions,
  SleepFn,
} from "./types.ts";

export const DEFAULT_BASE_URL = "https://api.mail.td/api/v2";
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;

/**
 * Normalizes a Mail.td API v2 base URL so bare origins (`https://api.mail.td`,
 * `https://api.mail.td/`) and `/api` prefixes (`https://api.mail.td/api`) map
 * cleanly to `.../api/v2` without ever producing double `/api/v2/api/v2`.
 */
export function normalizeApiV2BaseUrl(rawBaseUrl?: string, exact = false): string {
  const trimmed = rawBaseUrl?.trim();
  if (!trimmed) {
    return DEFAULT_BASE_URL;
  }
  const parsed = new URL(trimmed);
  let pathname = parsed.pathname.replace(/\/+$/, "");
  if (!exact) {
    pathname = pathname.replace(/(?:\/api\/v2){2,}$/i, "/api/v2");
    if (/\/api$/i.test(pathname)) pathname += "/v2";
    else if (!/\/api\/v2$/i.test(pathname)) pathname += "/api/v2";
  }
  parsed.pathname = pathname;
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString().replace(/\/+$/, "");
}

/**
 * Parses a Catch-All long-poll `wait` duration string (e.g. `"30s"`, `"45"`,
 * `"1m"`, `"500ms"`) into milliseconds. Returns `0` for invalid or non-positive values.
 */
export function parseWaitDurationMs(wait: string | number): number {
  if (typeof wait === "number") {
    return Number.isFinite(wait) && wait > 0 ? Math.round(wait * 1000) : 0;
  }
  const trimmed = wait.trim().toLowerCase();
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(trimmed);
  if (!match?.[1]) {
    return 0;
  }
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  switch (match[2]) {
    case "ms":
      return Math.round(value);
    case "m":
      return Math.round(value * 60_000);
    case "h":
      return Math.round(value * 3_600_000);
    case "s":
    case undefined:
    default:
      return Math.round(value * 1_000);
  }
}

const RETRYABLE_STATUSES = new Set([429, 503]);

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Request aborted"));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Request aborted"));
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/**
 * Computes retry delay in milliseconds from `Retry-After` (delta seconds or HTTP-date)
 * or `RateLimit-Reset` headers, falling back to bounded exponential backoff.
 */
export function parseRetryDelayMs(
  headers: Headers,
  attempt: number,
  maxDelayMs: number = DEFAULT_MAX_RETRY_DELAY_MS,
  nowFn: () => number = Date.now,
): number {
  const retryAfter = headers.get("retry-after");
  if (retryAfter !== null) {
    const trimmed = retryAfter.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const secs = Number(trimmed);
      if (Number.isFinite(secs) && secs >= 0) {
        return Math.min(maxDelayMs, Math.round(secs * 1000));
      }
    } else if (trimmed.length > 0) {
      const parsedMs = Date.parse(trimmed);
      if (!Number.isNaN(parsedMs)) {
        const delta = Math.max(0, parsedMs - nowFn());
        return Math.min(maxDelayMs, Math.round(delta));
      }
    }
  }

  const rateLimitReset = headers.get("ratelimit-reset");
  if (rateLimitReset !== null) {
    const trimmed = rateLimitReset.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const val = Number(trimmed);
      if (Number.isFinite(val) && val >= 0) {
        // IETF RateLimit-Reset is delta seconds; also tolerate Unix epoch seconds if > 1e9.
        const deltaMs =
          val > 1_000_000_000 ? Math.max(0, val * 1000 - nowFn()) : val * 1000;
        return Math.min(maxDelayMs, Math.round(deltaMs));
      }
    }
  }

  const expDelay = 250 * Math.pow(2, Math.max(0, attempt));
  return Math.min(maxDelayMs, Math.round(expDelay));
}

export interface InternalRequestInit {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";
  path: string;
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  rawBody?: string | Uint8Array;
  contentType?: string;
  accept?: string;
  /** Streaming callers handle retryable statuses in their reconnect budget. */
  stream?: boolean;
  options?: RequestOptions;
}

// Fetch resolves at headers. Keep JSON and error bodies cancellable as well.
function cancellableResponse(response: Response, signal?: AbortSignal): Response {
  if (!signal || !response.body) return response;
  return new Response(response.body.pipeThrough(new TransformStream(), { signal }), response);
}

export async function readJson<T>(response: Response, signal?: AbortSignal): Promise<T> {
  const text = await cancellableResponse(response, signal).text();
  signal?.throwIfAborted();
  return text.length === 0 ? undefined as T : JSON.parse(text) as T;
}

export class HttpTransport {
  readonly baseUrl: string;
  readonly token: string | undefined;
  readonly maxRetries: number;
  readonly timeoutMs: number;
  readonly maxRetryDelayMs: number;
  readonly defaultTenantId: number | string | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly sleepFn: SleepFn;
  private readonly nowFn: () => number;

  constructor(options: MailTDOptions = {}) {
    this.baseUrl = normalizeApiV2BaseUrl(options.baseUrl, options.exactBaseUrl);
    if (options.token !== undefined && typeof options.token !== "string") {
      throw new TypeError("MailTD token must be a string");
    }
    this.token = options.token;
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.maxRetryDelayMs = Math.max(
      0,
      options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS,
    );
    this.defaultTenantId = options.tenantId;
    const resolvedFetch = options.fetch ?? globalThis.fetch;
    if (typeof resolvedFetch !== "function") {
      throw new Error(
        "Fetch API is not available in this runtime; pass a custom `fetch` option.",
      );
    }
    this.fetchImpl = resolvedFetch;
    this.sleepFn = options.sleep ?? defaultSleep;
    this.nowFn = options.now ?? Date.now;
  }

  get defaultTimeoutMs(): number {
    return this.timeoutMs;
  }

  buildUrl(
    path: string,
    query?: Record<string, string | number | boolean | undefined | null>,
  ): string {
    const normalizedPath = path.startsWith("/") ? path : `/${path}`;
    const url = new URL(`${this.baseUrl}${normalizedPath}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null) {
          continue;
        }
        url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  async requestResponse(init: InternalRequestInit): Promise<Response> {
    const url = this.buildUrl(init.path, init.query);
    const headers = new Headers();

    headers.set("Accept", init.accept ?? "application/json");

    if (this.token) {
      headers.set("Authorization", `Bearer ${this.token}`);
    }

    const tenantId = init.options?.tenantId ?? this.defaultTenantId;
    if (tenantId !== undefined) {
      headers.set("X-Tenant-Id", String(tenantId));
    }

    let requestBody: BodyInit | undefined;
    if (init.rawBody !== undefined) {
      headers.set(
        "Content-Type",
        init.contentType ?? "application/octet-stream",
      );
      requestBody =
        typeof init.rawBody === "string"
          ? init.rawBody
          : new Uint8Array(init.rawBody);
    } else if (init.body !== undefined) {
      headers.set("Content-Type", init.contentType ?? "application/json");
      requestBody = JSON.stringify(init.body);
    }

    if (init.options?.headers) {
      for (const [k, v] of Object.entries(init.options.headers)) {
        headers.set(k, v);
      }
    }

    const effectiveTimeoutMs = init.options?.timeoutMs ?? this.timeoutMs;
    // Reading a message with ?delete also schedules a write. A gateway
    // error cannot tell us whether the server already applied the change.
    const retryableRead = init.options?.retry !== false
      && (init.method === "GET" || init.method === "HEAD")
      && init.query?.delete == null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const response = await this.fetchWithTimeout(
        url,
        {
          method: init.method,
          headers,
          body: requestBody,
        },
        effectiveTimeoutMs,
        init.options?.signal,
      );

      if (response.ok || (init.stream && RETRYABLE_STATUSES.has(response.status))) {
        return response;
      }

      if (
        retryableRead &&
        RETRYABLE_STATUSES.has(response.status) &&
        attempt < this.maxRetries
      ) {
        const delayMs = parseRetryDelayMs(
          response.headers,
          attempt,
          this.maxRetryDelayMs,
          this.nowFn,
        );
        try {
          await response.body?.cancel();
        } catch {
          // Ignore body cancel errors
        }
        await this.sleepFn(delayMs, init.options?.signal);
        continue;
      }

      const signal = init.options?.signal;
      const error = await parseApiError(cancellableResponse(response, signal));
      signal?.throwIfAborted();
      throw error;
    }

    throw new Error("Unreachable retry loop exit");
  }

  async requestJson<T>(init: InternalRequestInit): Promise<T> {
    const response = await this.requestResponse(init);
    return readJson<T>(response, init.options?.signal);
  }

  async requestText(init: InternalRequestInit): Promise<string> {
    const response = await this.requestResponse({
      ...init,
      accept: init.accept ?? "text/plain, text/html, */*",
    });
    return response.text();
  }

  async requestBytes(init: InternalRequestInit): Promise<{
    data: Uint8Array;
    headers: Headers;
  }> {
    const response = await this.requestResponse({
      ...init,
      accept: init.accept ?? "*/*",
    });
    const buffer = await response.arrayBuffer();
    return {
      data: new Uint8Array(buffer),
      headers: response.headers,
    };
  }

  async requestVoid(init: InternalRequestInit): Promise<void> {
    const response = await this.requestResponse(init);
    try {
      await response.body?.cancel();
    } catch {
      // Ignore body cancel errors
    }
  }

  async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return this.sleepFn(ms, signal);
  }

  now(): number {
    return this.nowFn();
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    externalSignal?: AbortSignal,
  ): Promise<Response> {
    const controller = new AbortController();
    let timedOut = false;

    const onExternalAbort = () => {
      controller.abort(externalSignal?.reason ?? new Error("Request aborted"));
    };

    if (externalSignal) {
      if (externalSignal.aborted) {
        throw externalSignal.reason ?? new Error("Request aborted");
      }
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    try {
      return await this.fetchImpl(url, {
        ...init,
        signal: controller.signal,
      });
    } catch (err) {
      if (timedOut) {
        throw new Error(`Request timed out after ${timeoutMs}ms`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    }
  }
}

export function extractFilenameFromContentDisposition(
  header: string | null,
): string | null {
  if (!header) {
    return null;
  }
  const starMatch = /filename\*=(?:UTF-8''|utf-8'')([^;\s]+)/i.exec(header);
  if (starMatch?.[1]) {
    try {
      return decodeURIComponent(starMatch[1].replace(/^"|"$/g, ""));
    } catch {
      return starMatch[1].replace(/^"|"$/g, "");
    }
  }
  const quotedMatch = /filename="([^"]+)"/i.exec(header);
  if (quotedMatch?.[1]) {
    return quotedMatch[1];
  }
  const bareMatch = /filename=([^;\s]+)/i.exec(header);
  if (bareMatch?.[1]) {
    return bareMatch[1];
  }
  return null;
}
