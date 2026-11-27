import { createHash } from "node:crypto";
import type { Request } from "express";
import rateLimit from "express-rate-limit";
import { env } from "../config/env";
import { forgotPasswordSchema, loginSchema, resetPasswordSchema } from "../modules/auth/auth.schemas";

export const apiRateLimiter = rateLimit({
  windowMs: env.RATE_LIMIT_WINDOW_MS,
  max: env.RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  // CORS handles preflight before this middleware, but retain this guard for
  // deployments that opt into preflight continuation.
  skip: (request) => request.method === "OPTIONS",
  message: {
    error: "RATE_LIMIT_EXCEEDED",
    message: "Recibimos demasiadas solicitudes. Probá nuevamente en unos minutos."
  }
});

const credentialLimitOptions = {
  windowMs: env.AUTH_RATE_LIMIT_WINDOW_MS,
  limit: env.AUTH_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (request: Request) => request.method !== "POST",
  message: {
    error: "RATE_LIMIT_EXCEEDED",
    message: "Se alcanzó el límite de solicitudes. Probá nuevamente más tarde."
  }
};

function credentialKey(request: Request, identifier: string | null): string {
  // Do not retain emails, usernames or password-reset tokens in the store keys.
  return createHash("sha256").update(JSON.stringify([request.ip, identifier])).digest("hex");
}

// Login failures are scoped to an identifier and IP. Successful logins,
// validation errors and infrastructure failures do not consume this quota.
// The general API limiter still caps traffic that rotates identifiers.
export const authRateLimiter = rateLimit({
  ...credentialLimitOptions,
  keyGenerator: (request) => {
    const input = loginSchema.safeParse(request.body);
    return credentialKey(request, input.success ? input.data.login : null);
  },
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_request, response) => response.statusCode !== 401,
  message: {
    error: "RATE_LIMIT_EXCEEDED",
    message: "Se alcanzó el límite de intentos fallidos para este usuario. Probá nuevamente más tarde."
  }
});

// Recovery requests deliberately count the uniform 204 responses as well, so
// repeated emails cannot bypass the quota. Each endpoint has its own store.
export const forgotPasswordRateLimiter = rateLimit({
  ...credentialLimitOptions,
  keyGenerator: (request) => {
    const input = forgotPasswordSchema.safeParse(request.body);
    return credentialKey(request, input.success ? input.data.email : null);
  }
});

export const resetPasswordRateLimiter = rateLimit({
  ...credentialLimitOptions,
  keyGenerator: (request) => {
    const token = resetPasswordSchema.shape.token.safeParse(request.body?.token);
    return credentialKey(request, token.success ? token.data : null);
  }
});
