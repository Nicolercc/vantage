import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createPool } from "./db";
import { logger } from "./logger";
import { MemoryBlockSource, PostgresBlockSource, SpanBudget, type BlockSource } from "./span-budget";

const NOV = Date.UTC(2026, 10, 30, 23, 59);
const DEC = Date.UTC(2026, 11, 1, 0, 1);

describe("the span budget", () => {
  it("admits briefs up to exactly the cap, and not one more", async () => {
    const budget = new SpanBudget(new MemoryBlockSource(), 14, () => NOV);
    expect(await budget.reserve(7)).toBe("2026-11");
    expect(await budget.reserve(7)).toBe("2026-11");
    expect(await budget.reserve(7)).toBe(null);
    expect(await budget.reserve(1)).toBe(null);
  });

  it("refuses a brief that would go one over", async () => {
    const budget = new SpanBudget(new MemoryBlockSource(), 13, () => NOV);
    expect(await budget.reserve(7)).toBe("2026-11");
    expect(await budget.reserve(7)).toBe(null);
    // What is left is still there for something smaller.
    expect(await budget.reserve(6)).toBe("2026-11");
  });

  it("admits one of two briefs reserving in the same tick when only one fits", async () => {
    const source = new MemoryBlockSource();
    const take = vi.spyOn(source, "take");
    const budget = new SpanBudget(source, 7, () => NOV);
    expect((await Promise.all([budget.reserve(7), budget.reserve(7)])).map(Boolean).sort()).toEqual([false, true]);
    expect(source.used.get("2026-11")).toBe(7);
    // The first refill took everything; the second asked once more and was given nothing.
    expect(take).toHaveBeenCalledTimes(2);
  });

  it("serves many briefs from one block", async () => {
    const source = new MemoryBlockSource();
    const take = vi.spyOn(source, "take");
    const budget = new SpanBudget(source, 1_000, () => NOV);
    for (let i = 0; i < 7; i++) expect(await budget.reserve(7)).toBe("2026-11");
    expect(take).toHaveBeenCalledTimes(1);
    expect(source.used.get("2026-11")).toBe(50);
  });

  it("takes spans a brief did not use back into its block", async () => {
    const budget = new SpanBudget(new MemoryBlockSource(), 7, () => NOV);
    expect(await budget.reserve(7)).toBe("2026-11");
    budget.release(3, "2026-11");
    expect(await budget.reserve(3)).toBe("2026-11");
    expect(await budget.reserve(1)).toBe(null);
  });

  it("charges a reservation queued across midnight to the month it was granted in", async () => {
    let now = NOV;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const source = new MemoryBlockSource();
    const slow: BlockSource = { take: async (m, w, c) => (await gate, source.take(m, w, c)) };
    const budget = new SpanBudget(slow, 100, () => now);
    const first = budget.reserve(7);
    now = DEC;
    release();
    expect(await first).toBe("2026-12");
  });

  it("starts each UTC month afresh, and drops a release from the month before", async () => {
    let now = NOV;
    const source = new MemoryBlockSource();
    const budget = new SpanBudget(source, 7, () => now);
    expect(await budget.reserve(7)).toBe("2026-11");
    expect(await budget.reserve(7)).toBe(null);
    now = DEC;
    expect(await budget.reserve(7)).toBe("2026-12");
    // November's brief ends now; its unused spans do not become December's.
    budget.release(5, "2026-11");
    expect(await budget.reserve(1)).toBe(null);
    expect(source.used.get("2026-11")).toBe(7);
    expect(source.used.get("2026-12")).toBe(7);
  });

  it("keeps two instances sharing one count within the cap together", async () => {
    const source = new MemoryBlockSource();
    const a = new SpanBudget(source, 60, () => NOV);
    const b = new SpanBudget(source, 60, () => NOV);
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).reserve(7)));
    const admitted = results.filter((m) => m !== null).length;
    expect(admitted * 7).toBeLessThanOrEqual(60);
    expect(source.used.get("2026-11")).toBeLessThanOrEqual(60);
    expect(admitted).toBeGreaterThan(0);
  });

  it("admits nothing, and never throws, when the count cannot be reached", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const down: BlockSource = { take: async () => Promise.reject(new Error("connection refused")) };
    const budget = new SpanBudget(down, 1_000, () => NOV);
    await expect(budget.reserve(7)).resolves.toBeNull();
    // A failure does not block the queue for the next brief.
    await expect(budget.reserve(7)).resolves.toBeNull();
  });
});

const url = process.env["TEST_DATABASE_URL"];
describe.skipIf(!url)("the shared span count in postgres", () => {
  const table = `span_budget_${Date.now()}`;
  let pool: pg.Pool;
  beforeAll(() => {
    pool = createPool(url!);
  });
  afterAll(async () => {
    await pool.query(`DROP TABLE IF EXISTS ${table}`);
    await pool.end();
  });

  it("never grants past the cap, however many instances take at once", async () => {
    const sources = Array.from({ length: 4 }, () => new PostgresBlockSource(pool, table));
    const grants = await Promise.all(Array.from({ length: 24 }, (_, i) => sources[i % 4]!.take("2026-11", 50, 1_000)));
    expect(grants.reduce((a, b) => a + b, 0)).toBe(1_000);
    expect(Math.min(...grants)).toBeGreaterThanOrEqual(0);
    const { rows } = await pool.query<{ used: number }>(`SELECT used FROM ${table} WHERE month = '2026-11'`);
    expect(rows[0]!.used).toBe(1_000);
  });

  it("two budgets started from the same balance cannot together exceed it", async () => {
    const a = new SpanBudget(new PostgresBlockSource(pool, table), 70, () => Date.UTC(2027, 0, 5));
    const b = new SpanBudget(new PostgresBlockSource(pool, table), 70, () => Date.UTC(2027, 0, 5));
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).reserve(7)));
    expect(results.filter((m) => m !== null).length * 7).toBeLessThanOrEqual(70);
    const { rows } = await pool.query<{ used: number }>(`SELECT used FROM ${table} WHERE month = '2027-01'`);
    expect(rows[0]!.used).toBeLessThanOrEqual(70);
  });
});
