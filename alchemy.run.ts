import alchemy from "alchemy";
import {
  Assets,
  DurableObjectNamespace,
  KVNamespace,
  Worker,
  WranglerJson,
} from "alchemy/cloudflare";
import { GitHubComment } from "alchemy/github";
import { CloudflareStateStore } from "alchemy/state";

const app = await alchemy("unletter", {
  stateStore: (scope) => new CloudflareStateStore(scope),
});

const staticAssets = await Assets({ path: "./src/assets" });

// Only prod uses the canonical namespaces. Every other stage gets its own,
// so destroying a preview stage cannot delete production data.
const kvSuffix = app.stage === "prod" ? "" : `-${app.stage}`;

const waitlistKV = await KVNamespace("waitlist", {
  adopt: true,
  title: `unletter-waitlist${kvSuffix}`,
});

const dataKV = await KVNamespace("data", {
  adopt: true,
  title: `unletter-data${kvSuffix}`,
});

const rateLimiterDO = DurableObjectNamespace("rate-limiter", {
  className: "RateLimiterDO",
});

const identityDO = DurableObjectNamespace("identity", {
  className: "IdentityDO",
});

export const worker = await Worker("worker", {
  adopt: true,
  bindings: {
    ADMIN_API_KEY: alchemy.secret(
      process.env.ADMIN_API_KEY || "change-me-in-production"
    ),
    APP_BASE_URL: process.env.APP_BASE_URL || "https://unletter.app",
    ASSETS: staticAssets,
    DATA: dataKV,
    IDENTITY: identityDO,
    INBOUND_EMAIL_DOMAIN: process.env.INBOUND_EMAIL_DOMAIN || "unletter.app",
    JWT_SECRET: alchemy.secret(
      process.env.JWT_SECRET || "change-me-in-production"
    ),
    RATE_LIMITER: rateLimiterDO,
    TURNSTILE_SECRET: alchemy.secret(process.env.TURNSTILE_SECRET || ""),
    WAITLIST: waitlistKV,
    WEBHOOK_SECRET: alchemy.secret(
      process.env.WEBHOOK_SECRET || "change-me-in-production"
    ),
  },
  compatibilityDate: "2026-02-13",
  compatibilityFlags: ["nodejs_compat"],
  domains: process.env.PULL_REQUEST
    ? undefined
    : [{ adopt: true, domainName: "unletter.app" }],
  entrypoint: "src/worker.ts",
  name: `unletter-worker-${app.stage}`,
});

await WranglerJson({ worker });

console.log(worker.url);

if (process.env.PULL_REQUEST) {
  const previewUrl = worker.url;

  await GitHubComment("pr-preview-comment", {
    body: `
## 🚀 Preview Deployed

Your preview is ready!

**Preview URL:** ${previewUrl}

This preview was built from commit ${process.env.GITHUB_SHA}

---
<sub>🤖 This comment will be updated automatically when you push new commits to this PR.</sub>`,
    issueNumber: Number(process.env.PULL_REQUEST),
    owner: process.env.GITHUB_REPOSITORY_OWNER || "your-username",
    repository: process.env.GITHUB_REPOSITORY_NAME || "unletter",
  });
}

await app.finalize();
