import type { worker } from "../../alchemy.run.ts";
import { readFeedIndex } from "./identity.ts";

type DataKV = (typeof worker.Env)["DATA"];

export const MAX_EMAILS_PER_FEED = 200;

function memberPrefix(feedId: string): string {
  return `feed:${feedId}:member:`;
}

function evictedPrefix(feedId: string): string {
  return `feed:${feedId}:evicted:`;
}

export function feedDeletingKey(feedId: string): string {
  return `feed:${feedId}:deleting`;
}

export function feedMemberKey(feedId: string, emailId: string): string {
  return `${memberPrefix(feedId)}${emailId}`;
}

export function feedEvictedKey(feedId: string, emailId: string): string {
  return `${evictedPrefix(feedId)}${emailId}`;
}

export function feedCleanupKey(feedId: string): string {
  return `feed:${feedId}:cleanup`;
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

function emailIdFromKey(key: string, prefix: string): string {
  return key.slice(prefix.length);
}

export function readCleanupEmailIds(raw: string | null): string[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) {
      return [];
    }
    const { emailIds } = parsed as { emailIds?: unknown };
    if (
      Array.isArray(emailIds) &&
      emailIds.every((item) => typeof item === "string")
    ) {
      return emailIds;
    }
  } catch {
    return [];
  }
  return [];
}

export function readLegacyEmailIds(raw: string | null): string[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      Array.isArray(parsed) &&
      parsed.every((item) => typeof item === "string")
    ) {
      return parsed;
    }
  } catch {
    return [];
  }
  return [];
}

export async function readFeedEmailIds(
  kv: DataKV,
  namespace: DurableObjectNamespace,
  feedId: string
): Promise<string[]> {
  const index = await readFeedIndex(namespace, feedId);
  if (index.migrated) {
    return index.ids;
  }
  return readLegacyEmailIds(await kv.get(`feed:${feedId}:emails`));
}

export async function invalidateFeedCache(
  kv: DataKV,
  feedId: string
): Promise<void> {
  const cacheKeys = [
    ...(await listKeys(kv, `feed:${feedId}:rss`)),
    ...(await listKeys(kv, `feed:${feedId}:atom`)),
  ];
  await Promise.all(cacheKeys.map((key) => kv.delete(key)));
}

export async function rollbackInboundEmail(
  kv: DataKV,
  feedId: string,
  emailId: string
): Promise<void> {
  await kv.delete(feedMemberKey(feedId, emailId));
  await kv.delete(`email:${emailId}`);
}

export async function sweepFeedResiduals(
  kv: DataKV,
  feedId: string
): Promise<boolean> {
  const membersPrefix = memberPrefix(feedId);
  const tombstonePrefix = evictedPrefix(feedId);
  const [memberKeys, evictedKeys, cleanupRaw, legacyRaw, deleting] =
    await Promise.all([
      listKeys(kv, membersPrefix),
      listKeys(kv, tombstonePrefix),
      kv.get(feedCleanupKey(feedId)),
      kv.get(`feed:${feedId}:emails`),
      kv.get(feedDeletingKey(feedId)),
    ]);

  const emailIds = new Set<string>();
  for (const key of memberKeys) {
    emailIds.add(emailIdFromKey(key, membersPrefix));
  }
  for (const emailId of readLegacyEmailIds(legacyRaw)) {
    emailIds.add(emailId);
  }
  for (const emailId of readCleanupEmailIds(cleanupRaw)) {
    emailIds.add(emailId);
  }

  const cacheKeys = [
    ...(await listKeys(kv, `feed:${feedId}:rss`)),
    ...(await listKeys(kv, `feed:${feedId}:atom`)),
  ];
  const found =
    memberKeys.length > 0 ||
    evictedKeys.length > 0 ||
    cleanupRaw !== null ||
    legacyRaw !== null ||
    deleting !== null ||
    emailIds.size > 0 ||
    cacheKeys.length > 0;

  await Promise.all(
    [...emailIds].map((emailId) => kv.delete(`email:${emailId}`))
  );
  await Promise.all([
    ...memberKeys.map((key) => kv.delete(key)),
    ...evictedKeys.map((key) => kv.delete(key)),
    ...cacheKeys.map((key) => kv.delete(key)),
    kv.delete(feedCleanupKey(feedId)),
    kv.delete(`feed:${feedId}:emails`),
    kv.delete(feedDeletingKey(feedId)),
    kv.delete(`feed:${feedId}:rss`),
    kv.delete(`feed:${feedId}:atom`),
  ]);

  return found;
}
