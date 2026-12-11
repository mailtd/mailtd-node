import { randomInt } from "node:crypto";
import { BaseClient } from "../client.js";
import { buildResetPasswordBody, deriveAuthKey } from "../crypto.js";
import type {
  AccountInfo,
  CreateAccountResult,
  Domain,
} from "../types.js";

const PW_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

function generateRandomPassword(length = 12): string {
  let out = "";
  for (let i = 0; i < length; i++) {
    out += PW_ALPHABET[randomInt(PW_ALPHABET.length)];
  }
  return out;
}

export class Accounts {
  constructor(private client: BaseClient) {}

  /** Fetch an assigned system/Pro domain for creating mailboxes. */
  async listDomains(): Promise<Domain[]> {
    const res = await this.client.request<{ domains?: Domain[] | null }>(
      "GET",
      "/api/domains"
    );
    return res.domains ?? [];
  }

  private async resolveCreateAddress(target: string): Promise<string> {
    const addr = target.trim();
    if (!addr) {
      throw new Error("mailtd: username or email address is required");
    }
    if (/\s/.test(addr)) {
      throw new Error(`mailtd: invalid username or address "${target}": whitespace not allowed`);
    }
    if (addr.includes("@")) {
      const parts = addr.split("@");
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        throw new Error(`mailtd: invalid email address "${target}"`);
      }
      return addr;
    }
    const domains = await this.listDomains();
    if (domains.length === 0) {
      throw new Error("mailtd: no domains available");
    }
    const chosen = domains.find((d) => d.default)?.domain ?? domains[0].domain;
    return `${addr}@${chosen}`;
  }

  /**
   * Create a new mailbox.
   *
   * `address` may be either a bare username (e.g. `"alice"`, in which case a
   * system/Pro domain is automatically assigned via `/api/domains`) or a full
   * email address (e.g. `"alice@custom.com"` for a Pro custom domain).
   *
   * If `options.authKey` is set it is sent as-is. Otherwise, if
   * `options.password` is set the SDK derives the auth_key locally via
   * Argon2id (see {@link deriveAuthKey}) and the password never leaves the
   * client process. If neither `password` nor `authKey` is supplied, a random
   * password is generated locally and returned on `result.password`.
   */
  async create(
    address: string,
    options?: { password?: string; authKey?: string }
  ): Promise<CreateAccountResult> {
    if (options?.authKey == null && options?.password === "") {
      throw new Error("mailtd: password cannot be empty (omit password to auto-generate one)");
    }

    const resolved = await this.resolveCreateAddress(address);
    let generatedPassword: string | undefined;

    const body: Record<string, unknown> = { address: resolved };
    if (options?.authKey != null) {
      body.auth_key = options.authKey;
    } else if (options?.password != null) {
      body.auth_key = await deriveAuthKey(resolved, options.password);
    } else {
      generatedPassword = generateRandomPassword();
      body.auth_key = await deriveAuthKey(resolved, generatedPassword);
    }

    const result = await this.client.request<CreateAccountResult>(
      "POST",
      "/api/accounts",
      { body }
    );
    if (generatedPassword !== undefined) {
      return { ...result, password: generatedPassword };
    }
    return result;
  }

  /**
   * Authenticate a mailbox and return a mailbox-scoped JWT.
   *
   * If `options.authKey` is set it is sent as-is. Otherwise, if
   * `options.password` is set the SDK derives the auth_key locally via
   * Argon2id (see {@link deriveAuthKey}) and the password never leaves the
   * client process.
   *
   * The returned token grants access to /api/accounts/{id}/* endpoints when
   * addressed by UUID. Use it with a fresh client:
   *
   * ```ts
   * const { id, token } = await client.accounts.login(addr, { password });
   * const mb = new MailTD({ token });
   * const msgs = await mb.messages.list(id);
   * ```
   */
  async login(
    address: string,
    options: { password?: string; authKey?: string }
  ): Promise<{ id: string; address: string; token: string }> {
    let auth_key: string;
    if (options.authKey != null) {
      auth_key = options.authKey;
    } else if (options.password != null) {
      auth_key = await deriveAuthKey(address, options.password);
    } else {
      throw new Error("mailtd: login requires password or authKey");
    }
    return this.client.request<{ id: string; address: string; token: string }>(
      "POST",
      "/api/token",
      { body: { address, auth_key } }
    );
  }

  /** Get mailbox info.
   * @param accountId - Account ID (UUID) or email address. */
  async get(accountId: string): Promise<AccountInfo> {
    return this.client.request<AccountInfo>(
      "GET",
      `/api/accounts/${accountId}`
    );
  }

  /** Delete a mailbox and all its emails permanently.
   * @param accountId - Account ID (UUID) or email address. */
  async delete(accountId: string): Promise<void> {
    return this.client.request<void>(
      "DELETE",
      `/api/accounts/${accountId}`
    );
  }

  /** Reset a mailbox password. Invalidates all existing tokens.
   *
   * If `options.password` is provided, the SDK derives the auth_key locally;
   * the derivation needs the mailbox's email address. If `accountId` is
   * already an email it is used directly, otherwise `options.address` must
   * be supplied.
   *
   * @param accountId - Account ID (UUID) or email address. */
  async resetPassword(
    accountId: string,
    options: { password?: string; authKey?: string; address?: string }
  ): Promise<void> {
    const body = await buildResetPasswordBody(accountId, options);
    await this.client.request(
      "PUT",
      `/api/accounts/${accountId}/reset-password`,
      { body }
    );
  }
}
