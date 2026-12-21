import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { CalcomClient } from "../src/core/calcom.js";
import { MercuryClient } from "../src/core/mercury.js";
import {
  buildSessionInvoiceNumber,
  cancelTrackedSession,
  computeSessionDueDate,
  loadSessionLedger,
  syncPaidSessions,
} from "../src/core/sessions.js";
import type { SessionInvoicingConfig } from "../src/types/index.js";

const BASE_SESSION_CONFIG: SessionInvoicingConfig = {
  eventTypeSlug: "60min",
  durationMinutes: 60,
  priceUsd: 250,
  currencyCode: "USD",
  dueDaysBeforeSession: 1,
  defaultDueDaysFromNow: 7,
  invoicePrefix: "DAAS-SESS",
  sendEmailOption: "DontSend",
  autoConfirmOnPaid: true,
  lineItemPrefix: "60-Minute Strategy Session",
};

describe("core/sessions helpers", () => {
  it("builds deterministic invoice numbers", () => {
    assert.equal(
      buildSessionInvoiceNumber("DAAS-SESS", "abc12345-xyz", "2027-01-15T10:00:00Z"),
      "DAAS-SESS-20270115-ABC12345",
    );
  });

  it("clamps due dates so they are never in the past", () => {
    const now = new Date("2027-01-10T12:00:00Z");
    assert.equal(
      computeSessionDueDate("2027-01-15T18:00:00Z", {
        dueDaysBeforeSession: 1,
        defaultDueDaysFromNow: 7,
        now,
      }),
      "2027-01-14",
    );
    assert.equal(
      computeSessionDueDate("2027-01-10T15:00:00Z", {
        dueDaysBeforeSession: 1,
        defaultDueDaysFromNow: 7,
        now,
      }),
      "2027-01-10",
    );
  });
});

describe("core/sessions end-to-end workflow (mocked CLIs)", () => {
  it("invoices new 60m bookings idempotently, confirms when paid, and writes 0600 ledger", async () => {
    const dir = mkdtempSync(join(tmpdir(), "daas-sess-"));
    const statePath = join(dir, "sessions-ledger.json");
    const calls: string[] = [];
    let paidAmount = 0;

    const calcom = new CalcomClient({
      binary: "calcom",
      runner: async (_bin, args) => {
        calls.push(`calcom ${args.join(" ")}`);
        if (args[0] === "bookings" && args[1] === "list") {
          return {
            status: 0,
            stderr: "",
            stdout: JSON.stringify([
              {
                uid: "bk-60min-1",
                title: "Paid 60-Min Session",
                status: "PENDING",
                start: "2027-02-10T16:00:00Z",
                end: "2027-02-10T17:00:00Z",
                eventType: { id: 101, slug: "60min", lengthInMinutes: 60 },
                attendees: [{ name: "Alice Client", email: "alice@acme.test" }],
              },
              {
                uid: "bk-15min-skip",
                title: "Free Intro",
                status: "PENDING",
                start: "2027-02-10T18:00:00Z",
                end: "2027-02-10T18:15:00Z",
                eventType: { id: 102, slug: "intro", lengthInMinutes: 15 },
                attendees: [{ name: "Bob Intro", email: "bob@acme.test" }],
              },
            ]),
          };
        }
        if (args[0] === "bookings" && args[1] === "confirm") {
          return {
            status: 0,
            stderr: "",
            stdout: JSON.stringify({ uid: args[2], status: "ACCEPTED" }),
          };
        }
        if (args[0] === "bookings" && args[1] === "decline") {
          return {
            status: 0,
            stderr: "",
            stdout: JSON.stringify({ uid: args[2], status: "REJECTED" }),
          };
        }
        return { status: 1, stderr: "unexpected calcom call", stdout: "" };
      },
    });

    const mercury = new MercuryClient({
      binary: "mercury",
      runner: async (_bin, args) => {
        calls.push(`mercury ${args.join(" ")}`);
        const clean = args[0] === "--format" ? args.slice(2) : args;
        if (clean[0] === "customers" && clean[1] === "list") {
          return { status: 0, stderr: "", stdout: "No results." };
        }
        if (clean[0] === "customers" && clean[1] === "create") {
          return {
            status: 0,
            stderr: "",
            stdout: JSON.stringify({
              id: "cust-alice",
              name: "Alice Client",
              email: "alice@acme.test",
            }),
          };
        }
        if (clean[0] === "invoices" && clean[1] === "create") {
          assert.ok(clean.includes("DontSend"));
          assert.ok(!clean.includes("--ach-debit-enabled"));
          assert.ok(!clean.includes("--credit-card-enabled"));
          return {
            status: 0,
            stderr: "",
            stdout: JSON.stringify({
              id: "inv-001",
              invoiceNumber: "DAAS-SESS-20270201-BK60MIN1",
              status: "Unpaid",
            }),
          };
        }
        if (clean[0] === "invoices" && clean[1] === "get") {
          return {
            status: 0,
            stderr: "",
            stdout: JSON.stringify({
              id: "inv-001",
              status: paidAmount >= 250 ? "Paid" : "Unpaid",
            }),
          };
        }
        if (clean[0] === "invoices" && clean[1] === "retrieve-payments") {
          return {
            status: 0,
            stderr: "",
            stdout: paidAmount > 0 ? JSON.stringify([{ amount: paidAmount }]) : "No results.",
          };
        }
        if (clean[0] === "invoices" && clean[1] === "cancel") {
          return {
            status: 0,
            stderr: "",
            stdout: JSON.stringify({ id: "inv-001", status: "Cancelled" }),
          };
        }
        return { status: 1, stderr: `unexpected mercury call: ${clean.join(" ")}`, stdout: "" };
      },
    });

    try {
      const now = new Date("2027-02-01T12:00:00Z");

      // Run 1: Dry-run should make zero mutations and create no ledger file
      const drySummary = await syncPaidSessions({
        calcom,
        mercury,
        sessionConfig: BASE_SESSION_CONFIG,
        destinationAccountId: "acct-main",
        statePath,
        dryRun: true,
        now,
      });
      assert.equal(drySummary.invoiced.length, 1);
      assert.equal(drySummary.scannedBookings, 1);
      assert.equal(Object.keys(loadSessionLedger(statePath).entries).length, 0);

      // Run 2: Live sync creates customer + invoice (unpaid -> still pending)
      const firstRun = await syncPaidSessions({
        calcom,
        mercury,
        sessionConfig: BASE_SESSION_CONFIG,
        destinationAccountId: "acct-main",
        statePath,
        now,
      });
      assert.equal(firstRun.invoiced.length, 1);
      assert.equal(firstRun.invoiced[0]?.customerCreated, true);
      assert.equal(firstRun.confirmed.length, 0);
      assert.equal(firstRun.stillPending.length, 1);
      assert.equal(statSync(statePath).mode & 0o777, 0o600);

      // Run 3: Payment arrives -> idempotent (no duplicate invoice) + auto-confirmed!
      paidAmount = 250;
      const secondRun = await syncPaidSessions({
        calcom,
        mercury,
        sessionConfig: BASE_SESSION_CONFIG,
        destinationAccountId: "acct-main",
        statePath,
        now,
      });
      assert.equal(secondRun.invoiced.length, 0);
      assert.deepEqual(secondRun.skippedAlreadyTracked, ["bk-60min-1"]);
      assert.equal(secondRun.confirmed.length, 1);
      assert.equal(loadSessionLedger(statePath).entries["bk-60min-1"]?.status, "confirmed");

      // Cancel flow cancels both Mercury invoice and Cal.com booking
      const cancelled = await cancelTrackedSession("bk-60min-1", {
        calcom,
        mercury,
        statePath,
        reason: "Client rescheduled",
        now,
      });
      assert.equal(cancelled.status, "cancelled");
      assert.equal(loadSessionLedger(statePath).entries["bk-60min-1"]?.status, "cancelled");
      assert.ok(calls.some((c) => c.includes("invoices cancel")));
      assert.ok(calls.some((c) => c.includes("bookings decline bk-60min-1")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
