import { Router, type Request, type Response } from "express";
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { z } from "zod";
import { pool } from "../config/db.js";
import { redis } from "../config/redis.js";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { validateBody } from "../middleware/validate.js";

export const itemRouter = Router();

// Every /items endpoint requires a valid JWT
itemRouter.use(requireAuth);

const CACHE_TTL_SECONDS = 60;

function itemCacheKey(tenantId: number, itemId: number): string {
  return `tenant:${tenantId}:item:${itemId}`;
}

function parsePositiveId(raw: unknown): number | null {
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
    return null;
  }
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

const createItemSchema = z.object({
  sku: z.string().trim().min(1).max(64).toUpperCase(),
  name: z.string().trim().min(1).max(150),
  qty: z.number().int().min(0).default(0),
});

const updateItemSchema = z
  .object({
    name: z.string().trim().min(1).max(150).optional(),
    qty: z.number().int().min(0).optional(),
    reason: z.string().trim().min(1).max(100).optional(),
  })
  .refine((data) => data.name !== undefined || data.qty !== undefined, {
    message: "Provide at least one field to update: name or qty",
  });

interface ItemRow extends RowDataPacket {
  id: number;
  tenant_id: number;
  sku: string;
  name: string;
  qty: number;
  updated_at: Date;
}

interface StockLogRow extends RowDataPacket {
  id: number;
  item_id: number;
  delta: number;
  reason: string;
  created_by: number | null;
  created_at: Date;
}

interface ItemDto {
  id: number;
  tenantId: number;
  sku: string;
  name: string;
  qty: number;
  updatedAt: string;
}

function toItemDto(row: ItemRow): ItemDto {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    sku: row.sku,
    name: row.name,
    qty: row.qty,
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : String(row.updated_at),
  };
}

async function invalidateItemCache(
  tenantId: number,
  itemId: number
): Promise<boolean> {
  try {
    await redis.del(itemCacheKey(tenantId, itemId));
    return true;
  } catch (err) {
    console.warn("[cache] invalidation failed:", (err as Error).message);
    return false;
  }
}

// GET /items — list items for caller's tenant (optional ?sku=SKU-100 filter)
itemRouter.get("/", async (req: Request, res: Response) => {
  if (!req.user) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }

  const rawSku =
    typeof req.query.sku === "string" ? req.query.sku.trim().toUpperCase() : "";

  const [rows] = rawSku
    ? await pool.execute<ItemRow[]>(
        `SELECT id, tenant_id, sku, name, qty, updated_at
         FROM inventory_items
         WHERE tenant_id = ? AND sku = ?
         LIMIT 1`,
        [req.user.tenantId, rawSku]
      )
    : await pool.execute<ItemRow[]>(
        `SELECT id, tenant_id, sku, name, qty, updated_at
         FROM inventory_items
         WHERE tenant_id = ?
         ORDER BY id ASC`,
        [req.user.tenantId]
      );

  res.json({ items: rows.map(toItemDto) });
});

// GET /items/:id — Redis cache-aside with graceful fallback to MySQL
itemRouter.get("/:id", async (req: Request, res: Response) => {
  if (!req.user) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }

  const itemId = parsePositiveId(req.params.id);
  if (!itemId) {
    res.status(400).json({ error: "Invalid item id" });
    return;
  }

  const start = performance.now();
  const cacheKey = itemCacheKey(req.user.tenantId, itemId);
  let redisFailed = false;

  // 1. Check Redis first
  try {
    const cached = await redis.get(cacheKey);
    if (cached) {
      const item = JSON.parse(cached) as ItemDto;
      const elapsedMs = Number((performance.now() - start).toFixed(2));
      res.setHeader("X-Cache", "HIT");
      res.setHeader("X-Response-Time-Ms", elapsedMs.toFixed(2));
      res.json({ source: "cache", elapsedMs, item });
      return;
    }
  } catch (err) {
    redisFailed = true;
    console.warn("[cache] read bypassed:", (err as Error).message);
  }

  // 2. Cache miss (or Redis down) -> query MySQL strictly scoped to tenantId
  const [rows] = await pool.execute<ItemRow[]>(
    `SELECT id, tenant_id, sku, name, qty, updated_at
     FROM inventory_items
     WHERE id = ? AND tenant_id = ?
     LIMIT 1`,
    [itemId, req.user.tenantId]
  );

  const row = rows[0];
  if (!row) {
    // Returning 404 (not 403) avoids leaking whether the id exists for another tenant
    res.status(404).json({ error: "Item not found" });
    return;
  }

  const item = toItemDto(row);

  // 3. Populate Redis with TTL so stale data self-expires
  if (!redisFailed) {
    try {
      await redis.set(cacheKey, JSON.stringify(item), "EX", CACHE_TTL_SECONDS);
    } catch (err) {
      redisFailed = true;
      console.warn("[cache] write bypassed:", (err as Error).message);
    }
  }

  const elapsedMs = Number((performance.now() - start).toFixed(2));
  res.setHeader("X-Cache", redisFailed ? "BYPASS" : "MISS");
  res.setHeader("X-Response-Time-Ms", elapsedMs.toFixed(2));
  res.json({
    source: redisFailed ? "db-fallback" : "db",
    elapsedMs,
    item,
  });
});

// GET /items/:id/logs — recent audit trail (uses idx_logs_tenant_item)
itemRouter.get("/:id/logs", async (req: Request, res: Response) => {
  if (!req.user) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }

  const itemId = parsePositiveId(req.params.id);
  if (!itemId) {
    res.status(400).json({ error: "Invalid item id" });
    return;
  }

  const [rows] = await pool.execute<StockLogRow[]>(
    `SELECT id, item_id, delta, reason, created_by, created_at
     FROM stock_logs
     WHERE tenant_id = ? AND item_id = ?
     ORDER BY created_at DESC, id DESC
     LIMIT 50`,
    [req.user.tenantId, itemId]
  );

  res.json({
    logs: rows.map((row) => ({
      id: row.id,
      itemId: row.item_id,
      delta: row.delta,
      reason: row.reason,
      createdBy: row.created_by,
      createdAt:
        row.created_at instanceof Date
          ? row.created_at.toISOString()
          : String(row.created_at),
    })),
  });
});

// POST /items — admin-only, transactional insert + initial stock_logs row
itemRouter.post(
  "/",
  requireRole("admin"),
  validateBody(createItemSchema),
  async (req: Request, res: Response) => {
    if (!req.user) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const { sku, name, qty } = req.body as z.infer<typeof createItemSchema>;
    const conn = await pool.getConnection();

    try {
      await conn.beginTransaction();

      const [insertResult] = await conn.execute<ResultSetHeader>(
        `INSERT INTO inventory_items (tenant_id, sku, name, qty)
         VALUES (?, ?, ?, ?)`,
        [req.user.tenantId, sku, name, qty]
      );

      const newItemId = insertResult.insertId;

      if (qty > 0) {
        await conn.execute(
          `INSERT INTO stock_logs (tenant_id, item_id, delta, reason, created_by)
           VALUES (?, ?, ?, ?, ?)`,
          [req.user.tenantId, newItemId, qty, "initial_stock", req.user.userId]
        );
      }

      const [rows] = await conn.execute<ItemRow[]>(
        `SELECT id, tenant_id, sku, name, qty, updated_at
         FROM inventory_items
         WHERE id = ? AND tenant_id = ?
         LIMIT 1`,
        [newItemId, req.user.tenantId]
      );

      const created = rows[0];
      if (!created) {
        throw new Error("Created item could not be reloaded");
      }

      await conn.commit();
      res.status(201).json({ item: toItemDto(created) });
    } catch (err) {
      await conn.rollback().catch(() => {});
      const code = (err as { code?: string }).code;
      if (code === "ER_DUP_ENTRY") {
        res.status(409).json({ error: "SKU already exists for this tenant" });
        return;
      }
      throw err;
    } finally {
      conn.release();
    }
  }
);

// PATCH /items/:id — admin-only, transactional update + audit log + cache invalidation
itemRouter.patch(
  "/:id",
  requireRole("admin"),
  validateBody(updateItemSchema),
  async (req: Request, res: Response) => {
    if (!req.user) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const itemId = parsePositiveId(req.params.id);
    if (!itemId) {
      res.status(400).json({ error: "Invalid item id" });
      return;
    }

    const { name, qty, reason } = req.body as z.infer<typeof updateItemSchema>;
    const conn = await pool.getConnection();
    let updatedItem: ItemDto;

    try {
      await conn.beginTransaction();

      // Lock the row so delta calculation matches the committed qty
      const [existingRows] = await conn.execute<ItemRow[]>(
        `SELECT id, tenant_id, sku, name, qty, updated_at
         FROM inventory_items
         WHERE id = ? AND tenant_id = ?
         FOR UPDATE`,
        [itemId, req.user.tenantId]
      );

      const existing = existingRows[0];
      if (!existing) {
        await conn.rollback();
        res.status(404).json({ error: "Item not found" });
        return;
      }

      const updates: string[] = [];
      const params: (string | number)[] = [];

      if (name !== undefined) {
        updates.push("name = ?");
        params.push(name);
      }
      if (qty !== undefined) {
        updates.push("qty = ?");
        params.push(qty);
      }
      params.push(itemId, req.user.tenantId);

      await conn.execute(
        `UPDATE inventory_items
         SET ${updates.join(", ")}
         WHERE id = ? AND tenant_id = ?`,
        params
      );

      if (qty !== undefined && qty !== existing.qty) {
        const delta = qty - existing.qty;
        await conn.execute(
          `INSERT INTO stock_logs (tenant_id, item_id, delta, reason, created_by)
           VALUES (?, ?, ?, ?, ?)`,
          [
            req.user.tenantId,
            itemId,
            delta,
            reason ?? "manual_adjustment",
            req.user.userId,
          ]
        );
      }

      const [updatedRows] = await conn.execute<ItemRow[]>(
        `SELECT id, tenant_id, sku, name, qty, updated_at
         FROM inventory_items
         WHERE id = ? AND tenant_id = ?
         LIMIT 1`,
        [itemId, req.user.tenantId]
      );

      const updated = updatedRows[0];
      if (!updated) {
        throw new Error("Updated item could not be reloaded");
      }

      updatedItem = toItemDto(updated);
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }

    // Invalidate Redis strictly AFTER commit and releasing the DB connection
    const cacheInvalidated = await invalidateItemCache(req.user.tenantId, itemId);
    res.json({ item: updatedItem, cacheInvalidated });
  }
);

// DELETE /items/:id — admin-only, cascades stock_logs via FK + invalidates cache
itemRouter.delete(
  "/:id",
  requireRole("admin"),
  async (req: Request, res: Response) => {
    if (!req.user) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const itemId = parsePositiveId(req.params.id);
    if (!itemId) {
      res.status(400).json({ error: "Invalid item id" });
      return;
    }

    const [result] = await pool.execute<ResultSetHeader>(
      `DELETE FROM inventory_items
       WHERE id = ? AND tenant_id = ?`,
      [itemId, req.user.tenantId]
    );

    if (result.affectedRows === 0) {
      res.status(404).json({ error: "Item not found" });
      return;
    }

    await invalidateItemCache(req.user.tenantId, itemId);
    res.status(204).send();
  }
);


const reserveSchema = z.object({
  qty: z.number().int().positive().max(1000).default(1),
  // "naive" is intentionally buggy for today's lab — never expose it in production
  mode: z.enum(["naive", "lock", "atomic"]).default("atomic"),
});

interface QtyRow extends RowDataPacket {
  id: number;
  qty: number;
}

// POST /items/:id/reserve — compares naive vs. SELECT ... FOR UPDATE vs. atomic UPDATE
itemRouter.post(
  "/:id/reserve",
  validateBody(reserveSchema),
  async (req: Request, res: Response) => {
    if (!req.user) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const itemId = parsePositiveId(req.params.id);
    if (!itemId) {
      res.status(400).json({ error: "Invalid item id" });
      return;
    }

    const { qty, mode } = req.body as z.infer<typeof reserveSchema>;
    const { tenantId, userId } = req.user;

    // ---------------------------------------------------------
    // MODE 1: NAIVE (Intentionally broken read-modify-write)
    // ---------------------------------------------------------
    if (mode === "naive") {
      const [rows] = await pool.execute<QtyRow[]>(
        `SELECT id, qty
         FROM inventory_items
         WHERE id = ? AND tenant_id = ?
         LIMIT 1`,
        [itemId, tenantId]
      );

      const row = rows[0];
      if (!row) {
        res.status(404).json({ error: "Item not found" });
        return;
      }

      if (row.qty < qty) {
        res.status(409).json({
          error: "Insufficient stock",
          availableQty: row.qty,
        });
        return;
      }

      // Simulates brief network/business-logic latency between SELECT and UPDATE
      await new Promise((resolve) => setTimeout(resolve, 50));

      const newQty = row.qty - qty;
      await pool.execute(
        `UPDATE inventory_items
         SET qty = ?
         WHERE id = ? AND tenant_id = ?`,
        [newQty, itemId, tenantId]
      );

      await pool.execute(
        `INSERT INTO stock_logs (tenant_id, item_id, delta, reason, created_by)
         VALUES (?, ?, ?, ?, ?)`,
        [tenantId, itemId, -qty, "order_reserve_naive", userId]
      );

      await invalidateItemCache(tenantId, itemId);
      res.json({ mode, itemId, reservedQty: qty, remainingQty: newQty });
      return;
    }

    // ---------------------------------------------------------
    // MODE 2: LOCK (Pessimistic locking: SELECT ... FOR UPDATE)
    // ---------------------------------------------------------
    if (mode === "lock") {
      const conn = await pool.getConnection();
      let remainingQty: number;

      try {
        await conn.beginTransaction();

        const [rows] = await conn.execute<QtyRow[]>(
          `SELECT id, qty
           FROM inventory_items
           WHERE id = ? AND tenant_id = ?
           FOR UPDATE`,
          [itemId, tenantId]
        );

        const row = rows[0];
        if (!row) {
          await conn.rollback();
          res.status(404).json({ error: "Item not found" });
          return;
        }

        if (row.qty < qty) {
          await conn.rollback();
          res.status(409).json({
            error: "Insufficient stock",
            availableQty: row.qty,
          });
          return;
        }

        remainingQty = row.qty - qty;

        await conn.execute(
          `UPDATE inventory_items
           SET qty = qty - ?
           WHERE id = ? AND tenant_id = ?`,
          [qty, itemId, tenantId]
        );

        await conn.execute(
          `INSERT INTO stock_logs (tenant_id, item_id, delta, reason, created_by)
           VALUES (?, ?, ?, ?, ?)`,
          [tenantId, itemId, -qty, "order_reserve_lock", userId]
        );

        await conn.commit();
      } catch (err) {
        await conn.rollback().catch(() => {});
        throw err;
      } finally {
        conn.release();
      }

      await invalidateItemCache(tenantId, itemId);
      res.json({ mode, itemId, reservedQty: qty, remainingQty });
      return;
    }

    // ---------------------------------------------------------
    // MODE 3: ATOMIC (Single conditional UPDATE inside a transaction)
    // ---------------------------------------------------------
    const conn = await pool.getConnection();
    let remainingQty: number;

    try {
      await conn.beginTransaction();

      const [updateResult] = await conn.execute<ResultSetHeader>(
        `UPDATE inventory_items
         SET qty = qty - ?
         WHERE id = ? AND tenant_id = ? AND qty >= ?`,
        [qty, itemId, tenantId, qty]
      );

      if (updateResult.affectedRows === 0) {
        const [rows] = await conn.execute<QtyRow[]>(
          `SELECT id, qty
           FROM inventory_items
           WHERE id = ? AND tenant_id = ?
           LIMIT 1`,
          [itemId, tenantId]
        );

        const row = rows[0];
        await conn.rollback();

        if (!row) {
          res.status(404).json({ error: "Item not found" });
          return;
        }

        res.status(409).json({
          error: "Insufficient stock",
          availableQty: row.qty,
        });
        return;
      }

      await conn.execute(
        `INSERT INTO stock_logs (tenant_id, item_id, delta, reason, created_by)
         VALUES (?, ?, ?, ?, ?)`,
        [tenantId, itemId, -qty, "order_reserve_atomic", userId]
      );

      const [updatedRows] = await conn.execute<QtyRow[]>(
        `SELECT id, qty
         FROM inventory_items
         WHERE id = ? AND tenant_id = ?
         LIMIT 1`,
        [itemId, tenantId]
      );

      const updated = updatedRows[0];
      if (!updated) {
        throw new Error("Updated item could not be reloaded");
      }

      remainingQty = updated.qty;
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }

    await invalidateItemCache(tenantId, itemId);
    res.json({ mode, itemId, reservedQty: qty, remainingQty });
  }
);