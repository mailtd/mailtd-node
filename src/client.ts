import { createHash, randomBytes, randomInt } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { CatchAllNamespace } from "./catchall.ts";
import { HttpTransport, readJson } from "./http.ts";
import type {
  CreateTokenRequest,
  CreateTokenResponse,
  CreateWebhookRequest,
  MailTDOptions,
  QuickMailbox,
  RequestOptions,
  TestWebhookResponse,
  TokenDto,
  TokenListResponse,
  Track1AccountDetail,
  Track1CreateAccountRequest,
  Track1CreateAccountResponse,
  Track1HistoryListParams,
  Track1HistoryListResponse,
  Track1ListMessagesResponse,
  Track1MailboxDomain,
  Track1MessageDetail,
  Track1MessageSummary,
  Track1SystemDomainsResponse,
  Track1TokenRequest,
  Track1TokenResponse,
  Track1UserAccountsResponse,
  Track1WaitOptions,
  UnifiedWebhookDto,
  UnifiedWebhookListResponse,
  UpdateWebhookRequest,
  WebhookDeliveriesResponse,
  WebhookSecretResponse,
} from "./types.ts";

function enc(segment: string): string {
  return encodeURIComponent(segment);
}

function quickPassword(): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (;;) {
    const password = Array.from({ length: 6 }, () => alphabet.charAt(randomInt(alphabet.length))).join("");
    if (/[A-Z]/.test(password) && /[a-z]/.test(password) && /[0-9]/.test(password)) return password;
  }
}

async function solveProof(address: string, t: number, d: number, signal?: AbortSignal) {
  const prefix = address.trim().toLowerCase() + t;
  for (let nonce = 0; ; nonce++) {
    // Yield between small batches so timers, I/O and cancellation can run.
    if (nonce % 512 === 0) {
      await setImmediate();
      signal?.throwIfAborted();
    }
    const hash = createHash("sha256").update(prefix + nonce).digest();
    if (Math.clz32(hash.readUInt32BE(0)) >= d) return String(nonce);
  }
}

/**
 * Mailboxes API: `/api/v2/system-domains`.
 */
export class Track1SystemDomainsNamespace {
  private readonly http: HttpTransport;
  constructor(http: HttpTransport) {
    this.http = http;
  }

  async listMetadata(options?: RequestOptions): Promise<Track1MailboxDomain[]> {
    const response = await this.http.requestJson<{ domains: Track1MailboxDomain[] }>({
      method: "GET",
      path: "/system-domains",
      options,
    });
    if (!Array.isArray(response?.domains)) throw new TypeError("Missing system domains");
    return response.domains.map(({ domain, id, default: isDefault, pro_only, sort_order }) => {
      if (typeof domain !== "string" || !domain) throw new TypeError("Invalid system domain name");
      return { domain, id, default: isDefault, pro_only, sort_order };
    });
  }

  async list(options?: RequestOptions): Promise<Track1SystemDomainsResponse> {
    const domains = await this.listMetadata(options);
    return { domains: domains.map(item => item.domain) };
  }
}

/**
 * Mailboxes API: `/api/v2/accounts*`.
 */
export class Track1AccountsNamespace {
  private readonly http: HttpTransport;
  constructor(http: HttpTransport) {
    this.http = http;
  }

  create<T = Track1CreateAccountResponse>(
    body: Track1CreateAccountRequest,
    options?: RequestOptions,
  ): Promise<T> {
    return this.http.requestJson<T>({
      method: "POST",
      path: "/accounts",
      body,
      options,
    });
  }

  get<T = Track1AccountDetail>(
    accountId: string,
    options?: RequestOptions,
  ): Promise<T> {
    return this.http.requestJson<T>({
      method: "GET",
      path: `/accounts/${enc(accountId)}`,
      options,
    });
  }

  delete(accountId: string, options?: RequestOptions): Promise<void> {
    return this.http.requestVoid({
      method: "DELETE",
      path: `/accounts/${enc(accountId)}`,
      options,
    });
  }

  listMessages<T = Track1ListMessagesResponse>(
    accountId: string,
    params?: { page?: number },
    options?: RequestOptions,
  ): Promise<T> {
    return this.http.requestJson<T>({
      method: "GET",
      path: `/accounts/${enc(accountId)}/messages`,
      query: params?.page !== undefined ? { page: params.page } : undefined,
      options,
    });
  }

  getMessage<T = Track1MessageDetail>(
    accountId: string,
    messageId: string,
    options?: RequestOptions,
  ): Promise<T> {
    return this.http.requestJson<T>({
      method: "GET",
      path: `/accounts/${enc(accountId)}/messages/${enc(messageId)}`,
      options,
    });
  }

  getMessageSource(
    accountId: string,
    messageId: string,
    options?: RequestOptions,
  ): Promise<string> {
    return this.http.requestText({
      method: "GET",
      path: `/accounts/${enc(accountId)}/messages/${enc(messageId)}/source`,
      accept: "text/plain, message/rfc822, */*",
      options,
    });
  }

  markMessageRead(
    accountId: string,
    messageId: string,
    options?: RequestOptions,
  ): Promise<void> {
    return this.http.requestVoid({
      method: "PUT",
      path: `/accounts/${enc(accountId)}/messages/${enc(messageId)}/read`,
      options,
    });
  }

  deleteMessage(
    accountId: string,
    messageId: string,
    options?: RequestOptions,
  ): Promise<void> {
    return this.http.requestVoid({
      method: "DELETE",
      path: `/accounts/${enc(accountId)}/messages/${enc(messageId)}`,
      options,
    });
  }

  clearMessages(accountId: string, options?: RequestOptions): Promise<void> {
    return this.http.requestVoid({
      method: "DELETE",
      path: `/accounts/${enc(accountId)}/messages`,
      options,
    });
  }

  async downloadAttachment(
    accountId: string,
    messageId: string,
    index: number | string,
    options?: RequestOptions,
  ): Promise<Uint8Array> {
    const { data } = await this.http.requestBytes({
      method: "GET",
      path: `/accounts/${enc(accountId)}/messages/${enc(messageId)}/attachments/${enc(String(index))}`,
      options,
    });
    return data;
  }

  async waitForEmail(
    accountId: string,
    options: Track1WaitOptions = {},
  ): Promise<Track1MessageSummary | null> {
    const timeoutMs = options.timeoutMs ?? 30_000;
    const pollIntervalMs = options.pollIntervalMs ?? 1_500;
    const deadline = this.http.now() + timeoutMs;

    while (true) {
      const resp = await this.listMessages<
        Track1MessageSummary[] | { messages?: Track1MessageSummary[]; data?: Track1MessageSummary[] }
      >(accountId, undefined, options);

      const list: Track1MessageSummary[] = Array.isArray(resp)
        ? resp
        : Array.isArray(resp?.messages)
          ? resp.messages
          : Array.isArray(resp?.data)
            ? resp.data
            : [];

      const match = list.find((m) => {
        if (
          options.subject &&
          !(m.subject ?? "").toLowerCase().includes(options.subject.toLowerCase())
        ) {
          return false;
        }
        if (
          options.from &&
          !(m.from || m.sender || "")
            .toLowerCase()
            .includes(options.from.toLowerCase())
        ) {
          return false;
        }
        return true;
      });

      if (match) {
        return match;
      }

      const remaining = deadline - this.http.now();
      if (remaining <= 0) {
        return null;
      }

      await this.http.sleep(Math.min(pollIntervalMs, remaining), options.signal);
    }
  }
}

/**
 * Mailboxes API: `/api/v2/user/*`.
 */
export class Track1UserNamespace {
  private readonly http: HttpTransport;
  constructor(http: HttpTransport) {
    this.http = http;
  }

  me<T = Record<string, unknown>>(options?: RequestOptions): Promise<T> {
    return this.http.requestJson<T>({
      method: "GET",
      path: "/user/me",
      options,
    });
  }

  listAccounts<T = Track1UserAccountsResponse>(options?: RequestOptions): Promise<T> {
    return this.http.requestJson<T>({
      method: "GET",
      path: "/user/accounts",
      options,
    });
  }

  listDomains<T = unknown>(options?: RequestOptions): Promise<T> {
    return this.http.requestJson<T>({
      method: "GET",
      path: "/user/domains",
      options,
    });
  }

  /** @deprecated Use `client.webhooks.list()` (`/api/v2/webhooks`) instead. */
  listWebhooks<T = unknown>(options?: RequestOptions): Promise<T> {
    return this.http.requestJson<T>({
      method: "GET",
      path: "/user/webhooks",
      options,
    });
  }

  /** @deprecated Use `client.tokens.list()` (`/api/v2/tokens`) instead. */
  listTokens<T = unknown>(options?: RequestOptions): Promise<T> {
    return this.http.requestJson<T>({
      method: "GET",
      path: "/user/tokens",
      options,
    });
  }
}

/**
 * Mailboxes API: `/api/v2/history*`.
 */
export class Track1HistoryNamespace {
  private readonly http: HttpTransport;
  constructor(http: HttpTransport) {
    this.http = http;
  }

  listMailboxes<T = Track1HistoryListResponse>(
    params?: Track1HistoryListParams,
    options?: RequestOptions,
  ): Promise<T> {
    return this.http.requestJson<T>({
      method: "GET",
      path: "/history/mailboxes",
      query: params
        ? {
            page_size: params.page_size,
            cursor: params.cursor,
            q: params.q,
          }
        : undefined,
      options,
    });
  }

  switchMailbox<T = unknown>(
    accountId: string,
    options?: RequestOptions,
  ): Promise<T> {
    return this.http.requestJson<T>({
      method: "POST",
      path: `/history/mailboxes/${enc(accountId)}/switch`,
      options,
    });
  }
}

/**
 * Mailboxes API: `/api/v2/token`.
 */
export class Track1TokenNamespace {
  private readonly http: HttpTransport;
  constructor(http: HttpTransport) {
    this.http = http;
  }

  exchange(
    body: Track1TokenRequest,
    options?: RequestOptions,
  ): Promise<Track1TokenResponse> {
    return this.http.requestJson<Track1TokenResponse>({
      method: "POST",
      path: "/token",
      body,
      options,
    });
  }
}

/**
 * Unified API Tokens namespace (`/api/v2/tokens*`).
 */
export class TokensNamespace {
  private readonly http: HttpTransport;
  constructor(http: HttpTransport) {
    this.http = http;
  }

  /** `GET /tokens` — List active unified `td_` API tokens. */
  list(options?: RequestOptions): Promise<TokenListResponse> {
    return this.http.requestJson<TokenListResponse>({
      method: "GET",
      path: "/tokens",
      options,
    });
  }

  /** `GET /tokens/{id}` — Fetch metadata for a single `td_` token. */
  get(id: string, options?: RequestOptions): Promise<TokenDto> {
    return this.http.requestJson<TokenDto>({
      method: "GET",
      path: `/tokens/${enc(id)}`,
      options,
    });
  }

  /** `POST /tokens` — Create a unified `td_` token (`personal_full` or `catchall_scoped`). */
  create(
    body: CreateTokenRequest,
    options?: RequestOptions,
  ): Promise<CreateTokenResponse> {
    if (body.scope !== undefined &&
        (body.access_mode === "personal_full" || !["read", "write", "admin"].includes(body.scope))) {
      return Promise.reject(new TypeError("scope requires catchall_scoped and read, write or admin"));
    }
    return this.http.requestJson<CreateTokenResponse>({
      method: "POST",
      path: "/tokens",
      body,
      options,
    });
  }

  /** `DELETE /tokens/{id}` — Revoke a `td_` token. */
  delete(id: string, options?: RequestOptions): Promise<void> {
    return this.http.requestVoid({
      method: "DELETE",
      path: `/tokens/${enc(id)}`,
      options,
    });
  }
}

/**
 * Unified Outbound Webhooks namespace (`/api/v2/webhooks*`).
 */
export class WebhooksNamespace {
  private readonly http: HttpTransport;
  constructor(http: HttpTransport) {
    this.http = http;
  }

  /** `GET /webhooks` — List unified outbound webhooks across Mailboxes and Catch-All. */
  list(options?: RequestOptions): Promise<UnifiedWebhookListResponse> {
    return this.http.requestJson<UnifiedWebhookListResponse>({
      method: "GET",
      path: "/webhooks",
      options,
    });
  }

  /** `GET /webhooks/{id}` — Get a single outbound webhook. */
  get(id: string, options?: RequestOptions): Promise<UnifiedWebhookDto> {
    return this.http.requestJson<UnifiedWebhookDto>({
      method: "GET",
      path: `/webhooks/${enc(id)}`,
      options,
    });
  }

  /** `POST /webhooks` — Create an outbound webhook (returns one-time `signing_secret` for HTTP). */
  create(
    body: CreateWebhookRequest,
    options?: RequestOptions,
  ): Promise<WebhookSecretResponse> {
    return this.http.requestJson<WebhookSecretResponse>({
      method: "POST",
      path: "/webhooks",
      body,
      options,
    });
  }

  /** `PUT /webhooks/{id}` — Update an outbound webhook. */
  update(
    id: string,
    body: UpdateWebhookRequest,
    options?: RequestOptions,
  ): Promise<UnifiedWebhookDto> {
    return this.http.requestJson<UnifiedWebhookDto>({
      method: "PUT",
      path: `/webhooks/${enc(id)}`,
      body,
      options,
    });
  }

  /** `DELETE /webhooks/{id}` — Delete an outbound webhook. */
  delete(id: string, options?: RequestOptions): Promise<void> {
    return this.http.requestVoid({
      method: "DELETE",
      path: `/webhooks/${enc(id)}`,
      options,
    });
  }

  /** `POST /webhooks/{id}/rotate` — Rotate HMAC-SHA256 signing secret (HTTP endpoints only). */
  rotate(id: string, options?: RequestOptions): Promise<WebhookSecretResponse> {
    return this.http.requestJson<WebhookSecretResponse>({
      method: "POST",
      path: `/webhooks/${enc(id)}/rotate`,
      options,
    });
  }

  /** `POST /webhooks/{id}/enable` — Enable an outbound webhook and reset failure count. */
  enable(id: string, options?: RequestOptions): Promise<UnifiedWebhookDto> {
    return this.http.requestJson<UnifiedWebhookDto>({
      method: "POST",
      path: `/webhooks/${enc(id)}/enable`,
      options,
    });
  }

  /** `POST /webhooks/{id}/disable` — Disable an outbound webhook. */
  disable(id: string, options?: RequestOptions): Promise<UnifiedWebhookDto> {
    return this.http.requestJson<UnifiedWebhookDto>({
      method: "POST",
      path: `/webhooks/${enc(id)}/disable`,
      options,
    });
  }

  /** `GET /webhooks/{id}/deliveries` — List recent outbound webhook deliveries. */
  listDeliveries(
    id: string,
    options?: RequestOptions,
  ): Promise<WebhookDeliveriesResponse> {
    return this.http.requestJson<WebhookDeliveriesResponse>({
      method: "GET",
      path: `/webhooks/${enc(id)}/deliveries`,
      options,
    });
  }

  /** `POST /webhooks/{id}/test` — Send a synchronous 5s-timeout test ping. */
  test(id: string, options?: RequestOptions): Promise<TestWebhookResponse> {
    return this.http.requestJson<TestWebhookResponse>({
      method: "POST",
      path: `/webhooks/${enc(id)}/test`,
      options,
    });
  }
}

/**
 * Mail.td API v2 Client.
 *
 * Accepts either a unified `td_` token string or a `MailTDOptions` object.
 * Defaults to `https://api.mail.td/api/v2`.
 */
export class MailTD {
  readonly baseUrl: string;
  readonly catchall: CatchAllNamespace;
  readonly tokens: TokensNamespace;
  readonly webhooks: WebhooksNamespace;
  readonly systemDomains: Track1SystemDomainsNamespace;
  readonly accounts: Track1AccountsNamespace;
  readonly user: Track1UserNamespace;
  readonly history: Track1HistoryNamespace;
  readonly token: Track1TokenNamespace;
  private readonly http: HttpTransport;

  constructor(tokenOrOptions?: string | MailTDOptions) {
    const options: MailTDOptions =
      typeof tokenOrOptions === "string"
        ? { token: tokenOrOptions }
        : (tokenOrOptions ?? {});
    this.http = new HttpTransport(options);
    this.baseUrl = this.http.baseUrl;
    this.tokens = new TokensNamespace(this.http);
    this.catchall = new CatchAllNamespace(this.http, this.tokens);
    this.webhooks = new WebhooksNamespace(this.http);
    this.systemDomains = new Track1SystemDomainsNamespace(this.http);
    this.accounts = new Track1AccountsNamespace(this.http);
    this.user = new Track1UserNamespace(this.http);
    this.history = new Track1HistoryNamespace(this.http);
    this.token = new Track1TokenNamespace(this.http);
  }

  // ── Mailboxes Top-Level Convenience Methods ──────────────────────────────────

  /** Create a random system mailbox, solving proof of work for guests only. */
  async quick(
    { signal, timeoutMs, tenantId }: Pick<RequestOptions, "signal" | "timeoutMs" | "tenantId"> = {},
  ): Promise<QuickMailbox> {
    const guest = this.http.token === undefined;
    if (!guest && !this.http.token.trim()) {
      throw new TypeError("MailTD token must be a nonempty string");
    }
    const options = { signal, timeoutMs, tenantId, retry: false };
    const domains = await this.systemDomains.listMetadata(options);
    const allowed = domains.filter(item => !guest || !item.pro_only);
    const domain = (allowed.find(item => item.default) ?? allowed[0])?.domain.trim().toLowerCase();
    if (!domain) throw new Error("No system domains available");

    const address = `${randomBytes(10).toString("hex")}@${domain}`;
    const password = quickPassword();
    const challenges = new Set<string>();
    let difficulty = 15;
    let challenge: string | undefined;
    for (;;) {
      const body: Track1CreateAccountRequest = { address, password };
      if (guest) {
        const t = Math.floor(this.http.now() / 1000);
        const n = await solveProof(address, t, difficulty, signal);
        body.pow = { t, n, d: difficulty, token: challenge };
      }
      const response = await this.http.requestResponse({
        method: "POST", path: "/accounts", body, options,
      });
      const result = await readJson<Record<string, unknown>>(response, signal);
      const token = result?.token;
      if (typeof token !== "string" || !token.trim() || challenges.has(token)) {
        throw new TypeError("Invalid mailbox response token");
      }
      if (result?.status !== "retry") {
        if (typeof result.id !== "string" || !result.id.trim() || result.address !== address) {
          throw new TypeError("Invalid mailbox creation response");
        }
        return { id: result.id, address, token, password };
      }

      const next = result.required_difficulty;
      if (!guest || response.status !== 200 || "id" in result || "address" in result ||
          typeof next !== "number" || !Number.isInteger(next) || next <= difficulty || next > 23) {
        throw new TypeError("Invalid mailbox proof challenge");
      }
      if (challenges.size >= 3) throw new Error("Mailbox proof challenge limit reached");
      challenges.add(token);
      challenge = token;
      difficulty = next;
      // A challenge consumes the server's one-second creation window.
      await this.http.sleep(1000, signal);
    }
  }

  listSystemDomains(options?: RequestOptions): Promise<Track1SystemDomainsResponse> {
    return this.systemDomains.list(options);
  }

  /** Include verified custom domains owned by the active Pro user. */
  async listAvailableDomains(options?: RequestOptions): Promise<{ domains: Track1MailboxDomain[] }> {
    const domains = await this.systemDomains.listMetadata(options);
    const authorization = new Headers(options?.headers).get("Authorization");
    const token = authorization?.replace(/^Bearer\s+/i, "") ?? this.http.token;
    if (!token?.startsWith("td_") && !token?.startsWith("tm_pro_")) return { domains };

    const me = await this.user.me(options);
    if (me.status !== "active" || me.downgraded !== false) return { domains };

    const own = await this.user.listDomains<{
      domains: { id?: string; domain: string; verify_status: string }[];
    }>(options);
    if (!Array.isArray(own?.domains)) throw new TypeError("Missing personal domains");
    const seen = new Set(domains.map(item => item.domain.toLowerCase()));
    for (const { id, domain, verify_status } of own.domains) {
      if (verify_status !== "verified") continue;
      if (typeof domain !== "string" || !domain) throw new TypeError("Invalid personal domain name");
      const key = domain.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        domains.push({ id, domain, custom: true });
      }
    }
    return { domains };
  }

  createMailbox<T = Track1CreateAccountResponse>(
    body: Track1CreateAccountRequest,
    options?: RequestOptions,
  ): Promise<T> {
    return this.accounts.create<T>(body, options);
  }

  listMailboxes<T = Track1UserAccountsResponse>(options?: RequestOptions): Promise<T> {
    return this.user.listAccounts<T>(options);
  }

  listMessages<T = Track1ListMessagesResponse>(
    accountId: string,
    params?: { page?: number },
    options?: RequestOptions,
  ): Promise<T> {
    return this.accounts.listMessages<T>(accountId, params, options);
  }

  getMessage<T = Track1MessageDetail>(
    accountId: string,
    messageId: string,
    options?: RequestOptions,
  ): Promise<T> {
    return this.accounts.getMessage<T>(accountId, messageId, options);
  }

  waitForEmail(
    accountId: string,
    options?: Track1WaitOptions,
  ): Promise<Track1MessageSummary | null> {
    return this.accounts.waitForEmail(accountId, options);
  }

  deleteMessage(
    accountId: string,
    messageId: string,
    options?: RequestOptions,
  ): Promise<void> {
    return this.accounts.deleteMessage(accountId, messageId, options);
  }

  deleteMailbox(accountId: string, options?: RequestOptions): Promise<void> {
    return this.accounts.delete(accountId, options);
  }

  /** @deprecated Use `client.webhooks.list()` (`/api/v2/webhooks`) instead. */
  listWebhooks<T = unknown>(options?: RequestOptions): Promise<T> {
    return this.user.listWebhooks<T>(options);
  }

  getUserMe<T = Record<string, unknown>>(
    options?: RequestOptions,
  ): Promise<T> {
    return this.user.me<T>(options);
  }

  exchangeToken(
    body: Track1TokenRequest,
    options?: RequestOptions,
  ): Promise<Track1TokenResponse> {
    return this.token.exchange(body, options);
  }
}
