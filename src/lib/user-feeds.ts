import type { worker } from "../../alchemy.run.ts";
import type { Feed } from "../types.ts";

type DataKV = (typeof worker.Env)["DATA"];

export const MAX_FEEDS_PER_USER = 25;

export type ListedFeed = Omit<Feed, "userId">;

type LegacyFeedEntry = string | ListedFeed;

function feedItemKey(userId: string, feedId: string): string {
  return `user:${userId}:feed-item:${feedId}`;
}

function legacyFeedsKey(userId: string): string {
  return `user:${userId}:feeds`;
}

function isListedFeed(value: unknown): value is ListedFeed {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const feed = value as Partial<ListedFeed>;
  return (
    typeof feed.id === "string" &&
    typeof feed.name === "string" &&
    typeof feed.emailAddress === "string" &&
    typeof feed.createdAt === "string"
  );
}

async function listKeys(kv: DataKV, prefix: string): Promise<string[]> {
  const names: string[] = [];
  let cursor: string | undefined;
  let listComplete = false;

  while (!listComplete) {
    // biome-ignore lint/performance/noAwaitInLoops: KV list pagination requires the previous cursor
    const page = await kv.list({ cursor, limit: 1000, prefix });
    listComplete = page.list_complete;
    cursor = page.list_complete ? undefined : page.cursor;
    for (const key of page.keys) {
      names.push(key.name);
    }
  }

  return names;
}

async function readLegacyEntries(
  kv: DataKV,
  userId: string
): Promise<LegacyFeedEntry[]> {
  const raw = await kv.get(legacyFeedsKey(userId));
  if (!raw) {
    return [];
  }
  return JSON.parse(raw) as LegacyFeedEntry[];
}

export async function listUserFeeds(
  kv: DataKV,
  userId: string
): Promise<ListedFeed[]> {
  const itemPrefix = `user:${userId}:feed-item:`;
  const [itemKeys, legacyEntries] = await Promise.all([
    listKeys(kv, itemPrefix),
    readLegacyEntries(kv, userId),
  ]);
  const itemFeeds = await Promise.all(
    itemKeys.map(async (key) => {
      const raw = await kv.get(key);
      if (!raw) {
        return null;
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        return isListedFeed(parsed) ? parsed : null;
      } catch {
        return null;
      }
    })
  );

  const feeds: ListedFeed[] = [];
  const seen = new Set<string>();
  for (const feed of itemFeeds) {
    if (!feed || seen.has(feed.id)) {
      continue;
    }
    seen.add(feed.id);
    feeds.push(feed);
  }

  const legacyObjects = legacyEntries.filter(
    (entry): entry is ListedFeed => typeof entry !== "string"
  );
  for (const entry of legacyObjects) {
    if (seen.has(entry.id)) {
      continue;
    }
    seen.add(entry.id);
    feeds.push(entry);
  }

  const legacyIds = legacyEntries.filter(
    (entry): entry is string => typeof entry === "string" && !seen.has(entry)
  );
  const hydrated = await Promise.all(
    legacyIds.map(async (entry) => {
      const feedRaw = await kv.get(`feed:${entry}`);
      if (!feedRaw) {
        return null;
      }
      const feed = JSON.parse(feedRaw) as Feed;
      const listed: ListedFeed = {
        createdAt: feed.createdAt,
        emailAddress: feed.emailAddress,
        id: feed.id,
        name: feed.name,
      };
      return listed;
    })
  );
  for (const feed of hydrated) {
    if (!feed || seen.has(feed.id)) {
      continue;
    }
    seen.add(feed.id);
    feeds.push(feed);
  }

  return feeds;
}

export async function addUserFeed(
  kv: DataKV,
  userId: string,
  feed: ListedFeed
): Promise<void> {
  await kv.put(feedItemKey(userId, feed.id), JSON.stringify(feed));
}

export async function removeUserFeed(
  kv: DataKV,
  userId: string,
  feedId: string
): Promise<boolean> {
  const itemKey = feedItemKey(userId, feedId);
  const [item, legacyEntries] = await Promise.all([
    kv.get(itemKey),
    readLegacyEntries(kv, userId),
  ]);
  const legacyHadFeed = legacyEntries.some((entry) => {
    const id = typeof entry === "string" ? entry : entry.id;
    return id === feedId;
  });

  if (item) {
    await kv.delete(itemKey);
  }

  if (legacyHadFeed) {
    const updated = legacyEntries.filter((entry) => {
      const id = typeof entry === "string" ? entry : entry.id;
      return id !== feedId;
    });
    await kv.put(legacyFeedsKey(userId), JSON.stringify(updated));
  }

  return item !== null || legacyHadFeed;
}
