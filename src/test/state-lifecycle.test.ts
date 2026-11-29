import { describe, expect, it } from "vitest";
import { readFeedEmailIds } from "../lib/feed-index.ts";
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
  feedId: string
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
        receivedAt: "2026-03-01T00:00:00.000Z",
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
    const ids = await readFeedEmailIds(env.DATA, feedId);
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
    const ids = await readFeedEmailIds(env.DATA, feedId);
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
  });
});

describe("feed deletion lifecycle", () => {
  it("removes leftover emails when delete is retried after the blob is gone", async () => {
    const env = createMockEnv();
    const token = await signupAndToken(env);
    const feedId = "feed-cleanup";
    await env.DATA.put(
      `feed:${feedId}:cleanup`,
      JSON.stringify({ emailIds: ["email-left"] })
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
