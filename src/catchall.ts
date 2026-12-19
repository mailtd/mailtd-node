import { APIError, parseApiError } from "./errors.ts";
import { readEvents, StreamReadError } from "./stream.ts";
import type { TokensNamespace } from "./client.ts";
import {
  extractFilenameFromContentDisposition,
  parseWaitDurationMs,
  parseRetryDelayMs,
  type HttpTransport,
} from "./http.ts";
import type {
  AttachmentDownload,
  BillingPlanResponse,
  CreateDomainRequest,
  CreateInboundEndpointRequest,
  CreateRuleRequest,
  CreateTokenRequest,
  CreateTokenResponse,
  DeleteMessagesResponse,
  DomainDeleteResponse,
  DomainDto,
  DomainListResponse,
  DomainSwitchMode,
  DomainVerifyResponse,
  InboundEndpointDto,
  InboundEndpointListResponse,
  InboundEndpointSecretResponse,
  InboxListParams,
  InboxListResponse,
  InjectMessageRequest,
  InjectMessageResponse,
  InviteMemberRequest,
  LoadTestStatusResponse,
  MessageAttachmentsResponse,
  MessageDetailDto,
  MessageHeadersResponse,
  MessageLinksFullResponse,
  MessageLinksResponse,
  MessageRequestOptions,
  MessageSmtpLogResponse,
  MessageSummaryDto,
  RequestOptions,
  RotateInboundSecretRequest,
  RuleDeliveriesResponse,
  RuleDto,
  RuleListResponse,
  StreamMessage,
  StreamOptions,
  StartLoadTestRequest,
  StartLoadTestResponse,
  StopLoadTestResponse,
  SwitchDomainModeRequest,
  SwitchDomainModeResponse,
  TeamMemberDto,
  TeamMemberListResponse,
  TeamsResponse,
  TeamStatsResponse,
  TokenDto,
  TokenListResponse,
  UpdateMemberRoleRequest,
  UpdateRuleRequest,
  WaitForEmailParams,
  WorkspaceRole,
} from "./types.ts";

function enc(segment: string): string {
  return encodeURIComponent(segment);
}

function formatWaitDuration(wait: string | number | undefined): string {
  if (wait === undefined) {
    return "30s";
  }
  if (typeof wait === "number") {
    return `${Math.max(1, Math.round(wait))}s`;
  }
  return wait;
}

function buildInboxQuery(
  params?: InboxListParams,
): Record<string, string | number | boolean | undefined> {
  if (!params) {
    return {};
  }
  return {
    skip: params.skip,
    cursor: params.cursor,
    limit: params.limit,
    sort: params.sort,
    decode_subject: params.decode_subject,
    full: params.full,
    wait:
      params.wait !== undefined ? formatWaitDuration(params.wait) : undefined,
    delete: params.delete,
    tag: params.tag,
  };
}

function messageBasePath(
  domain: string,
  messageId: string,
  inbox?: string,
): string {
  if (inbox !== undefined && inbox.length > 0) {
    return `/domains/${enc(domain)}/inboxes/${enc(inbox)}/messages/${enc(messageId)}`;
  }
  return `/domains/${enc(domain)}/messages/${enc(messageId)}`;
}

/**
 * Private Catch-All v2 API namespace (`client.catchall`).
 *
 * Covers every authenticated Private Catch-All endpoint in `docs/openapi-v2.yaml`.
 * Intentionally excludes TOTP/2FA endpoints, domain `activate`, and unauthenticated
 * public scraping/streaming routes.
 */
export class CatchAllNamespace {
  private readonly http: HttpTransport;
  private readonly tokens: TokensNamespace;

  constructor(http: HttpTransport, tokens: TokensNamespace) {
    this.http = http;
    this.tokens = tokens;
  }

  // ── 1. Domains ─────────────────────────────────────────────────────────────

  /** `GET /domains` — List private domains. */
  listDomains(options?: RequestOptions): Promise<DomainListResponse> {
    return this.http.requestJson<DomainListResponse>({
      method: "GET",
      path: "/domains",
      options,
    });
  }

  /** `POST /domains` — Register a Plus custom domain. */
  createDomain(
    domainOrBody: string | CreateDomainRequest,
    options?: RequestOptions,
  ): Promise<DomainDto> {
    const body: CreateDomainRequest =
      typeof domainOrBody === "string"
        ? { domain: domainOrBody }
        : domainOrBody;
    return this.http.requestJson<DomainDto>({
      method: "POST",
      path: "/domains",
      body,
      options,
    });
  }

  /** `GET /domains/{domain}` — Fetch a single private domain's metadata. */
  getDomain(domain: string, options?: RequestOptions): Promise<DomainDto> {
    return this.http.requestJson<DomainDto>({
      method: "GET",
      path: `/domains/${enc(domain)}`,
      options,
    });
  }

  /** `POST /domains/{domain}/verify` — Trigger immediate MX + TXT verification. */
  verifyDomain(
    domain: string,
    options?: RequestOptions,
  ): Promise<DomainVerifyResponse> {
    return this.http.requestJson<DomainVerifyResponse>({
      method: "POST",
      path: `/domains/${enc(domain)}/verify`,
      options,
    });
  }

  /** `DELETE /domains/{domain}` — Delete a custom domain (hosted subdomain is immutable). */
  deleteDomain(
    domain: string,
    options?: RequestOptions,
  ): Promise<DomainDeleteResponse> {
    return this.http.requestJson<DomainDeleteResponse>({
      method: "DELETE",
      path: `/domains/${enc(domain)}`,
      options,
    });
  }

  /** `POST /domains/{domain}/switch-mode` — Switch a custom domain between `catchall` and `mailbox` modes. */
  switchDomainMode(
    domain: string,
    targetModeOrBody: DomainSwitchMode | SwitchDomainModeRequest,
    options?: RequestOptions,
  ): Promise<SwitchDomainModeResponse> {
    const body: SwitchDomainModeRequest =
      typeof targetModeOrBody === "string"
        ? { target_mode: targetModeOrBody }
        : targetModeOrBody;
    return this.http.requestJson<SwitchDomainModeResponse>({
      method: "POST",
      path: `/domains/${enc(domain)}/switch-mode`,
      body,
      options,
    });
  }

  // ── 2–4. Inboxes & Messages ────────────────────────────────────────────────

  /**
   * `GET /domains/{domain}/inboxes` or `GET /domains/{domain}/inboxes/{inbox}`.
   * Omit `inbox` (or pass `"*"`) to list messages across all inboxes on the domain.
   */
  listMessages(
    domain: string,
    inbox?: string,
    params?: InboxListParams,
    options?: RequestOptions,
  ): Promise<InboxListResponse> {
    const path =
      inbox !== undefined && inbox.length > 0
        ? `/domains/${enc(domain)}/inboxes/${enc(inbox)}`
        : `/domains/${enc(domain)}/inboxes`;
    const query = buildInboxQuery(params);
    let effectiveOptions = options;
    if (params?.wait !== undefined && options?.timeoutMs === undefined) {
      const waitMs = parseWaitDurationMs(formatWaitDuration(params.wait));
      if (waitMs > 0) {
        effectiveOptions = {
          ...options,
          timeoutMs: Math.max(this.http.defaultTimeoutMs, waitMs + 10_000),
        };
      }
    }
    return this.http.requestJson<InboxListResponse>({
      method: "GET",
      path,
      query,
      options: effectiveOptions,
    });
  }

  /** Subscribe to private inbox summaries. Breaking the loop releases the connection. */
  async *streamMessages(
    domain: string,
    inbox?: string,
    options: StreamOptions = {},
  ): AsyncGenerator<StreamMessage> {
    const path = `/domains/${enc(domain)}/stream` + (inbox ? `/${enc(inbox)}` : "");
    const seen = new Set<string>();
    const remember = (id: string) => {
      if (seen.has(id)) return false;
      if (seen.size === 512) seen.delete(seen.values().next().value!);
      seen.add(id);
      return true;
    };
    const { signal } = options;
    let connected = false;
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      let delay = parseRetryDelayMs(new Headers(), attempt, this.http.maxRetryDelayMs);
      let failure: unknown = new Error("SSE disconnected");
      let response: Response | undefined;
      try {
        response = await this.http.requestResponse({
          method: "GET", path, options, accept: "text/event-stream", stream: true,
        });
      } catch (err) {
        signal?.throwIfAborted();
        if (!(err instanceof TypeError)) throw err;
        failure = err;
      }
      if (response && !response.ok) {
        delay = parseRetryDelayMs(response.headers, attempt, this.http.maxRetryDelayMs, () => this.http.now());
        failure = await parseApiError(response);
      } else if (response) {
        if (!response.body || !/^text\/event-stream(?:;|$)/i.test(response.headers.get("content-type") ?? "")) {
          await response.body?.cancel();
          throw new Error("Expected text/event-stream");
        }
        const reader = response.body.getReader();
        let cancellation: Promise<void> | undefined;
        const abort = () => {
          cancellation = reader.cancel(signal?.reason).catch(() => {
            // An errored reader is already closed.
          });
        };
        signal?.addEventListener("abort", abort, { once: true });
        try {
          signal?.throwIfAborted();
          if (connected && options.backfill) {
            const { msgs } = await this.listMessages(domain, inbox, { limit: 50, sort: "descending" }, options);
            for (const m of msgs.reverse()) {
              signal?.throwIfAborted();
              if (remember(m.id)) yield {
                id: m.id, domain_id: m.domain_id, local_part: m.to, sender: m.from,
                subject: m.subject, raw_size: m.raw_size, tags: m.tags,
              };
            }
          }
          connected = true;
          for await (const { event, data } of readEvents(reader)) {
            signal?.throwIfAborted();
            if (event === "reconnect") {
              if (Number.isFinite(data.retry_ms) && data.retry_ms >= 0) {
                delay = Math.min(this.http.maxRetryDelayMs, data.retry_ms);
              }
              break;
            }
            if (event === "error" || event === "quota_exceeded") {
              throw new APIError(200, data.error ?? event, data.message ?? event);
            }
            if (event === "message") {
              if (typeof data.id !== "string" || !data.id) throw new Error("Missing SSE message id");
              if (remember(data.id)) yield data;
            }
          }
        } catch (err) {
          if (!(err instanceof StreamReadError)) throw err;
          failure = err;
        } finally {
          signal?.removeEventListener("abort", abort);
          if (!cancellation) abort();
          await cancellation;
          reader.releaseLock();
        }
      }
      signal?.throwIfAborted();
      if (attempt >= this.http.maxRetries) throw failure;
      await this.http.sleep(delay, signal);
    }
  }

  /**
   * Keyset-paginated async generator yielding every `MessageSummaryDto` across
   * pages using `next_cursor` (never uses offset `skip`).
   */
  async *iterateMessages(
    domain: string,
    inbox?: string,
    params?: Omit<InboxListParams, "skip">,
    options?: RequestOptions,
  ): AsyncGenerator<MessageSummaryDto, void, undefined> {
    let cursor: string | undefined = params?.cursor;
    const seenCursors = new Set<string>();

    while (true) {
      const page = await this.listMessages(
        domain,
        inbox,
        {
          ...params,
          cursor,
        },
        options,
      );

      for (const msg of page.msgs) {
        yield msg;
      }

      const nextCursor = page.next_cursor ?? undefined;
      if (!nextCursor || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
  }

  /**
   * Long-polls `GET /domains/{domain}/inboxes[/{inbox}]?wait=<duration>` until
   * a matching message arrives or the server wait window elapses.
   */
  waitForEmail(
    domain: string,
    inbox?: string,
    params?: WaitForEmailParams,
    options?: RequestOptions,
  ): Promise<InboxListResponse> {
    const waitValue = formatWaitDuration(params?.wait);
    return this.listMessages(
      domain,
      inbox,
      {
        ...params,
        wait: waitValue,
      },
      options,
    );
  }

  /**
   * `POST /domains/{domain}/inboxes/{inbox}` — Inject an email directly into a
   * private inbox as structured JSON (`InjectMessageRequest`) or raw RFC 5322
   * (`string | Uint8Array` sent with `Content-Type: message/rfc822`).
   */
  injectEmail(
    domain: string,
    inbox: string,
    payload: InjectMessageRequest | string | Uint8Array,
    options?: RequestOptions,
  ): Promise<InjectMessageResponse> {
    const path = `/domains/${enc(domain)}/inboxes/${enc(inbox)}`;
    if (typeof payload === "string" || payload instanceof Uint8Array) {
      return this.http.requestJson<InjectMessageResponse>({
        method: "POST",
        path,
        rawBody: payload,
        contentType: "message/rfc822",
        options,
      });
    }
    return this.http.requestJson<InjectMessageResponse>({
      method: "POST",
      path,
      body: payload,
      contentType: "application/json",
      options,
    });
  }

  /** `GET /domains/{domain}[/inboxes/{inbox}]/messages/{id}` — Full message detail. */
  getMessage(
    domain: string,
    messageId: string,
    options?: MessageRequestOptions,
  ): Promise<MessageDetailDto> {
    return this.http.requestJson<MessageDetailDto>({
      method: "GET",
      path: messageBasePath(domain, messageId, options?.inbox),
      query: options?.delete ? { delete: options.delete } : undefined,
      options,
    });
  }

  /** `GET .../messages/{id}/headers` — Parsed RFC 5322 headers. */
  getHeaders(
    domain: string,
    messageId: string,
    options?: MessageRequestOptions,
  ): Promise<MessageHeadersResponse> {
    return this.http.requestJson<MessageHeadersResponse>({
      method: "GET",
      path: `${messageBasePath(domain, messageId, options?.inbox)}/headers`,
      options,
    });
  }

  /** `GET .../messages/{id}/links` — Extracted URLs from message body. */
  getLinks(
    domain: string,
    messageId: string,
    options?: MessageRequestOptions,
  ): Promise<MessageLinksResponse> {
    return this.http.requestJson<MessageLinksResponse>({
      method: "GET",
      path: `${messageBasePath(domain, messageId, options?.inbox)}/links`,
      options,
    });
  }

  /** `GET .../messages/{id}/linksfull` — Extracted URLs with anchor text. */
  getLinksFull(
    domain: string,
    messageId: string,
    options?: MessageRequestOptions,
  ): Promise<MessageLinksFullResponse> {
    return this.http.requestJson<MessageLinksFullResponse>({
      method: "GET",
      path: `${messageBasePath(domain, messageId, options?.inbox)}/linksfull`,
      options,
    });
  }

  /** `GET .../messages/{id}/smtplog` — SMTP transaction transcript. */
  getSmtpLog(
    domain: string,
    messageId: string,
    options?: MessageRequestOptions,
  ): Promise<MessageSmtpLogResponse> {
    return this.http.requestJson<MessageSmtpLogResponse>({
      method: "GET",
      path: `${messageBasePath(domain, messageId, options?.inbox)}/smtplog`,
      options,
    });
  }

  /** `GET .../messages/{id}/text` — Extracted text representation. */
  getText(
    domain: string,
    messageId: string,
    options?: MessageRequestOptions,
  ): Promise<string> {
    return this.http.requestText({
      method: "GET",
      path: `${messageBasePath(domain, messageId, options?.inbox)}/text`,
      accept: "text/plain",
      options,
    });
  }

  /** `GET .../messages/{id}/textplain` — Plain-text body part. */
  getTextPlain(
    domain: string,
    messageId: string,
    options?: MessageRequestOptions,
  ): Promise<string> {
    return this.http.requestText({
      method: "GET",
      path: `${messageBasePath(domain, messageId, options?.inbox)}/textplain`,
      accept: "text/plain",
      options,
    });
  }

  /** `GET .../messages/{id}/texthtml` — HTML body part. */
  getTextHtml(
    domain: string,
    messageId: string,
    options?: MessageRequestOptions,
  ): Promise<string> {
    return this.http.requestText({
      method: "GET",
      path: `${messageBasePath(domain, messageId, options?.inbox)}/texthtml`,
      accept: "text/html",
      options,
    });
  }

  /** `GET .../messages/{id}/raw` — Raw RFC 5322 `.eml` bytes. */
  async getRaw(
    domain: string,
    messageId: string,
    options?: MessageRequestOptions,
  ): Promise<Uint8Array> {
    const { data } = await this.http.requestBytes({
      method: "GET",
      path: `${messageBasePath(domain, messageId, options?.inbox)}/raw`,
      accept: "message/rfc822",
      options,
    });
    return data;
  }

  /** `GET .../messages/{id}/attachments` — Attachment manifest list. */
  listAttachments(
    domain: string,
    messageId: string,
    options?: MessageRequestOptions,
  ): Promise<MessageAttachmentsResponse> {
    return this.http.requestJson<MessageAttachmentsResponse>({
      method: "GET",
      path: `${messageBasePath(domain, messageId, options?.inbox)}/attachments`,
      options,
    });
  }

  /** `GET .../messages/{id}/attachments/{att_id}` — Stream decoded attachment bytes. */
  async downloadAttachment(
    domain: string,
    messageId: string,
    attId: string,
    options?: MessageRequestOptions,
  ): Promise<AttachmentDownload> {
    const { data, headers } = await this.http.requestBytes({
      method: "GET",
      path: `${messageBasePath(domain, messageId, options?.inbox)}/attachments/${enc(attId)}`,
      accept: "application/octet-stream, */*",
      options,
    });
    const contentDisposition = headers.get("content-disposition");
    return {
      data,
      contentType: headers.get("content-type") ?? "application/octet-stream",
      contentDisposition,
      filename: extractFilenameFromContentDisposition(contentDisposition),
    };
  }

  /** `DELETE .../messages/{id}` — Delete a single message. */
  deleteMessage(
    domain: string,
    messageId: string,
    options?: MessageRequestOptions,
  ): Promise<DeleteMessagesResponse> {
    return this.http.requestJson<DeleteMessagesResponse>({
      method: "DELETE",
      path: messageBasePath(domain, messageId, options?.inbox),
      options,
    });
  }

  /** `DELETE /domains/{domain}/inboxes/{inbox}` — Delete all messages in an inbox. */
  deleteInbox(
    domain: string,
    inbox: string,
    options?: RequestOptions,
  ): Promise<DeleteMessagesResponse> {
    return this.http.requestJson<DeleteMessagesResponse>({
      method: "DELETE",
      path: `/domains/${enc(domain)}/inboxes/${enc(inbox)}`,
      options,
    });
  }

  /** `DELETE /domains/{domain}/inboxes` — Clear all messages across a domain. */
  deleteAllInboxes(
    domain: string,
    options?: RequestOptions,
  ): Promise<DeleteMessagesResponse> {
    return this.http.requestJson<DeleteMessagesResponse>({
      method: "DELETE",
      path: `/domains/${enc(domain)}/inboxes`,
      options,
    });
  }

  // ── 5. Routing Rules ───────────────────────────────────────────────────────

  /** `GET /domains/{domain}/rules` — List routing rules for a domain. */
  listRules(domain: string, options?: RequestOptions): Promise<RuleListResponse> {
    return this.http.requestJson<RuleListResponse>({
      method: "GET",
      path: `/domains/${enc(domain)}/rules`,
      options,
    });
  }

  /** `GET /domains/{domain}/rules/{id}` — Get a single routing rule. */
  getRule(
    domain: string,
    ruleId: string,
    options?: RequestOptions,
  ): Promise<RuleDto> {
    return this.http.requestJson<RuleDto>({
      method: "GET",
      path: `/domains/${enc(domain)}/rules/${enc(ruleId)}`,
      options,
    });
  }

  /** `POST /domains/{domain}/rules` — Create a routing rule. */
  createRule(
    domain: string,
    body: CreateRuleRequest,
    options?: RequestOptions,
  ): Promise<RuleDto> {
    return this.http.requestJson<RuleDto>({
      method: "POST",
      path: `/domains/${enc(domain)}/rules`,
      body,
      options,
    });
  }

  /** `PUT /domains/{domain}/rules/{id}` — Update a routing rule. */
  updateRule(
    domain: string,
    ruleId: string,
    body: UpdateRuleRequest,
    options?: RequestOptions,
  ): Promise<RuleDto> {
    return this.http.requestJson<RuleDto>({
      method: "PUT",
      path: `/domains/${enc(domain)}/rules/${enc(ruleId)}`,
      body,
      options,
    });
  }

  /** `DELETE /domains/{domain}/rules/{id}` — Delete a routing rule. */
  deleteRule(
    domain: string,
    ruleId: string,
    options?: RequestOptions,
  ): Promise<void> {
    return this.http.requestVoid({
      method: "DELETE",
      path: `/domains/${enc(domain)}/rules/${enc(ruleId)}`,
      options,
    });
  }

  /** `POST /domains/{domain}/rules/{id}/enable` — Enable a routing rule & reset failures. */
  enableRule(
    domain: string,
    ruleId: string,
    options?: RequestOptions,
  ): Promise<RuleDto> {
    return this.http.requestJson<RuleDto>({
      method: "POST",
      path: `/domains/${enc(domain)}/rules/${enc(ruleId)}/enable`,
      options,
    });
  }

  /** `POST /domains/{domain}/rules/{id}/disable` — Disable a routing rule. */
  disableRule(
    domain: string,
    ruleId: string,
    options?: RequestOptions,
  ): Promise<RuleDto> {
    return this.http.requestJson<RuleDto>({
      method: "POST",
      path: `/domains/${enc(domain)}/rules/${enc(ruleId)}/disable`,
      options,
    });
  }

  /** `GET /domains/{domain}/rules/{id}/deliveries` — Fetch last 50 delivery logs. */
  listRuleDeliveries(
    domain: string,
    ruleId: string,
    options?: RequestOptions,
  ): Promise<RuleDeliveriesResponse> {
    return this.http.requestJson<RuleDeliveriesResponse>({
      method: "GET",
      path: `/domains/${enc(domain)}/rules/${enc(ruleId)}/deliveries`,
      options,
    });
  }

  // ── 6. Inbound Webhooks ────────────────────────────────────────────────────

  /** `GET /inbound-endpoints` — List private inbound webhook endpoints. */
  listInboundEndpoints(
    options?: RequestOptions,
  ): Promise<InboundEndpointListResponse> {
    return this.http.requestJson<InboundEndpointListResponse>({
      method: "GET",
      path: "/inbound-endpoints",
      options,
    });
  }

  /** `GET /inbound-endpoints/{id}` — Get inbound endpoint metadata. */
  getInboundEndpoint(
    id: string,
    options?: RequestOptions,
  ): Promise<InboundEndpointDto> {
    return this.http.requestJson<InboundEndpointDto>({
      method: "GET",
      path: `/inbound-endpoints/${enc(id)}`,
      options,
    });
  }

  /** `POST /inbound-endpoints` — Create a private inbound webhook endpoint. */
  createInboundEndpoint(
    body: CreateInboundEndpointRequest,
    options?: RequestOptions,
  ): Promise<InboundEndpointSecretResponse> {
    return this.http.requestJson<InboundEndpointSecretResponse>({
      method: "POST",
      path: "/inbound-endpoints",
      body,
      options,
    });
  }

  /** `POST /inbound-endpoints/{id}/rotate` — Rotate HMAC signing secret (`generic` endpoints only). */
  rotateInboundEndpoint(
    id: string,
    body?: RotateInboundSecretRequest,
    options?: RequestOptions,
  ): Promise<InboundEndpointSecretResponse>;
  rotateInboundEndpoint(
    id: string,
    options?: RequestOptions,
  ): Promise<InboundEndpointSecretResponse>;
  rotateInboundEndpoint(
    id: string,
    bodyOrOptions?: RotateInboundSecretRequest | RequestOptions,
    maybeOptions?: RequestOptions,
  ): Promise<InboundEndpointSecretResponse> {
    let body: RotateInboundSecretRequest | undefined;
    let options: RequestOptions | undefined = maybeOptions;
    if (maybeOptions !== undefined) {
      body = bodyOrOptions as RotateInboundSecretRequest | undefined;
    } else if (bodyOrOptions !== undefined) {
      if ("signing_secret" in bodyOrOptions) {
        body = bodyOrOptions;
      } else {
        options = bodyOrOptions as RequestOptions;
      }
    }
    return this.http.requestJson<InboundEndpointSecretResponse>({
      method: "POST",
      path: `/inbound-endpoints/${enc(id)}/rotate`,
      body: body?.signing_secret !== undefined ? body : undefined,
      options,
    });
  }

  /** `DELETE /inbound-endpoints/{id}` — Delete an inbound webhook endpoint. */
  deleteInboundEndpoint(id: string, options?: RequestOptions): Promise<void> {
    return this.http.requestVoid({
      method: "DELETE",
      path: `/inbound-endpoints/${enc(id)}`,
      options,
    });
  }

  // ── 7. Unified `td_` API Tokens (delegated compat alias) ───────────────────

  /** `GET /tokens` — List active unified `td_` API tokens. */
  listTokens(options?: RequestOptions): Promise<TokenListResponse> {
    return this.tokens.list(options);
  }

  /** `GET /tokens/{id}` — Fetch metadata for a single `td_` token. */
  getToken(id: string, options?: RequestOptions): Promise<TokenDto> {
    return this.tokens.get(id, options);
  }

  /** `POST /tokens` — Create a unified `td_` token (plaintext returned once). */
  createToken(
    body: CreateTokenRequest,
    options?: RequestOptions,
  ): Promise<CreateTokenResponse> {
    return this.tokens.create(body, options);
  }

  /** `DELETE /tokens/{id}` — Revoke a `td_` token. */
  deleteToken(id: string, options?: RequestOptions): Promise<void> {
    return this.tokens.delete(id, options);
  }

  // ── 8. Teams, Billing, Stats & Load Testing ────────────────────────────────

  /** `GET /teams` — List active workspaces and pending invitations. */
  listTeams(options?: RequestOptions): Promise<TeamsResponse> {
    return this.http.requestJson<TeamsResponse>({
      method: "GET",
      path: "/teams",
      options,
    });
  }

  /** `GET /team/members` — List members and pending invitations in active workspace. */
  listMembers(options?: RequestOptions): Promise<TeamMemberListResponse> {
    return this.http.requestJson<TeamMemberListResponse>({
      method: "GET",
      path: "/team/members",
      options,
    });
  }

  /** `POST /team/members` — Invite a team member by email. */
  inviteMember(
    body: InviteMemberRequest,
    options?: RequestOptions,
  ): Promise<TeamMemberDto> {
    return this.http.requestJson<TeamMemberDto>({
      method: "POST",
      path: "/team/members",
      body,
      options,
    });
  }

  /** `PATCH /team/members/{id}` — Update a team member's workspace role. */
  updateMemberRole(
    id: string,
    roleOrBody: WorkspaceRole | UpdateMemberRoleRequest,
    options?: RequestOptions,
  ): Promise<TeamMemberDto> {
    const body: UpdateMemberRoleRequest =
      typeof roleOrBody === "string" ? { role: roleOrBody } : roleOrBody;
    return this.http.requestJson<TeamMemberDto>({
      method: "PATCH",
      path: `/team/members/${enc(id)}`,
      body,
      options,
    });
  }

  /** `DELETE /team/members/{id}` — Remove a team member or cancel invitation. */
  removeMember(id: string, options?: RequestOptions): Promise<void> {
    return this.http.requestVoid({
      method: "DELETE",
      path: `/team/members/${enc(id)}`,
      options,
    });
  }

  /** `GET /billing/plan` — Read account tier, workspace plan, limits, and usage. */
  getBillingPlan(options?: RequestOptions): Promise<BillingPlanResponse> {
    return this.http.requestJson<BillingPlanResponse>({
      method: "GET",
      path: "/billing/plan",
      options,
    });
  }

  /** `GET /team/stats` — Fetch up to 30 days of daily Catch-All usage stats. */
  getTeamStats(
    days?: number,
    options?: RequestOptions,
  ): Promise<TeamStatsResponse> {
    return this.http.requestJson<TeamStatsResponse>({
      method: "GET",
      path: "/team/stats",
      query: days !== undefined ? { days } : undefined,
      options,
    });
  }

  /** `POST /domains/{domain}/load-test/start` — Start an Email Load Test session. */
  startLoadTest(
    domain: string,
    durationMinutesOrBody: number | StartLoadTestRequest,
    options?: RequestOptions,
  ): Promise<StartLoadTestResponse> {
    const body: StartLoadTestRequest =
      typeof durationMinutesOrBody === "number"
        ? { duration_minutes: durationMinutesOrBody }
        : durationMinutesOrBody;
    return this.http.requestJson<StartLoadTestResponse>({
      method: "POST",
      path: `/domains/${enc(domain)}/load-test/start`,
      body,
      options,
    });
  }

  /** `GET /domains/{domain}/load-test/status` — Read load test percentiles & throughput. */
  getLoadTestStatus(
    domain: string,
    options?: RequestOptions,
  ): Promise<LoadTestStatusResponse> {
    return this.http.requestJson<LoadTestStatusResponse>({
      method: "GET",
      path: `/domains/${enc(domain)}/load-test/status`,
      options,
    });
  }

  /** `POST /domains/{domain}/load-test/stop` — Stop an active load test session. */
  stopLoadTest(
    domain: string,
    options?: RequestOptions & { session_id?: string },
  ): Promise<StopLoadTestResponse> {
    return this.http.requestJson<StopLoadTestResponse>({
      method: "POST",
      path: `/domains/${enc(domain)}/load-test/stop`,
      query: options?.session_id ? { session_id: options.session_id } : undefined,
      options,
    });
  }
}
