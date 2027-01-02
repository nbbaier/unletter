import type {
  DurableObjectNamespace,
  DurableObjectStub,
  KVNamespace,
} from "@cloudflare/workers-types";
import { IdentityDO } from "../durable-objects/identity.ts";

export interface MockEnv {
  ADMIN_API_KEY: string;
  APP_BASE_URL: string;
  ASSETS: {
    fetch: (request: Request) => Promise<Response>;
  };
  DATA: KVNamespace;
  IDENTITY: DurableObjectNamespace;
  INBOUND_EMAIL_DOMAIN: string;
  JWT_SECRET: string;
  RATE_LIMITER: DurableObjectNamespace;
  TURNSTILE_SECRET: string;
  WAITLIST: KVNamespace;
  WEBHOOK_SECRET: string;
}

export function createMemoryDurableObjectState(): DurableObjectState {
  const records = new Map<string, unknown>();
  let alarm: number | null = null;
  let queue = Promise.resolve();
  const storage = {
    delete: (key: string | string[]) => {
      const keys = Array.isArray(key) ? key : [key];
      for (const item of keys) {
        records.delete(item);
      }
      return Promise.resolve();
    },
    get: <T>(key: string) => Promise.resolve(records.get(key) as T | undefined),
    getAlarm: () => Promise.resolve(alarm),
    list: <T>() => {
      const listed = new Map<string, T>();
      for (const [key, value] of records) {
        listed.set(key, value as T);
      }
      return Promise.resolve(listed);
    },
    put: (key: string, value: unknown) => {
      records.set(key, value);
      return Promise.resolve();
    },
    setAlarm: (time: number) => {
      alarm = time;
      return Promise.resolve();
    },
    transaction: <T>(fn: (txn: typeof storage) => Promise<T>) => {
      const run = queue.then(() => fn(storage));
      queue = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    },
  };
  let blocked = Promise.resolve();
  return {
    blockConcurrencyWhile: <T>(fn: () => Promise<T>) => {
      const run = blocked.then(fn);
      blocked = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    },
    storage,
  } as unknown as DurableObjectState;
}

function createIdentityNamespace(env: () => MockEnv): DurableObjectNamespace {
  const objects = new Map<string, IdentityDO>();
  return {
    get: (id: { toString: () => string }) => {
      const stub = {
        fetch: (input: RequestInfo, init?: RequestInit) => {
          const name = id.toString();
          let object = objects.get(name);
          if (!object) {
            object = new IdentityDO(
              createMemoryDurableObjectState(),
              env() as Env
            );
            objects.set(name, object);
          }
          return object.fetch(new Request(input, init));
        },
      };
      return stub as DurableObjectStub;
    },
    idFromName: (name: string) => ({
      name,
      toString: () => name,
    }),
  } as unknown as DurableObjectNamespace;
}

export function createMockEnv(): MockEnv {
  const dataStore = new Map<string, string>();
  const waitlistStore = new Map<string, string>();

  const createKVNamespace = (store: Map<string, string>): KVNamespace =>
    ({
      delete: (key: string) => {
        store.delete(key);
        return Promise.resolve();
      },
      get: (key: string) => Promise.resolve(store.get(key) || null),
      getWithMetadata: () => Promise.resolve({ metadata: null, value: null }),
      list: (options?: { prefix?: string }) => {
        const prefix = options?.prefix ?? "";
        const keys = Array.from(store.keys())
          .filter((name) => name.startsWith(prefix))
          .map((name) => ({ name }));
        return Promise.resolve({ cursor: "", keys, list_complete: true });
      },
      put: (key: string, value: string) => {
        store.set(key, value);
        return Promise.resolve();
      },
    }) as unknown as KVNamespace;

  const rateLimiterStub = {
    fetch: () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            allowed: true,
            limit: 100,
            remaining: 100,
            resetAt: Math.floor(Date.now() / 1000) + 60,
          }),
          {
            headers: {
              "content-type": "application/json",
            },
            status: 200,
          }
        )
      ),
  } as unknown as DurableObjectStub;

  const rateLimiterNamespace = {
    get: () => rateLimiterStub,
    idFromName: (name: string) => ({ toString: () => name }),
  } as unknown as DurableObjectNamespace;

  const env: MockEnv = {
    ADMIN_API_KEY: "test-admin-api-key",
    APP_BASE_URL: "https://unletter.test",
    ASSETS: {
      fetch: async () =>
        new Response("Not Found", {
          status: 404,
        }),
    },
    DATA: createKVNamespace(dataStore),
    IDENTITY: createIdentityNamespace(() => env),
    INBOUND_EMAIL_DOMAIN: "unletter.app",
    JWT_SECRET: "test-secret-key-for-jwt-signing-in-tests-only",
    RATE_LIMITER: rateLimiterNamespace,
    TURNSTILE_SECRET: "",
    WAITLIST: createKVNamespace(waitlistStore),
    WEBHOOK_SECRET: "test-webhook-secret",
  };
  return env;
}

export function createAuthHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}
