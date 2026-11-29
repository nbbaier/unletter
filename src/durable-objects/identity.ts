interface PutIfAbsent {
  op: "put-if-absent";
  value: string;
}

interface GetRecord {
  op: "get";
}

interface AddMember {
  known: string[];
  limit: number;
  member: string;
  op: "add-member";
}

interface RemoveMember {
  member: string;
  op: "remove-member";
}

interface ReadIndex {
  op: "read-index";
}

interface PublishEmail {
  emailId: string;
  legacyIds: string[];
  op: "publish-email";
  timestamp: string;
}

interface RemoveEmail {
  emailId: string;
  op: "remove-email";
}

interface ClearIndex {
  op: "clear-index";
}

type IdentityRequest =
  | AddMember
  | ClearIndex
  | GetRecord
  | PublishEmail
  | PutIfAbsent
  | ReadIndex
  | RemoveEmail
  | RemoveMember;

const MAX_FEED_EMAILS = 200;
const MAX_TOMBSTONES = 500;
const MAX_RELEASED_FEEDS = 500;

interface FeedEntry {
  id: string;
  timestamp: string;
}

interface FeedIndexState {
  entries: FeedEntry[];
  migrated: boolean;
  tombstones: string[];
}

interface QuotaState {
  imported: boolean;
  members: string[];
  released: string[];
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function isIdentityRequest(value: unknown): value is IdentityRequest {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const body = value as {
    emailId?: unknown;
    known?: unknown;
    legacyIds?: unknown;
    limit?: unknown;
    member?: unknown;
    op?: unknown;
    timestamp?: unknown;
    value?: unknown;
  };
  if (
    body.op === "get" ||
    body.op === "read-index" ||
    body.op === "clear-index"
  ) {
    return true;
  }
  if (body.op === "put-if-absent") {
    return typeof body.value === "string";
  }
  if (body.op === "remove-member") {
    return typeof body.member === "string";
  }
  if (body.op === "remove-email") {
    return typeof body.emailId === "string";
  }
  if (body.op === "publish-email") {
    return (
      typeof body.emailId === "string" &&
      typeof body.timestamp === "string" &&
      isStringArray(body.legacyIds)
    );
  }
  return (
    body.op === "add-member" &&
    typeof body.member === "string" &&
    typeof body.limit === "number" &&
    isStringArray(body.known)
  );
}

function readQuota(raw: string | undefined): QuotaState {
  if (!raw) {
    return { imported: false, members: [], released: [] };
  }
  const parsed: unknown = JSON.parse(raw);
  if (isStringArray(parsed)) {
    return { imported: parsed.length > 0, members: parsed, released: [] };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { imported: false, members: [], released: [] };
  }
  const quota = parsed as {
    imported?: unknown;
    members?: unknown;
    released?: unknown;
  };
  return {
    imported: quota.imported === true,
    members: isStringArray(quota.members) ? quota.members : [],
    released: isStringArray(quota.released) ? quota.released : [],
  };
}

function emptyIndex(): FeedIndexState {
  return { entries: [], migrated: false, tombstones: [] };
}

function isFeedEntry(value: unknown): value is FeedEntry {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const entry = value as { id?: unknown; timestamp?: unknown };
  return typeof entry.id === "string" && typeof entry.timestamp === "string";
}

function readIndex(raw: string | undefined): FeedIndexState {
  if (!raw) {
    return emptyIndex();
  }
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null) {
    return emptyIndex();
  }
  const index = parsed as {
    entries?: unknown;
    migrated?: unknown;
    tombstones?: unknown;
  };
  return {
    entries: Array.isArray(index.entries)
      ? index.entries.filter(isFeedEntry)
      : [],
    migrated: index.migrated === true,
    tombstones: isStringArray(index.tombstones) ? index.tombstones : [],
  };
}

function adoptLegacy(index: FeedIndexState, legacyIds: string[]): void {
  if (index.migrated) {
    return;
  }
  const seen = new Set(index.entries.map((entry) => entry.id));
  const buried = new Set(index.tombstones);
  for (const emailId of legacyIds) {
    if (seen.has(emailId) || buried.has(emailId)) {
      continue;
    }
    seen.add(emailId);
    index.entries.push({ id: emailId, timestamp: "" });
  }
  index.migrated = true;
}

function insertEmail(
  index: FeedIndexState,
  emailId: string,
  timestamp: string
): { duplicate: boolean; tombstoned: boolean } {
  const tombstoned = index.tombstones.includes(emailId);
  const existing = index.entries.some((entry) => entry.id === emailId);
  if (tombstoned || existing) {
    return { duplicate: true, tombstoned };
  }
  const dated = index.entries.filter((entry) => entry.timestamp !== "");
  const legacy = index.entries.filter((entry) => entry.timestamp === "");
  dated.push({ id: emailId, timestamp });
  dated.sort(compareEntries);
  index.entries = [...dated, ...legacy];
  return { duplicate: false, tombstoned: false };
}

function evictOverflow(index: FeedIndexState): string[] {
  const evicted: string[] = [];
  while (index.entries.length > MAX_FEED_EMAILS) {
    const oldest = index.entries.pop();
    if (!oldest) {
      break;
    }
    evicted.push(oldest.id);
    index.tombstones.push(oldest.id);
  }
  if (index.tombstones.length > MAX_TOMBSTONES) {
    index.tombstones = index.tombstones.slice(-MAX_TOMBSTONES);
  }
  return evicted;
}

function compareEntries(left: FeedEntry, right: FeedEntry): number {
  if (left.timestamp === right.timestamp) {
    if (left.id === right.id) {
      return 0;
    }
    return left.id < right.id ? -1 : 1;
  }
  if (left.timestamp === "") {
    return 1;
  }
  if (right.timestamp === "") {
    return -1;
  }
  return left.timestamp < right.timestamp ? 1 : -1;
}

export class IdentityDO implements DurableObject {
  private readonly state: DurableObjectState;

  constructor(state: DurableObjectState, _env: Env) {
    this.state = state;
  }

  async fetch(request: Request): Promise<Response> {
    let payload: unknown;
    try {
      payload = await request.json();
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    if (!isIdentityRequest(payload)) {
      return new Response("Bad Request", { status: 400 });
    }

    switch (payload.op) {
      case "get": {
        const record = await this.state.storage.get<string>("record");
        return Response.json({ record: record ?? null });
      }
      case "put-if-absent": {
        let created = false;
        let record = payload.value;
        await this.state.storage.transaction(async (txn) => {
          const current = await txn.get<string>("record");
          if (current) {
            record = current;
            created = false;
            return;
          }
          await txn.put("record", payload.value);
          record = payload.value;
          created = true;
        });
        return Response.json({ created, record });
      }
      case "add-member": {
        let created = false;
        let full = false;
        let count = 0;
        await this.state.storage.transaction(async (txn) => {
          const quota = readQuota(await txn.get<string>("members"));
          const members = new Set(quota.members);
          const released = new Set(quota.released);
          if (!quota.imported) {
            for (const feedId of payload.known) {
              if (feedId !== payload.member && !released.has(feedId)) {
                members.add(feedId);
              }
            }
          }
          if (members.has(payload.member)) {
            created = false;
            full = false;
          } else if (members.size >= payload.limit) {
            created = false;
            full = true;
          } else {
            members.add(payload.member);
            created = true;
            full = false;
          }
          count = members.size;
          const next: QuotaState = {
            imported: true,
            members: [...members],
            released: [...released],
          };
          await txn.put("members", JSON.stringify(next));
        });
        return Response.json({ count, created, full });
      }
      case "remove-member": {
        await this.state.storage.transaction(async (txn) => {
          const quota = readQuota(await txn.get<string>("members"));
          const members = quota.members.filter(
            (feedId) => feedId !== payload.member
          );
          const released = quota.released.filter(
            (feedId) => feedId !== payload.member
          );
          released.push(payload.member);
          const next: QuotaState = {
            imported: quota.imported,
            members,
            released: released.slice(-MAX_RELEASED_FEEDS),
          };
          await txn.put("members", JSON.stringify(next));
        });
        return Response.json({ ok: true });
      }
      case "read-index": {
        const index = readIndex(await this.state.storage.get<string>("index"));
        return Response.json({
          ids: index.entries.map((entry) => entry.id),
          migrated: index.migrated,
        });
      }
      case "publish-email": {
        let duplicate = false;
        let evicted: string[] = [];
        let ids: string[] = [];
        let tombstoned = false;
        await this.state.storage.transaction(async (txn) => {
          const index = readIndex(await txn.get<string>("index"));
          adoptLegacy(index, payload.legacyIds);
          const inserted = insertEmail(
            index,
            payload.emailId,
            payload.timestamp
          );
          ({ duplicate, tombstoned } = inserted);
          evicted = evictOverflow(index);
          ids = index.entries.map((entry) => entry.id);
          await txn.put("index", JSON.stringify(index));
        });
        return Response.json({ duplicate, evicted, ids, tombstoned });
      }
      case "remove-email": {
        await this.state.storage.transaction(async (txn) => {
          const index = readIndex(await txn.get<string>("index"));
          index.entries = index.entries.filter(
            (entry) => entry.id !== payload.emailId
          );
          await txn.put("index", JSON.stringify(index));
        });
        return Response.json({ ok: true });
      }
      case "clear-index": {
        await this.state.storage.delete("index");
        return Response.json({ ok: true });
      }
      default: {
        const unexpected: never = payload;
        throw new Error(
          `Unexpected identity operation: ${JSON.stringify(unexpected)}`
        );
      }
    }
  }
}
