import { describe, expect, it } from "vitest";
import { RateLimiterDO } from "../durable-objects/rate-limiter.ts";
import { createMemoryDurableObjectState } from "./utils.ts";

function windowStart(nowSeconds: number, windowSeconds: number): number {
  return Math.floor(nowSeconds / windowSeconds);
}

describe("RateLimiterDO alarm", () => {
  it("keeps the active hourly counter", async () => {
    const now = Math.floor(Date.now() / 1000);
    const key = `count:3600:${windowStart(now, 3600)}`;
    const state = createMemoryDurableObjectState();
    await state.storage.put(key, 2);
    const limiter = new RateLimiterDO(state, {} as Env);

    await limiter.alarm();

    await expect(state.storage.get(key)).resolves.toBe(2);
  });

  it("deletes an hourly counter that ended more than one window ago", async () => {
    const now = Math.floor(Date.now() / 1000);
    const key = `count:3600:${windowStart(now, 3600) - 3}`;
    const state = createMemoryDurableObjectState();
    await state.storage.put(key, 3);
    const limiter = new RateLimiterDO(state, {} as Env);

    await limiter.alarm();

    await expect(state.storage.get(key)).resolves.toBeUndefined();
  });

  it("keeps the current minute and deletes a minute that is five windows old", async () => {
    const now = Math.floor(Date.now() / 1000);
    const currentKey = `count:60:${windowStart(now, 60)}`;
    const expiredKey = `count:60:${windowStart(now, 60) - 5}`;
    const state = createMemoryDurableObjectState();
    await state.storage.put(currentKey, 1);
    await state.storage.put(expiredKey, 4);
    const limiter = new RateLimiterDO(state, {} as Env);

    await limiter.alarm();

    await expect(state.storage.get(currentKey)).resolves.toBe(1);
    await expect(state.storage.get(expiredKey)).resolves.toBeUndefined();
  });

  it("drops legacy counter keys and keeps unrelated records", async () => {
    const state = createMemoryDurableObjectState();
    await state.storage.put("count:12345", 9);
    await state.storage.put("alarm-meta", "keep");
    const limiter = new RateLimiterDO(state, {} as Env);

    await limiter.alarm();

    await expect(state.storage.get("count:12345")).resolves.toBeUndefined();
    await expect(state.storage.get("alarm-meta")).resolves.toBe("keep");
  });
});
