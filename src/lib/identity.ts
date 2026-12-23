interface ClaimResult {
  created: boolean;
  record: string;
}

function isClaimResult(value: unknown): value is ClaimResult {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const claim = value as { created?: unknown; record?: unknown };
  return typeof claim.created === "boolean" && typeof claim.record === "string";
}

interface SlotResult {
  count: number;
  created: boolean;
  full: boolean;
  migrationRequired: boolean;
}

function isSlotResult(value: unknown): value is SlotResult {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const slot = value as {
    migrationRequired?: unknown;
    count?: unknown;
    created?: unknown;
    full?: unknown;
  };
  return (
    typeof slot.migrationRequired === "boolean" &&
    typeof slot.count === "number" &&
    typeof slot.created === "boolean" &&
    typeof slot.full === "boolean"
  );
}

async function postIdentity(
  namespace: DurableObjectNamespace,
  name: string,
  body: unknown
): Promise<unknown> {
  const stub = namespace.get(namespace.idFromName(name));
  const response = await stub.fetch("https://identity.internal/record", {
    body: JSON.stringify(body),
    method: "POST",
  });
  if (!response.ok) {
    throw new Error(`Identity record request failed (${response.status})`);
  }
  return response.json();
}

export async function reserveFeedSlot(
  namespace: DurableObjectNamespace,
  userId: string,
  feedId: string,
  limit: number,
  knownFeedIds: string[]
): Promise<SlotResult> {
  const payload = await postIdentity(namespace, `feeds:${userId}`, {
    known: knownFeedIds,
    limit,
    member: feedId,
    op: "add-member",
  });
  if (!isSlotResult(payload)) {
    throw new Error("Identity slot response was invalid");
  }
  return payload;
}

export async function releaseFeedSlot(
  namespace: DurableObjectNamespace,
  userId: string,
  feedId: string
): Promise<void> {
  await postIdentity(namespace, `feeds:${userId}`, {
    member: feedId,
    op: "remove-member",
  });
}

interface FeedIndexResult {
  ids: string[];
  migrated: boolean;
  owner: string | null;
  pendingCleanup: string[];
  status: "active" | "deleted";
}

interface PublishEmailResult {
  deleted: boolean;
  duplicate: boolean;
  evicted: string[];
  ids: string[];
  tombstoned: boolean;
}

function isFeedIndexResult(value: unknown): value is FeedIndexResult {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const index = value as {
    status?: unknown;
    owner?: unknown;
    pendingCleanup?: unknown;
    ids?: unknown;
    migrated?: unknown;
  };
  return (
    (index.status === "active" || index.status === "deleted") &&
    (index.owner === null || typeof index.owner === "string") &&
    Array.isArray(index.pendingCleanup) &&
    index.pendingCleanup.every((id) => typeof id === "string") &&
    typeof index.migrated === "boolean" &&
    Array.isArray(index.ids) &&
    index.ids.every((id) => typeof id === "string")
  );
}

function isPublishEmailResult(value: unknown): value is PublishEmailResult {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const result = value as {
    deleted?: unknown;
    duplicate?: unknown;
    evicted?: unknown;
    ids?: unknown;
    tombstoned?: unknown;
  };
  return (
    typeof result.deleted === "boolean" &&
    typeof result.duplicate === "boolean" &&
    typeof result.tombstoned === "boolean" &&
    Array.isArray(result.evicted) &&
    result.evicted.every((id) => typeof id === "string") &&
    Array.isArray(result.ids) &&
    result.ids.every((id) => typeof id === "string")
  );
}

export async function readFeedIndex(
  namespace: DurableObjectNamespace,
  feedId: string
): Promise<FeedIndexResult> {
  const payload = await postIdentity(namespace, `feed-index:${feedId}`, {
    op: "read-index",
  });
  if (!isFeedIndexResult(payload)) {
    throw new Error("Feed index response was invalid");
  }
  return payload;
}

export async function publishFeedEmail(
  namespace: DurableObjectNamespace,
  feedId: string,
  emailId: string,
  timestamp: string,
  legacyIds: string[],
  blob: string
): Promise<PublishEmailResult> {
  const payload = await postIdentity(namespace, `feed-index:${feedId}`, {
    blob,
    emailId,
    legacyIds,
    op: "publish-email",
    timestamp,
  });
  if (!isPublishEmailResult(payload)) {
    throw new Error("Feed publish response was invalid");
  }
  return payload;
}

export async function removeFeedEmail(
  namespace: DurableObjectNamespace,
  feedId: string,
  emailId: string
): Promise<void> {
  await postIdentity(namespace, `feed-index:${feedId}`, {
    emailId,
    op: "remove-email",
  });
}

export async function clearFeedIndex(
  namespace: DurableObjectNamespace,
  feedId: string
): Promise<void> {
  await postIdentity(namespace, `feed-index:${feedId}`, {
    op: "clear-index",
  });
}

export async function putIfAbsent(
  namespace: DurableObjectNamespace,
  name: string,
  value: string
): Promise<ClaimResult> {
  const payload = await postIdentity(namespace, name, {
    op: "put-if-absent",
    value,
  });
  if (!isClaimResult(payload)) {
    throw new Error("Identity record response was invalid");
  }
  return payload;
}

export async function materializeClaim(
  namespace: DurableObjectNamespace,
  name: string,
  kind: "signup" | "waitlist"
): Promise<void> {
  await postIdentity(namespace, name, { kind, op: "materialize-claim" });
}

export async function initializeFeedQuota(
  namespace: DurableObjectNamespace,
  userId: string,
  ids: string[]
): Promise<void> {
  await postIdentity(namespace, `feeds:${userId}`, {
    ids,
    op: "initialize-quota",
  });
}

export async function beginFeedDeletion(
  namespace: DurableObjectNamespace,
  feedId: string,
  userId: string,
  legacyIds: string[]
): Promise<void> {
  await postIdentity(namespace, `feed-index:${feedId}`, {
    legacyIds,
    op: "delete-index",
    userId,
  });
}

export async function acknowledgeCleanup(
  namespace: DurableObjectNamespace,
  feedId: string,
  ids: string[]
): Promise<void> {
  if (ids.length === 0) {
    return;
  }
  await postIdentity(namespace, `feed-index:${feedId}`, {
    ids,
    op: "ack-cleanup",
  });
}

export async function reconcileFeedIndex(
  namespace: DurableObjectNamespace,
  feedId: string,
  legacyIds: string[]
): Promise<FeedIndexResult> {
  const payload = await postIdentity(namespace, `feed-index:${feedId}`, {
    legacyIds,
    op: "reconcile-index",
  });
  if (!isFeedIndexResult(payload)) {
    throw new Error("Feed reconciliation response was invalid");
  }
  return payload;
}
