import type { ErrorEnvelope } from "./types.ts";

/**
 * Error thrown by Mail.td API v2 SDK for non-2xx HTTP responses.
 * Parses the unified v2 error envelope `{ error, message, request_id, details? }`.
 */
export class APIError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | undefined;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    status: number,
    code: string,
    message: string,
    requestId?: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "APIError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.details = details;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Parses an HTTP error response into an `APIError`, supporting the unified v2
 * error envelope as well as mailbox compatibility error payloads and plain text.
 */
export async function parseApiError(response: Response): Promise<APIError> {
  const headerReqId =
    response.headers.get("x-request-id") ??
    response.headers.get("X-Request-Id") ??
    undefined;

  const contentType = response.headers.get("content-type") ?? "";
  let rawText = "";
  try {
    rawText = await response.text();
  } catch {
    rawText = "";
  }

  if (
    rawText.length > 0 &&
    (contentType.includes("json") || rawText.trimStart().startsWith("{"))
  ) {
    try {
      const parsed = JSON.parse(rawText) as Partial<ErrorEnvelope> & {
        code?: unknown;
      };
      if (parsed && typeof parsed === "object") {
        const code =
          typeof parsed.error === "string" && parsed.error.length > 0
            ? parsed.error
            : typeof parsed.code === "string" && parsed.code.length > 0
              ? parsed.code
              : `http_${response.status}`;
        const message =
          typeof parsed.message === "string" && parsed.message.length > 0
            ? parsed.message
            : typeof parsed.error === "string" && parsed.error.length > 0
              ? parsed.error
              : response.statusText || `HTTP ${response.status}`;
        const requestId =
          typeof parsed.request_id === "string" && parsed.request_id.length > 0
            ? parsed.request_id
            : headerReqId;
        const details =
          parsed.details &&
          typeof parsed.details === "object" &&
          !Array.isArray(parsed.details)
            ? parsed.details
            : undefined;
        return new APIError(response.status, code, message, requestId, details);
      }
    } catch {
      // Fall through to plain text fallback
    }
  }

  const fallbackMessage =
    rawText.trim().length > 0
      ? rawText.trim()
      : response.statusText || `HTTP ${response.status}`;

  return new APIError(
    response.status,
    `http_${response.status}`,
    fallbackMessage,
    headerReqId,
  );
}
