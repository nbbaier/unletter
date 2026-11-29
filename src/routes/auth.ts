import { Hono } from "hono";
import { nanoid } from "nanoid";
import { z } from "zod";
import type { worker } from "../../alchemy.run.ts";
import {
  createToken,
  hashPassword,
  verifyPassword,
  verifyToken,
} from "../lib/auth.ts";
import { putIfAbsent } from "../lib/identity.ts";
import {
  DurableRateLimiter,
  getClientIP,
  rateLimitResponse,
} from "../lib/rate-limit.ts";
import { jsonResponse } from "../lib/response.ts";
import { getFirstError, LoginSchema, SignupSchema } from "../lib/schemas.ts";
import type { User } from "../types.ts";

type WorkerEnv = typeof worker.Env;

export const authRoutes = new Hono<{ Bindings: WorkerEnv }>();

export async function handleSignup(
  request: Request,
  env: WorkerEnv
): Promise<Response> {
  // Rate limiting: 3 signups per hour per IP
  const clientIP = getClientIP(request);
  const signupLimiter = new DurableRateLimiter(env.RATE_LIMITER, {
    limit: 3,
    window: 3600,
  });
  const rateLimitResult = await signupLimiter.check(`signup:${clientIP}`);

  if (!rateLimitResult.allowed) {
    return rateLimitResponse(rateLimitResult);
  }

  try {
    const body = await request.json();
    const { email, password } = SignupSchema.parse(body);

    const existingUserId = await env.DATA.get(`user:email:${email}`);
    if (existingUserId) {
      return jsonResponse({ error: "Email already registered" }, 409);
    }

    const userId = nanoid();
    const passwordHash = await hashPassword(password);
    const user: User = {
      createdAt: new Date().toISOString(),
      email,
      id: userId,
      passwordHash,
    };
    const claim = await putIfAbsent(
      env.IDENTITY,
      `signup:${email}`,
      JSON.stringify(user)
    );
    const storedUser = JSON.parse(claim.record) as User;
    await env.DATA.put(`user:${storedUser.id}`, claim.record);
    await env.DATA.put(`user:email:${email}`, storedUser.id);
    if (!claim.created) {
      return jsonResponse({ error: "Email already registered" }, 409);
    }
    await env.DATA.put(`user:${storedUser.id}:feeds`, JSON.stringify([]));

    const token = await createToken(storedUser.id, env.JWT_SECRET);

    return jsonResponse(
      {
        token,
        user: {
          email: storedUser.email,
          id: storedUser.id,
        },
      },
      201
    );
  } catch (error) {
    if (error instanceof z.ZodError) {
      return jsonResponse({ error: getFirstError(error) }, 400);
    }
    console.error("Signup error:", error);
    return jsonResponse({ error: "Failed to create account" }, 500);
  }
}

export async function handleLogin(
  request: Request,
  env: WorkerEnv
): Promise<Response> {
  // Rate limiting: 5 login attempts per minute per IP
  const clientIP = getClientIP(request);
  const loginLimiter = new DurableRateLimiter(env.RATE_LIMITER, {
    limit: 5,
    window: 60,
  });
  const rateLimitResult = await loginLimiter.check(`login:${clientIP}`);

  if (!rateLimitResult.allowed) {
    return rateLimitResponse(rateLimitResult);
  }

  try {
    const body = await request.json();
    const { email, password } = LoginSchema.parse(body);

    // Look up user by email
    const userId = await env.DATA.get(`user:email:${email}`);
    if (!userId) {
      return jsonResponse({ error: "Invalid credentials" }, 401);
    }

    const userData = await env.DATA.get(`user:${userId}`);
    if (!userData) {
      return jsonResponse({ error: "Invalid credentials" }, 401);
    }

    const user: User = JSON.parse(userData);

    // Verify password
    const isValid = await verifyPassword(password, user.passwordHash);
    if (!isValid) {
      return jsonResponse({ error: "Invalid credentials" }, 401);
    }

    // Create JWT
    const token = await createToken(userId, env.JWT_SECRET);

    return jsonResponse({
      token,
      user: {
        email: user.email,
        id: userId,
      },
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return jsonResponse({ error: getFirstError(error) }, 400);
    }
    console.error("Login error:", error);
    return jsonResponse({ error: "Failed to log in" }, 500);
  }
}

// Auth middleware helper
export async function authenticateRequest(
  request: Request,
  env: WorkerEnv
): Promise<{ userId: string } | Response> {
  const authHeader = request.headers.get("authorization");

  if (!authHeader?.startsWith("Bearer ")) {
    return jsonResponse({ error: "Authorization required" }, 401);
  }

  const token = authHeader.slice(7);
  const result = await verifyToken(token, env.JWT_SECRET);

  if (!result) {
    return jsonResponse({ error: "Invalid or expired token" }, 401);
  }

  return { userId: result.userId };
}

authRoutes.post("/signup", (c) => handleSignup(c.req.raw, c.env));
authRoutes.post("/login", (c) => handleLogin(c.req.raw, c.env));
