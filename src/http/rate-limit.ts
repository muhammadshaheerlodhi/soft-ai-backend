import type { MiddlewareHandler } from "hono";
import type { Sql } from "../db/client.js";
import type { MemberContext } from "../auth/member-context.js";
import { errorResponse } from "./errors.js";
import type { AppEnv } from "./types.js";

/**
 * Request limits, counted in the database so every copy of the backend shares
 * the same counts. Used on routes that call the AI (from step 4).
 *
 * Limits protect two things: the system (one user or a loop can't flood it)
 * and the AI bill (separate from credits, which protect the customer's wallet).
 * Fixed windows: a user could burst up to 2x at a window edge; acceptable for
 * this purpose and much simpler than exact sliding windows.
 */
export interface RateLimitRule {
  /** Short stable name, part of the counter key. */
  name: string;
  scope: "user" | "organization";
  windowSeconds: number;
  max: number;
}

export interface RateLimitHit {
  allowed: boolean;
  limitedBucket: string | null;
  retryAfterSeconds: number;
}

/** Call from route handlers (e.g. high-risk action start) when middleware is not enough. */
export async function hitRateLimits(sql: Sql, member: MemberContext, rules: RateLimitRule[]): Promise<RateLimitHit> {
  if (rules.length === 0) return { allowed: true, limitedBucket: null, retryAfterSeconds: 0 };
  const windows = rules.map((r) => r.windowSeconds);
  const maxes = rules.map((r) => r.max);
  const buckets = rules.map((r) =>
    r.scope === "user" ? `${r.name}:u:${member.organizationId}:${member.userId}` : `${r.name}:o:${member.organizationId}`,
  );
  const [row] = await sql<{ allowed: boolean; limited_bucket: string | null; retry_after_seconds: number }[]>`
    select allowed, limited_bucket, retry_after_seconds
      from soft_ai.hit_rate_limits(${buckets}::text[], ${windows}::int[], ${maxes}::int[])`;
  return {
    allowed: Boolean(row?.allowed),
    limitedBucket: row?.limited_bucket ?? null,
    retryAfterSeconds: row?.retry_after_seconds ?? 60,
  };
}

export function rateLimit(sql: Sql, rules: RateLimitRule[]): MiddlewareHandler<AppEnv> {
  if (rules.length === 0) throw new Error("rateLimit needs at least one rule");

  return async (c, next) => {
    const m = c.get("member");
    const hit = await hitRateLimits(sql, m, rules);
    if (!hit.allowed) {
      c.get("log").info({ bucket: hit.limitedBucket?.split(":")[0] }, "rate limited");
      const res = errorResponse(c, 429, "rate_limited", "Too many requests. Please wait a moment and try again.");
      res.headers.set("Retry-After", String(hit.retryAfterSeconds));
      return res;
    }
    await next();
  };
}

/** The standard limits for AI routes, from settings. */
export function aiRateLimitRules(limits: { userPerMinute: number; userPerDay: number; orgPerMinute: number }): RateLimitRule[] {
  return [
    { name: "ai_user_min", scope: "user", windowSeconds: 60, max: limits.userPerMinute },
    { name: "ai_user_day", scope: "user", windowSeconds: 86_400, max: limits.userPerDay },
    { name: "ai_org_min", scope: "organization", windowSeconds: 60, max: limits.orgPerMinute },
  ];
}

/** Limits for Confirm / Allow always on high-risk Soft AI actions. */
export function highRiskActionRateLimitRules(limits: {
  userPerHour: number;
  orgPerHour: number;
  startPerMinute: number;
}): RateLimitRule[] {
  return [
    { name: "act_start_user_min", scope: "user", windowSeconds: 60, max: limits.startPerMinute },
    { name: "act_high_user_hour", scope: "user", windowSeconds: 3_600, max: limits.userPerHour },
    { name: "act_high_org_hour", scope: "organization", windowSeconds: 3_600, max: limits.orgPerHour },
  ];
}
