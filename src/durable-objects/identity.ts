import { initializeFeedQuota } from "../lib/identity.ts";
import { MAX_EMAILS_PER_FEED } from "../lib/limits.ts";
import type { User } from "../types.ts";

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

interface ReconcileIndex {
  legacyIds: string[];
  op: "reconcile-index";
}

interface ReadIndex {
  op: "read-index";
}

interface PublishEmail {
  blob: string;
  emailId: string;
  legacyIds: string[];
  op: "publish-email";
  timestamp: string;
}

interface RemoveEmail {
  emailId: string;
  op: "remove-email";
}

interface MaterializeClaim {
  kind: "signup" | "waitlist";
  op: "materialize-claim";
}

interface DeleteIndex {
  legacyIds: string[];
  op: "delete-index";
  userId: string;
}

interface AckCleanup {
  ids: string[];
  op: "ack-cleanup";
}

interface InitializeQuota {
  ids: string[];
  op: "initialize-quota";
}

interface ClearIndex {
  op: "clear-index";
}

type IdentityRequest =
  | AddMember
  | MaterializeClaim
  | DeleteIndex
  | AckCleanup
  | InitializeQuota
  | ClearIndex
  | GetRecord
  | PublishEmail
  | PutIfAbsent
  | ReadIndex
  | ReconcileIndex
  | RemoveEmail
  | RemoveMember;

const MAX_TOMBSTONES = 500;

interface FeedEntry {
  id: string;
  timestamp: string;
}

interface FeedIndexState {
  entries: FeedEntry[];
  legacySeen: string[];
  migrated: boolean;
  owner: string | null;
  pendingCleanup: string[];
  pendingPublications: string[];
  status: "active" | "deleted";
  tombstones: string[];
}

interface QuotaState {
  imported: boolean;
  members: string[];
  released: string[];
  verified: boolean;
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
    blob?: unknown;
    kind?: unknown;
    ids?: unknown;
    userId?: unknown;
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
  if (body.op === "materialize-claim") {
    return body.kind === "signup" || body.kind === "waitlist";
  }
  if (body.op === "delete-index") {
    return typeof body.userId === "string" && isStringArray(body.legacyIds);
  }
  if (body.op === "ack-cleanup" || body.op === "initialize-quota") {
    return isStringArray(body.ids);
  }
  if (body.op === "reconcile-index") {
    return isStringArray(body.legacyIds);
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
      typeof body.blob === "string" &&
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
    return { imported: false, members: [], released: [], verified: false };
  }
  const parsed: unknown = JSON.parse(raw);
  if (isStringArray(parsed)) {
    return {
      imported: parsed.length > 0,
      members: parsed,
      released: [],
      verified: false,
    };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { imported: false, members: [], released: [], verified: false };
  }
  const quota = parsed as {
    verified?: unknown;
    imported?: unknown;
    members?: unknown;
    released?: unknown;
  };
  return {
    imported: quota.imported === true,
    members: isStringArray(quota.members) ? quota.members : [],
    released: isStringArray(quota.released) ? quota.released : [],
    verified: quota.verified === true,
  };
}

function emptyIndex(): FeedIndexState {
  return {
    entries: [],
    legacySeen: [],
    migrated: false,
    owner: null,
    pendingCleanup: [],
    pendingPublications: [],
    status: "active",
    tombstones: [],
  };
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
    status?: unknown;
    owner?: unknown;
    pendingPublications?: unknown;
    pendingCleanup?: unknown;
    legacySeen?: unknown;
    entries?: unknown;
    migrated?: unknown;
    tombstones?: unknown;
  };
  return {
    entries: Array.isArray(index.entries)
      ? index.entries.filter(isFeedEntry)
      : [],
    legacySeen: isStringArray(index.legacySeen) ? index.legacySeen : [],
    migrated: index.migrated === true,
    owner: typeof index.owner === "string" ? index.owner : null,
    pendingCleanup: isStringArray(index.pendingCleanup)
      ? index.pendingCleanup
      : [],
    pendingPublications: isStringArray(index.pendingPublications)
      ? index.pendingPublications
      : [],
    status: index.status === "deleted" ? "deleted" : "active",
    tombstones: isStringArray(index.tombstones) ? index.tombstones : [],
  };
}

function adoptLegacy(index: FeedIndexState, legacyIds: string[]): void {
  if (index.status === "deleted") {
    return;
  }
  const seen = new Set(index.entries.map((entry) => entry.id));
  const buried = new Set([
    ...index.tombstones,
    ...index.pendingCleanup,
    ...index.legacySeen,
  ]);
  for (const [position, emailId] of legacyIds.entries()) {
    if (seen.has(emailId) || buried.has(emailId)) {
      if (!index.legacySeen.includes(emailId)) {
        index.legacySeen.push(emailId);
      }
      continue;
    }
    seen.add(emailId);
    index.legacySeen.push(emailId);
    // Legacy snapshots are newest-first. Anchor unseen IDs before the next
    // shared legacy entry; appending would evict a newly discovered newest ID.
    const laterIds = new Set(legacyIds.slice(position + 1));
    const anchor = index.entries.findIndex(
      (entry) => entry.timestamp === "" && laterIds.has(entry.id)
    );
    const discovered = { id: emailId, timestamp: "" };
    if (anchor < 0) {
      index.entries.push(discovered);
    } else {
      index.entries.splice(anchor, 0, discovered);
    }
  }
  index.migrated = true;
}

function insertEmail(
  index: FeedIndexState,
  emailId: string,
  timestamp: string
): { duplicate: boolean; tombstoned: boolean } {
  const tombstoned =
    index.tombstones.includes(emailId) ||
    index.pendingCleanup.includes(emailId);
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
  while (index.entries.length > MAX_EMAILS_PER_FEED) {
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
  private readonly env: Env;

  constructor(state: DurableObjectState, env: Env) {
    this.env = env;
    this.state = state;
  }

  private async writeProjection(
    kv: KVNamespace,
    key: string,
    value: string,
    metadata?: object
  ): Promise<void> {
    const checkpointKey = `projection:${key}`;
    const checkpoint = await this.state.storage.get<{
      done: boolean;
      attemptedAt: number;
    }>(checkpointKey);
    if (checkpoint?.done) {
      return;
    }
    if (checkpoint) {
      const delay = checkpoint.attemptedAt + 1100 - Date.now();
      if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    await this.state.storage.put(checkpointKey, {
      attemptedAt: Date.now(),
      done: false,
    });
    await kv.put(key, value, metadata ? { metadata } : undefined);
    await this.state.storage.put(checkpointKey, {
      attemptedAt: Date.now(),
      done: true,
    });
  }

  private async materializeClaim(
    kind: "signup" | "waitlist"
  ): Promise<Response> {
    const record = await this.state.storage.get<string>("record");
    if (!record) {
      return new Response("Claim not found", { status: 404 });
    }
    if (kind === "signup") {
      const user = JSON.parse(record) as User;
      if (await this.state.storage.get<boolean>("created-v2")) {
        await initializeFeedQuota(this.env.IDENTITY, user.id, []);
      }
      await this.writeProjection(this.env.DATA, `user:${user.id}`, record);
      await this.writeProjection(
        this.env.DATA,
        `user:email:${user.email}`,
        user.id
      );
    } else {
      const entry = JSON.parse(record) as { email: string };
      await this.writeProjection(this.env.WAITLIST, entry.email, record, entry);
    }
    return Response.json({ ok: true });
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

    return this.state.blockConcurrencyWhile(() => this.dispatch(payload));
  }

  private async reconcileLegacy(
    index: FeedIndexState,
    legacyIds: string[]
  ): Promise<void> {
    const legacy = index.entries.filter((entry) => entry.timestamp === "");
    const buried = new Set([
      ...index.legacySeen,
      ...index.tombstones,
      ...index.pendingCleanup,
    ]);
    const unseen = legacyIds.filter(
      (id) =>
        !(buried.has(id) || index.entries.some((entry) => entry.id === id))
    );
    const overlaps = legacy.some((entry) => legacyIds.includes(entry.id));
    if (legacy.length === 0 || unseen.length === 0 || overlaps) {
      adoptLegacy(index, legacyIds);
      return;
    }
    // Disjoint snapshots have no ordering anchor. Read timestamps only in this
    // migration case; missing blobs defer adoption instead of burying new IDs.
    const ids = [...legacy.map((entry) => entry.id), ...unseen];
    const dates = await Promise.all(
      ids.map(async (id) => {
        const raw = await this.env.DATA.get(`email:${id}`);
        if (!raw) {
          return null;
        }
        try {
          const email = JSON.parse(raw) as { timestamp?: unknown };
          if (typeof email.timestamp !== "string") {
            return null;
          }
          const time = Date.parse(email.timestamp);
          return Number.isFinite(time) ? time : null;
        } catch {
          return null;
        }
      })
    );
    if (dates.some((date) => date === null)) {
      return;
    }
    const timestamps = new Map(
      ids.map((id, position) => [id, dates[position] ?? 0])
    );
    adoptLegacy(index, legacyIds);
    const dated = index.entries.filter((entry) => entry.timestamp !== "");
    const ordered = index.entries
      .filter((entry) => entry.timestamp === "")
      .sort(
        (left, right) =>
          (timestamps.get(right.id) ?? 0) - (timestamps.get(left.id) ?? 0)
      );
    index.entries = [...dated, ...ordered];
  }

  private async dispatch(payload: IdentityRequest): Promise<Response> {
    switch (payload.op) {
      case "materialize-claim": {
        return this.materializeClaim(payload.kind);
      }
      case "initialize-quota": {
        await this.state.storage.transaction(async (txn) => {
          const quota = readQuota(await txn.get<string>("members"));
          if (quota.verified) {
            return;
          }
          quota.members = [
            ...new Set([...quota.members, ...payload.ids]),
          ].filter((id) => !quota.released.includes(id));
          quota.verified = true;
          quota.imported = true;
          await txn.put("members", JSON.stringify(quota));
        });
        return Response.json({ ok: true });
      }
      case "delete-index": {
        let ids: string[] = [];
        await this.state.storage.transaction(async (txn) => {
          const index = readIndex(await txn.get<string>("index"));
          if (index.owner && index.owner !== payload.userId) {
            throw new Error("Deletion owner mismatch");
          }
          index.owner = payload.userId;
          index.status = "deleted";
          index.migrated = true;
          index.pendingCleanup = [
            ...new Set([
              ...index.pendingCleanup,
              ...index.pendingPublications,
              ...index.entries.map((entry) => entry.id),
              ...payload.legacyIds,
            ]),
          ];
          index.pendingPublications = [];
          index.entries = [];
          ids = index.pendingCleanup;
          await txn.put("index", JSON.stringify(index));
        });
        return Response.json({ ids });
      }
      case "ack-cleanup": {
        await this.state.storage.transaction(async (txn) => {
          const index = readIndex(await txn.get<string>("index"));
          index.pendingCleanup = index.pendingCleanup.filter(
            (id) => !payload.ids.includes(id)
          );
          await txn.put("index", JSON.stringify(index));
          for (const id of payload.ids) {
            // biome-ignore lint/performance/noAwaitInLoops: cleanup checkpoints are removed inside the storage transaction
            await txn.delete(`projection:email:${id}`);
          }
        });
        return Response.json({ ok: true });
      }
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
          await txn.put("created-v2", true);
          record = payload.value;
          created = true;
        });
        return Response.json({ created, record });
      }
      case "add-member": {
        let created = false;
        let full = false;
        let count = 0;
        let migrationRequired = false;
        await this.state.storage.transaction(async (txn) => {
          const quota = readQuota(await txn.get<string>("members"));
          if (!quota.verified) {
            migrationRequired = true;
            return;
          }
          const members = new Set(quota.members);
          const released = new Set(quota.released);
          for (const feedId of payload.known) {
            if (feedId !== payload.member && !released.has(feedId)) {
              members.add(feedId);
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
            verified: true,
          };
          await txn.put("members", JSON.stringify(next));
        });
        return Response.json({ count, created, full, migrationRequired });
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
            released,
            verified: quota.verified,
          };
          await txn.put("members", JSON.stringify(next));
        });
        return Response.json({ ok: true });
      }
      case "reconcile-index": {
        const index = readIndex(await this.state.storage.get<string>("index"));
        if (index.status !== "deleted") {
          const previous = JSON.stringify(index);
          await this.reconcileLegacy(index, payload.legacyIds);
          index.pendingCleanup = [
            ...new Set([...index.pendingCleanup, ...evictOverflow(index)]),
          ];
          if (JSON.stringify(index) !== previous) {
            await this.state.storage.put("index", JSON.stringify(index));
          }
        }
        return Response.json({
          ids: index.entries.map((entry) => entry.id),
          migrated: index.migrated,
          owner: index.owner,
          pendingCleanup: index.pendingCleanup,
          status: index.status,
        });
      }
      case "read-index": {
        const index = readIndex(await this.state.storage.get<string>("index"));
        return Response.json({
          ids: index.entries.map((entry) => entry.id),
          migrated: index.migrated,
          owner: index.owner,
          pendingCleanup: index.pendingCleanup,
          status: index.status,
        });
      }
      case "publish-email": {
        const current = readIndex(
          await this.state.storage.get<string>("index")
        );
        if (
          current.status === "active" &&
          !current.tombstones.includes(payload.emailId) &&
          !current.pendingCleanup.includes(payload.emailId)
        ) {
          current.pendingPublications = [
            ...new Set([...current.pendingPublications, payload.emailId]),
          ];
          await this.state.storage.put("index", JSON.stringify(current));
          await this.writeProjection(
            this.env.DATA,
            `email:${payload.emailId}`,
            payload.blob
          );
        }
        await this.reconcileLegacy(current, payload.legacyIds);
        await this.state.storage.put("index", JSON.stringify(current));
        let duplicate = false;
        let evicted: string[] = [];
        let ids: string[] = [];
        let tombstoned = false;
        let deleted = false;
        await this.state.storage.transaction(async (txn) => {
          const index = readIndex(await txn.get<string>("index"));
          if (index.status === "deleted") {
            deleted = true;
            return;
          }
          index.pendingPublications = index.pendingPublications.filter(
            (id) => id !== payload.emailId
          );
          const inserted = insertEmail(
            index,
            payload.emailId,
            payload.timestamp
          );
          ({ duplicate, tombstoned } = inserted);
          index.pendingCleanup = [
            ...new Set([...index.pendingCleanup, ...evictOverflow(index)]),
          ];
          evicted = index.pendingCleanup;
          ids = index.entries.map((entry) => entry.id);
          await txn.put("index", JSON.stringify(index));
        });
        return Response.json({ deleted, duplicate, evicted, ids, tombstoned });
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
        await this.state.storage.transaction(async (txn) => {
          const index = readIndex(await txn.get<string>("index"));
          index.status = "deleted";
          index.migrated = true;
          index.pendingCleanup = [
            ...new Set([
              ...index.pendingCleanup,
              ...index.pendingPublications,
              ...index.entries.map((entry) => entry.id),
            ]),
          ];
          index.pendingPublications = [];
          index.entries = [];
          await txn.put("index", JSON.stringify(index));
        });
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
