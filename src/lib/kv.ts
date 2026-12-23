import type { worker } from "../../alchemy.run.ts";

type DataKV = (typeof worker.Env)["DATA"];

export async function listKeys(kv: DataKV, prefix: string): Promise<string[]> {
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
