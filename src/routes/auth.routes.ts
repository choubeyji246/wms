import { Router, type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { pool } from "../config/db.js";
import { validateBody } from "../middleware/validate.js";
import {
  requireAuth,
  requireRole,
  revokeToken,
  signAccessToken,
  type UserRole,
} from "../middleware/auth.js";

export const authRouter = Router();

const registerSchema = z.object({
  tenantId: z.number().int().positive(),
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(8).max(72), // bcrypt truncates input past 72 bytes
  role: z.enum(["admin", "staff"]).default("staff"),
});

const loginSchema = z.object({
  tenantId: z.number().int().positive(),
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1).max(72),
});

interface UserRow extends RowDataPacket {
  id: number;
  tenant_id: number;
  email: string;
  password_hash: string;
  role: UserRole;
}

interface PublicUserRow extends RowDataPacket {
  id: number;
  tenant_id: number;
  email: string;
  role: UserRole;
  created_at: Date;
}

// POST /auth/register
// Note: In production, NEVER let public signup choose role: "admin" —
// hardcode "staff" (least privilege) and promote via an admin-only endpoint.
// Allowing it here is strictly so you can test both roles locally today.
authRouter.post(
  "/register",
  validateBody(registerSchema),
  async (req: Request, res: Response) => {
    const { tenantId, email, password, role } = req.body as z.infer<
      typeof registerSchema
    >;

    const passwordHash = await bcrypt.hash(password, 10);

    try {
      const [result] = await pool.execute<ResultSetHeader>(
        `INSERT INTO users (tenant_id, email, password_hash, role)
         VALUES (?, ?, ?, ?)`,
        [tenantId, email, passwordHash, role]
      );

      res.status(201).json({
        id: result.insertId,
        tenantId,
        email,
        role,
      });
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "ER_DUP_ENTRY") {
        res.status(409).json({ error: "Email already registered for this tenant" });
        return;
      }
      if (code === "ER_NO_REFERENCED_ROW_2") {
        res.status(404).json({ error: "Tenant not found" });
        return;
      }
      throw err;
    }
  }
);

// POST /auth/login
authRouter.post(
  "/login",
  validateBody(loginSchema),
  async (req: Request, res: Response) => {
    const { tenantId, email, password } = req.body as z.infer<typeof loginSchema>;

    const [rows] = await pool.execute<UserRow[]>(
      `SELECT id, tenant_id, email, password_hash, role
       FROM users
       WHERE tenant_id = ? AND email = ?
       LIMIT 1`,
      [tenantId, email]
    );

    const user = rows[0];
    if (!user) {
      // Same generic error prevents attackers from discovering registered emails
      res.status(401).json({ error: "Invalid credentials" });
      return;
    }

    const passwordMatch = await bcrypt.compare(password, user.password_hash);
    if (!passwordMatch) {
      res.status(401).json({ error: "Invalid credentials" });
      return;
    }

    const { token, expiresIn } = signAccessToken({
      userId: user.id,
      tenantId: user.tenant_id,
      role: user.role,
    });

    res.json({
      accessToken: token,
      tokenType: "Bearer",
      expiresIn,
      user: {
        id: user.id,
        tenantId: user.tenant_id,
        email: user.email,
        role: user.role,
      },
    });
  }
);

// GET /auth/me — confirms token validity and shows current identity
authRouter.get("/me", requireAuth, (req: Request, res: Response) => {
  res.json({ user: req.user });
});

// POST /auth/logout — revokes the current token's jti in Redis until exp
authRouter.post("/logout", requireAuth, async (req: Request, res: Response) => {
  if (!req.user) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }

  try {
    await revokeToken(req.user.jti, req.user.exp);
    res.status(204).send();
  } catch (err) {
    console.error("[auth] failed to revoke token:", (err as Error).message);
    res.status(503).json({ error: "Logout revocation temporarily unavailable" });
  }
});

// GET /auth/users — admin-only, strictly scoped to caller's tenantId
authRouter.get(
  "/users",
  requireAuth,
  requireRole("admin"),
  async (req: Request, res: Response) => {
    if (!req.user) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const [rows] = await pool.execute<PublicUserRow[]>(
      `SELECT id, tenant_id, email, role, created_at
       FROM users
       WHERE tenant_id = ?
       ORDER BY id ASC`,
      [req.user.tenantId]
    );

    res.json({ users: rows });
  }
);