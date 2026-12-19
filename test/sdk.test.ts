import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  APIError,
  DEFAULT_BASE_URL,
  MailTD,
  normalizeApiV2BaseUrl,
  parseRetryDelayMs,
  parseWaitDurationMs,
  type FetchLike,
  type RuleConditionField,
} from "../src/index.ts";

interface CapturedRequest {
  method: string;
  url: string;
  path: string;
  searchParams: URLSearchParams;
  headers: Headers;
  bodyText: string;
}

function createMockFetch(
  handler: (req: CapturedRequest) => Response | Promise<Response>,
): { fetch: FetchLike; requests: CapturedRequest[] } {
  const requests: CapturedRequest[] = [];
  const fetch: FetchLike = async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    const headers = new Headers(init?.headers);
    let bodyText = "";
    if (typeof init?.body === "string") {
      bodyText = init.body;
    } else if (init?.body instanceof Uint8Array) {
      bodyText = new TextDecoder().decode(init.body);
    } else if (init?.body instanceof ArrayBuffer) {
      bodyText = new TextDecoder().decode(new Uint8Array(init.body));
    }
    const captured: CapturedRequest = {
      method: (init?.method ?? "GET").toUpperCase(),
      url: rawUrl,
      path: parsed.pathname,
      searchParams: parsed.searchParams,
      headers,
      bodyText,
    };
    requests.push(captured);
    return handler(captured);
  };
  return { fetch, requests };
}

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

describe("MailTD.quick", () => {
  const domains = [{ domain: "first.test" }, { domain: "second.test" }];
  const challenge = { status: "retry", required_difficulty: 16, token: "step" };

  it("solves guest proofs and waits for the creation window before stepping up", async () => {
    let now = 1_800_000_000_000;
    const delays: number[] = [];
    const { fetch, requests } = createMockFetch(async req => {
      assert.equal(req.headers.has("Authorization"), false);
      if (req.method === "GET") return jsonResponse({ domains: [
        { domain: "pro.test", pro_only: true, default: true },
        ...domains, { domain: "Default.test", default: true },
      ] });
      const { address, password, pow } = JSON.parse(req.bodyText);
      assert.match(address, /^[a-z0-9]{20}@default\.test$/);
      assert.match(password, /^(?=.*[a-z])(?=.*[A-Z])(?=.*[0-9])[A-Za-z0-9]{6}$/);
      assert.equal(pow.t, now / 1000);
      assert.equal(typeof pow.n, "string");
      assert.match(pow.n, /^\d+$/);
      assert.equal(pow.d, 15 + delays.length);
      const input = new TextEncoder().encode(address + pow.t + pow.n);
      const hash = new DataView(await crypto.subtle.digest("SHA-256", input));
      assert.equal(hash.getUint32(0) >>> (32 - pow.d), 0);
      if (!delays.length) {
        assert.equal("token" in pow, false);
        return jsonResponse({ ...challenge, expires_at: now / 1000 + 300 });
      }
      assert.equal(pow.token, "step");
      return jsonResponse({ id: "box", address, token: "mailbox" }, 201);
    });
    const client = new MailTD({
      baseUrl: "http://127.0.0.1:8765", fetch, now: () => now,
      sleep: async ms => { delays.push(ms); now += ms; },
    });
    const box = await client.quick();
    assert.deepEqual(delays, [1000]);
    assert.deepEqual(requests.map(r => `${r.method} ${r.url}`), [
      "GET http://127.0.0.1:8765/api/v2/system-domains",
      "POST http://127.0.0.1:8765/api/v2/accounts",
      "POST http://127.0.0.1:8765/api/v2/accounts",
    ]);
    assert.equal(box.id, "box");
    assert.equal(box.token, "mailbox");
    for (const req of requests.slice(1)) {
      const body = JSON.parse(req.bodyText);
      assert.deepEqual(body, { address: box.address, password: box.password, pow: body.pow });
    }
    await client.listSystemDomains();
  });

  it("uses the first available domain and keeps the caller's authorization unchanged", async () => {
    const { fetch, requests } = createMockFetch(req => {
      if (req.method === "GET") return jsonResponse({ domains });
      return jsonResponse({ id: "box", address: JSON.parse(req.bodyText).address, token: "mailbox" });
    });
    const client = new MailTD({ token: "td_owner", fetch });
    const box = await client.quick();
    assert.match(box.address, /@first\.test$/);
    assert.match(box.password, /^(?=.*[a-z])(?=.*[A-Z])(?=.*[0-9])[A-Za-z0-9]{6}$/);
    assert.deepEqual(JSON.parse(requests[1]!.bodyText), { address: box.address, password: box.password });
    await client.listSystemDomains();
    await new MailTD({ token: box.token, fetch }).listMessages(box.id);
    assert.deepEqual(requests.map(r => [r.path, r.headers.get("Authorization")]), [
      ["/api/v2/system-domains", "Bearer td_owner"],
      ["/api/v2/accounts", "Bearer td_owner"],
      ["/api/v2/system-domains", "Bearer td_owner"],
      ["/api/v2/accounts/box/messages", "Bearer mailbox"],
    ]);
  });

  it("rejects blank credentials and never falls back to guest creation", async () => {
    for (const token of ["", "   "]) {
      const { fetch, requests } = createMockFetch(() => jsonResponse({ domains }));
      await assert.rejects(new MailTD({ token, fetch }).quick(), TypeError);
      assert.equal(requests.length, 0);
    }
    for (const status of [200, 400, 401, 429, 503]) {
      const { fetch, requests } = createMockFetch(req => req.method === "GET"
        ? jsonResponse({ domains }) : jsonResponse(challenge, status));
      await assert.rejects(new MailTD({ token: "td_invalid", fetch }).quick(),
        status === 200 ? TypeError : APIError);
      assert.equal(requests.length, 2);
      assert.equal(requests[1]!.headers.get("Authorization"), "Bearer td_invalid");
      assert.equal("pow" in JSON.parse(requests[1]!.bodyText), false);
    }
  });

  it("rejects malformed challenges and incomplete credentials without replaying creation", async () => {
    for (const invalid of [
      { required_difficulty: 15 }, { required_difficulty: 24 }, { required_difficulty: 16.5 },
      { required_difficulty: "16" }, { token: " " }, { token: null }, { id: "box" }, { address: "" },
      { status: undefined, id: "box" },
    ]) {
      const { fetch, requests } = createMockFetch(req => req.method === "GET"
        ? jsonResponse({ domains }) : jsonResponse({ ...challenge, ...invalid }));
      await assert.rejects(new MailTD({ fetch }).quick(), TypeError);
      assert.equal(requests.length, 2);
    }
    for (const invalid of [{ id: " " }, { token: "" }, { address: "other@first.test" }]) {
      const { fetch, requests } = createMockFetch(req => req.method === "GET"
        ? jsonResponse({ domains })
        : jsonResponse({ id: "box", address: JSON.parse(req.bodyText).address, token: "mailbox", ...invalid }));
      await assert.rejects(new MailTD({ token: "td_owner", fetch }).quick(), TypeError);
      assert.equal(requests.length, 2);
    }
  });

  it("stops after three step-ups and uses each challenge token only once", async () => {
    let posts = 0;
    const { fetch } = createMockFetch(req => {
      if (req.method === "GET") return jsonResponse({ domains });
      assert.equal(JSON.parse(req.bodyText).pow.token, posts ? String(posts) : undefined);
      posts++;
      return jsonResponse({ ...challenge, required_difficulty: 15 + posts, token: String(posts) });
    });
    await assert.rejects(new MailTD({ fetch, sleep: async () => {} }).quick(), /limit reached/);
    assert.equal(posts, 4);
  });

  it("does not retry domain lookups or network failures", async () => {
    for (const status of [429, 503]) {
      const { fetch, requests } = createMockFetch(() => jsonResponse({}, status));
      await assert.rejects(new MailTD({ fetch }).quick(), APIError);
      assert.equal(requests.length, 1);
    }
    const { fetch, requests } = createMockFetch(req => {
      if (req.method === "GET") return jsonResponse({ domains });
      throw new Error("Disconnected");
    });
    await assert.rejects(new MailTD({ fetch }).quick(), /Disconnected/);
    assert.equal(requests.length, 2);
  });

  it("honors cancellation during proof calculation and the challenge delay", async () => {
    for (const duringProof of [true, false]) {
      const controller = new AbortController();
      const { fetch, requests } = createMockFetch(req => {
        const lookup = req.method === "GET";
        if (lookup === duringProof) {
          void setImmediate().then(() => controller.abort(new Error("Cancelled")));
        }
        return jsonResponse(lookup ? { domains } : challenge);
      });
      await assert.rejects(new MailTD({ fetch }).quick({ signal: controller.signal }), /Cancelled/);
      assert.equal(requests.length, duringProof ? 1 : 2);
    }
  });

  it("cancels a pending response body after headers arrive", async () => {
    for (const status of [200, 429]) {
      const controller = new AbortController();
      let cancelled = false;
      const { fetch } = createMockFetch(() => new Response(new ReadableStream({
        start() { void setImmediate().then(() => controller.abort(new Error("Cancelled"))); },
        cancel() { cancelled = true; },
      }), { status }));
      await assert.rejects(new MailTD({ fetch }).quick({ signal: controller.signal }), /Cancelled/);
      assert.equal(cancelled, true);
    }
  });
});

describe("MailTD Node SDK v2", () => {
  it("defaults baseUrl to https://api.mail.td/api/v2 and accepts unified td_ tokens", async () => {
    const defaultClient = new MailTD("td_owner_secret");
    assert.equal(defaultClient.baseUrl, DEFAULT_BASE_URL);
    assert.equal(defaultClient.baseUrl, "https://api.mail.td/api/v2");

    const { fetch, requests } = createMockFetch(() =>
      jsonResponse({ domains: [], max_custom_domains: 0, custom_domains_used: 0 }),
    );

    const tdClient = new MailTD({ token: "td_owner_123", fetch });
    await tdClient.catchall.listDomains();

    const scopedClient = new MailTD({
      token: "td_scoped_456",
      baseUrl: "https://custom.mail.td/api/v2/",
      tenantId: 42,
      fetch,
    });
    await scopedClient.catchall.listDomains();

    assert.equal(requests.length, 2);
    assert.equal(requests[0]?.headers.get("authorization"), "Bearer td_owner_123");
    assert.equal(requests[0]?.url, "https://api.mail.td/api/v2/domains");
    assert.equal(requests[0]?.headers.get("x-tenant-id"), null);

    assert.equal(requests[1]?.headers.get("authorization"), "Bearer td_scoped_456");
    assert.equal(requests[1]?.url, "https://custom.mail.td/api/v2/domains");
    assert.equal(requests[1]?.headers.get("x-tenant-id"), "42");
  });

  it("parses unified v2 APIError envelope with status, code, message, requestId, details", async () => {
    const { fetch } = createMockFetch(() =>
      jsonResponse(
        {
          error: "plus_required",
          message: "Catch-All Plus plan is required for this operation",
          request_id: "01950100-0000-7000-8000-000000000001",
          details: { required_plan: "plus" },
        },
        402,
        { "x-request-id": "01950100-0000-7000-8000-000000000001" },
      ),
    );

    const client = new MailTD({ token: "td_free", fetch });
    await assert.rejects(
      () => client.catchall.createDomain("qa.example.com"),
      (err: unknown) => {
        assert.ok(err instanceof APIError);
        assert.equal(err.status, 402);
        assert.equal(err.code, "plus_required");
        assert.equal(
          err.message,
          "Catch-All Plus plan is required for this operation",
        );
        assert.equal(err.requestId, "01950100-0000-7000-8000-000000000001");
        assert.deepEqual(err.details, { required_plan: "plus" });
        return true;
      },
    );

    // Plain-text error response still captures X-Request-Id header
    const plainClient = new MailTD({
      token: "td_plain",
      fetch: async () =>
        new Response("Bad Gateway", {
          status: 502,
          headers: {
            "content-type": "text/plain",
            "x-request-id": "req-502-hdr",
          },
        }),
    });
    await assert.rejects(
      () => plainClient.catchall.listDomains(),
      (err: unknown) =>
        err instanceof APIError &&
        err.status === 502 &&
        err.code === "http_502" &&
        err.message === "Bad Gateway" &&
        err.requestId === "req-502-hdr",
    );
  });

  it("injects Uint8Array raw RFC 5322 payload with Content-Type: message/rfc822", async () => {
    const { fetch, requests } = createMockFetch(() =>
      jsonResponse({
        status: "ok",
        id: "msg-bytes",
        domain: "private",
        to: "qa",
      }),
    );
    const client = new MailTD({ token: "td_write", fetch });
    const rawBytes = new TextEncoder().encode("From: a@b.test\r\nSubject: Bytes\r\n\r\nOK");
    const resp = await client.catchall.injectEmail("private", "qa", rawBytes);
    assert.equal(resp.id, "msg-bytes");
    assert.equal(requests[0]?.headers.get("content-type"), "message/rfc822");
    assert.equal(requests[0]?.bodyText, "From: a@b.test\r\nSubject: Bytes\r\n\r\nOK");
  });

  it("lists only permitted system and verified personal domains", async () => {
    const { fetch, requests } = createMockFetch(({ path, headers }) => {
      const auth = headers.get("Authorization");
      if (path === "/api/v2/system-domains") {
        return jsonResponse({ domains: [{ domain: "system.test", default: true }] });
      }
      if (path === "/api/v2/user/me") {
        if (auth === "Bearer td_scoped") return jsonResponse({ error: "insufficient_scope" }, 403);
        return jsonResponse({ status: "active", downgraded: auth === "Bearer td_free" });
      }
      if (path === "/api/v2/user/domains" && auth === "Bearer td_owner") {
        return jsonResponse({ domains: [
          { domain: "SYSTEM.test", verify_status: "verified" },
          { domain: "pending.test", verify_status: "pending" },
          { domain: "mine.test", verify_status: "verified", verify_token: "hidden" },
          { domain: "MINE.test", verify_status: "verified" },
        ] });
      }
      throw new Error(`Unexpected request to ${path}`);
    });
    for (const [token, count] of [["", 1], ["mailbox.jwt", 1], ["td_free", 2], ["td_owner", 3]] as const) {
      requests.length = 0;
      const { domains } = await new MailTD({ token, fetch }).listAvailableDomains();
      assert.equal(requests.length, count);
      assert.deepEqual(domains.map(d => d.domain), token === "td_owner" ? ["system.test", "mine.test"] : ["system.test"]);
      assert.equal(domains[0]?.default, true);
      assert.equal(Boolean(domains.at(-1)?.custom), token === "td_owner");
      assert.equal(JSON.stringify(domains).includes("hidden"), false);
    }
    await assert.rejects(new MailTD({ token: "td_scoped", fetch }).listAvailableDomains(),
      (err: unknown) => err instanceof APIError && err.status === 403);
  });

  it("preserves string, list and object TAG payloads", async () => {
    const { fetch } = createMockFetch(req => jsonResponse(JSON.parse(req.bodyText)));
    const client = new MailTD({ token: "td_test", fetch });
    for (const action_data of ["qa", ["qa", "ci"], { tag: "qa" }]) {
      const rule = await client.catchall.createRule("example.test", {
        name: "Tag QA", match_type: "ALWAYS_MATCH", actions: [{ action: "TAG", action_data }],
      });
      assert.deepEqual(rule.actions[0]?.action_data, action_data);
    }
  });

  it("rejects invalid system domain response shapes", async () => {
    for (const domains of [null, ["old.test"], [{}], [{ domain: "" }]]) {
      const { fetch } = createMockFetch(() => jsonResponse({ domains }));
      await assert.rejects(new MailTD({ fetch }).listSystemDomains(), TypeError);
    }
  });

  it("retries 429 and 503 honoring Retry-After (seconds & HTTP-date) and RateLimit-Reset", async () => {
    const fixedNow = Date.parse("Sat, 12 Dec 2026 16:45:00 GMT");
    const httpDateHeader = "Sat, 12 Dec 2026 16:45:04 GMT";

    assert.equal(
      parseRetryDelayMs(new Headers({ "Retry-After": "3" }), 0, 60_000, () => fixedNow),
      3000,
    );
    assert.equal(
      parseRetryDelayMs(
        new Headers({ "Retry-After": httpDateHeader }),
        0,
        60_000,
        () => fixedNow,
      ),
      4000,
    );
    assert.equal(
      parseRetryDelayMs(
        new Headers({ "RateLimit-Reset": "7" }),
        0,
        60_000,
        () => fixedNow,
      ),
      7000,
    );

    const slept: number[] = [];
    let attempt = 0;
    const { fetch } = createMockFetch(() => {
      attempt++;
      if (attempt === 1) {
        return jsonResponse(
          { error: "rate_limited", message: "slow down", request_id: "req-1" },
          429,
          { "Retry-After": "2" },
        );
      }
      if (attempt === 2) {
        return jsonResponse(
          { error: "service_unavailable", message: "draining", request_id: "req-2" },
          503,
          { "Retry-After": httpDateHeader },
        );
      }
      if (attempt === 3) {
        return jsonResponse(
          { error: "rate_limited", message: "window", request_id: "req-3" },
          429,
          { "RateLimit-Reset": "5" },
        );
      }
      return jsonResponse({ domains: [], max_custom_domains: 100, custom_domains_used: 0 });
    });

    const client = new MailTD({
      token: "td_retry",
      maxRetries: 3,
      fetch,
      sleep: async (ms) => {
        slept.push(ms);
      },
      now: () => fixedNow,
    });

    const resp = await client.catchall.listDomains();
    assert.equal(resp.max_custom_domains, 100);
    assert.equal(attempt, 4);
    assert.deepEqual(slept, [2000, 4000, 5000]);

    // Bounded maxRetries stops retrying and throws APIError
    let boundedCalls = 0;
    const always429 = new MailTD({
      token: "td_bounded",
      maxRetries: 2,
      fetch: async () => {
        boundedCalls++;
        return jsonResponse(
          { error: "rate_limited", message: "still limited", request_id: "req-last" },
          429,
          { "Retry-After": "1" },
        );
      },
      sleep: async () => {},
    });

    await assert.rejects(
      () => always429.catchall.listDomains(),
      (err: unknown) => err instanceof APIError && err.status === 429 && err.code === "rate_limited",
    );
    assert.equal(boundedCalls, 3);
  });

  it("iterates multi-page next_cursor keyset pagination via iterateMessages", async () => {
    const pages: Record<string, { msgs: Array<Record<string, unknown>>; next_cursor: string | null }> = {
      "": {
        msgs: [
          { id: "m1", domain_id: 1, domain: "t-12345678.test.mail.td", to: "qa", from: "a@b", subject: "One", raw_size: 100, time: "2026-12-12T00:00:00Z" },
          { id: "m2", domain_id: 1, domain: "t-12345678.test.mail.td", to: "qa", from: "a@b", subject: "Two", raw_size: 100, time: "2026-12-12T00:01:00Z" },
        ],
        next_cursor: "cur-page-2",
      },
      "cur-page-2": {
        msgs: [
          { id: "m3", domain_id: 1, domain: "t-12345678.test.mail.td", to: "qa", from: "a@b", subject: "Three", raw_size: 100, time: "2026-12-12T00:02:00Z" },
        ],
        next_cursor: "cur-page-3",
      },
      "cur-page-3": {
        msgs: [
          { id: "m4", domain_id: 1, domain: "t-12345678.test.mail.td", to: "qa", from: "a@b", subject: "Four", raw_size: 100, time: "2026-12-12T00:03:00Z" },
        ],
        next_cursor: null,
      },
    };

    const { fetch, requests } = createMockFetch((req) => {
      assert.equal(req.searchParams.has("skip"), false);
      const cur = req.searchParams.get("cursor") ?? "";
      const page = pages[cur] ?? { msgs: [], next_cursor: null };
      return jsonResponse({
        domain: "private",
        to: "qa",
        msgs: page.msgs,
        next_cursor: page.next_cursor,
      });
    });

    const client = new MailTD({ token: "td_keyset", fetch });
    const ids: string[] = [];
    for await (const msg of client.catchall.iterateMessages("private", "qa", {
      limit: 2,
      sort: "descending",
    })) {
      ids.push(msg.id);
    }

    assert.deepEqual(ids, ["m1", "m2", "m3", "m4"]);
    assert.equal(requests.length, 3);
    assert.equal(requests[0]?.searchParams.get("cursor"), null);
    assert.equal(requests[1]?.searchParams.get("cursor"), "cur-page-2");
    assert.equal(requests[2]?.searchParams.get("cursor"), "cur-page-3");
  });

  it("covers all Track 1 compatibility and Private Catch-All endpoints", async () => {
    const { fetch, requests } = createMockFetch((req) => {
      const { method, path, searchParams, headers } = req;

      // Track 1 compatibility routes
      if (method === "GET" && path === "/api/v2/system-domains") {
        return jsonResponse({ domains: [{ domain: "mail.td", default: true }, { domain: "second.test" }] });
      }
      if (method === "POST" && path === "/api/v2/accounts") {
        return jsonResponse({ id: "acc-1", address: "demo@mail.td" }, 201);
      }
      if (method === "GET" && path === "/api/v2/accounts/acc-1/messages") {
        return jsonResponse({
          messages: [
            {
              id: "t1-m1",
              sender: "bounce@app.test",
              from: "App <noreply@app.test>",
              subject: "Hello",
              preview_text: "Hello world",
              size: 128,
              is_read: false,
              created_at: "2026-12-12T00:00:00Z",
            },
          ],
          page: Number(searchParams.get("page") ?? 1),
        });
      }
      if (method === "GET" && path === "/api/v2/user/me") {
        return jsonResponse({ email: "dev@example.com", tier: "pro" });
      }
      if (method === "GET" && path === "/api/v2/history/mailboxes") {
        return jsonResponse({
          mailboxes: [
            {
              id: "acc-1",
              address: "demo@mail.td",
              quota: 10485760,
              used: 0,
              created_at: "2026-12-12T00:00:00Z",
              last_used_at: null,
            },
          ],
          next_cursor: "",
          visible_limit: 500,
          total_count: 1,
          plan: "pro",
        });
      }
      if (method === "POST" && path === "/api/v2/history/mailboxes/acc-1/switch") {
        return jsonResponse({ token: "jwt-switched", address: "demo@mail.td" });
      }
      if (method === "POST" && path === "/api/v2/token") {
        return jsonResponse({ token: "jwt-123" });
      }

      // Catch-All Domains
      if (method === "GET" && path === "/api/v2/domains") {
        return jsonResponse({
          domains: [
            {
              domain_id: 1,
              domain: "t-a1b2c3d4.test.mail.td",
              status: "active",
              is_hosted_subdomain: true,
              created_at: "2026-12-12T00:00:00Z",
            },
          ],
          max_custom_domains: 100,
          custom_domains_used: 0,
        });
      }
      if (method === "POST" && path === "/api/v2/domains") {
        return jsonResponse(
          {
            domain_id: 2,
            domain: "qa.example.com",
            status: "pending",
            is_hosted_subdomain: false,
            verify_token: "mailtd-verify-abc",
            dns_records: [
              {
                type: "TXT",
                host: "_tempmail.qa.example.com",
                value: "tempmail-verify=mailtd-verify-abc",
              },
              {
                type: "MX",
                host: "qa.example.com",
                value: "mx.mail.td",
                priority: 10,
              },
            ],
            created_at: "2026-12-12T00:00:00Z",
          },
          201,
        );
      }
      if (method === "POST" && path === "/api/v2/domains/qa.example.com/switch-mode") {
        const reqBody = JSON.parse(req.bodyText) as { target_mode: string };
        return jsonResponse({
          domain: "qa.example.com",
          mode: reqBody.target_mode,
          status: "active",
          domain_id: reqBody.target_mode === "catchall" ? 2 : null,
          track1_domain_id: reqBody.target_mode === "mailbox" ? "t1-dom-1" : null,
        });
      }
      if (method === "GET" && path === "/api/v2/domains/qa.example.com") {
        return jsonResponse({
          domain_id: 2,
          domain: "qa.example.com",
          status: "active",
          is_hosted_subdomain: false,
          created_at: "2026-12-12T00:00:00Z",
        });
      }
      if (method === "POST" && path === "/api/v2/domains/qa.example.com/verify") {
        return jsonResponse({
          domain: {
            domain_id: 2,
            domain: "qa.example.com",
            status: "active",
            is_hosted_subdomain: false,
            created_at: "2026-12-12T00:00:00Z",
          },
          mx_verified: true,
          txt_verified: true,
        });
      }
      if (method === "DELETE" && path === "/api/v2/domains/qa.example.com") {
        return jsonResponse({
          domain: "qa.example.com",
          status: "deleting",
          deleted_messages: 5,
          async_reap_scheduled: false,
        });
      }

      // Inboxes, Wait & Inject (JSON + message/rfc822)
      if (method === "GET" && path === "/api/v2/domains/private/inboxes/otp") {
        return jsonResponse({
          domain: "private",
          to: "otp",
          msgs: [
            {
              id: "msg-1",
              domain_id: 1,
              domain: "t-a1b2c3d4.test.mail.td",
              to: "otp",
              from: "noreply@app.test",
              subject: "Code 123456",
              raw_size: 256,
              time: "2026-12-12T00:00:00Z",
            },
          ],
        });
      }
      if (method === "POST" && path === "/api/v2/domains/private/inboxes/otp") {
        return jsonResponse({
          status: "ok",
          id: headers.get("content-type") === "message/rfc822" ? "msg-raw" : "msg-json",
          domain: "private",
          to: "otp",
        });
      }
      if (
        method === "DELETE" &&
        (path === "/api/v2/domains/private/inboxes/otp" ||
          path === "/api/v2/domains/private/inboxes")
      ) {
        return jsonResponse({ status: "ok", count: 3 });
      }

      // Message Detail & Subresources
      if (method === "GET" && path === "/api/v2/domains/private/messages/msg-1") {
        return jsonResponse({
          id: "msg-1",
          domain_id: 1,
          domain: "t-a1b2c3d4.test.mail.td",
          to: "otp",
          from: "noreply@app.test",
          subject: "Code 123456",
          raw_size: 256,
          time: "2026-12-12T00:00:00Z",
          headers: { subject: "Code 123456" },
          text_plain: "Your code is 123456",
          text_html: "<p>Your code is <b>123456</b></p>",
          attachments: [],
        });
      }
      if (method === "GET" && path === "/api/v2/domains/private/inboxes/otp/messages/msg-1/headers") {
        return jsonResponse({ id: "msg-1", headers: { "x-test": "1" } });
      }
      if (method === "GET" && path === "/api/v2/domains/private/messages/msg-1/links") {
        return jsonResponse({ id: "msg-1", links: ["https://example.com/verify"] });
      }
      if (method === "GET" && path === "/api/v2/domains/private/messages/msg-1/linksfull") {
        return jsonResponse({
          id: "msg-1",
          links: [{ link: "https://example.com/verify", text: "Verify" }],
        });
      }
      if (method === "GET" && path === "/api/v2/domains/private/messages/msg-1/smtplog") {
        return jsonResponse({ id: "msg-1", smtplog: ["220 ready", "250 OK"] });
      }
      if (method === "GET" && path === "/api/v2/domains/private/messages/msg-1/text") {
        return new Response("Plain text body", {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      if (method === "GET" && path === "/api/v2/domains/private/messages/msg-1/textplain") {
        return new Response("Only plain", {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      if (method === "GET" && path === "/api/v2/domains/private/messages/msg-1/texthtml") {
        return new Response("<p>Only html</p>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (method === "GET" && path === "/api/v2/domains/private/messages/msg-1/raw") {
        return new Response("From: a@b.test\r\nSubject: Raw\r\n\r\nHello", {
          status: 200,
          headers: { "content-type": "message/rfc822" },
        });
      }
      if (method === "GET" && path === "/api/v2/domains/private/messages/msg-1/attachments") {
        return jsonResponse({
          id: "msg-1",
          attachments: [
            {
              att_id: "0",
              filename: "invoice.pdf",
              content_type: "application/pdf",
              content_disposition: "attachment",
              decoded_size: 4,
            },
          ],
        });
      }
      if (method === "GET" && path === "/api/v2/domains/private/messages/msg-1/attachments/0") {
        return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
          status: 200,
          headers: {
            "content-type": "application/pdf",
            "content-disposition": 'attachment; filename="invoice.pdf"',
            "x-content-type-options": "nosniff",
          },
        });
      }
      if (method === "DELETE" && path === "/api/v2/domains/private/messages/msg-1") {
        return jsonResponse({ status: "ok", count: 1 });
      }

      // Rules
      if (method === "GET" && path === "/api/v2/domains/private/rules") {
        return jsonResponse({ rules: [] });
      }
      if (method === "POST" && path === "/api/v2/domains/private/rules") {
        return jsonResponse(
          {
            id: "rule-1",
            domain_id: 1,
            name: "Tag OTP",
            priority: 100,
            enabled: true,
            match_type: "ALL",
            conditions: [],
            actions: [{ action: "TAG", action_data: { tag: "otp" } }],
            failure_count: 0,
            created_at: "2026-12-12T00:00:00Z",
            updated_at: "2026-12-12T00:00:00Z",
          },
          201,
        );
      }
      if (
        (method === "PUT" && path === "/api/v2/domains/private/rules/rule-1") ||
        (method === "POST" &&
          (path === "/api/v2/domains/private/rules/rule-1/enable" ||
            path === "/api/v2/domains/private/rules/rule-1/disable"))
      ) {
        return jsonResponse({
          id: "rule-1",
          domain_id: 1,
          name: "Tag OTP",
          priority: 100,
          enabled: !path.endsWith("/disable"),
          match_type: "ALL",
          conditions: [],
          actions: [],
          failure_count: 0,
          created_at: "2026-12-12T00:00:00Z",
          updated_at: "2026-12-12T00:00:00Z",
        });
      }
      if (method === "DELETE" && path === "/api/v2/domains/private/rules/rule-1") {
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && path === "/api/v2/domains/private/rules/rule-1/deliveries") {
        return jsonResponse({
          deliveries: [
            {
              msg_id: "msg-1",
              action: "WEBHOOK",
              status: "ok",
              http_status: 200,
              attempt: 1,
              timestamp: "2026-12-12T00:00:00Z",
            },
          ],
        });
      }

      // Inbound Endpoints
      if (method === "GET" && path === "/api/v2/inbound-endpoints") {
        return jsonResponse({ endpoints: [] });
      }
      if (method === "POST" && path === "/api/v2/inbound-endpoints") {
        const reqBody = req.bodyText
          ? (JSON.parse(req.bodyText) as {
              name?: string;
              hmac_provider?: string;
              signing_secret?: string;
            })
          : {};
        return jsonResponse(
          {
            endpoint: {
              id: "ep-1",
              domain_id: 1,
              name: reqBody.name || "Inbound Webhook",
              endpoint_id: "ep_hex_123",
              hmac_provider: reqBody.hmac_provider ?? "none",
              enabled: true,
              has_secret: (reqBody.hmac_provider ?? "none") === "generic",
              created_at: "2026-12-12T00:00:00Z",
              updated_at: "2026-12-12T00:00:00Z",
            },
            signing_secret:
              (reqBody.hmac_provider ?? "none") === "generic"
                ? (reqBody.signing_secret ?? "whsec_initial")
                : null,
          },
          201,
        );
      }
      if (method === "GET" && path === "/api/v2/inbound-endpoints/ep-1") {
        return jsonResponse({
          id: "ep-1",
          domain_id: 1,
          name: "Orders Hook",
          endpoint_id: "ep_hex_123",
          hmac_provider: "generic",
          enabled: true,
          has_secret: true,
          created_at: "2026-12-12T00:00:00Z",
          updated_at: "2026-12-12T00:00:00Z",
        });
      }
      if (method === "POST" && path === "/api/v2/inbound-endpoints/ep-1/rotate") {
        const reqBody = req.bodyText
          ? (JSON.parse(req.bodyText) as { signing_secret?: string })
          : {};
        return jsonResponse({
          endpoint: {
            id: "ep-1",
            domain_id: 1,
            name: "Orders Hook",
            endpoint_id: "ep_hex_123",
            hmac_provider: "generic",
            enabled: true,
            has_secret: true,
            created_at: "2026-12-12T00:00:00Z",
            updated_at: "2026-12-12T00:00:00Z",
          },
          signing_secret: reqBody.signing_secret ?? "whsec_rotated",
        });
      }
      if (method === "DELETE" && path === "/api/v2/inbound-endpoints/ep-1") {
        return new Response(null, { status: 204 });
      }

      // Unified Tokens (`td_`)
      if (method === "GET" && path === "/api/v2/tokens") {
        return jsonResponse({ tokens: [] });
      }
      if (method === "POST" && path === "/api/v2/tokens") {
        return jsonResponse(
          {
            token_info: {
              id: "tok-1",
              name: "CI Reader",
              access_mode: "catchall_scoped",
              scope: "read",
              created_at: "2026-12-12T00:00:00Z",
            },
            token: "td_plaintext_once",
          },
          201,
        );
      }
      if (method === "GET" && path === "/api/v2/tokens/tok-1") {
        return jsonResponse({
          id: "tok-1",
          name: "CI Reader",
          access_mode: "catchall_scoped",
          scope: "read",
          created_at: "2026-12-12T00:00:00Z",
        });
      }
      if (method === "DELETE" && path === "/api/v2/tokens/tok-1") {
        return new Response(null, { status: 204 });
      }

      // Unified Outbound Webhooks (`/api/v2/webhooks*`)
      if (method === "GET" && path === "/api/v2/webhooks") {
        return jsonResponse({
          webhooks: [],
          mailboxes_limit: 1,
          mailboxes_used: 0,
          catchall_limit: 50,
          catchall_used: 0,
          mailboxes_allowed: true,
        });
      }
      if (method === "POST" && path === "/api/v2/webhooks") {
        return jsonResponse(
          {
            webhook: {
              id: "wh-1",
              scope: "catchall",
              kind: "http",
              name: "CI Hook",
              url: "https://hooks.example.com/events",
              events: ["catchall.message.received"],
              subscribe_all: true,
              enabled: true,
              status: "active",
              failure_count: 0,
              rule_count: 0,
              created_at: "2026-12-12T00:00:00Z",
              updated_at: "2026-12-12T00:00:00Z",
            },
            signing_secret: "whsec_unified_1",
          },
          201,
        );
      }
      if (
        (method === "GET" || method === "PUT") &&
        path === "/api/v2/webhooks/wh-1"
      ) {
        return jsonResponse({
          id: "wh-1",
          scope: "catchall",
          kind: "http",
          name: "CI Hook Updated",
          url: "https://hooks.example.com/events",
          events: ["catchall.message.received"],
          subscribe_all: true,
          enabled: true,
          status: "active",
          failure_count: 0,
          rule_count: 0,
          created_at: "2026-12-12T00:00:00Z",
          updated_at: "2026-12-12T00:00:00Z",
        });
      }
      if (method === "POST" && path === "/api/v2/webhooks/wh-1/rotate") {
        return jsonResponse({
          webhook: {
            id: "wh-1",
            scope: "catchall",
            kind: "http",
            name: "CI Hook",
            url: "https://hooks.example.com/events",
            events: ["catchall.message.received"],
            subscribe_all: true,
            enabled: true,
            status: "active",
            failure_count: 0,
            rule_count: 0,
            created_at: "2026-12-12T00:00:00Z",
            updated_at: "2026-12-12T00:00:00Z",
          },
          signing_secret: "whsec_unified_2",
        });
      }
      if (
        method === "POST" &&
        (path === "/api/v2/webhooks/wh-1/enable" ||
          path === "/api/v2/webhooks/wh-1/disable")
      ) {
        return jsonResponse({
          id: "wh-1",
          scope: "catchall",
          kind: "http",
          name: "CI Hook",
          url: "https://hooks.example.com/events",
          events: ["catchall.message.received"],
          subscribe_all: true,
          enabled: path.endsWith("/enable"),
          status: path.endsWith("/enable") ? "active" : "disabled",
          failure_count: 0,
          rule_count: 0,
          created_at: "2026-12-12T00:00:00Z",
          updated_at: "2026-12-12T00:00:00Z",
        });
      }
      if (method === "GET" && path === "/api/v2/webhooks/wh-1/deliveries") {
        return jsonResponse({ deliveries: [] });
      }
      if (method === "POST" && path === "/api/v2/webhooks/wh-1/test") {
        return jsonResponse({ ok: true, status_code: 200, duration_ms: 42 });
      }
      if (method === "DELETE" && path === "/api/v2/webhooks/wh-1") {
        return new Response(null, { status: 204 });
      }

      // Teams, Members, Billing, Stats & Load Test
      if (method === "GET" && path === "/api/v2/teams") {
        return jsonResponse({ active_teams: [], pending_invitations: [] });
      }
      if (method === "GET" && path === "/api/v2/team/members") {
        return jsonResponse({ members: [] });
      }
      if (method === "POST" && path === "/api/v2/team/members") {
        return jsonResponse(
          {
            id: "mem-1",
            invited_email: "qa@example.com",
            role: "member",
            status: "pending",
            created_at: "2026-12-12T00:00:00Z",
          },
          201,
        );
      }
      if (method === "PATCH" && path === "/api/v2/team/members/mem-1") {
        return jsonResponse({
          id: "mem-1",
          invited_email: "qa@example.com",
          role: "admin",
          status: "active",
          created_at: "2026-12-12T00:00:00Z",
        });
      }
      if (method === "DELETE" && path === "/api/v2/team/members/mem-1") {
        return new Response(null, { status: 204 });
      }
      if (method === "GET" && path === "/api/v2/billing/plan") {
        return jsonResponse({
          account_tier: "plus",
          workspace_plan: "plus",
          catchall_provisioned: true,
          plus_cancel_at_period_end: false,
          limits: {
            max_custom_domains: 100,
            storage_limit_bytes: 104857600,
            max_msg_size_bytes: 26214400,
            daily_receive_limit: 10000,
            smtp_rps_limit: 100,
            api_rps_limit: 100,
            max_seats: 10,
          },
        });
      }
      if (method === "GET" && path === "/api/v2/team/stats") {
        return jsonResponse({
          days: Number(searchParams.get("days") ?? 30),
          stats: [],
        });
      }
      if (method === "POST" && path === "/api/v2/domains/private/load-test/start") {
        return jsonResponse({
          session_id: "lt-1",
          target_prefix: "lt-abc-",
          token_header: "X-Load-Test-Token",
          active: true,
          domain: "private",
          recipient_prefix: "lt-abc-",
          header_token: "tok-lt",
          max_duration_secs: null,
          max_rps: 100,
          idle_timeout_secs: 600,
          total_messages: 0,
          total_bytes: 0,
          rps: 0,
          latency_p50_ms: 0,
          latency_p95_ms: 0,
          latency_p99_ms: 0,
          started_at: "2026-12-12T00:00:00Z",
          expires_at: "2026-12-12T00:15:00Z",
        });
      }
      if (method === "GET" && path === "/api/v2/domains/private/load-test/status") {
        return jsonResponse({
          active: true,
          domain: "private",
          total_messages: 100,
          total_bytes: 51200,
          rps: 10.5,
          latency_p50_ms: 2.1,
          latency_p95_ms: 4.5,
          latency_p99_ms: 8.0,
        });
      }
      if (method === "POST" && path === "/api/v2/domains/private/load-test/stop") {
        return jsonResponse({
          stopped: true,
          final_status: {
            active: false,
            domain: "private",
            total_messages: 100,
            total_bytes: 51200,
            rps: 10.5,
            latency_p50_ms: 2.1,
            latency_p95_ms: 4.5,
            latency_p99_ms: 8.0,
          },
        });
      }

      return jsonResponse(
        { error: "not_found", message: `Unhandled ${method} ${path}`, request_id: "r404" },
        404,
      );
    });

    const client = new MailTD({ token: "td_full_suite", fetch });

    // Track 1
    assert.deepEqual(await client.listSystemDomains(), { domains: ["mail.td", "second.test"] });
    assert.equal(
      (await client.createMailbox({ address: "demo@mail.td", password: "pw" }))["id"],
      "acc-1",
    );
    const t1List = await client.listMessages("acc-1", { page: 2 });
    assert.equal(t1List.page, 2);
    assert.equal(t1List.messages[0]?.sender, "bounce@app.test");
    assert.equal((await client.getUserMe())["tier"], "pro");
    const hist = await client.history.listMailboxes({
      page_size: 20,
      cursor: "30",
      q: "demo",
    });
    assert.equal(hist.mailboxes[0]?.address, "demo@mail.td");
    assert.ok(
      requests.some(
        (r) =>
          r.path === "/api/v2/history/mailboxes" &&
          r.searchParams.get("page_size") === "20" &&
          r.searchParams.get("cursor") === "30" &&
          r.searchParams.get("q") === "demo",
      ),
    );
    assert.ok(await client.history.switchMailbox("acc-1"));
    assert.equal(
      (await client.exchangeToken({ address: "a@mail.td", password: "pw" })).token,
      "jwt-123",
    );

    // Domains
    const doms = await client.catchall.listDomains();
    assert.equal(doms.domains.length, 1);
    const createdDom = await client.catchall.createDomain("qa.example.com");
    assert.equal(createdDom.status, "pending");
    assert.equal(createdDom.dns_records?.length, 2);
    assert.equal(createdDom.dns_records?.[1]?.priority, 10);
    assert.equal((await client.catchall.getDomain("qa.example.com")).status, "active");
    assert.equal((await client.catchall.verifyDomain("qa.example.com")).mx_verified, true);
    assert.equal(
      (await client.catchall.switchDomainMode("qa.example.com", "mailbox")).mode,
      "mailbox",
    );
    assert.equal(
      (
        await client.catchall.switchDomainMode("qa.example.com", {
          target_mode: "catchall",
        })
      ).mode,
      "catchall",
    );
    assert.equal((await client.catchall.deleteDomain("qa.example.com")).status, "deleting");

    // Inboxes, Wait & Inject (JSON + RFC 5322)
    const waited = await client.catchall.waitForEmail("private", "otp", { wait: 15 });
    assert.equal(waited.msgs.length, 1);
    assert.ok(requests.some((r) => r.searchParams.get("wait") === "15s"));

    const injectedJson = await client.catchall.injectEmail("private", "otp", {
      from: "ci@example.com",
      subject: "JSON Inject",
      text: "hello",
    });
    assert.equal(injectedJson.id, "msg-json");

    const rawRfc822 = "From: ci@example.com\r\nSubject: Raw\r\n\r\nBody";
    const injectedRaw = await client.catchall.injectEmail("private", "otp", rawRfc822);
    assert.equal(injectedRaw.id, "msg-raw");
    const rawReq = requests.find(
      (r) =>
        r.method === "POST" &&
        r.path === "/api/v2/domains/private/inboxes/otp" &&
        r.headers.get("content-type") === "message/rfc822",
    );
    assert.ok(rawReq);
    assert.equal(rawReq.bodyText, rawRfc822);

    // Message detail & subresources
    const detail = await client.catchall.getMessage("private", "msg-1", { delete: "5m" });
    assert.equal(detail.subject, "Code 123456");
    assert.ok(
      requests.some(
        (r) =>
          r.path === "/api/v2/domains/private/messages/msg-1" &&
          r.searchParams.get("delete") === "5m",
      ),
    );

    const hdrs = await client.catchall.getHeaders("private", "msg-1", { inbox: "otp" });
    assert.equal(hdrs.headers["x-test"], "1");
    assert.deepEqual((await client.catchall.getLinks("private", "msg-1")).links, [
      "https://example.com/verify",
    ]);
    assert.equal(
      (await client.catchall.getLinksFull("private", "msg-1")).links[0]?.text,
      "Verify",
    );
    assert.equal((await client.catchall.getSmtpLog("private", "msg-1")).smtplog.length, 2);
    assert.equal(await client.catchall.getText("private", "msg-1"), "Plain text body");
    assert.equal(await client.catchall.getTextPlain("private", "msg-1"), "Only plain");
    assert.equal(await client.catchall.getTextHtml("private", "msg-1"), "<p>Only html</p>");

    const rawBytes = await client.catchall.getRaw("private", "msg-1");
    assert.match(new TextDecoder().decode(rawBytes), /Subject: Raw/);

    const atts = await client.catchall.listAttachments("private", "msg-1");
    assert.equal(atts.attachments[0]?.filename, "invoice.pdf");

    const dl = await client.catchall.downloadAttachment("private", "msg-1", "0");
    assert.equal(dl.filename, "invoice.pdf");
    assert.equal(dl.contentType, "application/pdf");
    assert.equal(new TextDecoder().decode(dl.data), "%PDF");

    assert.equal((await client.catchall.deleteMessage("private", "msg-1")).count, 1);
    assert.equal((await client.catchall.deleteInbox("private", "otp")).count, 3);
    assert.equal((await client.catchall.deleteAllInboxes("private")).count, 3);

    // Rules
    assert.deepEqual((await client.catchall.listRules("private")).rules, []);
    const rule = await client.catchall.createRule("private", {
      name: "Tag OTP",
      match_type: "ALL",
      actions: [{ action: "TAG", action_data: { tag: "otp" } }],
    });
    assert.equal(rule.id, "rule-1");
    assert.equal((await client.catchall.updateRule("private", "rule-1", { priority: 50 })).id, "rule-1");
    assert.equal((await client.catchall.disableRule("private", "rule-1")).enabled, false);
    assert.equal((await client.catchall.enableRule("private", "rule-1")).enabled, true);
    assert.equal((await client.catchall.listRuleDeliveries("private", "rule-1")).deliveries.length, 1);
    await client.catchall.deleteRule("private", "rule-1");

    // Inbound Endpoints
    assert.deepEqual((await client.catchall.listInboundEndpoints()).endpoints, []);
    const createdEp = await client.catchall.createInboundEndpoint({
      domain_id: 1,
      hmac_provider: "generic",
      signing_secret: "whsec_custom_byo_12345",
    });
    assert.equal(createdEp.endpoint.name, "Inbound Webhook");
    assert.equal(createdEp.signing_secret, "whsec_custom_byo_12345");
    assert.equal((await client.catchall.getInboundEndpoint("ep-1")).endpoint_id, "ep_hex_123");
    assert.equal((await client.catchall.rotateInboundEndpoint("ep-1")).signing_secret, "whsec_rotated");
    assert.equal(
      (
        await client.catchall.rotateInboundEndpoint("ep-1", {
          signing_secret: "whsec_rotated_byo_67890",
        })
      ).signing_secret,
      "whsec_rotated_byo_67890",
    );
    await client.catchall.deleteInboundEndpoint("ep-1");

    // Unified Tokens (top-level `client.tokens` + delegated `client.catchall.*Tokens`)
    assert.deepEqual((await client.tokens.list()).tokens, []);
    const createdTok = await client.tokens.create({
      name: "CI Reader",
      access_mode: "catchall_scoped",
    });
    assert.equal(createdTok.token, "td_plaintext_once");
    assert.equal(createdTok.token_info.access_mode, "catchall_scoped");
    assert.equal((await client.tokens.get("tok-1")).id, "tok-1");
    await client.tokens.delete("tok-1");
    assert.deepEqual((await client.catchall.listTokens()).tokens, []);

    // Unified Outbound Webhooks (`client.webhooks`)
    const whList = await client.webhooks.list();
    assert.equal(whList.catchall_limit, 50);
    const createdWh = await client.webhooks.create({
      scope: "catchall",
      kind: "http",
      name: "CI Hook",
      url: "https://hooks.example.com/events",
      subscribe_all: true,
    });
    assert.equal(createdWh.signing_secret, "whsec_unified_1");
    assert.equal((await client.webhooks.get("wh-1")).id, "wh-1");
    assert.equal((await client.webhooks.update("wh-1", { name: "CI Hook Updated" })).name, "CI Hook Updated");
    assert.equal((await client.webhooks.rotate("wh-1")).signing_secret, "whsec_unified_2");
    assert.equal((await client.webhooks.disable("wh-1")).enabled, false);
    assert.equal((await client.webhooks.enable("wh-1")).enabled, true);
    assert.deepEqual((await client.webhooks.listDeliveries("wh-1")).deliveries, []);
    assert.equal((await client.webhooks.test("wh-1")).ok, true);
    await client.webhooks.delete("wh-1");

    // Team, Billing, Stats & Load Test
    assert.deepEqual((await client.catchall.listTeams()).active_teams, []);
    assert.deepEqual((await client.catchall.listMembers()).members, []);
    assert.equal(
      (await client.catchall.inviteMember({ email: "qa@example.com", role: "member" })).status,
      "pending",
    );
    assert.equal((await client.catchall.updateMemberRole("mem-1", "admin")).role, "admin");
    await client.catchall.removeMember("mem-1");

    const plan = await client.catchall.getBillingPlan();
    assert.equal(plan.workspace_plan, "plus");

    const stats = await client.catchall.getTeamStats(14);
    assert.equal(stats.days, 14);

    const ltStart = await client.catchall.startLoadTest("private", 15);
    assert.equal(ltStart.session_id, "lt-1");
    assert.equal((await client.catchall.getLoadTestStatus("private")).total_messages, 100);
    assert.equal(ltStart.max_duration_secs, null);
    assert.equal(ltStart.idle_timeout_secs, 600);
    const stopped = await client.catchall.stopLoadTest("private", { session_id: ltStart.session_id });
    assert.equal(stopped.stopped, true);
    assert.ok(requests.some((r) => r.path.endsWith("/load-test/stop") && r.searchParams.get("session_id") === ltStart.session_id));
  });

  it("exposes ZERO TOTP, ZERO public scraping/streaming, and ZERO domain activate methods", () => {
    const client = new MailTD("td_check");
    const collectNames = (obj: object): string[] => {
      const own = Object.getOwnPropertyNames(obj);
      const proto = Object.getPrototypeOf(obj);
      const protoNames =
        proto && proto !== Object.prototype
          ? Object.getOwnPropertyNames(proto)
          : [];
      return [...own, ...protoNames].filter((n) => n !== "constructor");
    };

    const allNames = [
      ...collectNames(client),
      ...collectNames(client.catchall),
      ...collectNames(client.tokens),
      ...collectNames(client.webhooks),
      ...collectNames(client.accounts),
      ...collectNames(client.user),
      ...collectNames(client.systemDomains),
      ...collectNames(client.history),
      ...collectNames(client.token),
    ];

    for (const name of allNames) {
      assert.equal(
        /totp|2fa/i.test(name),
        false,
        `Forbidden TOTP method found: ${name}`,
      );
      assert.equal(
        /public/i.test(name),
        false,
        `Forbidden public method found: ${name}`,
      );
      assert.equal(
        /activate/i.test(name),
        false,
        `Forbidden domain activate method found: ${name}`,
      );
    }

    // Phantom GET /history methods must not exist
    assert.equal("getHistory" in client, false);
    assert.equal("get" in client.history, false);
  });

  it("normalizes API v2 baseUrl cleanly without double /api/v2", async () => {
    assert.equal(normalizeApiV2BaseUrl(undefined), "https://api.mail.td/api/v2");
    assert.equal(normalizeApiV2BaseUrl("https://api.mail.td"), "https://api.mail.td/api/v2");
    assert.equal(normalizeApiV2BaseUrl("https://api.mail.td/"), "https://api.mail.td/api/v2");
    assert.equal(normalizeApiV2BaseUrl("https://api.mail.td/api"), "https://api.mail.td/api/v2");
    assert.equal(normalizeApiV2BaseUrl("https://api.mail.td/api/"), "https://api.mail.td/api/v2");
    assert.equal(normalizeApiV2BaseUrl("https://api.mail.td/api/v2"), "https://api.mail.td/api/v2");
    assert.equal(normalizeApiV2BaseUrl("https://api.mail.td/api/v2/"), "https://api.mail.td/api/v2");
    assert.equal(
      normalizeApiV2BaseUrl(normalizeApiV2BaseUrl("https://api.mail.td")),
      "https://api.mail.td/api/v2",
    );

    const { fetch, requests } = createMockFetch(() =>
      jsonResponse({ domains: [], max_custom_domains: 0, custom_domains_used: 0 }),
    );

    for (const raw of [
      "https://api.mail.td",
      "https://api.mail.td/",
      "https://api.mail.td/api",
      "https://api.mail.td/api/v2",
      "https://api.mail.td/api/v2/",
    ]) {
      const client = new MailTD({ token: "td_norm", baseUrl: raw, fetch });
      assert.equal(client.baseUrl, "https://api.mail.td/api/v2");
      await client.catchall.listDomains();
    }

    assert.equal(requests.length, 5);
    for (const req of requests) {
      assert.equal(req.url, "https://api.mail.td/api/v2/domains");
    }
  });

  it("extends per-request HTTP timeout for Catch-All wait= long-poll so it never aborts early", async () => {
    assert.equal(parseWaitDurationMs("30s"), 30_000);
    assert.equal(parseWaitDurationMs("60s"), 60_000);
    assert.equal(parseWaitDurationMs("45"), 45_000);
    assert.equal(parseWaitDurationMs("1m"), 60_000);
    assert.equal(parseWaitDurationMs("500ms"), 500);
    assert.equal(parseWaitDurationMs(30), 30_000);
    assert.equal(parseWaitDurationMs("invalid"), 0);
    assert.equal(parseWaitDurationMs(""), 0);

    const delayedFetch: FetchLike = async (_input, init) => {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 90);
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(init.signal?.reason ?? new Error("aborted"));
          },
          { once: true },
        );
      });
      return jsonResponse({ domain: "private", to: "otp", msgs: [] });
    };

    const client = new MailTD({
      token: "td_wait",
      timeoutMs: 35,
      fetch: delayedFetch,
    });

    // Without wait=, default 35ms timeout fires before the 90ms response
    await assert.rejects(
      () => client.catchall.listMessages("private", "otp"),
      /timed out after 35ms/i,
    );

    // With waitForEmail({ wait: "1s" }), timeout extends to 11_000ms -> succeeds cleanly
    const waited = await client.catchall.waitForEmail("private", "otp", { wait: "1s" });
    assert.deepEqual(waited.msgs, []);

    // Direct listMessages with { wait: "1s" } also extends timeout -> succeeds cleanly
    const listedWithWait = await client.catchall.listMessages("private", "otp", {
      wait: "1s",
    });
    assert.deepEqual(listedWithWait.msgs, []);
  });

  it("supports Track 1 auth_key/pow, page-only listMessages, and waitForEmail sender fallback", async () => {
    const { fetch, requests } = createMockFetch((req) => {
      if (req.method === "POST" && req.path === "/api/v2/accounts") {
        const parsed = JSON.parse(req.bodyText) as Record<string, unknown>;
        assert.equal(parsed["address"], "bot@mail.td");
        assert.equal(parsed["auth_key"], "derived_hex_key");
        assert.deepEqual(parsed["pow"], { nonce: 42 });
        return jsonResponse({ id: "acc-2", address: "bot@mail.td", token: "jwt-2" }, 201);
      }
      if (req.method === "POST" && req.path === "/api/v2/token") {
        const parsed = JSON.parse(req.bodyText) as Record<string, unknown>;
        assert.equal(parsed["address"], "bot@mail.td");
        assert.equal(parsed["auth_key"], "derived_hex_key");
        return jsonResponse({ token: "jwt-2", id: "acc-2", address: "bot@mail.td" });
      }
      if (req.method === "GET" && req.path === "/api/v2/accounts/acc-2/messages") {
        assert.equal(req.searchParams.has("limit"), false);
        return jsonResponse({
          messages: [
            {
              id: "m-null-from",
              sender: "envelope-bot@example.com",
              from: null,
              subject: "Envelope Only",
              preview_text: "Code 777",
              size: 90,
              is_read: false,
              created_at: "2026-12-12T00:00:00Z",
              auth_results: { spf: "pass" },
            },
          ],
          page: Number(req.searchParams.get("page") ?? 1),
        });
      }
      return jsonResponse({ error: "not_found", message: "missing" }, 404);
    });

    const client = new MailTD({ token: "td_t1", fetch, sleep: async () => {} });

    const acc = await client.createMailbox({
      address: "bot@mail.td",
      auth_key: "derived_hex_key",
      pow: { nonce: 42 },
    });
    assert.equal(acc["id"], "acc-2");

    const tok = await client.exchangeToken({
      address: "bot@mail.td",
      auth_key: "derived_hex_key",
    });
    assert.equal(tok.token, "jwt-2");

    const listed = await client.listMessages("acc-2", { page: 3 });
    assert.equal(listed.page, 3);
    assert.equal(listed.messages[0]?.is_read, false);
    assert.equal(listed.messages[0]?.preview_text, "Code 777");
    assert.equal(
      requests.find((r) => r.path === "/api/v2/accounts/acc-2/messages")?.searchParams.get("page"),
      "3",
    );

    const matched = await client.waitForEmail("acc-2", {
      from: "envelope-bot@example.com",
      timeoutMs: 1000,
    });
    assert.equal(matched?.id, "m-null-from");
    assert.equal(matched?.sender, "envelope-bot@example.com");
  });

  it("provides typed Mailbox defaults (accounts.create, accounts.getMessage) and header:<name> RuleConditionField", async () => {
    const { fetch } = createMockFetch((req) => {
      if (req.method === "POST" && req.path === "/api/v2/accounts") {
        return jsonResponse(
          { id: "acc-typed", address: "inbox-1@qabq.com", token: "jwt-typed" },
          201,
        );
      }
      if (req.method === "GET" && req.path === "/api/v2/accounts/acc-typed/messages") {
        return jsonResponse({
          messages: [
            {
              id: "msg-typed-1",
              sender: "noreply@example.com",
              from: "Example <noreply@example.com>",
              subject: "Typed Subject",
              preview_text: "Hello typed world",
              size: 128,
              is_read: false,
              created_at: "2026-12-16T00:00:00Z",
            },
          ],
          page: 1,
        });
      }
      if (
        req.method === "GET" &&
        req.path === "/api/v2/accounts/acc-typed/messages/msg-typed-1"
      ) {
        return jsonResponse({
          id: "msg-typed-1",
          sender: "noreply@example.com",
          from: "Example <noreply@example.com>",
          subject: "Typed Subject",
          address: "inbox-1@qabq.com",
          size: 128,
          created_at: "2026-12-16T00:00:00Z",
          text_body: "Hello typed world",
          html_body: "<p>Hello typed world</p>",
          attachments: [
            {
              index: 0,
              filename: "invoice.pdf",
              size: 4096,
              content_type: "application/pdf",
            },
          ],
        });
      }
      return jsonResponse({ error: "not_found", message: req.path }, 404);
    });

    const client = new MailTD({ token: "td_typed", fetch });

    const account = await client.accounts.create({
      address: "inbox-1@qabq.com",
      password: "use-a-long-password",
    });
    const accountId: string = account.id;
    const accountAddress: string = account.address;
    const accountToken: string = account.token;
    assert.equal(accountId, "acc-typed");
    assert.equal(accountAddress, "inbox-1@qabq.com");
    assert.equal(accountToken, "jwt-typed");

    const list = await client.accounts.listMessages(account.id, { page: 1 });
    const firstId: string = list.messages[0]!.id;
    const message = await client.accounts.getMessage(account.id, firstId);
    const subject: string | null = message.subject;
    const textBody: string = message.text_body;
    const firstAttName: string | undefined = message.attachments[0]?.filename;
    assert.equal(subject, "Typed Subject");
    assert.equal(textBody, "Hello typed world");
    assert.equal(firstAttName, "invoice.pdf");

    // Compile-time & runtime verification for RuleConditionField accepting `header:<name>`
    const customHeaderField: RuleConditionField = "header:X-Test";
    assert.equal(customHeaderField, "header:X-Test");
  });
});

describe("Private streams and scoped tokens", () => {
  it("normalizes gateway prefixes and preserves explicitly routed gateways", async () => {
    for (const suffix of ["", "/", "/api", "/api/v2/", "/api/v2/api/v2"]) {
      assert.equal(normalizeApiV2BaseUrl("https://host/prefix" + suffix), "https://host/prefix/api/v2");
    }
    const { fetch, requests } = createMockFetch(() => jsonResponse({}));
    await new MailTD({ baseUrl: "https://host/custom/", exactBaseUrl: true, fetch }).tokens.list();
    assert.equal(requests[0]?.path, "/custom/tokens");
  });

  it("preserves DROP metadata and never sends an invalid scope", async () => {
    const drop = { dropped: true, status: "dropped", domain: "qa.test", to: "x" };
    const { fetch, requests } = createMockFetch(() => jsonResponse(drop));
    const client = new MailTD({ fetch });
    assert.deepEqual(await client.catchall.injectEmail("qa.test", "x", "raw"), drop);
    await client.catchall.createToken({ name: "ci", access_mode: "catchall_scoped", scope: "read" });
    assert.deepEqual(JSON.parse(requests[1]!.bodyText), { name: "ci", access_mode: "catchall_scoped", scope: "read" });
    await assert.rejects(client.tokens.create({ name: "bad", access_mode: "personal_full", scope: "read" }));
    assert.equal(requests.length, 2);
  });

  it("reconnects with the same headers, backfills once and stops on quota", async () => {
    let connections = 0;
    const delays: number[] = [];
    const { fetch, requests } = createMockFetch(req => {
      if (req.path.endsWith("/inboxes/qa%2B1")) {
        return jsonResponse({ msgs: [{ id: "2", from: "bob", to: "qa+1" }, { id: "1" }] });
      }
      assert.equal(req.path, "/api/v2/domains/private/stream/qa%2B1");
      assert.equal(req.headers.get("accept"), "text/event-stream");
      const text = ++connections === 1
        ? ': keepalive\r\n\r\nevent: message\r\ndata: {"id":"1",\r\ndata: "subject":"你好"}\r\n\r\nevent: reconnect\ndata: {"retry_ms":9}\n\n'
        : 'data: {"id":"2"}\n\nevent: quota_exceeded\ndata: {"error":"quota_exceeded"}\n\n';
      return new Response(new ReadableStream({ start(c) {
        for (const b of new TextEncoder().encode(text)) c.enqueue(Uint8Array.of(b));
        c.close();
      } }), { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
    });
    const client = new MailTD({ token: "td_s", fetch, sleep: async ms => { delays.push(ms); } });
    const got: string[] = [];
    await assert.rejects(async () => {
      for await (const m of client.catchall.streamMessages("private", "qa+1", { tenantId: 17, backfill: true })) {
        got.push(m.id + (m.subject ?? m.sender));
      }
    }, { code: "quota_exceeded" });
    assert.deepEqual(got, ["1你好", "2bob"]);
    assert.deepEqual(delays, [9]);
    assert.equal(requests.length, 3);
    for (const req of requests) {
      assert.equal(req.headers.get("authorization"), "Bearer td_s");
      assert.equal(req.headers.get("x-tenant-id"), "17");
      assert.equal(req.searchParams.has("token"), false);
    }
  });

  it("cancels an open body and bounds EOF retries", async () => {
    const controller = new AbortController();
    let closed = false;
    const headers = { "Content-Type": "text/event-stream" };
    const client = new MailTD({ fetch: async () => new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode('data: {"id":"1"}\n\n')); },
      cancel() { closed = true; },
    }), { headers }) });
    const stream = client.catchall.streamMessages("private", undefined, { signal: controller.signal });
    await stream.next();
    const pending = stream.next();
    controller.abort(new Error("cancel stream"));
    await assert.rejects(pending, /cancel stream/);
    assert.ok(closed);
    const { fetch, requests } = createMockFetch(() => new Response("", { headers }));
    const bounded = new MailTD({ fetch, maxRetries: 1, sleep: async () => {} });
    await assert.rejects(bounded.catchall.streamMessages("private").next(), /disconnected/);
    assert.equal(requests.length, 2);
  });
});

it("honors stream retry hints and stops on permission errors", async () => {
  const delays: number[] = [];
  let calls = 0;
  const { fetch } = createMockFetch(() => ++calls === 1
    ? jsonResponse({ error: "busy" }, 503, { "Retry-After": "1" })
    : jsonResponse({ error: "insufficient_scope" }, 403));
  const client = new MailTD({ fetch, sleep: async ms => { delays.push(ms); } });
  await assert.rejects(client.catchall.streamMessages("private").next(), { code: "insufficient_scope" });
  assert.deepEqual(delays, [1000]);
  assert.equal(calls, 2);
});

it("does not replay writes or read-and-delete operations on 429 or 503", async () => {
  for (const status of [429, 503]) {
    const { fetch, requests } = createMockFetch(() => jsonResponse({ error: "busy" }, status));
    const client = new MailTD({ fetch, sleep: async () => {} });
    const operations = [
      () => client.catchall.injectEmail("qa.test", "qa", "Subject: Test\r\n\r\nHi"),
      () => client.tokens.create({ name: "ci" }),
      () => client.webhooks.rotate("wh"),
      () => client.catchall.deleteAllInboxes("qa.test"),
      () => client.catchall.getMessage("qa.test", "m", { delete: "0s" }),
      () => client.catchall.listMessages("qa.test", "qa", { delete: "5m" }),
    ];
    for (const run of operations) {
      const before = requests.length;
      await assert.rejects(run, (error: unknown) => error instanceof APIError && error.status === status);
      assert.equal(requests.length - before, 1);
    }
  }
});
