import mysql from "mysql2/promise";

export const pool = mysql.createPool({
  host: process.env.DB_HOST ?? "127.0.0.1",
  port: Number(process.env.DB_PORT ?? 3306),
  user: process.env.DB_USER ?? "root",
  password: process.env.DB_PASSWORD ?? "localdevpassword",
  allowPublicKeyRetrieval: process.env.NODE_ENV !== "production",
  database: process.env.DB_NAME ?? "wms_db",
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
});
export async function checkMysql(): Promise<boolean> {
  try {
    await pool.query("SELECT 1");
    return true;
  } catch (err) {
    const e = err as { code?: string; message?: string };
    console.error(
      `[mysql] check failed (${process.env.DB_HOST ?? "127.0.0.1"}:${process.env.DB_PORT ?? 3306}):`,
      e.code,
      e.message
    );
    return false;
  }
}