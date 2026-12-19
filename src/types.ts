// Mail.td API v2 TypeScript Contracts (generated from docs/openapi-v2.yaml, v4.7)

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type SleepFn = (ms: number, signal?: AbortSignal) => Promise<void>;

export interface MailTDOptions {
  /** Unified `td_` API token (`personal_full` or `catchall_scoped`; also accepts legacy `tm_pro_`). */
  token?: string;
  /** API v2 base URL (defaults to `https://api.mail.td/api/v2`). */
  baseUrl?: string;
  /** Use an already-routed gateway path verbatim, without appending /api/v2. */
  exactBaseUrl?: boolean;
  /** Retries for read-only requests on HTTP 429/503, or stream reconnects (default: 3). */
  maxRetries?: number;
  /** Default request timeout in milliseconds (default: 30000). */
  timeoutMs?: number;
  /** Maximum backoff delay in milliseconds when retrying (default: 60000). */
  maxRetryDelayMs?: number;
  /** Optional `X-Tenant-Id` workspace switcher header value. */
  tenantId?: number | string;
  /** Custom Fetch API implementation (defaults to global `fetch`). */
  fetch?: FetchLike;
  /** Injectable sleep function for deterministic backoff testing. */
  sleep?: SleepFn;
  /** Injectable clock function (epoch ms) for deterministic HTTP-date Retry-After testing. */
  now?: () => number;
}

export interface RequestOptions {
  /** Set to false to disable automatic retries for this read. */
  retry?: boolean;
  tenantId?: number | string;
  signal?: AbortSignal;
  timeoutMs?: number;
  headers?: Record<string, string>;
}

export interface ErrorEnvelope {
  error: string;
  message: string;
  request_id?: string;
  details?: Record<string, unknown>;
}

// ── Shared Enums ─────────────────────────────────────────────────────────────

export type AccountTier = "free" | "pro" | "plus" | "suspended";
export type PlanId = "free_trial" | "plus";
export type WorkspaceRole = "owner" | "admin" | "member" | "viewer";
export type TokenAccessMode = "personal_full" | "catchall_scoped";
export type TokenScope = "read" | "write" | "admin";
export type WebhookScope = "mailboxes" | "catchall";
export type WebhookKind = "http" | "slack";
export type DomainStatus =
  | "pending"
  | "active"
  | "read_only_suspended"
  | "deleting";
export type TeamMemberStatus = "pending" | "active" | "frozen";
export type PlusStatus =
  | "active"
  | "canceling"
  | "completed"
  | "past_due"
  | "paused"
  | "canceled"
  | "expired";
export type SortOrder = "ascending" | "descending";
export type RuleMatchType = "ALL" | "ANY" | "ALWAYS_MATCH";
export type RuleConditionField =
  | "to"
  | "from"
  | "subject"
  | "source_ip"
  | "header"
  | `header:${string}`;
export type RuleConditionOperation =
  | "EQUALS"
  | "PREFIX"
  | "CONTAINS"
  | "REGEX"
  | "CIDR";
export type RuleActionType = "DROP" | "TAG" | "WEBHOOK" | "CLICK_LINKS";
export type HmacProvider = "none" | "generic";

// ── 1. Domains ───────────────────────────────────────────────────────────────

export type DomainSwitchMode = "catchall" | "mailbox";

export interface DomainDnsRecordDto {
  type: string;
  host: string;
  value: string;
  priority?: number | null;
}

export interface DomainDto {
  domain_id: number;
  domain: string;
  status: DomainStatus;
  is_hosted_subdomain: boolean;
  verified_at?: string | null;
  verify_token?: string | null;
  dns_records?: DomainDnsRecordDto[] | null;
  created_at: string;
}

export interface SwitchDomainModeRequest {
  target_mode: DomainSwitchMode;
}

export interface SwitchDomainModeResponse {
  domain: string;
  mode: DomainSwitchMode;
  status: string;
  domain_id?: number | null;
  track1_domain_id?: string | null;
  deleted_messages?: number | null;
}

export interface CreateDomainRequest {
  domain: string;
}

export interface DomainListResponse {
  domains: DomainDto[];
  max_custom_domains: number;
  custom_domains_used: number;
}

export interface DomainVerifyResponse {
  domain: DomainDto;
  mx_verified: boolean;
  txt_verified: boolean;
}

export interface DomainDeleteResponse {
  domain: string;
  status: DomainStatus;
  deleted_messages: number;
  async_reap_scheduled: boolean;
}

// ── 2–4. Inboxes, Messages, Subresources & Deletion ──────────────────────────

export interface AttachmentManifestEntry {
  att_id: string;
  filename: string;
  content_type: string;
  content_disposition: string;
  decoded_size: number;
  part_body_offset?: number;
  part_body_len?: number;
  transfer_encoding?: string;
}

export interface MessageSummaryDto {
  id: string;
  domain_id: number;
  domain: string;
  to: string;
  from: string;
  subject: string;
  raw_size: number;
  time: string;
  tags?: string[];
  text_plain?: string | null;
  text_html?: string | null;
}

export interface MessageDetailDto {
  id: string;
  domain_id: number;
  domain: string;
  to: string;
  from: string;
  subject: string;
  raw_size: number;
  time: string;
  headers: Record<string, unknown>;
  text_plain?: string | null;
  text_html?: string | null;
  attachments: AttachmentManifestEntry[];
  tags?: string[];
}

export interface InboxListParams {
  skip?: number;
  cursor?: string;
  limit?: number;
  sort?: SortOrder;
  decode_subject?: boolean;
  full?: boolean;
  wait?: string | number;
  delete?: string;
  tag?: string;
}

export interface WaitForEmailParams extends Omit<InboxListParams, "wait"> {
  /** Server-side long-poll duration (e.g. `"30s"` or `30`; default `"30s"`). */
  wait?: string | number;
}

export interface InboxListResponse {
  domain: string;
  to: string;
  msgs: MessageSummaryDto[];
  next_cursor?: string | null;
}

export interface MessageRequestOptions extends RequestOptions {
  /** When set, routes to `/domains/{domain}/inboxes/{inbox}/messages/{id}*`. */
  inbox?: string;
  /** Optional `?delete=<duration>` on `getMessage` (write/admin token only). */
  delete?: string;
}

export interface MessageHeadersResponse {
  id: string;
  headers: Record<string, unknown>;
}

export interface MessageLinksResponse {
  id: string;
  links: string[];
}

export interface LinkFullEntry {
  link: string;
  text: string;
}

export interface MessageLinksFullResponse {
  id: string;
  links: LinkFullEntry[];
}

export interface MessageSmtpLogResponse {
  id: string;
  smtplog: string[];
}

export interface MessageAttachmentsResponse {
  id: string;
  attachments: AttachmentManifestEntry[];
}

export interface AttachmentDownload {
  data: Uint8Array;
  contentType: string;
  contentDisposition: string | null;
  filename: string | null;
}

export interface DeleteMessagesResponse {
  status: string;
  count: number;
}

// ── 5. HTTP Injection ────────────────────────────────────────────────────────

export interface InjectMessageRequest {
  from: string;
  subject: string;
  text?: string | null;
  html?: string | null;
  headers?: Record<string, unknown>;
}

export interface StreamMessage {
  id: string;
  domain_id: number;
  local_part: string;
  sender: string;
  subject: string;
  raw_size: number;
  tags?: string[];
}

export interface StreamOptions extends RequestOptions {
  /** After reconnect, also emit unseen messages from the newest 50 results. */
  backfill?: boolean;
}

export type InjectMessageResponse = {
  dropped: true;
  id?: never;
  status?: "dropped";
  domain?: string;
  to?: string;
} | {
  dropped?: false;
  status: string;
  id: string;
  domain: string;
  to: string;
};

// ── 6. Routing Rules ─────────────────────────────────────────────────────────

export interface RuleCondition {
  field: RuleConditionField;
  operation: RuleConditionOperation;
  value: string;
}

export interface RuleAction {
  action: RuleActionType;
  action_data?: Record<string, unknown> | string | string[];
}

export interface RuleDto {
  id: string;
  domain_id: number;
  name: string;
  priority: number;
  enabled: boolean;
  match_type: RuleMatchType;
  conditions: RuleCondition[];
  actions: RuleAction[];
  failure_count: number;
  last_error?: string | null;
  created_at: string;
  updated_at: string;
}

export interface RuleListResponse {
  rules: RuleDto[];
}

export interface CreateRuleRequest {
  name: string;
  priority?: number;
  enabled?: boolean;
  match_type: RuleMatchType;
  conditions?: RuleCondition[];
  actions: RuleAction[];
}

export interface UpdateRuleRequest {
  name?: string | null;
  priority?: number | null;
  enabled?: boolean | null;
  match_type?: RuleMatchType | null;
  conditions?: RuleCondition[] | null;
  actions?: RuleAction[] | null;
}

export interface RuleDeliveryLogEntry {
  msg_id: string;
  action: string;
  status: string;
  http_status?: number | null;
  error?: string | null;
  attempt: number;
  timestamp: string;
}

export interface RuleDeliveriesResponse {
  deliveries: RuleDeliveryLogEntry[];
}

// ── 7. Inbound Webhooks ──────────────────────────────────────────────────────

export interface CreateInboundEndpointRequest {
  domain_id: number;
  name?: string;
  hmac_provider?: HmacProvider;
  signing_secret?: string;
}

export interface RotateInboundSecretRequest {
  signing_secret?: string;
}

export interface InboundEndpointDto {
  id: string;
  domain_id: number;
  name: string;
  endpoint_id: string;
  hmac_provider: HmacProvider;
  enabled: boolean;
  has_secret: boolean;
  created_at: string;
  updated_at: string;
}

export interface InboundEndpointListResponse {
  endpoints: InboundEndpointDto[];
}

export interface InboundEndpointSecretResponse {
  endpoint: InboundEndpointDto;
  signing_secret?: string | null;
}

// ── 7b. Unified Outbound Webhooks (`/api/v2/webhooks*`) ──────────────────────

export interface UnifiedWebhookDto {
  id: string;
  scope: WebhookScope;
  kind: WebhookKind;
  name: string;
  url: string;
  events: string[];
  domain_id?: number | null;
  domain_name?: string | null;
  subscribe_all: boolean;
  enabled: boolean;
  status: string;
  failure_count: number;
  last_error?: string | null;
  last_triggered_at?: string | null;
  rule_count: number;
  created_at: string;
  updated_at: string;
}

export interface UnifiedWebhookListResponse {
  webhooks: UnifiedWebhookDto[];
  mailboxes_limit: number;
  mailboxes_used: number;
  catchall_limit: number;
  catchall_used: number;
  mailboxes_allowed: boolean;
}

export interface CreateWebhookRequest {
  scope: WebhookScope;
  kind?: WebhookKind | null;
  name?: string | null;
  url: string;
  events?: string[] | null;
  domain_id?: number | null;
  subscribe_all?: boolean | null;
}

export interface UpdateWebhookRequest {
  name?: string | null;
  url?: string | null;
  domain_id?: number | null;
  subscribe_all?: boolean | null;
  enabled?: boolean | null;
}

export interface WebhookSecretResponse {
  webhook: UnifiedWebhookDto;
  signing_secret?: string | null;
}

export interface WebhookDeliveryDto {
  id: string;
  event_type: string;
  event_id: string;
  status: string;
  status_code?: number | null;
  error?: string | null;
  attempt: number;
  duration_ms?: number | null;
  created_at: string;
}

export interface WebhookDeliveriesResponse {
  deliveries: WebhookDeliveryDto[];
}

export interface TestWebhookResponse {
  ok: boolean;
  status_code?: number | null;
  duration_ms: number;
  error?: string | null;
}

// ── 8. Teams, Members & Unified `td_` Tokens ─────────────────────────────────

export interface TeamWorkspaceSummary {
  tenant_id: number;
  plan_id: PlanId;
  role: WorkspaceRole;
  is_personal: boolean;
}

export interface PendingInvitationDto {
  id: string;
  tenant_id: number;
  role: WorkspaceRole;
  invited_email: string;
  created_at: string;
}

export interface TeamsResponse {
  active_teams: TeamWorkspaceSummary[];
  pending_invitations: PendingInvitationDto[];
}

export interface TeamMemberDto {
  id: string;
  user_id?: string | null;
  invited_email: string;
  role: WorkspaceRole;
  status: TeamMemberStatus;
  created_at: string;
}

export interface TeamMemberListResponse {
  members: TeamMemberDto[];
}

export interface InviteMemberRequest {
  email: string;
  role: WorkspaceRole;
}

export interface UpdateMemberRoleRequest {
  role: WorkspaceRole;
}

export interface CreateTokenRequest {
  name: string;
  access_mode?: TokenAccessMode | null;
  /** Only for catchall_scoped. Server default: admin. */
  scope?: TokenScope;
}

export interface TokenDto {
  id: string;
  name: string;
  access_mode: TokenAccessMode;
  scope: TokenScope;
  last_used_at?: string | null;
  created_at: string;
}

export interface TokenListResponse {
  tokens: TokenDto[];
}

export interface CreateTokenResponse {
  token_info: TokenDto;
  token: string;
}

// ── 9. Billing Plan, Stats & Load Testing ────────────────────────────────────

export interface BillingPlanLimitsDto {
  max_custom_domains: number;
  storage_limit_bytes: number;
  max_msg_size_bytes: number;
  daily_read_limit?: number | null;
  daily_receive_limit: number;
  smtp_rps_limit: number;
  api_rps_limit: number;
  max_seats: number;
}

export interface BillingPlanUsageDto {
  storage_used_bytes: number;
  daily_reads_used: number;
  daily_received: number;
  custom_domains_count: number;
  active_seats: number;
}

export interface BillingPlanResponse {
  account_tier: AccountTier | null;
  workspace_plan: PlanId;
  workspace_role?: WorkspaceRole | null;
  catchall_provisioned: boolean;
  plus_status?: PlusStatus | null;
  plus_paid_until?: string | null;
  plus_cancel_at_period_end: boolean;
  limits: BillingPlanLimitsDto;
  usage?: BillingPlanUsageDto | null;
}

export interface DailyStatPoint {
  date: string;
  received_count: number;
  dropped_count: number;
  injected_count: number;
  inbound_webhook_count: number;
  api_reads_count: number;
  webhook_deliveries_ok: number;
  webhook_deliveries_err: number;
  bytes_received: number;
}

export interface TeamStatsResponse {
  days: number;
  stats: DailyStatPoint[];
}

export interface StartLoadTestRequest {
  duration_minutes: number;
}

export interface LoadTestStatusResponse {
  session_id?: string;
  active: boolean;
  domain: string;
  recipient_prefix?: string | null;
  header_token?: string | null;
  total_messages: number;
  total_bytes: number;
  rps: number;
  latency_p50_ms: number;
  latency_p95_ms: number;
  latency_p99_ms: number;
  started_at?: string | null;
  expires_at?: string | null;
}

export interface StartLoadTestResponse extends LoadTestStatusResponse {
  session_id: string;
  target_prefix: string;
  token_header: string;
  recipient_prefix: string;
  header_token: string;
  max_duration_secs: number | null;
  max_rps?: number | null;
  max_msgs?: number | null;
  idle_timeout_secs?: number | null;
  started_at: string;
  expires_at: string;
}

export interface StopLoadTestResponse {
  stopped: boolean;
  final_status?: LoadTestStatusResponse | null;
}

// ── 10. Mailboxes API Types (`/api/v2/{system-domains,accounts,user,history,token}`) ──

/** Personal mailbox domain metadata, excluding DNS verification credentials. */
export interface Track1MailboxDomain {
  domain: string;
  id?: string;
  default?: boolean;
  pro_only?: boolean;
  sort_order?: number;
  custom?: boolean;
}

export interface Track1SystemDomainsResponse {
  domains: string[];
  [key: string]: unknown;
}

export interface Track1CreateAccountRequest {
  address: string;
  password?: string;
  auth_key?: string;
  pow?: unknown;
}

export interface Track1CreateAccountResponse {
  id: string;
  address: string;
  token: string;
  suggested_next_difficulty?: number;
  [key: string]: unknown;
}

/** Keep the mailbox token and generated password private. */
export interface QuickMailbox {
  id: string;
  address: string;
  token: string;
  password: string;
}

export interface Track1AccountDetail {
  id: string;
  address: string;
  role: string;
  quota: number;
  used: number;
  created_at: string;
  [key: string]: unknown;
}

export interface Track1AccountSummary {
  id: string;
  address: string;
  quota: number;
  used: number;
  created_at: string;
  [key: string]: unknown;
}

export interface Track1UserAccountsResponse {
  accounts: Track1AccountSummary[];
  next_cursor: string;
  [key: string]: unknown;
}

export interface Track1MessageAttachment {
  index: number;
  filename: string;
  size: number;
  content_type: string;
  content_id?: string;
  store_fid?: string;
  [key: string]: unknown;
}

export interface Track1MessageDetail {
  id: string;
  sender: string;
  from: string | null;
  subject: string | null;
  address: string;
  size: number;
  created_at: string;
  text_body: string;
  html_body: string;
  attachments: Track1MessageAttachment[];
  auth_results?: Record<string, unknown> | null;
  [key: string]: unknown;
}

export interface Track1TokenRequest {
  address: string;
  password?: string;
  auth_key?: string;
}

export interface Track1TokenResponse {
  token: string;
  id?: string;
  address?: string;
  [key: string]: unknown;
}

export interface Track1HistoryMailbox {
  id: string;
  address: string;
  quota: number;
  used: number;
  created_at: string;
  last_used_at: string | null;
}

export interface Track1HistoryListParams {
  page_size?: number;
  cursor?: string;
  q?: string;
}

export interface Track1HistoryListResponse {
  mailboxes: Track1HistoryMailbox[];
  next_cursor: string;
  visible_limit: number;
  total_count: number;
  plan: string;
}

export interface Track1MessageSummary {
  id: string;
  sender: string;
  from: string | null;
  subject: string | null;
  preview_text: string | null;
  size: number;
  is_read: boolean;
  created_at: string;
  auth_results?: Record<string, unknown> | null;
  [key: string]: unknown;
}

export interface Track1ListMessagesResponse {
  messages: Track1MessageSummary[];
  page: number;
}

export interface Track1WaitOptions extends RequestOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  subject?: string;
  from?: string;
}
