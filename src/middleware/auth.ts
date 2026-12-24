import crypto from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import jwt, { type JwtPayload } from "jsonwebtoken";
import { redis } from "../config/redis.js";

export type UserRole = "admin" | "staff";

export interface AuthUser {
  userId: number;
  tenantId: number;
  role: UserRole;
  jti: string;
  exp: number;
}

const TOKEN_TTL_SECONDS = 15 * 60; // 15 minutes

function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("JWT_SECRET must be set and at least 32 characters long");
  }
  return secret;
}

export function signAccessToken(input: {
  userId: number;
  tenantId: number;
  role: UserRole;
}): { token: string; expiresIn: number } {
  const jti = crypto.randomUUID();
  const token = jwt.sign(
    {
      sub: String(input.userId),
      tenantId: input.tenantId,
      role: input.role,
      jti,
    },
    getJwtSecret(),
    { algorithm: "HS256", expiresIn: TOKEN_TTL_SECONDS }
  );

  return { token, expiresIn: TOKEN_TTL_SECONDS };
}

export async function revokeToken(jti: string, exp: number): Promise<void> {
  const ttlSeconds = exp - Math.floor(Date.now() / 1000);
  if (ttlSeconds > 0) {
    await redis.set(`revoked:jti:${jti}`, "1", "EX", ttlSeconds);
  }
}

export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    res.status(401).json({ error: "Missing or malformed Authorization header" });
    return;
  }

  const token = header.slice("Bearer ".length).trim();
  if (!token) {
    res.status(401).json({ error: "Missing bearer token" });
    return;
  }

  let payload: JwtPayload;
  try {
    const decoded = jwt.verify(token, getJwtSecret(), { algorithms: ["HS256"] });
    if (typeof decoded === "string") {
      res.status(401).json({ error: "Invalid token payload" });
      return;
    }
    payload = decoded;
  } catch (err) {
    const isExpired = err instanceof jwt.TokenExpiredError;
    res.status(401).json({ error: isExpired ? "Token expired" : "Invalid token" });
    return;
  }

  const userId = Number(payload.sub);
  const tenantId = Number(payload.tenantId);
  const role = payload.role;
  const jti = typeof payload.jti === "string" ? payload.jti : "";
  const exp = typeof payload.exp === "number" ? payload.exp : 0;

  if (
    !Number.isInteger(userId) ||
    userId <= 0 ||
    !Number.isInteger(tenantId) ||
    tenantId <= 0 ||
    (role !== "admin" && role !== "staff") ||
    !jti ||
    !exp
  ) {
    res.status(401).json({ error: "Invalid token claims" });
    return;
  }

  // Fail-open trade-off: if Redis goes down, skip revocation lookup rather than
  // locking out every user. (For banking/payments, you would usually fail closed -> 503.)
  try {
    const isRevoked = await redis.get(`revoked:jti:${jti}`);
    if (isRevoked) {
      res.status(401).json({ error: "Token has been revoked" });
      return;
    }
  } catch (err) {
    console.warn("[auth] Redis revocation check skipped:", (err as Error).message);
  }

  req.user = { userId, tenantId, role, jti, exp };
  next();
}

export function requireRole(...allowedRoles: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    if (!allowedRoles.includes(req.user.role)) {
      res.status(403).json({ error: "Insufficient permissions" });
      return;
    }

    next();
  };
}