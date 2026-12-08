import type pg from "pg";
import { once, safeName } from "./db";
import { logger } from "./logger";

/**
 * How many LLM spans may be exported each UTC month. Datadog bills by span,
 * so the cap is a cost limit, and it is never exceeded: a brief reserves the
 * most spans it can produce before it starts, and is traced whole or not at all.
 *
 * Instances take spans from a shared count in blocks, with one conditional
 * statement, so together they cannot pass the cap. Each serves reservations
 * from its own block. Spans a brief reserved but did not use go back to that
 * block, not to the shared count: they are spent from the cap's point of view,
 * which can only make the budget stricter, never looser. A block left when an
 * instance stops is lost the same way.
 */
export interface BlockSource {
  /** Grants up to `want` spans for `month`, never taking the total past `cap`. Returns how many were granted. */
  take(month: string, want: number, cap: number): Promise<number>;
}

export const BLOCK_SIZE = 50;

/** The UTC month a timestamp falls in, as `YYYY-MM`. */
export const monthOf = (ms: number) => new Date(ms).toISOString().slice(0, 7);

export class SpanBudget {
  private month = "";
  private available = 0;
  /** Refills run one at a time, so two briefs arriving together take one block, not two. */
  private refilling: Promise<void> = Promise.resolve();

  constructor(
    private readonly source: BlockSource,
    private readonly cap: number,
    private readonly now: () => number = Date.now,
    private readonly blockSize = BLOCK_SIZE,
  ) {}

  /**
   * Takes `n` spans, or none. Returns the month they were charged to, for
   * `release`, or null. Never throws: a source that fails grants nothing, so
   * nothing is exported.
   */
  async reserve(n: number): Promise<string | null> {
    const run = this.refilling.then(() => this.take(n));
    this.refilling = run.then(() => undefined);
    return run;
  }

  /** Gives back spans a reservation did not use, within the month they were taken. */
  release(n: number, month: string): void {
    if (n > 0 && month === this.month) this.available += n;
  }

  private async take(n: number): Promise<string | null> {
    const month = monthOf(this.now());
    if (month !== this.month) {
      // A new month starts from an empty block; last month's leftover does not carry over.
      this.month = month;
      this.available = 0;
    }
    if (this.available < n) {
      try {
        this.available += await this.source.take(month, Math.max(this.blockSize, n - this.available), this.cap);
      } catch (err) {
        logger.warn({ errorClass: err instanceof Error ? err.name : typeof err }, "span budget: could not take a block; this brief is not traced");
        return null;
      }
    }
    if (this.available < n) return null;
    this.available -= n;
    return month;
  }
}

/** One process's count, for tests and for a server without a database. */
export class MemoryBlockSource implements BlockSource {
  readonly used = new Map<string, number>();
  async take(month: string, want: number, cap: number): Promise<number> {
    const used = this.used.get(month) ?? 0;
    const granted = Math.max(0, Math.min(want, cap - used));
    this.used.set(month, used + granted);
    return granted;
  }
}

/** The shared count, one row per UTC month. Rows are kept: a month's total is the record of what was spent. */
export class PostgresBlockSource implements BlockSource {
  private readonly table: string;
  private readonly ensure: () => Promise<void>;

  constructor(private readonly pool: pg.Pool, table = "span_budget") {
    this.table = safeName(table);
    this.ensure = once(() =>
      pool.query(`CREATE TABLE IF NOT EXISTS ${this.table} (month text PRIMARY KEY, used integer NOT NULL)`).catch((err: { code?: string }) => {
        // Two instances starting together: IF NOT EXISTS can still collide in the catalog. The table is there either way.
        if (err.code !== "23505" && err.code !== "42P07") throw err;
      }),
    );
  }

  async take(month: string, want: number, cap: number): Promise<number> {
    await this.ensure();
    await this.pool.query(`INSERT INTO ${this.table} (month, used) VALUES ($1, 0) ON CONFLICT (month) DO NOTHING`, [month]);
    // One statement. FOR UPDATE makes a second instance wait and then read the row as the first left it,
    // so their grants add up, and the WHERE keeps the total within the cap.
    const { rows } = await this.pool.query<{ granted: number }>(
      `WITH g AS (
         SELECT LEAST($2::integer, $3::integer - used) AS n FROM ${this.table} WHERE month = $1 AND used < $3 FOR UPDATE
       )
       UPDATE ${this.table} SET used = used + g.n FROM g WHERE month = $1
       RETURNING g.n AS granted`,
      [month, want, cap],
    );
    return rows[0]?.granted ?? 0;
  }
}
