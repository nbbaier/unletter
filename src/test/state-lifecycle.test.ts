import { describe, expect, it } from "vitest";
import { readFeedEmailIds } from "../lib/feed-index.ts";
import { releaseFeedSlot, reserveFeedSlot } from "../lib/identity.ts";
import { handleLogin, handleSignup } from "../routes/auth.ts";
import {
  handleCreateFeed,
  handleDeleteFeed,
  handleGetFeed,
} from "../routes/feeds.ts";
import { handleWebView } from "../routes/viewer.ts";
import { handleWaitlistSignup } from "../routes/waitlist.ts";
import { handleInboundWebhook } from "../routes/webhook.ts";
import { createAuthHeaders, createMockEnv } from "./utils.ts";

function createWebhookRequest(
  env: ReturnType<typeof createMockEnv>,
  emailId: string,
  feedId: string,
  receivedAt = "2026-03-01T00:00:00.000Z"
): Request {
  return new Request("http://localhost/api/webhook/inbound", {
    body: JSON.stringify({
      email: {
        from: {
          addresses: [{ address: "sender@example.com", name: "Sender" }],
          text: "sender@example.com",
        },
        id: emailId,
        parsedData: {
          htmlBody: `<p>${emailId}</p>`,
          textBody: emailId,
        },
        receivedAt,
        recipient: `${feedId}@${env.INBOUND_EMAIL_DOMAIN}`,
        subject: `Subject ${emailId}`,
        to: {
          addresses: [{ address: `${feedId}@${env.INBOUND_EMAIL_DOMAIN}` }],
          text: `${feedId}@${env.INBOUND_EMAIL_DOMAIN}`,
        },
      },
      event: "email.received",
      timestamp: "2026-03-01T00:00:00.000Z",
    }),
    headers: {
      "content-type": "application/json",
      "x-webhook-verification-token": env.WEBHOOK_SECRET,
    },
    method: "POST",
  });
}

async function seedFeed(env: ReturnType<typeof createMockEnv>, feedId: string) {
  await env.DATA.put(
    `feed:${feedId}`,
    JSON.stringify({
      createdAt: "2026-01-01T00:00:00.000Z",
      emailAddress: `${feedId}@${env.INBOUND_EMAIL_DOMAIN}`,
      id: feedId,
      name: "Lifecycle Feed",
      userId: "user-1",
    })
  );
  await env.DATA.put(`feed:${feedId}:emails`, JSON.stringify([]));
}

async function signupAndToken(env: ReturnType<typeof createMockEnv>) {
  const response = await handleSignup(
    new Request("http://localhost/api/auth/signup", {
      body: JSON.stringify({
        email: "owner@example.com",
        password: "password123",
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    }),
    env
  );
  const data = (await response.json()) as { token: string };
  return data.token;
}

describe("inbound email lifecycle", () => {
  it("keeps both emails when two deliveries overlap", async () => {
    const env = createMockEnv();
    const feedId = "feed-concurrent";
    await seedFeed(env, feedId);

    const [first, second] = await Promise.all([
      handleInboundWebhook(createWebhookRequest(env, "email-a", feedId), env),
      handleInboundWebhook(createWebhookRequest(env, "email-b", feedId), env),
    ]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const ids = await readFeedEmailIds(env.DATA, env.IDENTITY, feedId);
    expect(ids).toEqual(expect.arrayContaining(["email-a", "email-b"]));
    expect(ids).toHaveLength(2);

    const feed = await handleGetFeed(
      new Request(`http://localhost/feeds/${feedId}/rss`),
      env,
      feedId,
      "rss"
    );
    const body = await feed.text();
    expect(body).toContain("Subject email-a");
    expect(body).toContain("Subject email-b");
  });

  it("indexes an email whose blob was stored before the index write failed", async () => {
    const env = createMockEnv();
    const feedId = "feed-retry";
    const emailId = "email-retry";
    await seedFeed(env, feedId);
    await env.DATA.put(
      `email:${emailId}`,
      JSON.stringify({
        feedId,
        from: { email: "sender@example.com", name: "Sender" },
        html: "<p>retry</p>",
        id: emailId,
        subject: `Subject ${emailId}`,
        text: "retry",
        timestamp: "2026-03-01T00:00:00.000Z",
      })
    );

    const response = await handleInboundWebhook(
      createWebhookRequest(env, emailId, feedId),
      env
    );

    expect(response.status).toBe(200);
    const ids = await readFeedEmailIds(env.DATA, env.IDENTITY, feedId);
    expect(ids).toContain(emailId);
    const feed = await handleGetFeed(
      new Request(`http://localhost/feeds/${feedId}/rss`),
      env,
      feedId,
      "rss"
    );
    expect(await feed.text()).toContain(`Subject ${emailId}`);
  });

  it("does not store mail once a feed deletion has started", async () => {
    const env = createMockEnv();
    const feedId = "feed-deleting";
    await seedFeed(env, feedId);
    await env.DATA.put(`feed:${feedId}:deleting`, "1");

    const response = await handleInboundWebhook(
      createWebhookRequest(env, "email-late", feedId),
      env
    );

    expect(response.status).toBe(404);
    await expect(env.DATA.get("email:email-late")).resolves.toBeNull();
  });

  it("rolls back a write when deletion wins the race", async () => {
    const env = createMockEnv();
    const feedId = "feed-race-delete";
    const emailId = "email-race";
    await seedFeed(env, feedId);
    const originalPut = env.DATA.put.bind(env.DATA);
    env.DATA.put = ((key: string, value: string) => {
      const result = originalPut(key, value);
      if (key === `email:${emailId}`) {
        return result.then(() => originalPut(`feed:${feedId}:deleting`, "1"));
      }
      return result;
    }) as typeof env.DATA.put;

    const response = await handleInboundWebhook(
      createWebhookRequest(env, emailId, feedId),
      env
    );

    expect(response.status).toBe(404);
    await expect(env.DATA.get(`email:${emailId}`)).resolves.toBeNull();
    await expect(
      env.DATA.get(`feed:${feedId}:member:${emailId}`)
    ).resolves.toBeNull();
    const ids = await readFeedEmailIds(env.DATA, env.IDENTITY, feedId);
    expect(ids).not.toContain(emailId);
  });

  it("keeps a retried legacy email in its original place", async () => {
    const env = createMockEnv();
    const feedId = "feed-legacy-order";
    await seedFeed(env, feedId);
    const legacy = Array.from({ length: 200 }, (_, index) => `legacy-${index}`);
    await env.DATA.put(`feed:${feedId}:emails`, JSON.stringify(legacy));

    const retry = await handleInboundWebhook(
      createWebhookRequest(
        env,
        "legacy-199",
        feedId,
        "2026-01-01T00:00:00.000Z"
      ),
      env
    );
    const added = await handleInboundWebhook(
      createWebhookRequest(
        env,
        "email-new",
        feedId,
        "2026-06-01T00:00:00.000Z"
      ),
      env
    );

    expect(retry.status).toBe(200);
    expect(added.status).toBe(200);
    const ids = await readFeedEmailIds(env.DATA, env.IDENTITY, feedId);
    expect(ids).toHaveLength(200);
    expect(ids[0]).toBe("email-new");
    expect(ids.at(-1)).toBe("legacy-198");
    expect(ids).not.toContain("legacy-199");
  });

  it("does not list membership keys or cache a feed with a missing blob", async () => {
    const env = createMockEnv();
    const feedId = "feed-cache";
    await seedFeed(env, feedId);
    await env.DATA.put(
      `feed:${feedId}:emails`,
      JSON.stringify(["email-listed", "email-gap"])
    );
    await env.DATA.put(
      "email:email-listed",
      JSON.stringify({
        feedId,
        from: { email: "sender@example.com", name: "Sender" },
        html: "<p>listed</p>",
        id: "email-listed",
        subject: "Listed",
        text: "listed",
        timestamp: "2026-03-01T00:00:00.000Z",
      })
    );
    await Promise.all(
      Array.from({ length: 40 }, (_, index) =>
        Promise.all([
          env.DATA.put(`feed:${feedId}:member:extra-${index}`, "{}"),
          env.DATA.put(`feed:${feedId}:evicted:old-${index}`, "1"),
        ])
      )
    );
    let lists = 0;
    const originalList = env.DATA.list.bind(env.DATA);
    env.DATA.list = ((options?: { prefix?: string }) => {
      lists += 1;
      return originalList(options);
    }) as typeof env.DATA.list;

    const partial = await handleGetFeed(
      new Request(`http://localhost/feeds/${feedId}/rss`),
      env,
      feedId,
      "rss"
    );

    expect(lists).toBe(0);
    expect(partial.headers.get("etag")).toContain("partial");
    const cached = await env.DATA.list({ prefix: `feed:${feedId}:rss` });
    expect(cached.keys).toHaveLength(0);
    expect(await partial.text()).toContain("Listed");

    await env.DATA.put(
      "email:email-gap",
      JSON.stringify({
        feedId,
        from: { email: "sender@example.com", name: "Sender" },
        html: "<p>gap</p>",
        id: "email-gap",
        subject: "Gap",
        text: "gap",
        timestamp: "2026-02-01T00:00:00.000Z",
      })
    );
    const complete = await handleGetFeed(
      new Request(`http://localhost/feeds/${feedId}/rss`),
      env,
      feedId,
      "rss"
    );
    expect(complete.status).toBe(200);
    expect(complete.headers.get("etag")).not.toContain("partial");
    const stored = await env.DATA.list({ prefix: `feed:${feedId}:rss` });
    expect(stored.keys).toHaveLength(1);
  });

  it("changes the etag when a delayed email lands inside a full page", async () => {
    const env = createMockEnv();
    const feedId = "feed-delayed";
    await seedFeed(env, feedId);
    const day = (n: number) =>
      new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString();
    for (let n = 0; n < 51; n += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: deliveries are sequential like a provider's
      await handleInboundWebhook(
        createWebhookRequest(env, `email-${n}`, feedId, day(n)),
        env
      );
    }
    const before = await handleGetFeed(
      new Request(`http://localhost/feeds/${feedId}/rss`),
      env,
      feedId,
      "rss"
    );
    const etag = before.headers.get("etag") ?? "";
    expect(etag).not.toBe("");

    await handleInboundWebhook(
      createWebhookRequest(
        env,
        "email-delayed",
        feedId,
        new Date(Date.parse(day(50)) - 3_600_000).toISOString()
      ),
      env
    );
    const after = await handleGetFeed(
      new Request(`http://localhost/feeds/${feedId}/rss`, {
        headers: { "if-none-match": etag },
      }),
      env,
      feedId,
      "rss"
    );

    expect(after.status).toBe(200);
    expect(after.headers.get("etag")).not.toBe(etag);
    expect(await after.text()).toContain("Subject email-delayed");
  });

  it("returns a JSON error with CORS when storage fails during publish", async () => {
    const env = createMockEnv();
    const feedId = "feed-storage-error";
    await seedFeed(env, feedId);
    const originalGet = env.DATA.get.bind(env.DATA);
    env.DATA.get = ((key: string) =>
      key === `feed:${feedId}`
        ? Promise.reject(new Error("KV unavailable"))
        : originalGet(key)) as typeof env.DATA.get;

    const response = await handleInboundWebhook(
      createWebhookRequest(env, "email-fail", feedId),
      env
    );

    expect(response.status).toBe(500);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(await response.json()).toEqual({
      error: "Failed to process webhook",
    });
  });
});

describe("feed deletion lifecycle", () => {
  it("removes leftover emails when delete is retried after the blob is gone", async () => {
    const env = createMockEnv();
    const token = await signupAndToken(env);
    const userId = await env.DATA.get("user:email:owner@example.com");
    const feedId = "feed-cleanup";
    await env.DATA.put(
      `feed:${feedId}:cleanup`,
      JSON.stringify({ emailIds: ["email-left"], userId })
    );
    await env.DATA.put(
      "email:email-left",
      JSON.stringify({
        feedId,
        from: { email: "sender@example.com", name: "Sender" },
        html: "<p>left</p>",
        id: "email-left",
        subject: "Left behind",
        text: "left",
        timestamp: "2026-03-01T00:00:00.000Z",
      })
    );

    const response = await handleDeleteFeed(
      new Request(`http://localhost/api/feeds/${feedId}`, {
        headers: createAuthHeaders(token),
        method: "DELETE",
      }),
      env,
      { waitUntil: () => undefined },
      feedId
    );

    expect(response.status).toBe(200);
    await expect(env.DATA.get("email:email-left")).resolves.toBeNull();
    const view = await handleWebView(env, feedId, "email-left");
    expect(view.status).toBe(404);
  });

  it("keeps post-migration emails when a delete retry replaces the index", async () => {
    const env = createMockEnv();
    const token = await signupAndToken(env);
    const created = await handleCreateFeed(
      new Request("http://localhost/api/feeds", {
        body: JSON.stringify({ name: "Retry cleanup" }),
        headers: createAuthHeaders(token),
        method: "POST",
      }),
      env
    );
    const { feed } = (await created.json()) as { feed: { id: string } };
    const feedId = feed.id;
    await env.DATA.put(
      `feed:${feedId}:emails`,
      JSON.stringify(["legacy-email"])
    );
    await env.DATA.put(
      "email:legacy-email",
      JSON.stringify({
        feedId,
        from: { email: "sender@example.com", name: "Sender" },
        html: "<p>legacy</p>",
        id: "legacy-email",
        subject: "Legacy",
        text: "legacy",
        timestamp: "2026-01-01T00:00:00.000Z",
      })
    );
    const published = await handleInboundWebhook(
      createWebhookRequest(
        env,
        "email-new",
        feedId,
        "2026-06-01T00:00:00.000Z"
      ),
      env
    );
    expect(published.status).toBe(200);

    const originalDelete = env.DATA.delete.bind(env.DATA);
    env.DATA.delete = ((key: string) => {
      if (key === `feed:${feedId}`) {
        return Promise.reject(new Error("KV delete failed"));
      }
      return originalDelete(key);
    }) as typeof env.DATA.delete;
    const failed = await handleDeleteFeed(
      new Request(`http://localhost/api/feeds/${feedId}`, {
        headers: createAuthHeaders(token),
        method: "DELETE",
      }),
      env,
      { waitUntil: () => undefined },
      feedId
    );
    expect(failed.status).toBe(500);
    env.DATA.delete = originalDelete;

    const pending: Promise<unknown>[] = [];
    const retried = await handleDeleteFeed(
      new Request(`http://localhost/api/feeds/${feedId}`, {
        headers: createAuthHeaders(token),
        method: "DELETE",
      }),
      env,
      { waitUntil: (promise) => pending.push(promise) },
      feedId
    );
    await Promise.all(pending);

    expect(retried.status).toBe(200);
    await expect(env.DATA.get("email:legacy-email")).resolves.toBeNull();
    await expect(env.DATA.get("email:email-new")).resolves.toBeNull();
  });

  it("does not clear a feed index when a non-owner misses the feed record", async () => {
    const env = createMockEnv();
    const ownerToken = await signupAndToken(env);
    const created = await handleCreateFeed(
      new Request("http://localhost/api/feeds", {
        body: JSON.stringify({ name: "Owned" }),
        headers: createAuthHeaders(ownerToken),
        method: "POST",
      }),
      env
    );
    const { feed } = (await created.json()) as { feed: { id: string } };
    const feedId = feed.id;
    const published = await handleInboundWebhook(
      createWebhookRequest(env, "email-owned", feedId),
      env
    );
    expect(published.status).toBe(200);

    const stranger = await handleSignup(
      new Request("http://localhost/api/auth/signup", {
        body: JSON.stringify({
          email: "stranger@example.com",
          password: "password123",
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      }),
      env
    );
    const { token } = (await stranger.json()) as { token: string };
    const originalGet = env.DATA.get.bind(env.DATA);
    env.DATA.get = ((key: string) => {
      if (key === `feed:${feedId}`) {
        return Promise.resolve(null);
      }
      return originalGet(key);
    }) as typeof env.DATA.get;

    const response = await handleDeleteFeed(
      new Request(`http://localhost/api/feeds/${feedId}`, {
        headers: createAuthHeaders(token),
        method: "DELETE",
      }),
      env,
      { waitUntil: () => undefined },
      feedId
    );

    expect(response.status).toBe(404);
    env.DATA.get = originalGet;
    const ids = await readFeedEmailIds(env.DATA, env.IDENTITY, feedId);
    expect(ids).toContain("email-owned");
    await expect(env.DATA.get("email:email-owned")).resolves.toBeTruthy();
  });

  it("changes the feed etag when a delayed email sorts behind the newest", async () => {
    const env = createMockEnv();
    const feedId = "feed-etag-order";
    await seedFeed(env, feedId);
    for (let index = 0; index < 50; index += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: each delivery updates the ordered index
      const response = await handleInboundWebhook(
        createWebhookRequest(
          env,
          `email-${index}`,
          feedId,
          new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString()
        ),
        env
      );
      expect(response.status).toBe(200);
    }

    const before = await handleGetFeed(
      new Request(`http://localhost/feeds/${feedId}/rss`),
      env,
      feedId,
      "rss"
    );
    const etag = before.headers.get("etag");
    expect(etag).toBeTruthy();

    const delayed = await handleInboundWebhook(
      createWebhookRequest(
        env,
        "email-delayed",
        feedId,
        new Date(Date.UTC(2026, 0, 1, 0, 48, 30)).toISOString()
      ),
      env
    );
    expect(delayed.status).toBe(200);

    const after = await handleGetFeed(
      new Request(`http://localhost/feeds/${feedId}/rss`, {
        headers: { "if-none-match": etag ?? "" },
      }),
      env,
      feedId,
      "rss"
    );
    expect(after.status).toBe(200);
    expect(after.headers.get("etag")).not.toBe(etag);
    expect(await after.text()).toContain("Subject email-delayed");
  });

  it("does not let another user clear a feed whose record read misses", async () => {
    const env = createMockEnv();
    const feedId = "feed-stale-miss";
    await seedFeed(env, feedId);
    await handleInboundWebhook(
      createWebhookRequest(env, "email-kept", feedId),
      env
    );
    const token = await signupAndToken(env);
    const originalGet = env.DATA.get.bind(env.DATA);
    env.DATA.get = ((key: string) =>
      key === `feed:${feedId}`
        ? Promise.resolve(null)
        : originalGet(key)) as typeof env.DATA.get;

    const response = await handleDeleteFeed(
      new Request(`http://localhost/api/feeds/${feedId}`, {
        headers: createAuthHeaders(token),
        method: "DELETE",
      }),
      env,
      { waitUntil: () => undefined },
      feedId
    );
    env.DATA.get = originalGet;

    expect(response.status).toBe(404);
    const ids = await readFeedEmailIds(env.DATA, env.IDENTITY, feedId);
    expect(ids).toEqual(["email-kept"]);
    await expect(env.DATA.get("email:email-kept")).resolves.not.toBeNull();
  });

  it("keeps post-migration email ids when a delete is retried", async () => {
    const env = createMockEnv();
    const token = await signupAndToken(env);
    const headers = createAuthHeaders(token);
    const created = await handleCreateFeed(
      new Request("http://localhost/api/feeds", {
        body: JSON.stringify({ name: "Retry Delete" }),
        headers,
        method: "POST",
      }),
      env
    );
    const { feed } = (await created.json()) as { feed: { id: string } };
    const feedId = feed.id;
    await env.DATA.put(`feed:${feedId}:emails`, JSON.stringify(["legacy-1"]));
    await env.DATA.put(
      "email:legacy-1",
      JSON.stringify({
        feedId,
        from: { email: "sender@example.com", name: "Sender" },
        html: "<p>legacy</p>",
        id: "legacy-1",
        subject: "Legacy",
        text: "legacy",
        timestamp: "2026-01-01T00:00:00.000Z",
      })
    );
    const published = await handleInboundWebhook(
      createWebhookRequest(env, "email-new", feedId),
      env
    );
    expect(published.status).toBe(200);

    const originalDelete = env.DATA.delete.bind(env.DATA);
    let failRecordDelete = true;
    env.DATA.delete = ((key: string) => {
      if (key === `feed:${feedId}` && failRecordDelete) {
        failRecordDelete = false;
        return Promise.reject(new Error("KV delete failed"));
      }
      return originalDelete(key);
    }) as typeof env.DATA.delete;

    const sweeps: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (promise: Promise<unknown>) => sweeps.push(promise),
    };
    const deleteRequest = () =>
      new Request(`http://localhost/api/feeds/${feedId}`, {
        headers,
        method: "DELETE",
      });
    const first = await handleDeleteFeed(deleteRequest(), env, ctx, feedId);
    expect(first.status).toBe(500);
    const retry = await handleDeleteFeed(deleteRequest(), env, ctx, feedId);
    await Promise.all(sweeps);

    expect(retry.status).toBe(200);
    await expect(env.DATA.get("email:email-new")).resolves.toBeNull();
    await expect(env.DATA.get("email:legacy-1")).resolves.toBeNull();
  });

  it("hides a stored email when its feed has already been removed", async () => {
    const env = createMockEnv();
    await env.DATA.put(
      "email:email-orphan",
      JSON.stringify({
        feedId: "missing-feed",
        from: { email: "sender@example.com", name: "Sender" },
        html: "<p>orphan</p>",
        id: "email-orphan",
        subject: "Orphan",
        text: "orphan",
        timestamp: "2026-03-01T00:00:00.000Z",
      })
    );

    const view = await handleWebView(env, "missing-feed", "email-orphan");
    expect(view.status).toBe(404);
  });
});

describe("account and feed registration", () => {
  it("keeps both feeds when two creates overlap", async () => {
    const env = createMockEnv();
    const token = await signupAndToken(env);
    const headers = createAuthHeaders(token);
    const [first, second] = await Promise.all([
      handleCreateFeed(
        new Request("http://localhost/api/feeds", {
          body: JSON.stringify({ name: "One" }),
          headers,
          method: "POST",
        }),
        env
      ),
      handleCreateFeed(
        new Request("http://localhost/api/feeds", {
          body: JSON.stringify({ name: "Two" }),
          headers,
          method: "POST",
        }),
        env
      ),
    ]);

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const listed = await env.DATA.list({
      prefix: `user:${await env.DATA.get("user:email:owner@example.com")}:feed-item:`,
    });
    expect(listed.keys).toHaveLength(2);
  });

  it("allows one of two overlapping creates once the account is one under the cap", async () => {
    const env = createMockEnv();
    const token = await signupAndToken(env);
    const userId = await env.DATA.get("user:email:owner@example.com");
    if (!userId) {
      throw new Error("missing user");
    }
    await Promise.all(
      Array.from({ length: 24 }, (_, index) =>
        env.DATA.put(
          `user:${userId}:feed-item:seed-${index}`,
          JSON.stringify({
            createdAt: "2026-01-01T00:00:00.000Z",
            emailAddress: `seed-${index}@unletter.app`,
            id: `seed-${index}`,
            name: `Seed ${index}`,
          })
        )
      )
    );
    const headers = createAuthHeaders(token);
    const responses = await Promise.all(
      ["Alpha", "Beta"].map((name) =>
        handleCreateFeed(
          new Request("http://localhost/api/feeds", {
            body: JSON.stringify({ name }),
            headers,
            method: "POST",
          }),
          env
        )
      )
    );
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses).toEqual([201, 409]);
    const listed = await env.DATA.list({
      prefix: `user:${userId}:feed-item:`,
    });
    expect(listed.keys).toHaveLength(25);
  });

  it("does not restore a released feed slot from a stale known list", async () => {
    const env = createMockEnv();
    const userId = "user-quota";
    const imported = await reserveFeedSlot(env.IDENTITY, userId, "feed-b", 2, [
      "feed-a",
    ]);
    expect(imported.created).toBe(true);
    expect(imported.count).toBe(2);

    await releaseFeedSlot(env.IDENTITY, userId, "feed-a");
    const reserved = await reserveFeedSlot(env.IDENTITY, userId, "feed-c", 2, [
      "feed-a",
      "feed-b",
    ]);
    expect(reserved.created).toBe(true);
    expect(reserved.count).toBe(2);

    const blocked = await reserveFeedSlot(env.IDENTITY, userId, "feed-d", 2, [
      "feed-b",
      "feed-c",
    ]);
    expect(blocked.created).toBe(false);
    expect(blocked.full).toBe(true);
  });

  it("registers one account when two signups overlap", async () => {
    const env = createMockEnv();
    const email = "race@example.com";
    const attempts = [{ password: "passwordAAA" }, { password: "passwordBBB" }];
    const responses = await Promise.all(
      attempts.map((attempt) =>
        handleSignup(
          new Request("http://localhost/api/auth/signup", {
            body: JSON.stringify({ email, password: attempt.password }),
            headers: { "content-type": "application/json" },
            method: "POST",
          }),
          env
        )
      )
    );
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses).toEqual([201, 409]);

    const created = (await responses
      .find((response) => response.status === 201)
      ?.json()) as { user: { id: string } };
    const logins = await Promise.all(
      attempts.map((attempt) =>
        handleLogin(
          new Request("http://localhost/api/auth/login", {
            body: JSON.stringify({ email, password: attempt.password }),
            headers: { "content-type": "application/json" },
            method: "POST",
          }),
          env
        )
      )
    );
    const successes = logins.filter((response) => response.status === 200);
    expect(successes).toHaveLength(1);
    const session = (await successes[0]?.json()) as { user: { id: string } };
    expect(session.user.id).toBe(created.user.id);
  });

  it("adds an email to the waitlist once when two signups overlap", async () => {
    const env = createMockEnv();
    const email = "wait@example.com";
    const responses = await Promise.all(
      [0, 1].map(() =>
        handleWaitlistSignup(
          new Request("http://localhost/api/waitlist", {
            body: JSON.stringify({ email }),
            headers: { "content-type": "application/json" },
            method: "POST",
          }),
          env
        )
      )
    );
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses).toEqual([201, 409]);
    await expect(env.WAITLIST.get(email)).resolves.toContain(email);
  });
});
