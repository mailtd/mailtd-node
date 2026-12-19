<p align="center">
  <a href="https://mail.td">
    <img src="https://mail.td/logo-readme.svg" width="180" alt="Mail.td">
  </a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/mailtd"><img src="https://img.shields.io/npm/v/mailtd" alt="npm Version"></a>
  <a href="https://www.npmjs.com/package/mailtd"><img src="https://img.shields.io/npm/dm/mailtd" alt="npm Downloads"></a>
  <img src="https://img.shields.io/badge/Node.js-20%2B-43853D" alt="Node.js 20+">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-4C9A2A" alt="MIT License"></a>
</p>

# Mail.td Node.js SDK

Official zero-dependency Node.js and TypeScript (`>=20.0.0`) SDK for **[Mail.td](https://mail.td)** — a receive-only email platform for **Personal Mailboxes** and **Email Testing (Private Inboxes)**.

### What you can do

- **Personal Mailboxes** — create receive-only mailboxes on system or verified custom domains, list and read incoming messages (plain text, HTML, attachments), and manage account tokens.
- **Email Testing / Private Inboxes** — receive mail on unlimited `*@domain` addresses in isolated private workspaces for QA, staging, and CI/E2E tests, wait for incoming emails with server-side `?wait=` long-polling, inject synthetic test emails over HTTP, and configure rules and webhooks.
- **Zero runtime dependencies** — uses native `fetch`, `Headers`, `URL`, and `AbortController`, with full TypeScript types. Read-only requests retry HTTP 429 and 503 up to three times by default. Writes and reads with `?delete` are never retried automatically.

## Installation

These examples use `mailtd` 3.x and Node.js 20 or newer. In your application directory, install the package.

```bash
npm install mailtd
```

This guide describes the source in this checkout. To try it before release, run `npm install` and `npm run build` in the SDK directory, then run `npm install /absolute/path/to/mailtd-node` in your application instead. Replace the path with the SDK directory containing `package.json`.

## Quick Start

### Create a random mailbox

The generated password is six characters long and includes uppercase letters, lowercase letters and digits.

`quick()` chooses the default system domain or the first available one and generates a random address and password. Guests solve proof of work automatically.

```js
import { MailTD } from "mailtd";

const mailbox = await new MailTD().quick();
console.log("Send email to", mailbox.address);

const inbox = new MailTD(mailbox.token);
const messages = await inbox.listMessages(mailbox.id);
```

To create a mailbox under your account, use a personal API token. The SDK sends that token without proof of work. If authentication fails, the call fails.

```js
import { MailTD } from "mailtd";

const token = process.env.MAILTD_TOKEN;
if (!token) throw new Error("Set MAILTD_TOKEN");
const client = new MailTD(token);
const mailbox = await client.quick();
const inbox = new MailTD(mailbox.token);
const first = await inbox.waitForEmail(mailbox.id);
```

Both calls return `{ id, address, token, password }` and leave the original client unchanged. Keep the mailbox token and password private. Never log the whole result. Pass `{ signal }` to `quick()` to cancel. Only a valid guest challenge triggers another creation attempt, up to three times. HTTP and network errors propagate immediately.

For a local server, use `new MailTD({ baseUrl: "http://127.0.0.1:8080" })`. Set the same `baseUrl` on the inbox client alongside `token: mailbox.token`. The SDK appends `/api/v2`.

### Personal Mailboxes

1. Sign in to [API Tokens](https://mail.td/pro/tokens) and select your personal workspace. Create a personal API token (`personal_full`) and copy its `td_` value.
2. Set `MAILTD_TOKEN` to that token and `MAILTD_MAILBOX_PASSWORD` to a new, strong password for the mailbox. Keep both private. In Bash, paste each value at the hidden prompt.

```bash
read -r -s -p "Mail.td API token: " MAILTD_TOKEN
echo
read -r -s -p "New mailbox password: " MAILTD_MAILBOX_PASSWORD
echo
export MAILTD_TOKEN MAILTD_MAILBOX_PASSWORD
```

3. Save the example as `first-mail.mjs` and run `node first-mail.mjs`. Each run creates a new mailbox.
4. Send an email from your usual email app to the printed address within 60 seconds. The program prints the first message’s subject and plain text. Mail.td only receives mail. Use a test message without sensitive information.

`listSystemDomains()` returns system domain names only. `listAvailableDomains()` also includes your verified custom domains when Pro is active. Each entry in `domains` has a `domain` field.

```js
import { MailTD } from "mailtd";

const client = new MailTD(process.env.MAILTD_TOKEN);

const { domains } = await client.listAvailableDomains();
const firstDomain = domains[0];
if (!firstDomain) throw new Error("No mailbox domains available");
const password = process.env.MAILTD_MAILBOX_PASSWORD;
if (!password) throw new Error("Set MAILTD_MAILBOX_PASSWORD");

const account = await client.accounts.create({
  address: `inbox-${Date.now()}@${firstDomain.domain}`,
  password,
});

console.log("Send email to", account.address);
console.log("Mailbox ID", account.id);
const first = await client.waitForEmail(account.id, { timeoutMs: 60_000 });
if (first) {
  const message = await client.accounts.getMessage(account.id, first.id);
  console.log(message.subject, message.text_body);
} else {
  console.log("No message arrived within 60 seconds");
}
```

If the wait expires, the mailbox still exists. Keep its ID and call `await client.accounts.listMessages(account.id, { page: 1 })` with that ID to check again. Rerunning the entire example creates another address.

### Email Testing / Private Inboxes

Signup creates your hosted domain automatically. Call `client.catchall.listDomains()` with a personal token and select the domain marked `is_hosted_subdomain`. A scoped token lists domains in its bound workspace. Send a message to `alice@` followed by your actual domain. You can use this address immediately without creating a mailbox.

```js
import { MailTD } from "mailtd";

const client = new MailTD(process.env.MAILTD_TOKEN);

// "private" queries all active private domains (or pass an exact domain).
// "alice" is any recipient prefix before @ (e.g. alice@t-abc12345.qmq.me; use "*" for all inboxes).
const page = await client.catchall.waitForEmail("private", "alice", {
  wait: "30s",
});
const latest = page.msgs[0];

if (latest) {
  const message = await client.catchall.getMessage(latest.domain, latest.id);
  console.log(message.subject, message.text_plain);
} else {
  console.log("No message arrived within 30 seconds");
}
```

Any `*@<your-domain>` address works without pre-creating mailboxes. To fetch existing messages immediately without waiting, call `client.catchall.listMessages("private", "alice")`.

## Configuration

```ts
import { MailTD } from "mailtd";

const client = new MailTD({
  token: process.env.MAILTD_TOKEN,
  baseUrl: process.env.MAILTD_BASE_URL ?? "https://api.mail.td/api/v2",
  timeoutMs: 30_000,
  maxRetries: 3,
});
```

## Help and troubleshooting

The package includes TypeScript declarations. In your editor, type `client.accounts.` or `client.catchall.` to browse available methods.

- **Missing method** — Check which SDK version your project uses. The installation section explains how to run this checkout.
- **401 or 403** — Verify the token and workspace. A scoped testing token cannot create a personal mailbox.
- **No private mail** — Confirm that the recipient uses your active domain and the same local part as the example (`alice`). Check whether a DROP rule matched.

## Error Handling

All non-2xx responses throw `APIError`:

```ts
import { APIError, MailTD } from "mailtd";

const client = new MailTD(process.env.MAILTD_TOKEN!);

try {
  await client.catchall.getMessage("private", "missing-id");
} catch (err) {
  if (!(err instanceof APIError)) throw err;
  console.error(err.status, err.code, err.message, err.requestId);
}
```

## Private SSE

```ts
const controller = new AbortController();
const stream = client.catchall.streamMessages("private", "alice", {
  signal: controller.signal, backfill: true,
});
for await (const message of stream) {
  console.log(message.id, message.subject);
  break; // releases the reader
}
```

Call `controller.abort()` to interrupt an active read or retry delay.

SSE uses the client's Bearer header. Use a token bound to the target workspace. API tokens ignore `X-Tenant-Id`. Omit the inbox to subscribe across the domain. Summaries include the message ID, domain ID, local part, sender, subject, raw size and optional tags. Fetch details by ID when needed.

The subscription uses the client's retry budget (default 3 reconnects in total) for disconnects, server drain, HTTP 429 and 503. Authentication failures and stream errors such as `quota_exceeded` or `slow_consumer` terminate the subscription. In-stream API errors retain HTTP status 200. Check the error code. Exhaustion raises or returns an error.

Optional backfill opens the new stream first, then reads the newest 50 inbox rows, oldest first within that page. This consumes read quota and can include earlier mail. The last 512 message IDs are deduplicated. Larger gaps require reconciliation through the paginated inbox API. Backfill is off by default.

## Scoped credentials and injection

Administrators can create `catchall_scoped` tokens in personal and team workspaces. Choose `read`, `write` or `admin`. Omitting scope retains the server default of `admin`. Never send scope with `personal_full`. Keep the returned one-time token secret.

```ts
const issued = await client.tokens.create({
  name: "CI reader", access_mode: "catchall_scoped", scope: "read",
});
const result = await client.catchall.injectEmail(domain, "alice", raw);
if (!result.dropped) console.log(result.id);
```

A DROP rule returns `{ status: "dropped", dropped: true, domain, to }` without an ID. Stored responses keep their original fields.

## API gateways

`baseUrl` accepts an origin, a proxy prefix, or a URL ending in `/api` or `/api/v2`. For example, `https://host/proxy` becomes `https://host/proxy/api/v2`. For a gateway already routing a custom path directly to v2, pass `{ baseUrl: "https://host/custom", exactBaseUrl: true }`.

## Documentation

Full API reference, webhook signing, and MCP setup: <https://mail.td/api>

## License

MIT
