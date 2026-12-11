import { BaseClient } from "../client.js";
import { buildResetPasswordBody } from "../crypto.js";
import type { ProUser, Account, EmailSummary, MailAuthSettings } from "../types.js";

export class User {
  constructor(private client: BaseClient) {}

  /** Get the authenticated user's profile. */
  async getMe(): Promise<ProUser> {
    return this.client.request("GET", "/api/user/me");
  }

  /** Get Pro email authentication (SPF/DKIM/DMARC) verification & anti-spoofing settings. */
  async getMailAuth(): Promise<MailAuthSettings> {
    return this.client.request("GET", "/api/user/mail-auth");
  }

  /** Update Pro email authentication (SPF/DKIM/DMARC) settings. */
  async updateMailAuth(settings: MailAuthSettings): Promise<MailAuthSettings> {
    return this.client.request("PUT", "/api/user/mail-auth", {
      body: {
        verify_enabled: Boolean(settings.verify_enabled),
        reject_spoofed: Boolean(settings.reject_spoofed),
      },
    });
  }

  /** List a page of mailboxes under the Pro account with cursor-based pagination. */
  async listAccountsPage(options?: {
    cursor?: string;
  }): Promise<{ accounts: Account[]; next_cursor: string }> {
    const query: Record<string, string> = {};
    if (options?.cursor) query.cursor = options.cursor;
    const res = await this.client.request<{ accounts?: Account[] | null; next_cursor?: string }>(
      "GET",
      "/api/user/accounts",
      { query }
    );
    return { accounts: res.accounts ?? [], next_cursor: res.next_cursor ?? "" };
  }

  /**
   * List all mailboxes under the Pro account.
   * @deprecated Use listAccountsPage() for cursor-based pagination.
   */
  async listAccounts(): Promise<Account[]> {
    const res = await this.listAccountsPage();
    return res.accounts;
  }

  /** Delete a mailbox under the Pro account.
   * @param accountId - Account ID (UUID) or email address. */
  async deleteAccount(accountId: string): Promise<void> {
    return this.client.request("DELETE", `/api/user/accounts/${accountId}`);
  }

  /** Reset a mailbox password under the Pro account.
   *
   * If `options.password` is provided, the SDK derives the auth_key locally.
   * For UUID account IDs, `options.address` must be supplied so the SDK can
   * compute the Argon2 salt.
   *
   * @param accountId - Account ID (UUID) or email address. */
  async resetAccountPassword(
    accountId: string,
    options: { password?: string; authKey?: string; address?: string }
  ): Promise<void> {
    const body = await buildResetPasswordBody(accountId, options);
    await this.client.request("PUT", `/api/user/accounts/${accountId}/reset-password`, { body });
  }

  /** List messages for a specific mailbox under the Pro account.
   * @param accountId - Account ID (UUID) or email address. */
  async listAccountMessages(
    accountId: string,
    options?: { page?: number }
  ): Promise<{ messages: EmailSummary[]; page: number }> {
    const query: Record<string, string> = {};
    if (options?.page) query.page = String(options.page);
    const res = await this.client.request<{ messages?: EmailSummary[] | null; page: number }>(
      "GET",
      `/api/user/accounts/${accountId}/messages`,
      { query }
    );
    return { messages: res.messages ?? [], page: res.page };
  }
}
