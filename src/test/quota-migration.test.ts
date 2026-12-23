import { describe, expect, it } from "vitest";
import {
  initializeFeedQuota,
  releaseFeedSlot,
  reserveFeedSlot,
} from "../lib/identity.ts";
import { handleQuotaMigration } from "../routes/quota-migration.ts";
import { createMockEnv } from "./utils.ts";

describe("quota migration", () => {
  it("fails closed on an incomplete request snapshot until verified initialization", async () => {
    const env = createMockEnv();
    const unverified = await reserveFeedSlot(
      env.IDENTITY,
      "legacy-user",
      "new",
      25,
      []
    );
    expect(unverified.migrationRequired).toBe(true);
    expect(unverified.created).toBe(false);
    const existing = Array.from({ length: 25 }, (_, index) => `feed-${index}`);
    await initializeFeedQuota(env.IDENTITY, "legacy-user", existing);
    const full = await reserveFeedSlot(
      env.IDENTITY,
      "legacy-user",
      "new",
      25,
      []
    );
    expect(full.full).toBe(true);
    await releaseFeedSlot(env.IDENTITY, "legacy-user", "feed-0");
    await initializeFeedQuota(env.IDENTITY, "legacy-user", existing);
    const available = await reserveFeedSlot(
      env.IDENTITY,
      "legacy-user",
      "new",
      25,
      existing
    );
    expect(available.created).toBe(true);
    expect(available.count).toBe(25);
  });

  it("requires admin authentication and validates the manifest", async () => {
    const env = createMockEnv();
    const request = (body: unknown, token: string) =>
      new Request("https://test/admin/feed-quotas/user/initialize", {
        body: JSON.stringify(body),
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        method: "POST",
      });
    expect(
      (
        await handleQuotaMigration(
          request({ feedIds: [] }, "wrong"),
          env,
          "user"
        )
      ).status
    ).toBe(401);
    expect(
      (
        await handleQuotaMigration(
          request({ feedIds: [42] }, env.ADMIN_API_KEY),
          env,
          "user"
        )
      ).status
    ).toBe(400);
    expect(
      (
        await handleQuotaMigration(
          request({ feedIds: ["existing"] }, env.ADMIN_API_KEY),
          env,
          "user"
        )
      ).status
    ).toBe(200);
    expect(
      (await reserveFeedSlot(env.IDENTITY, "user", "new", 1, [])).full
    ).toBe(true);
  });
});
