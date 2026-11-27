import rateLimit from "express-rate-limit";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { connectDatabase, login } = vi.hoisted(() => ({
  connectDatabase: vi.fn(),
  login: vi.fn()
}));

vi.mock("../database/connect", () => ({ connectDatabase }));
vi.mock("../modules/auth/auth.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../modules/auth/auth.service")>()),
  login
}));

import { createApp } from "../app";
import { AppError } from "../common/http/app-error";
import { env } from "../config/env";
import { PasswordResetTokenModel } from "../modules/auth/password-reset-token.model";
import { UserModel } from "../modules/auth/user.model";

const ip = "203.0.113.10";
const anotherIp = "203.0.113.11";
const password = "correct-password";
const success = {
  accessToken: "test-access-token",
  refreshToken: "test-refresh-token",
  user: { id: "test-user", role: "ADMIN" }
};
const limit = env.AUTH_RATE_LIMIT_MAX;
let app: ReturnType<typeof createApp>;
let identifier: string;
let testNumber = 0;

beforeEach(() => {
  connectDatabase.mockReset().mockResolvedValue(undefined);
  login.mockReset().mockResolvedValue(success);
  vi.spyOn(UserModel, "findOne").mockResolvedValue(null);
  vi.spyOn(PasswordResetTokenModel, "findOne").mockResolvedValue(null);
  identifier = `rate-limit-${++testNumber}@example.test`;
  app = createApp({
    connectDatabaseOnRequest: true,
    apiRateLimiter: rateLimit({ windowMs: 60_000, limit: 1_000, legacyHeaders: false })
  });
  app.set("trust proxy", 1);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function attempt(input: Record<string, unknown>, clientIp = ip) {
  return request(app).post("/api/auth/login").set("X-Forwarded-For", clientIp).send(input);
}

function failLogin() {
  login.mockRejectedValue(new AppError(401, "Credenciales incorrectas", "INVALID_CREDENTIALS"));
}

describe("credential rate limits", () => {
  it("allows more than the strict quota of successful logins from the same IP", async () => {
    for (let index = 0; index < limit + 2; index++) {
      expect((await attempt({ login: identifier, password })).status).toBe(200);
    }

    // The same network can also serve many different users.
    for (let index = 0; index < limit + 2; index++) {
      expect((await attempt({ login: `${index}-${identifier}`, password })).status).toBe(200);
    }
  });

  it("blocks repeated credential failures before MongoDB without blocking another account or IP", async () => {
    failLogin();
    for (let index = 0; index < limit; index++) {
      expect((await attempt({ login: identifier, password })).status).toBe(401);
    }

    connectDatabase.mockClear();
    login.mockClear();
    const blocked = await attempt({ login: identifier, password });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toBe("RATE_LIMIT_EXCEEDED");
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
    expect(connectDatabase).not.toHaveBeenCalled();
    expect(login).not.toHaveBeenCalled();

    login.mockResolvedValue(success);
    expect((await attempt({ login: `another-${identifier}`, password })).status).toBe(200);
    expect((await attempt({ login: identifier, password }, anotherIp)).status).toBe(200);
  });

  it("normalizes case, whitespace and the legacy email field into the same login quota", async () => {
    failLogin();
    for (let index = 0; index < limit; index++) {
      const input = index % 2 === 0
        ? { login: `  ${identifier.toUpperCase()}  `, password }
        : { email: identifier, password };
      expect((await attempt(input)).status).toBe(401);
    }

    expect((await attempt({ login: identifier, password })).status).toBe(429);
  });

  it("does not charge successful logins against the remaining failure quota", async () => {
    failLogin();
    for (let index = 0; index < limit - 1; index++) {
      expect((await attempt({ login: identifier, password })).status).toBe(401);
    }

    login.mockResolvedValue(success);
    for (let index = 0; index < limit + 2; index++) {
      expect((await attempt({ login: identifier, password })).status).toBe(200);
    }

    failLogin();
    expect((await attempt({ login: identifier, password })).status).toBe(401);
    expect((await attempt({ login: identifier, password })).status).toBe(429);
  });

  it("does not consume login attempts for validation errors or database outages", async () => {
    for (let index = 0; index < limit + 1; index++) {
      expect((await attempt({ login: identifier })).status).toBe(400);
    }

    connectDatabase.mockRejectedValue(new Error("database unavailable"));
    for (let index = 0; index < limit + 1; index++) {
      expect((await attempt({ login: identifier, password })).status).toBe(503);
    }

    connectDatabase.mockResolvedValue(undefined);
    expect((await attempt({ login: identifier, password })).status).toBe(200);
  });

  it("does not let GET requests consume the login failure quota", async () => {
    for (let index = 0; index < limit + 1; index++) {
      expect((await request(app).get("/api/auth/login").set("X-Forwarded-For", ip)).status).toBe(404);
    }

    expect((await attempt({ login: identifier, password })).status).toBe(200);
  });

  it("allows login again when the failure window expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    failLogin();
    for (let index = 0; index < limit; index++) {
      expect((await attempt({ login: identifier, password })).status).toBe(401);
    }
    expect((await attempt({ login: identifier, password })).status).toBe(429);

    vi.setSystemTime(Date.now() + env.AUTH_RATE_LIMIT_WINDOW_MS + 1);
    login.mockResolvedValue(success);
    expect((await attempt({ login: identifier, password })).status).toBe(200);
  });

  it("keeps recovery requests limited per email without consuming login or another email's quota", async () => {
    const recover = (email: string) => request(app)
      .post("/api/auth/forgot-password")
      .set("X-Forwarded-For", ip)
      .send({ email });

    for (let index = 0; index < limit; index++) {
      expect((await recover(`  ${identifier.toUpperCase()}  `)).status).toBe(204);
    }

    connectDatabase.mockClear();
    expect((await recover(identifier)).status).toBe(429);
    expect(connectDatabase).not.toHaveBeenCalled();
    expect((await recover(`another-${identifier}`)).status).toBe(204);
    expect((await attempt({ login: identifier, password })).status).toBe(200);
  });

  it("keeps reset attempts limited per token and independent of login and recovery", async () => {
    const token = identifier.padEnd(64, "a");
    const reset = (value: string) => request(app)
      .post("/api/auth/reset-password")
      .set("X-Forwarded-For", ip)
      .send({ token: value, password: "new-password-123" });

    for (let index = 0; index < limit; index++) {
      expect((await reset(token)).status).toBe(400);
    }

    connectDatabase.mockClear();
    expect((await reset(token)).status).toBe(429);
    expect(connectDatabase).not.toHaveBeenCalled();
    expect((await reset(`${token}b`)).status).toBe(400);
    expect((await attempt({ login: identifier, password })).status).toBe(200);
    expect((await request(app)
      .post("/api/auth/forgot-password")
      .set("X-Forwarded-For", ip)
      .send({ email: identifier })).status).toBe(204);
  });

  it("retains the broad IP guard against rotating identifiers before body parsing and MongoDB", async () => {
    app = createApp({
      connectDatabaseOnRequest: true,
      apiRateLimiter: rateLimit({ windowMs: 60_000, limit: 2, legacyHeaders: false })
    });
    app.set("trust proxy", 1);
    expect((await attempt({ login: identifier, password })).status).toBe(200);
    expect((await attempt({ login: `another-${identifier}`, password })).status).toBe(200);

    connectDatabase.mockClear();
    const blocked = await request(app)
      .post("/api/auth/login")
      .set("X-Forwarded-For", ip)
      .set("Content-Type", "application/json")
      .send("{invalid-json");
    expect(blocked.status).toBe(429);
    expect(connectDatabase).not.toHaveBeenCalled();
    expect((await attempt({ login: identifier, password }, anotherIp)).status).toBe(200);
  });
});
