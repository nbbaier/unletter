import { Hono } from "hono";
import { z } from "zod";
import type { worker } from "../../alchemy.run.ts";
import { initializeFeedQuota } from "../lib/identity.ts";
import { jsonResponse } from "../lib/response.ts";
import { timingSafeEqual } from "../lib/security.ts";
import { MAX_FEEDS_PER_USER } from "../lib/user-feeds.ts";

const MigrationSchema = z.object({
  feedIds: z.array(z.string().min(1)).max(MAX_FEEDS_PER_USER),
});

// This endpoint accepts an operator-verified snapshot, never an edge KV read.
export async function handleQuotaMigration(
  request: Request,
  env: typeof worker.Env,
  userId: string
): Promise<Response> {
  const authorization = request.headers.get("authorization") ?? "";
  const token = authorization.startsWith("Bearer ")
    ? authorization.slice(7)
    : "";
  if (
    !(env.ADMIN_API_KEY?.trim() && timingSafeEqual(token, env.ADMIN_API_KEY))
  ) {
    return jsonResponse({ error: "Not authorized" }, 401);
  }
  try {
    const { feedIds } = MigrationSchema.parse(await request.json());
    await initializeFeedQuota(env.IDENTITY, userId, feedIds);
    return jsonResponse({ message: "Feed quota initialized" });
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError) {
      return jsonResponse({ error: "Invalid quota migration manifest" }, 400);
    }
    console.error("Quota migration error:", error);
    return jsonResponse({ error: "Failed to initialize feed quota" }, 500);
  }
}

export const quotaMigrationRoutes = new Hono<{ Bindings: typeof worker.Env }>();
quotaMigrationRoutes.post("/feed-quotas/:userId/initialize", (c) =>
  handleQuotaMigration(c.req.raw, c.env, c.req.param("userId"))
);
