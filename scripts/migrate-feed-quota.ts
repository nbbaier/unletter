import { z } from "zod";
import { MAX_FEEDS_PER_USER } from "../src/lib/user-feeds.ts";

const KeyPageSchema = z.object({
  result: z.array(z.object({ name: z.string() })),
  result_info: z.object({ cursor: z.string().optional() }).optional(),
  success: z.literal(true),
});
const LegacyEntrySchema = z.union([z.string(), z.object({ id: z.string() })]);

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

const TRAILING_SLASH = /\/$/;

async function readLegacyIds(
  base: string,
  headers: Record<string, string>,
  userId: string
): Promise<string[]> {
  const response = await fetch(
    `${base}/values/${encodeURIComponent(`user:${userId}:feeds`)}`,
    { headers }
  );
  if (response.status === 404) {
    return [];
  }
  if (!response.ok) {
    throw new Error(`Legacy directory read failed (${response.status})`);
  }
  const entries = z.array(LegacyEntrySchema).parse(await response.json());
  return entries.map((entry) => (typeof entry === "string" ? entry : entry.id));
}

async function migrate(): Promise<void> {
  const [, , userId] = process.argv;
  if (!userId || userId.startsWith("--")) {
    throw new Error(
      "Usage: bun scripts/migrate-feed-quota.ts <user-id> [--apply]"
    );
  }
  const base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(required("CLOUDFLARE_ACCOUNT_ID"))}/storage/kv/namespaces/${encodeURIComponent(required("DATA_KV_NAMESPACE_ID"))}`;
  const headers = {
    authorization: `Bearer ${required("CLOUDFLARE_API_TOKEN")}`,
  };
  const prefix = `user:${userId}:feed-item:`;
  const feedIds = new Set<string>();
  let cursor = "";
  do {
    const query = new URLSearchParams({
      limit: "1000",
      prefix,
      ...(cursor ? { cursor } : {}),
    });
    // biome-ignore lint/performance/noAwaitInLoops: each listing page depends on the preceding cursor
    const response = await fetch(`${base}/keys?${query}`, { headers });
    if (!response.ok) {
      throw new Error(`KV listing failed (${response.status})`);
    }
    const page = KeyPageSchema.parse(await response.json());
    for (const key of page.result) {
      feedIds.add(key.name.slice(prefix.length));
    }
    cursor = page.result_info?.cursor ?? "";
  } while (cursor);
  for (const id of await readLegacyIds(base, headers, userId)) {
    feedIds.add(id);
  }
  const manifest = { feedIds: [...feedIds].sort() };
  if (manifest.feedIds.length > MAX_FEEDS_PER_USER) {
    throw new Error(
      `Existing directory exceeds ${MAX_FEEDS_PER_USER} feeds; reconcile it before initializing quota`
    );
  }
  process.stdout.write(`${JSON.stringify({ userId, ...manifest }, null, 2)}\n`);
  if (process.argv.includes("--apply")) {
    const response = await fetch(
      `${required("APP_BASE_URL").replace(TRAILING_SLASH, "")}/admin/feed-quotas/${encodeURIComponent(userId)}/initialize`,
      {
        body: JSON.stringify(manifest),
        headers: {
          authorization: `Bearer ${required("ADMIN_API_KEY")}`,
          "content-type": "application/json",
        },
        method: "POST",
      }
    );
    if (!response.ok) {
      throw new Error(`Quota initialization failed (${response.status})`);
    }
    process.stdout.write("Quota initialized.\n");
  }
}

await migrate();
