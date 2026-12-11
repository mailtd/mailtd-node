import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

import { deriveAuthKey } from "../dist/crypto.js";
import { MailTD } from "../dist/index.js";

function withMockServer(fn) {
  return new Promise((resolve, reject) => {
    const calls = [];
    const srv = createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw ? JSON.parse(raw) : null;
        calls.push({
          method: req.method,
          path: req.url,
          auth: req.headers.authorization,
          body,
        });

        const send = (status, payload) => {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(payload === undefined ? "" : JSON.stringify(payload));
        };

        if (req.method === "GET" && req.url === "/api/domains") {
          return send(200, {
            domains: [
              { id: "d-1", domain: "dbker.com", default: false, sort_order: 0, pro_only: true },
            ],
          });
        }
        if (req.method === "POST" && req.url === "/api/accounts") {
          return send(200, { id: "acc-1", address: body.address, token: "jwt-tok" });
        }
        if (req.method === "GET" && req.url === "/api/accounts/acc-1/messages/msg-1") {
          return send(200, {
            id: "msg-1",
            sender: "noreply@github.com",
            from: "GitHub <noreply@github.com>",
            subject: "Verify",
            address: "alice@dbker.com",
            size: 256,
            created_at: "2026-12-11T00:00:00Z",
            text_body: "Hi",
            html_body: null,
            attachments: null,
            auth_results: {
              spf: "pass",
              dkim: "pass",
              dmarc: "pass",
              dkim_domain: "github.com",
              from_domain: "github.com",
            },
          });
        }
        if (req.method === "GET" && req.url.startsWith("/api/accounts/acc-1/messages")) {
          return send(200, { messages: null, page: 1 });
        }
        if (req.method === "GET" && req.url === "/api/user/mail-auth") {
          return send(200, { verify_enabled: true, reject_spoofed: false });
        }
        if (req.method === "PUT" && req.url === "/api/user/mail-auth") {
          return send(200, {
            verify_enabled: body.verify_enabled,
            reject_spoofed: body.reject_spoofed,
          });
        }
        return send(404, { error: "not_found" });
      });
    });

    srv.listen(0, "127.0.0.1", async () => {
      const { port } = srv.address();
      const baseUrl = `http://127.0.0.1:${port}`;
      try {
        await fn(baseUrl, calls);
        srv.close(() => resolve());
      } catch (err) {
        srv.close(() => reject(err));
      }
    });
  });
}

test("accounts.create: bare username draws domain and derives auth_key", async () => {
  await withMockServer(async (baseUrl, calls) => {
    const c = new MailTD({ token: "td_pro_tok", baseUrl });
    const res = await c.accounts.create("alice", { password: "secret123" });
    assert.equal(res.address, "alice@dbker.com");
    assert.equal(res.password, undefined);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].method, "GET");
    assert.equal(calls[0].path, "/api/domains");
    assert.equal(calls[0].auth, "Bearer td_pro_tok");
    assert.equal(calls[1].body.address, "alice@dbker.com");
    assert.equal(calls[1].body.auth_key, await deriveAuthKey("alice@dbker.com", "secret123"));
  });
});

test("accounts.create: bare username auto-generates password when omitted", async () => {
  await withMockServer(async (baseUrl, calls) => {
    const c = new MailTD({ token: "td_pro_tok", baseUrl });
    const res = await c.accounts.create("bob");
    assert.equal(res.address, "bob@dbker.com");
    assert.equal(typeof res.password, "string");
    assert.equal(res.password.length, 12);
    assert.equal(calls[1].body.auth_key, await deriveAuthKey("bob@dbker.com", res.password));
  });
});

test("accounts.create: full address skips /api/domains", async () => {
  await withMockServer(async (baseUrl, calls) => {
    const c = new MailTD({ token: "td_pro_tok", baseUrl });
    const res = await c.accounts.create("carol@myco.com", { password: "pw" });
    assert.equal(res.address, "carol@myco.com");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "POST");
  });
});

test("accounts.create: rejects invalid inputs and empty password", async () => {
  const c = new MailTD({ token: "td_pro_tok", baseUrl: "http://127.0.0.1:1" });
  for (const bad of ["", "   ", "@dbker.com", "alice@", "a@b@c.com", "alice bob"]) {
    await assert.rejects(() => c.accounts.create(bad, { password: "pw" }));
  }
  await assert.rejects(() => c.accounts.create("alice", { password: "" }));
});

test("messages: null attachments/messages and auth_results preserved", async () => {
  await withMockServer(async (baseUrl) => {
    const c = new MailTD({ token: "td_pro_tok", baseUrl });
    const detail = await c.messages.get("acc-1", "msg-1");
    assert.deepEqual(detail.attachments, []);
    assert.equal(detail.auth_results?.spf, "pass");
    assert.equal(detail.auth_results?.dkim, "pass");
    assert.equal(detail.auth_results?.dmarc, "pass");

    const list = await c.messages.list("acc-1");
    assert.deepEqual(list.messages, []);
  });
});

test("user: getMailAuth and updateMailAuth", async () => {
  await withMockServer(async (baseUrl) => {
    const c = new MailTD({ token: "td_pro_tok", baseUrl });
    const s0 = await c.user.getMailAuth();
    assert.deepEqual(s0, { verify_enabled: true, reject_spoofed: false });

    const s1 = await c.user.updateMailAuth({ verify_enabled: true, reject_spoofed: true });
    assert.deepEqual(s1, { verify_enabled: true, reject_spoofed: true });
  });
});
