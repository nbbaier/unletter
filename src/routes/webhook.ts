import { Hono } from "hono";
import { z } from "zod";
import type { worker } from "../../alchemy.run.ts";
import {
  feedDeletingKey,
  invalidateFeedCache,
  readLegacyEmailIds,
  rollbackInboundEmail,
} from "../lib/feed-index.ts";
import {
  acknowledgeCleanup,
  publishFeedEmail,
  putIfAbsent,
  readFeedIndex,
  removeFeedEmail,
} from "../lib/identity.ts";
import { extractWebViewLink } from "../lib/patterns.ts";
import { jsonResponse } from "../lib/response.ts";
import { sanitizeEmailContent } from "../lib/sanitize.ts";
import { timingSafeEqual } from "../lib/security.ts";
import type { InboundWebhookPayload, StoredEmail } from "../types.ts";

type WorkerEnv = typeof worker.Env;

const MAX_EMAIL_CONTENT_CHARS = 500_000;

const InboundPayloadSchema = z.object({
  email: z.object({
    from: z
      .object({
        addresses: z
          .array(
            z.object({
              address: z.string().optional(),
              name: z.string().optional(),
            })
          )
          .optional()
          .default([]),
        text: z.string().optional().default("unknown@unknown"),
      })
      .optional()
      .default({ addresses: [], text: "unknown@unknown" }),
    id: z.string().min(1),
    parsedData: z
      .object({
        htmlBody: z.string().optional().default(""),
        textBody: z.string().optional().default(""),
      })
      .optional()
      .default({ htmlBody: "", textBody: "" }),
    receivedAt: z.string(),
    recipient: z.string().min(3),
    subject: z.string().optional().default("(No subject)"),
  }),
});

export const webhookRoutes = new Hono<{ Bindings: WorkerEnv }>();

function validateWebhookSecret(request: Request, env: WorkerEnv): boolean {
  const webhookToken =
    request.headers.get("x-webhook-verification-token") || "";
  return timingSafeEqual(webhookToken, env.WEBHOOK_SECRET);
}

function parseWebhookPayload(payload: unknown): InboundWebhookPayload {
  return InboundPayloadSchema.parse(payload) as InboundWebhookPayload;
}

function assertPayloadWithinLimit(payload: InboundWebhookPayload): void {
  const totalContentLength =
    payload.email.subject.length +
    payload.email.parsedData.textBody.length +
    payload.email.parsedData.htmlBody.length;

  if (totalContentLength > MAX_EMAIL_CONTENT_CHARS) {
    throw new Error("payload-too-large");
  }
}

async function publishInboundEmail(
  env: WorkerEnv,
  payload: InboundWebhookPayload,
  feedId: string
): Promise<Response> {
  const [feedData, deleting] = await Promise.all([
    env.DATA.get(`feed:${feedId}`),
    env.DATA.get(feedDeletingKey(feedId)),
  ]);
  const lifecycle = await readFeedIndex(env.IDENTITY, feedId);
  if (!feedData || deleting || lifecycle.status === "deleted") {
    return jsonResponse({ error: "Feed not found" }, 404);
  }

  const emailId = payload.email.id;
  const existingEmail = await env.DATA.get(`email:${emailId}`);
  if (existingEmail) {
    const stored = JSON.parse(existingEmail) as StoredEmail;
    if (stored.feedId !== feedId) {
      return jsonResponse(
        { error: "Email id already belongs to another feed" },
        409
      );
    }
  }

  const claim = await putIfAbsent(
    env.IDENTITY,
    `email-owner:${emailId}`,
    feedId
  );
  if (claim.record !== feedId) {
    return jsonResponse(
      { error: "Email id already belongs to another feed" },
      409
    );
  }
  return commitInboundEmail(env, payload, feedId, emailId, existingEmail);
}

async function commitInboundEmail(
  env: WorkerEnv,
  payload: InboundWebhookPayload,
  feedId: string,
  emailId: string,
  existingEmail: string | null
): Promise<Response> {
  const storedEmail = buildStoredEmail(payload, feedId, emailId);

  const legacyIds = readLegacyEmailIds(
    await env.DATA.get(`feed:${feedId}:emails`)
  );
  const published = await publishFeedEmail(
    env.IDENTITY,
    feedId,
    emailId,
    payload.email.receivedAt,
    legacyIds,
    existingEmail ?? JSON.stringify(storedEmail)
  );

  if (published.deleted) {
    return jsonResponse({ error: "Feed not found" }, 404);
  }
  const [feedAfterWrite, deletingAfterWrite] = await Promise.all([
    env.DATA.get(`feed:${feedId}`),
    env.DATA.get(feedDeletingKey(feedId)),
  ]);
  if (!feedAfterWrite || deletingAfterWrite) {
    await removeFeedEmail(env.IDENTITY, feedId, emailId);
    await rollbackInboundEmail(env.DATA, feedId, emailId);
    return jsonResponse({ error: "Feed not found" }, 404);
  }

  await Promise.all(
    published.evicted.map((evictedId) => env.DATA.delete(`email:${evictedId}`))
  );
  await acknowledgeCleanup(env.IDENTITY, feedId, published.evicted);
  if (published.tombstoned) {
    await env.DATA.delete(`email:${emailId}`);
  }
  await invalidateFeedCache(env.DATA, feedId);

  if (published.duplicate) {
    return jsonResponse({ duplicate: true, emailId, success: true });
  }
  return jsonResponse({ emailId, success: true });
}

function buildStoredEmail(
  payload: InboundWebhookPayload,
  feedId: string,
  emailId: string
): StoredEmail {
  const [fromAddress] = payload.email.from.addresses;
  const fromName = fromAddress?.name || "";
  const fromEmail = fromAddress?.address || payload.email.from.text;
  const webViewLink = payload.email.parsedData.htmlBody
    ? extractWebViewLink(payload.email.parsedData.htmlBody)
    : undefined;
  const { sanitizedHtml, hasScript, hasInlineStyle } = sanitizeEmailContent(
    payload.email.parsedData.htmlBody || ""
  );
  if (hasScript || hasInlineStyle) {
    console.warn(
      `Email ${payload.email.id} from ${fromEmail} contained potentially unsafe content ` +
        `(scripts: ${hasScript}, inline styles: ${hasInlineStyle}). Content sanitized.`
    );
  }
  return {
    feedId,
    from: { email: fromEmail, name: fromName },
    html: sanitizedHtml,
    id: emailId,
    subject: payload.email.subject,
    text: payload.email.parsedData.textBody || "",
    timestamp: payload.email.receivedAt,
    webViewLink,
  };
}

function parseRecipient(
  recipient: string
): { domain: string; feedId: string } | null {
  const recipientParts = recipient.split("@");
  const [feedId, domainPart] = recipientParts;
  const recipientDomain = domainPart?.toLowerCase();

  if (recipientParts.length !== 2 || !feedId || !recipientDomain) {
    return null;
  }

  return { domain: recipientDomain, feedId };
}

export async function handleInboundWebhook(
  request: Request,
  env: WorkerEnv
): Promise<Response> {
  if (!validateWebhookSecret(request, env)) {
    return jsonResponse({ error: "Invalid webhook signature" }, 401);
  }

  try {
    const payload = parseWebhookPayload(await request.json());
    assertPayloadWithinLimit(payload);

    const parsedRecipient = parseRecipient(payload.email.recipient);
    if (!parsedRecipient) {
      return jsonResponse({ error: "Invalid recipient address" }, 400);
    }

    if (parsedRecipient.domain !== env.INBOUND_EMAIL_DOMAIN.toLowerCase()) {
      return jsonResponse({ error: "Invalid recipient domain" }, 400);
    }

    return await publishInboundEmail(env, payload, parsedRecipient.feedId);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return jsonResponse({ error: "Invalid webhook payload" }, 400);
    }

    if (error instanceof Error && error.message === "payload-too-large") {
      return jsonResponse({ error: "Email payload too large" }, 413);
    }

    console.error("Webhook processing error:", error);
    return jsonResponse({ error: "Failed to process webhook" }, 500);
  }
}

webhookRoutes.post("/inbound", (c) => handleInboundWebhook(c.req.raw, c.env));
