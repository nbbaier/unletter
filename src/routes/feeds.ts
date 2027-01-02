import { Feed as RSSFeed } from "feed";
import { Hono } from "hono";
import { nanoid } from "nanoid";
import { z } from "zod";
import type { worker } from "../../alchemy.run.ts";
import {
  feedDeletingKey,
  markFeedDeleting,
  readDeletionOwner,
  readFeedEmailIds,
  recordCleanupIds,
  sweepFeedResiduals,
} from "../lib/feed-index.ts";
import {
  beginFeedDeletion,
  clearFeedIndex,
  readFeedIndex,
  releaseFeedSlot,
  reserveFeedSlot,
} from "../lib/identity.ts";
import { jsonResponse } from "../lib/response.ts";
import { CreateFeedSchema, getFirstError } from "../lib/schemas.ts";
import {
  addUserFeed,
  listUserFeeds,
  MAX_FEEDS_PER_USER,
  removeUserFeed,
} from "../lib/user-feeds.ts";
import type { Feed, StoredEmail } from "../types.ts";
import { authenticateRequest } from "./auth.ts";
import { handleWebView } from "./viewer.ts";

type WorkerEnv = typeof worker.Env;

function trimTrailingSlash(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

// Hashing every displayed id makes any change to the visible items (a delayed
// email sorted into the middle, an eviction) produce a new tag.
async function buildFeedEtag(
  feedId: string,
  format: "rss" | "atom",
  emailIds: string[]
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(emailIds.join("\n"))
  );
  const hash = Array.from(new Uint8Array(digest).slice(0, 12), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
  return `W/"${feedId}:${format}:${emailIds.length}:${hash}"`;
}

export const apiFeedRoutes = new Hono<{ Bindings: WorkerEnv }>();
export const publicFeedRoutes = new Hono<{ Bindings: WorkerEnv }>();

export async function handleCreateFeed(
  request: Request,
  env: WorkerEnv
): Promise<Response> {
  const auth = await authenticateRequest(request, env);
  if (auth instanceof Response) {
    return auth;
  }

  try {
    const body = await request.json();
    const { name } = CreateFeedSchema.parse(body);

    const feedId = nanoid(10);
    const emailAddress = `${feedId}@${env.INBOUND_EMAIL_DOMAIN}`;

    const feed: Feed = {
      createdAt: new Date().toISOString(),
      emailAddress,
      id: feedId,
      name,
      userId: auth.userId,
    };
    const listedFeed = {
      createdAt: feed.createdAt,
      emailAddress: feed.emailAddress,
      id: feed.id,
      name: feed.name,
    };
    const existingFeeds = await listUserFeeds(env.DATA, auth.userId);
    const reservation = await reserveFeedSlot(
      env.IDENTITY,
      auth.userId,
      feed.id,
      MAX_FEEDS_PER_USER,
      existingFeeds.map((item) => item.id)
    );
    if (reservation.migrationRequired) {
      return jsonResponse(
        { error: "Account feed quota requires migration" },
        503
      );
    }
    if (!reservation.created) {
      return jsonResponse(
        { error: `Feed limit reached (${MAX_FEEDS_PER_USER} max per account)` },
        409
      );
    }

    try {
      await env.DATA.put(`feed:${feedId}`, JSON.stringify(feed));
      await env.DATA.put(`feed:${feedId}:emails`, JSON.stringify([]));
      await addUserFeed(env.DATA, auth.userId, listedFeed);
    } catch (error) {
      await releaseFeedSlot(env.IDENTITY, auth.userId, feed.id);
      await env.DATA.delete(`feed:${feedId}`);
      await env.DATA.delete(`feed:${feedId}:emails`);
      await removeUserFeed(env.DATA, auth.userId, feed.id);
      throw error;
    }

    return jsonResponse(
      {
        feed: listedFeed,
      },
      201
    );
  } catch (error) {
    if (error instanceof z.ZodError) {
      return jsonResponse({ error: getFirstError(error) }, 400);
    }
    console.error("Create feed error:", error);
    return jsonResponse({ error: "Failed to create feed" }, 500);
  }
}

export async function handleListFeeds(
  request: Request,
  env: WorkerEnv
): Promise<Response> {
  const auth = await authenticateRequest(request, env);
  if (auth instanceof Response) {
    return auth;
  }

  try {
    const feeds = await listUserFeeds(env.DATA, auth.userId);
    return jsonResponse({ feeds });
  } catch (error) {
    console.error("List feeds error:", error);
    return jsonResponse({ error: "Failed to list feeds" }, 500);
  }
}

async function resumeMissingFeedDeletion(
  env: WorkerEnv,
  userId: string,
  feedId: string
): Promise<Response> {
  const lifecycle = await readFeedIndex(env.IDENTITY, feedId);
  if (lifecycle.owner && lifecycle.owner !== userId) {
    return jsonResponse({ error: "Feed not found" }, 404);
  }
  const removedDangling = await removeUserFeed(env.DATA, userId, feedId);
  if (removedDangling) {
    await releaseFeedSlot(env.IDENTITY, userId, feedId);
  } else if (
    lifecycle.owner !== userId &&
    (await readDeletionOwner(env.DATA, feedId)) !== userId
  ) {
    return jsonResponse({ error: "Feed not found" }, 404);
  }
  await beginFeedDeletion(env.IDENTITY, feedId, userId, []);
  await clearFeedIndex(env.IDENTITY, feedId);
  const swept = await sweepFeedResiduals(env.DATA, feedId, env.IDENTITY);
  if (removedDangling || swept) {
    return jsonResponse({ message: "Feed deleted" });
  }
  return jsonResponse({ error: "Feed not found" }, 404);
}

export async function handleDeleteFeed(
  request: Request,
  env: WorkerEnv,
  executionCtx: { waitUntil: (promise: Promise<unknown>) => void },
  feedId: string
): Promise<Response> {
  const auth = await authenticateRequest(request, env);
  if (auth instanceof Response) {
    return auth;
  }

  try {
    // Get feed and verify ownership
    const feedData = await env.DATA.get(`feed:${feedId}`);
    if (!feedData) {
      return await resumeMissingFeedDeletion(env, auth.userId, feedId);
    }

    const feed: Feed = JSON.parse(feedData);
    if (feed.userId !== auth.userId) {
      return jsonResponse({ error: "Not authorized" }, 403);
    }

    const emailIds = await readFeedEmailIds(env.DATA, env.IDENTITY, feedId);
    await beginFeedDeletion(env.IDENTITY, feedId, auth.userId, emailIds);
    await markFeedDeleting(env.DATA, feedId, auth.userId);
    await recordCleanupIds(env.DATA, feedId, auth.userId, emailIds);

    await removeUserFeed(env.DATA, auth.userId, feedId);
    await releaseFeedSlot(env.IDENTITY, auth.userId, feedId);
    await clearFeedIndex(env.IDENTITY, feedId);
    await env.DATA.delete(`feed:${feedId}`);

    executionCtx.waitUntil(
      sweepFeedResiduals(env.DATA, feedId, env.IDENTITY).catch(
        (error: unknown) => {
          console.error("Feed cleanup failed:", error);
        }
      )
    );

    return jsonResponse({ message: "Feed deleted" });
  } catch (error) {
    console.error("Delete feed error:", error);
    return jsonResponse({ error: "Failed to delete feed" }, 500);
  }
}

export async function handleGetFeed(
  request: Request,
  env: WorkerEnv,
  feedId: string,
  format: "rss" | "atom"
): Promise<Response> {
  const contentType =
    format === "atom"
      ? "application/atom+xml; charset=utf-8"
      : "application/rss+xml; charset=utf-8";

  try {
    // Get feed metadata and email list upfront to compute etag
    const [feedData, deleting, emailIdsAll] = await Promise.all([
      env.DATA.get(`feed:${feedId}`),
      env.DATA.get(feedDeletingKey(feedId)),
      readFeedEmailIds(env.DATA, env.IDENTITY, feedId),
    ]);

    if (!feedData || deleting) {
      return jsonResponse({ error: "Feed not found" }, 404);
    }

    if ((await readFeedIndex(env.IDENTITY, feedId)).status === "deleted") {
      return jsonResponse({ error: "Feed not found" }, 404);
    }
    const emailIds = emailIdsAll.slice(0, 50);

    const etag = await buildFeedEtag(feedId, format, emailIds);
    const ifNoneMatch = request.headers.get("if-none-match");

    if (ifNoneMatch === etag) {
      return new Response(null, {
        headers: {
          "access-control-allow-origin": "*",
          "cache-control": "public, max-age=300",
          etag,
        },
        status: 304,
      });
    }

    // Include the etag in the cache key so stale generators cannot overwrite
    // the cache entry for the latest feed version after invalidation.
    const cacheKey = `feed:${feedId}:${format}:${encodeURIComponent(etag)}`;
    const cachedFeed = await env.DATA.get(cacheKey);

    if (cachedFeed) {
      return new Response(cachedFeed, {
        headers: {
          "access-control-allow-origin": "*",
          "cache-control": "public, max-age=300",
          "content-type": contentType,
          etag,
        },
      });
    }

    const feed: Feed = JSON.parse(feedData);
    const baseUrl = trimTrailingSlash(env.APP_BASE_URL);

    // Fetch emails
    const emailDataPromises = emailIds.map((id) => env.DATA.get(`email:${id}`));
    const emailDataList = await Promise.all(emailDataPromises);

    const emails: StoredEmail[] = [];
    for (const emailData of emailDataList) {
      if (emailData) {
        emails.push(JSON.parse(emailData));
      }
    }

    // Build feed
    const rssFeed = new RSSFeed({
      copyright: "",
      description: `Newsletter feed: ${feed.name}`,
      generator: "unletter",
      id: `${baseUrl}/feeds/${feedId}`,
      language: "en",
      link: `${baseUrl}/feeds/${feedId}`,
      title: feed.name,
      updated: emails.length > 0 ? new Date(emails[0].timestamp) : new Date(),
    });

    for (const email of emails) {
      rssFeed.addItem({
        author: [{ name: email.from.name || email.from.email }],
        content: email.html,
        date: new Date(email.timestamp),
        description: email.text.slice(0, 500),
        id: `${baseUrl}/feeds/${feedId}/view/${email.id}`,
        link: `${baseUrl}/feeds/${feedId}/view/${email.id}`,
        title: email.subject,
      });
    }

    const output = format === "atom" ? rssFeed.atom1() : rssFeed.rss2();
    const complete = emails.length === emailIds.length;
    const responseTag = complete ? etag : `${etag};partial`;

    if (complete) {
      await env.DATA.put(cacheKey, output, { expirationTtl: 604_800 });
    }

    return new Response(output, {
      headers: {
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=300",
        "content-type": contentType,
        etag: responseTag,
      },
    });
  } catch (error) {
    console.error("Feed generation error:", error);
    return jsonResponse({ error: "Failed to generate feed" }, 500);
  }
}

apiFeedRoutes.post("/", (c) => handleCreateFeed(c.req.raw, c.env));
apiFeedRoutes.get("/", (c) => handleListFeeds(c.req.raw, c.env));
apiFeedRoutes.delete("/:feedId", (c) =>
  handleDeleteFeed(c.req.raw, c.env, c.executionCtx, c.req.param("feedId"))
);

publicFeedRoutes.get("/:feedId/view/:emailId", (c) =>
  handleWebView(c.env, c.req.param("feedId"), c.req.param("emailId"))
);
publicFeedRoutes.get("/:feedId/atom", (c) =>
  handleGetFeed(c.req.raw, c.env, c.req.param("feedId"), "atom")
);
publicFeedRoutes.get("/:feedId/rss", (c) =>
  handleGetFeed(c.req.raw, c.env, c.req.param("feedId"), "rss")
);
publicFeedRoutes.get("/:feedId", (c) =>
  handleGetFeed(c.req.raw, c.env, c.req.param("feedId"), "rss")
);
