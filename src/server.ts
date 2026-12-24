import "dotenv/config";
import express, { type Request, type Response, type NextFunction } from "express";
import { pool, checkMysql } from "./config/db.js";
import { redis, checkRedis } from "./config/redis.js";
import { authRouter } from "./routes/auth.routes.js";
import { itemRouter } from "./routes/item.routes..js";

const app = express();
app.use(express.json());
app.use("/auth", authRouter);
app.use("/items", itemRouter);

app.get("/health", async (_req: Request, res: Response) => {
  const [mysqlOk, redisOk] = await Promise.all([checkMysql(), checkRedis()]);
  const allHealthy = mysqlOk && redisOk;

  res.status(allHealthy ? 200 : 503).json({
    status: allHealthy ? "ok" : "degraded",
    services: {
      mysql: mysqlOk ? "up" : "down",
      redis: redisOk ? "up" : "down",
    },
  });
});

app.use((err: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof SyntaxError && err.status === 400) {
    res.status(400).json({ error: "Invalid JSON body" });
    return;
  }
  console.error("[server] unhandled error:", err);
  res.status(500).json({ error: "Internal server error" });
});

const port = Number(process.env.PORT ?? 4000);
const server = app.listen(port, () => {
  console.log(`mini-wms API listening on http://localhost:${port}`);
});

async function shutdown(signal: string): Promise<void> {
  console.log(`\n${signal} received, shutting down gracefully...`);
  server.close(async () => {
    await Promise.allSettled([pool.end(), redis.quit()]);
    process.exit(0);
  });
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));