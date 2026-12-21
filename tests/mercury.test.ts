import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  buildCreateInvoiceArgs,
  buildLedgerCsvs,
  MercuryClient,
  sumPaymentAmounts,
} from "../src/core/mercury.js";
import type { InvoicePayload } from "../src/types/index.js";
import { AuthOrPlanError, ValidationError } from "../src/utils/errors.js";

describe("core/mercury invoice arg builder", () => {
  const validPayload: InvoicePayload = {
    invoice_number: "INV-2027-001",
    invoice_date: "2027-01-10",
    due_date: "2027-01-17",
    currency_code: "USD",
    payer_memo: "60-minute session",
    line_items: [{ name: "60-Min Strategy Session", unitPrice: "250.00", quantity: 1 }],
  };

  it("builds Free-tier-safe args with DontSend default and no paid-tier flags", () => {
    const args = buildCreateInvoiceArgs(validPayload, {
      customerId: "cust-123",
      destinationAccountId: "acct-456",
    });
    assert.ok(args.includes("--send-email-option"));
    assert.ok(args.includes("DontSend"));
    assert.ok(!args.includes("--ach-debit-enabled"));
    assert.ok(!args.includes("--credit-card-enabled"));
    assert.ok(!args.includes("--use-real-account-number"));
  });

  it("switches to SendNow when explicitly requested", () => {
    const args = buildCreateInvoiceArgs(validPayload, {
      customerId: "cust-123",
      destinationAccountId: "acct-456",
      sendNow: true,
    });
    const idx = args.indexOf("--send-email-option");
    assert.equal(args[idx + 1], "SendNow");
  });

  it("rejects malformed dates and missing account IDs", () => {
    assert.throws(
      () =>
        buildCreateInvoiceArgs(
          { ...validPayload, due_date: "01/17/2027" },
          { customerId: "c1", destinationAccountId: "a1" },
        ),
      ValidationError,
    );
    assert.throws(
      () => buildCreateInvoiceArgs(validPayload, { customerId: "c1" }),
      ValidationError,
    );
  });
});

describe("core/mercury ledger & payments", () => {
  it("calculates inflows, outflows, and 30% tax reserve", () => {
    const summary = buildLedgerCsvs(
      [
        {
          id: "tx1",
          amount: 3000,
          createdAt: "2027-01-10T10:00:00Z",
          counterpartyName: "Client A",
          status: "sent",
        },
        {
          id: "tx2",
          amount: -500,
          createdAt: "2027-01-11T10:00:00Z",
          counterpartyName: "AWS",
          status: "sent",
          mercuryCategory: "Software",
        },
      ],
      0.3,
    );
    assert.equal(summary.grossInflows, 3000);
    assert.equal(summary.totalOutflows, 500);
    assert.equal(summary.netCashFlow, 2500);
    assert.equal(summary.recommendedTaxReserve, 750);
    assert.ok(summary.revenueCsv.includes("Client A"));
    assert.ok(summary.expenseCsv.includes("AWS"));
  });

  it("sums partial and string payment amounts accurately", () => {
    assert.equal(sumPaymentAmounts([{ amount: "125.50" }, { amount: 124.5 }]), 250);
  });

  it("maps 401/plan errors to AuthOrPlanError", async () => {
    const client = new MercuryClient({
      binary: "mercury",
      runner: async () => ({
        status: 1,
        stdout: "",
        stderr: "401 Unauthorized: not logged in",
      }),
    });
    await assert.rejects(() => client.listInvoices(), AuthOrPlanError);
  });
});
