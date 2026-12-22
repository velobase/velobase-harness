import assert from "node:assert/strict";
import { it } from "node:test";
import { Pool } from "pg";
import { applyPostgresMigrations } from "./postgres-storage";

it(
  "retries schema initialization after the pool fails to supply a connection",
  {
    skip: !process.env.DATABASE_URL,
  },
  async (t) => {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    t.after(() => pool.end());
    const connect = t.mock.method(pool, "connect");
    const outage = new Error("connection timeout");
    connect.mock.mockImplementationOnce(async () => {
      throw outage;
    });

    const attempts = await Promise.allSettled([
      applyPostgresMigrations(pool),
      applyPostgresMigrations(pool),
    ]);
    for (const attempt of attempts) {
      assert.ok(attempt.status === "rejected");
      assert.equal(attempt.reason, outage);
    }
    assert.equal(connect.mock.callCount(), 1);

    await Promise.all([
      applyPostgresMigrations(pool),
      applyPostgresMigrations(pool),
    ]);
    assert.equal(connect.mock.callCount(), 2);
    await applyPostgresMigrations(pool);
    assert.equal(connect.mock.callCount(), 2);
  },
);
