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
}

function isSlotResult(value: unknown): value is SlotResult {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const slot = value as {
    count?: unknown;
    created?: unknown;
    full?: unknown;
  };
  return (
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
}

interface PublishEmailResult {
  duplicate: boolean;
  evicted: string[];
  ids: string[];
  tombstoned: boolean;
}

function isFeedIndexResult(value: unknown): value is FeedIndexResult {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const index = value as { ids?: unknown; migrated?: unknown };
  return (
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
    duplicate?: unknown;
    evicted?: unknown;
    ids?: unknown;
    tombstoned?: unknown;
  };
  return (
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
  legacyIds: string[]
): Promise<PublishEmailResult> {
  const payload = await postIdentity(namespace, `feed-index:${feedId}`, {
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
