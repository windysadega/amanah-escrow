import { serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  decodeEscrowDatum,
  escrowDatumData,
  escrowPhase,
  findValidator,
  type EscrowDatum,
} from "./contract.js";

const datum: EscrowDatum = {
  buyer: "aa".repeat(28),
  seller: "bb".repeat(28),
  milestoneId: "6d696c6573746f6e652d31", // "milestone-1"
  amount: 5_000_000n,
  approvalDeadline: 1_800_000_000_000,
  claimGraceEnd: 1_800_604_800_000,
};

describe("escrow datum", () => {
  it("round-trips through Plutus data encoding", () => {
    const cbor = serializeData(escrowDatumData(datum));
    expect(decodeEscrowDatum(cbor)).toEqual(datum);
  });

  it("rejects a datum of the wrong shape", () => {
    const cbor = serializeData({ alternative: 0, fields: [] } as never);
    expect(() => decodeEscrowDatum(cbor)).toThrow(/not an EscrowDatum/);
  });
});

describe("escrowPhase", () => {
  it("walks approval -> grace -> refundable", () => {
    expect(escrowPhase(datum, datum.approvalDeadline - 1)).toBe("approval");
    expect(escrowPhase(datum, datum.approvalDeadline)).toBe("grace");
    expect(escrowPhase(datum, datum.claimGraceEnd - 1)).toBe("grace");
    expect(escrowPhase(datum, datum.claimGraceEnd)).toBe("refundable");
  });
});

describe("findValidator", () => {
  it("matches on the validator.purpose suffix", () => {
    const blueprint = {
      validators: [{ title: "escrow.escrow.spend", compiledCode: "abcd" }],
    };
    expect(findValidator(blueprint, "escrow.spend")).toBe("abcd");
  });

  it("throws listing what exists", () => {
    expect(() => findValidator({ validators: [] }, "escrow.spend")).toThrow(
      /not found in blueprint/,
    );
  });
});
