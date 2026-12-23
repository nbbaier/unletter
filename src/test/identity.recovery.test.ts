import { describe, expect, it } from "vitest";
import { IdentityDO } from "../durable-objects/identity.ts";
import { createMemoryDurableObjectState, createMockEnv } from "./utils.ts";

function request(body: unknown): Request {
  return new Request("https://identity.internal/record", {
    body: JSON.stringify(body),
    method: "POST",
  });
}

describe("IdentityDO recovery", () => {
  it("does not repeat completed materialization after object recreation", async () => {
    const env = createMockEnv();
    const state = createMemoryDurableObjectState();
    let object = new IdentityDO(state, env);
    const put = env.WAITLIST.put.bind(env.WAITLIST);
    let writes = 0;
    env.WAITLIST.put = ((key: string, value: string) => {
      writes += 1;
      return put(key, value);
    }) as typeof env.WAITLIST.put;
    await object.fetch(
      request({
        op: "put-if-absent",
        value: JSON.stringify({ email: "restored@example.com" }),
      })
    );
    expect(
      (
        await object.fetch(
          request({ kind: "waitlist", op: "materialize-claim" })
        )
      ).status
    ).toBe(200);
    object = new IdentityDO(state, env);
    expect(
      (
        await object.fetch(
          request({ kind: "waitlist", op: "materialize-claim" })
        )
      ).status
    ).toBe(200);
    expect(writes).toBe(1);
  });

  it("retains the deletion barrier and pending cleanup across object recreation", async () => {
    const env = createMockEnv();
    const state = createMemoryDurableObjectState();
    let object = new IdentityDO(state, env);
    await object.fetch(
      request({
        blob: "{}",
        emailId: "before",
        legacyIds: [],
        op: "publish-email",
        timestamp: "2026-11-30",
      })
    );
    await object.fetch(
      request({ legacyIds: [], op: "delete-index", userId: "owner" })
    );
    object = new IdentityDO(state, env);
    const published = await object.fetch(
      request({
        blob: "{}",
        emailId: "after",
        legacyIds: [],
        op: "publish-email",
        timestamp: "2026-11-30",
      })
    );
    expect((await published.json()).deleted).toBe(true);
    expect(await env.DATA.get("email:after")).toBeNull();
    const read = await object.fetch(request({ op: "read-index" }));
    expect(await read.json()).toMatchObject({
      ids: [],
      owner: "owner",
      pendingCleanup: ["before"],
      status: "deleted",
    });
  });
});
