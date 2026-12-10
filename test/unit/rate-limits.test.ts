import { describe, expect, it } from "vitest";
import { aiRateLimitRules, highRiskActionRateLimitRules } from "../../src/http/rate-limit.js";

describe("rate limit rule builders", () => {
  it("builds AI chat rules", () => {
    const rules = aiRateLimitRules({ userPerMinute: 20, userPerDay: 500, orgPerMinute: 120 });
    expect(rules).toHaveLength(3);
    expect(rules.map((r) => r.name)).toEqual(["ai_user_min", "ai_user_day", "ai_org_min"]);
  });

  it("builds high-risk Soft AI action rules", () => {
    const rules = highRiskActionRateLimitRules({ userPerHour: 30, orgPerHour: 100, startPerMinute: 40 });
    expect(rules).toHaveLength(3);
    expect(rules.find((r) => r.name === "act_high_user_hour")).toMatchObject({
      scope: "user",
      windowSeconds: 3600,
      max: 30,
    });
    expect(rules.find((r) => r.name === "act_high_org_hour")?.max).toBe(100);
    expect(rules.find((r) => r.name === "act_start_user_min")?.windowSeconds).toBe(60);
  });
});
