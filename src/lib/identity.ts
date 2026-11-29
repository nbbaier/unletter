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
