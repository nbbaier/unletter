import type { worker } from "../../alchemy.run.ts";

type DataKV = (typeof worker.Env)["DATA"];

export const MAX_EMAILS_PER_FEED = 200;

interface MemberRecord {
  emailId: string;
  timestamp: string;
}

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

export async function readFeedEmailIds(
  kv: DataKV,
  feedId: string
): Promise<string[]> {
  const membersPrefix = memberPrefix(feedId);
  const tombstonePrefix = evictedPrefix(feedId);
  const [memberKeys, evictedKeys, legacyRaw] = await Promise.all([
    listKeys(kv, membersPrefix),
    listKeys(kv, tombstonePrefix),
    kv.get(`feed:${feedId}:emails`),
  ]);
  const evicted = new Set(
    evictedKeys.map((key) => emailIdFromKey(key, tombstonePrefix))
  );
  const memberRecords = await Promise.all(
    memberKeys.map(async (key) => {
      const emailId = emailIdFromKey(key, membersPrefix);
      const raw = await kv.get(key);
      let timestamp = "";
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as { timestamp?: string };
          timestamp = parsed.timestamp ?? "";
        } catch {
          timestamp = "";
        }
      }
      const record: MemberRecord = { emailId, timestamp };
      return record;
    })
  );
  memberRecords.sort((left, right) => {
    if (left.timestamp === right.timestamp) {
      return left.emailId < right.emailId ? -1 : 1;
    }
    return left.timestamp < right.timestamp ? 1 : -1;
  });

  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const member of memberRecords) {
    if (evicted.has(member.emailId) || seen.has(member.emailId)) {
      continue;
    }
    seen.add(member.emailId);
    ordered.push(member.emailId);
  }

  if (!legacyRaw) {
    return ordered;
  }

  const legacy = JSON.parse(legacyRaw) as string[];
  for (const emailId of legacy) {
    if (evicted.has(emailId) || seen.has(emailId)) {
      continue;
    }
    seen.add(emailId);
    ordered.push(emailId);
  }

  return ordered;
}

export async function evictExcessEmails(
  kv: DataKV,
  feedId: string
): Promise<void> {
  const emailIds = await readFeedEmailIds(kv, feedId);
  const staleIds = emailIds.slice(MAX_EMAILS_PER_FEED);
  if (staleIds.length === 0) {
    return;
  }

  await Promise.all(
    staleIds.map(async (emailId) => {
      await kv.put(feedEvictedKey(feedId, emailId), "1");
      await kv.delete(feedMemberKey(feedId, emailId));
      await kv.delete(`email:${emailId}`);
    })
  );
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
  if (legacyRaw) {
    const legacy = JSON.parse(legacyRaw) as string[];
    for (const emailId of legacy) {
      emailIds.add(emailId);
    }
  }
  if (cleanupRaw) {
    const cleanup = JSON.parse(cleanupRaw) as { emailIds?: string[] };
    for (const emailId of cleanup.emailIds ?? []) {
      emailIds.add(emailId);
    }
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
