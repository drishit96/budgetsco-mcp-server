import { Decimal } from "decimal.js";
import { describe, expect, it } from "vitest";

import { BudgetInputBaseSchema, parseBudgetInput } from "./target.schema.js";

describe("target.schema", () => {
  it("accepts valid breakdown and computes Decimal total", () => {
    const result = parseBudgetInput({
      breakdown: { Food: "500.50", Rent: 1500 },
    });
    expect(result.errors).toBeNull();
    expect(result.data?.total).toBeInstanceOf(Decimal);
    expect(result.data?.total.toString()).toBe("2000.5");
  });

  it("rejects empty breakdown without throwing", () => {
    const result = parseBudgetInput({ breakdown: {} });
    expect(result.data).toBeNull();
    expect(result.errors).toEqual({
      breakdown: "At least one category budget is required",
    });
  });

  it("rejects non-finite and negative breakdown amounts", () => {
    expect(parseBudgetInput({ breakdown: { Food: Infinity } }).data).toBeNull();
    expect(parseBudgetInput({ breakdown: { Food: -10 } }).data).toBeNull();
    expect(
      BudgetInputBaseSchema.safeParse({ breakdown: { Food: "500" } }).success,
    ).toBe(true);
  });
});
