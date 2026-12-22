import { describe, expect, it } from "vitest";
import { outlook, parsePlans, planKey, planLine, remember, type QuotaPlan } from "./quota";

const now = Date.parse("2026-12-22T16:00:00Z"), hour = 3_600_000;
const plan = (left: number, resetHours: number, five?: [number, number]): QuotaPlan => ({
  id: "openai", name: "OpenAI", at: now, models: [],
  windows: [{ id: "7d", left, resetAt: now + resetHours * hour }, ...(five ? [{ id: "5h" as const, left: five[0], resetAt: now + five[1] * hour }] : [])],
});
const view = (it: QuotaPlan, samples = remember(null, [it], now).samples) => outlook(it, it.windows[0], samples, now);

describe("quota outlook", () => {
  it("reads the plans it knows and leaves out broken, closed and unknown windows", () => {
    const plans = parsePlans({ plans: [
      { id: "claude", name: "Claude", at: new Date(now).toISOString(), windows: [
        { id: "7d", leftPercent: 90, resetAt: now + hour }, { id: "5h", leftPercent: 64, resetAt: now - 1 }, { id: "7d:Opus", model: "Opus", leftPercent: 20, resetAt: now + hour }, { id: "7d", leftPercent: 900, resetAt: now + hour },
      ] },
      { id: "openai", name: "OpenAI", windows: [] }, { name: "no id" }, 4,
    ] }, now);
    expect(plans).toHaveLength(1);
    expect(plans[0].windows).toEqual([{ id: "7d", left: 90, resetAt: now + hour }]);
    expect(planLine(plans[0], [], now)).toContain("Opus has its own week with 20% left");
    for (const broken of [null, "x", {}, { plans: 3 }]) expect(parsePlans(broken, now)).toEqual([]);
  });

  it("uses the pace since the reset when it has not watched for an hour", () => {
    // 36% used in 66 hours: about 56% more in the 102 hours that are left.
    const result = view(plan(64, 102));
    expect(result.emptyInHours).toBeNull();
    expect(Math.round(result.leftAtReset)).toBe(8);
  });

  it("does not predict a whole week from its first hours", () => {
    // Seen live: 1% used one hour after a reset was read as running out before the next one.
    const early = view(plan(99, 167));
    expect(early.emptyInHours).toBeNull();
    expect(Math.round(early.leftAtReset)).toBe(92);
    // Heavy use in the first hours still counts.
    expect(view(plan(70, 160)).emptyInHours).toBeGreaterThan(40);
  });

  it("sees a fast drain, and expects it to fade instead of lasting for days", () => {
    const at = plan(30, 60), samples = [{ at: now - hour, plan: "openai", window: "7d" as const, left: 40, resetAt: now + 60 * hour }];
    const result = view(at, samples);
    expect(result.emptyInHours).toBeGreaterThan(3);
    expect(result.emptyInHours).toBeLessThan(12);
    expect(planLine(at, samples, now)).toMatch(/used 10% in the last hour; at this pace it runs out in .* and stays locked/);
  });

  it("does not mix the pace of two different weeks", () => {
    const samples = [{ at: now - hour, plan: "openai", window: "7d" as const, left: 100, resetAt: now - hour / 2 }];
    expect(view(plan(98, 167), samples).emptyInHours).toBe(view(plan(98, 167)).emptyInHours);
  });

  it("calls a plan with nothing left empty", () => {
    expect(view(plan(0, 10)).emptyInHours).toBe(0);
    expect(planLine(plan(0, 10), [], now)).toContain("EMPTY until then");
  });

  it("keeps a short memory without filling it", () => {
    let reading = remember(null, [plan(50, 60)], now);
    for (let minute = 1; minute <= 600; minute++) reading = remember(reading, [plan(50, 60)], now + minute * 60_000);
    expect(reading.samples.length).toBeLessThanOrEqual(73);
  });

  it("changes its key only for news", () => {
    expect(planKey(plan(64, 102), [], now)).toBe(planKey(plan(63, 101), [], now));
    expect(planKey(plan(64, 102), [], now)).not.toBe(planKey(plan(58, 102), [], now));
  });
});
