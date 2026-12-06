import { Decimal } from "decimal.js";
import { describe, expect, it } from "vitest";

import {
  parseTransactionInput,
  TransactionInputBaseSchema,
} from "./transaction.schema.js";

describe("transaction.schema", () => {
  it("parses numeric and string amounts into finite Decimal instances", () => {
    const result = parseTransactionInput({
      amount: "123.45",
      category: "Food",
      paymentMode: "UPI",
      type: "expense",
    });
    expect(result.errors).toBeNull();
    expect(result.data?.amount).toBeInstanceOf(Decimal);
    expect(result.data?.amount.toString()).toBe("123.45");
  });

  it("rejects Infinity, NaN, and non-positive amounts", () => {
    const base = {
      category: "Food",
      paymentMode: "Cash",
      type: "expense",
    };

    expect(
      parseTransactionInput({ ...base, amount: Infinity }).data,
    ).toBeNull();
    expect(parseTransactionInput({ ...base, amount: NaN }).data).toBeNull();
    expect(parseTransactionInput({ ...base, amount: 0 }).data).toBeNull();
    expect(parseTransactionInput({ ...base, amount: -5 }).data).toBeNull();

    expect(
      TransactionInputBaseSchema.safeParse({ ...base, amount: "10" }).success,
    ).toBe(true);
  });
});
