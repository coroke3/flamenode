/**
 * Request-local D1 executed-read meter (#954 / #901 seam).
 *
 * Counts D1 read/exec calls actually executed during a single Hono request so
 * audit-budget planners (`planAtomicAuditMutationBudget`) can use the measured
 * pre-batch query count instead of a static worst-case constant.
 *
 * Fail-closed / SEC-0807-01 invariants:
 * - `d1QueryMeterMiddleware` never accesses `c.env.DB` eagerly.
 * - `wrapD1ForReadMeter` is a no-op when the meter is not active on `c` or
 *   when `db` is already wrapped, preventing double-counting.
 * - `batch()` unwraps Proxy statements back to their original native
 *   `D1PreparedStatement` instances so Workerd brand checks succeed.
 */
import type { Context, Next } from "hono";
import type { AppEnv } from "../env.ts";

type MeterContextLike = {
  get?: (key: "d1ExecutedReads") => unknown;
  set?: (key: "d1ExecutedReads", value: number) => void;
};

const WRAPPED_DBS = new WeakSet<object>();
const RAW_STATEMENTS = new WeakMap<object, object>();

export async function d1QueryMeterMiddleware(
  c: Context<AppEnv>,
  next: Next,
): Promise<void> {
  if (typeof c.get("d1ExecutedReads") !== "number") {
    c.set("d1ExecutedReads", 0);
  }
  await next();
}

export function getRequestExecutedD1Reads(
  c: Pick<MeterContextLike, "get">,
): number | undefined {
  if (typeof c?.get !== "function") return undefined;
  const count = c.get("d1ExecutedReads");
  return typeof count === "number" && Number.isInteger(count) && count >= 0
    ? count
    : undefined;
}

export function recordRequestD1Read(c: MeterContextLike): void {
  if (typeof c?.set !== "function") return;
  const current = getRequestExecutedD1Reads(c);
  if (current !== undefined) {
    c.set("d1ExecutedReads", current + 1);
  }
}

function wrapStatement<T extends object>(c: MeterContextLike, stmt: T): T {
  if (!stmt || typeof stmt !== "object") return stmt;
  if (RAW_STATEMENTS.has(stmt)) return stmt;
  const proxy = new Proxy(stmt, {
    get(target, prop, _receiver) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (prop === "bind") {
        return (...args: unknown[]) => {
          const bound = Reflect.apply(value, target, args);
          return bound && typeof bound === "object"
            ? wrapStatement(c, bound as object)
            : bound;
        };
      }
      if (prop === "first" || prop === "all" || prop === "raw" || prop === "run") {
        return (...args: unknown[]) => {
          recordRequestD1Read(c);
          return Reflect.apply(value, target, args);
        };
      }
      return value.bind(target);
    },
  });
  RAW_STATEMENTS.set(proxy, stmt);
  return proxy;
}

export function wrapD1ForReadMeter<T extends object>(
  c: MeterContextLike,
  db: T,
): T {
  if (!db || typeof db !== "object") return db;
  if (getRequestExecutedD1Reads(c) === undefined) return db;
  if (WRAPPED_DBS.has(db)) return db;
  const proxy = new Proxy(db, {
    get(target, prop, _receiver) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (prop === "prepare") {
        return (...args: unknown[]) => {
          const stmt = Reflect.apply(value, target, args);
          return stmt && typeof stmt === "object"
            ? wrapStatement(c, stmt as object)
            : stmt;
        };
      }
      if (prop === "batch") {
        return (statements: unknown, ...rest: unknown[]) => {
          const unwrapped = Array.isArray(statements)
            ? statements.map((item) =>
                item && typeof item === "object"
                  ? (RAW_STATEMENTS.get(item) ?? item)
                  : item,
              )
            : statements;
          return Reflect.apply(value, target, [unwrapped, ...rest]);
        };
      }
      if (prop === "exec") {
        return (...args: unknown[]) => {
          recordRequestD1Read(c);
          return Reflect.apply(value, target, args);
        };
      }
      return value.bind(target);
    },
  });
  WRAPPED_DBS.add(proxy);
  return proxy;
}
