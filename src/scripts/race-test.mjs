const BASE_URL = process.env.BASE_URL ?? "http://localhost:4000";
const MODE = process.argv[2] ?? "atomic";
const CONCURRENCY = Number(process.argv[3] ?? 10);
const ITEM_ID = Number(process.argv[4] ?? 2);

async function run() {
  // 1. Login as Acme staff (tenant 1)
  const loginRes = await fetch(`${BASE_URL}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      tenantId: 1,
      email: "staff@test.com",
      password: "Password123!",
    }),
  });

  if (!loginRes.ok) {
    throw new Error(`Login failed (${loginRes.status}): ${await loginRes.text()}`);
  }

  const { accessToken } = await loginRes.json();

  // 2. Fire N concurrent POST /items/:id/reserve requests (qty: 1 each)
  const startedAt = performance.now();

  const requests = Array.from({ length: CONCURRENCY }, (_, i) =>
    fetch(`${BASE_URL}/items/${ITEM_ID}/reserve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ qty: 1, mode: MODE }),
    })
      .then(async (res) => ({
        req: i + 1,
        status: res.status,
        body: await res.json(),
      }))
      .catch((err) => ({
        req: i + 1,
        status: "ERR",
        body: { error: err.message },
      }))
  );

  const results = await Promise.all(requests);
  const elapsedMs = (performance.now() - startedAt).toFixed(1);

  const ok = results.filter((r) => r.status === 200).length;
  const conflict = results.filter((r) => r.status === 409).length;
  const other = results.length - ok - conflict;

  // 3. Read final stock directly from the API
  const itemRes = await fetch(`${BASE_URL}/items/${ITEM_ID}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const itemData = await itemRes.json();

  console.log(`\n=== Mode: ${MODE} | Concurrent requests: ${CONCURRENCY} | Time: ${elapsedMs} ms ===`);
  console.log(`200 OK (reserved): ${ok} | 409 Conflict (blocked): ${conflict} | Other: ${other}`);
  console.log(`Final qty in API: ${itemData.item?.qty} (source: ${itemData.source})`);
  console.log(
    "Per-request remainingQty / error:",
    results.map((r) => (r.status === 200 ? `200(rem=${r.body.remainingQty})` : `${r.status}(${r.body.error})`))
  );
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});