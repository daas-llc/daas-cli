import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, it } from "vitest";
import {
  createCalcomWebhookHandler,
  formatCalcomWebhookForDiscord,
  formatDateTimeForTimezone,
  formatDurationHuman,
  resolveEventLabel,
  verifyCalcomWebhookSignature,
} from "../src/core/calcomWebhook.js";

const SAMPLE_WEBHOOK_URL =
  "https://discord.com/api/webhooks/123456789012345678/abcDEF_123-xyzTokenSecret";
const SAMPLE_USER_ID = "987654321098765432";

function invokeHandler(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  opts: { method: string; url: string; headers?: Record<string, string>; body?: string },
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = Readable.from(opts.body ? [Buffer.from(opts.body)] : []) as IncomingMessage;
    req.method = opts.method;
    req.url = opts.url;
    req.headers = opts.headers ?? {};

    let statusCode = 200;
    const chunks: Buffer[] = [];
    const res = {
      writeHead(code: number) {
        statusCode = code;
        return res;
      },
      end(chunk?: string | Buffer) {
        if (chunk) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        resolvePromise({ statusCode, body: Buffer.concat(chunks).toString("utf8") });
      },
    } as unknown as ServerResponse;

    handler(req, res).catch(rejectPromise);
  });
}

describe("core/calcomWebhook formatting and event label mapping", () => {
  it("maps Cal.com slugs, durations, and custom overrides to readable labels", () => {
    assert.equal(resolveEventLabel({ type: "15min" }), "15-Min Intro Call");
    assert.equal(resolveEventLabel({ type: "60min" }), "Paid Working Session");
    assert.equal(
      resolveEventLabel({ length: 90, title: "Strategy Call" }),
      "Deep-Dive Working Session",
    );
    assert.equal(resolveEventLabel({ length: 180, title: "Vendor Sync" }), "Half-Day Workshop");
    assert.equal(
      resolveEventLabel(
        { eventTypeSlug: "custom-audit" },
        { "custom-audit": "Custom Security Audit" },
      ),
      "Custom Security Audit",
    );
    assert.equal(
      resolveEventLabel({ eventTypeSlug: "secret", title: "Secret meeting", length: 15 }),
      "Secret meeting",
    );
    assert.equal(resolveEventLabel({ title: "Architecture Review" }), "Architecture Review");
  });

  it("formats durations and CST/CDT dates cleanly", () => {
    assert.equal(formatDurationHuman(15), "15 minutes");
    assert.equal(formatDurationHuman(60), "1 hour");
    assert.equal(formatDurationHuman(180), "3 hours");
    assert.equal(formatDurationHuman(90), "90 minutes");

    const cst = formatDateTimeForTimezone("2026-12-28T20:30:00.000Z", "America/Chicago");
    assert.deepEqual(cst, { date: "12/28/2026", time: "2:30 PM CST" });

    const cdt = formatDateTimeForTimezone("2026-07-15T19:00:00.000Z", "America/Chicago");
    assert.deepEqual(cdt, { date: "07/15/2026", time: "2:00 PM CDT" });
  });

  it("formats BOOKING_CREATED in plain English with CST time and daas-cli footer", () => {
    const discord = formatCalcomWebhookForDiscord(
      {
        triggerEvent: "BOOKING_CREATED",
        createdAt: "2026-12-26T18:00:00.000Z",
        payload: {
          uid: "bk-123",
          type: "60min",
          title: "60 Min Meeting",
          startTime: "2026-12-28T20:30:00.000Z",
          endTime: "2026-12-28T21:30:00.000Z",
          length: 60,
          attendees: [{ name: "Jane Doe", email: "jane@example.com" }],
        },
      },
      { mentionUserId: SAMPLE_USER_ID, timeZone: "America/Chicago" },
    );

    assert.equal(
      discord.content,
      `<@${SAMPLE_USER_ID}> Jane Doe has booked Paid Working Session for 1 hour on 12/28/2026 at 2:30 PM CST.`,
    );
    assert.deepEqual(discord.allowed_mentions, { parse: [], users: [SAMPLE_USER_ID] });
    assert.equal(discord.embeds?.[0]?.footer?.text, "daas-cli · Cal.com Webhook");
    assert.equal(discord.embeds?.[0]?.description, undefined);
  });

  it("includes cancellationReason and cancelledByEmail on BOOKING_CANCELLED when present", () => {
    const withReason = formatCalcomWebhookForDiscord({
      triggerEvent: "BOOKING_CANCELLED",
      payload: {
        uid: "bk-cancel-1",
        type: "15min",
        startTime: "2026-12-29T15:00:00.000Z",
        endTime: "2026-12-29T15:15:00.000Z",
        cancellationReason: "Schedule conflict with board meeting",
        cancelledByEmail: "alex@example.com",
        attendees: [{ name: "Alex Smith", email: "alex@example.com" }],
      },
    });
    assert.ok(
      withReason.content?.includes(
        "Alex Smith has cancelled 15-Min Intro Call for 15 minutes on 12/29/2026 at 9:00 AM CST.",
      ),
    );
    assert.ok(withReason.content?.includes("**Reason:** Schedule conflict with board meeting"));
    assert.ok(withReason.content?.includes("**Cancelled by:** alex@example.com"));

    const withoutReason = formatCalcomWebhookForDiscord({
      triggerEvent: "BOOKING_CANCELLED",
      payload: {
        uid: "bk-cancel-2",
        type: "15min",
        startTime: "2026-12-29T15:00:00.000Z",
        endTime: "2026-12-29T15:15:00.000Z",
        cancellationReason: null,
        attendees: [{ name: "Alex Smith", email: "alex@example.com" }],
      },
    });
    assert.ok(!withoutReason.content?.includes("Reason:"));
  });

  it("supports flattened webhook payloads and rescheduleReason in responses", () => {
    const discord = formatCalcomWebhookForDiscord(
      {
        triggerEvent: "BOOKING_RESCHEDULED",
        type: "architecture-review",
        startTime: "2026-12-30T16:00:00.000Z",
        endTime: "2026-12-30T17:00:00.000Z",
        attendees: [{ name: "Sam Lee", email: "sam@example.com" }],
        responses: {
          rescheduleReason: { label: "reason_for_reschedule", value: "Flight delayed" },
        },
      },
      { productMap: { "architecture-review": "Architecture Review" } },
    );
    assert.ok(
      discord.content?.includes(
        "Sam Lee has rescheduled Architecture Review for 1 hour to 12/30/2026 at 10:00 AM CST.",
      ),
    );
    assert.ok(discord.content?.includes("**Reason:** Flight delayed"));
  });

  it("verifies X-Cal-Signature-256 HMAC signatures", () => {
    const secret = "cal-webhook-secret";
    const body = Buffer.from(JSON.stringify({ triggerEvent: "BOOKING_CREATED" }));
    const sig = createHmac("sha256", secret).update(body).digest("hex");

    assert.equal(verifyCalcomWebhookSignature(body, sig, secret).valid, true);
    assert.equal(verifyCalcomWebhookSignature(body, `sha256=${sig}`, secret).valid, true);
    assert.equal(verifyCalcomWebhookSignature(body, "deadbeef", secret).valid, false);
    assert.equal(verifyCalcomWebhookSignature(body, "0".repeat(64), secret).valid, false);
  });

  it("handles health check, signature verification, and Discord forwarding in HTTP handler", async () => {
    const secret = "top-secret";
    let forwardedContent = "";

    const handler = createCalcomWebhookHandler({
      discordWebhookUrl: SAMPLE_WEBHOOK_URL,
      mentionUserId: SAMPLE_USER_ID,
      webhookSecret: secret,
      timeZone: "America/Chicago",
      fetchImpl: (_url, init) => {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as { content?: string };
        forwardedContent = parsed.content ?? "";
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    });

    const health = await invokeHandler(handler, { method: "GET", url: "/health" });
    assert.equal(health.statusCode, 200);
    assert.ok(health.body.includes("daas-calcom-webhook-bridge"));

    const rawBody = JSON.stringify({
      triggerEvent: "BOOKING_CANCELLED",
      payload: {
        uid: "bk-http-1",
        type: "60min",
        startTime: "2026-12-28T20:30:00.000Z",
        endTime: "2026-12-28T21:30:00.000Z",
        cancellationReason: "Need to push to next week",
        attendees: [{ name: "Jordan Taylor", email: "jordan@example.com" }],
      },
    });

    const badSig = await invokeHandler(handler, {
      method: "POST",
      url: "/webhooks/calcom",
      headers: { "x-cal-signature-256": "0".repeat(64) },
      body: rawBody,
    });
    assert.equal(badSig.statusCode, 401);

    const sig = createHmac("sha256", secret).update(rawBody).digest("hex");
    const ok = await invokeHandler(handler, {
      method: "POST",
      url: "/webhooks/calcom",
      headers: { "x-cal-signature-256": sig },
      body: rawBody,
    });
    assert.equal(ok.statusCode, 200);
    assert.ok(
      forwardedContent.includes(
        "Jordan Taylor has cancelled Paid Working Session for 1 hour on 12/28/2026 at 2:30 PM CST.",
      ),
    );
    assert.ok(forwardedContent.includes("**Reason:** Need to push to next week"));
  });

  it("triggers onPaidSessionBooking for BOOKING_REQUESTED and includes draft invoice in Discord embed", async () => {
    let sentPayload: { embeds?: Array<{ fields?: Array<{ name: string; value: string }> }> } = {};
    const mockFetch = ((_url: string | URL | Request, init?: RequestInit) => {
      sentPayload = JSON.parse(String(init?.body ?? "{}"));
      return Promise.resolve(new Response(null, { status: 204 }));
    }) as typeof fetch;

    const handler = createCalcomWebhookHandler({
      discordWebhookUrl: SAMPLE_WEBHOOK_URL,
      fetchImpl: mockFetch,
      onPaidSessionBooking: (data) =>
        Promise.resolve({
          status: "invoiced",
          invoiceNumber: `DAAS-SESS-20261228-${(data.uid ?? "").toUpperCase()}`,
          amountUsd: 250,
          dueDate: "2026-12-30",
          sendMode: "draft",
        }),
    });

    const rawBody = JSON.stringify({
      triggerEvent: "BOOKING_REQUESTED",
      payload: {
        uid: "bkpaid1",
        type: "60min",
        startTime: "2026-12-31T20:00:00.000Z",
        endTime: "2026-12-31T21:00:00.000Z",
        attendees: [{ name: "Alex Rivera", email: "alex@example.com" }],
      },
    });

    const res = await invokeHandler(handler, {
      method: "POST",
      url: "/webhooks/calcom",
      body: rawBody,
    });
    assert.equal(res.statusCode, 200);
    const parsedRes = JSON.parse(res.body) as {
      autoInvoice?: { status: string; sendMode: string };
    };
    assert.equal(parsedRes.autoInvoice?.status, "invoiced");
    assert.equal(parsedRes.autoInvoice?.sendMode, "draft");

    const fields = sentPayload.embeds?.[0]?.fields ?? [];
    const invoiceField = fields.find((f) => f.name === "Mercury Invoice");
    assert.ok(invoiceField);
    assert.ok(invoiceField.value.includes("DAAS-SESS-20261228-BKPAID1"));
    assert.ok(invoiceField.value.includes("$250.00"));
    assert.ok(invoiceField.value.includes("draft (DontSend)"));
  });

  it("still delivers Discord notification with fallback hint when auto-invoice throws", async () => {
    let sentPayload: { embeds?: Array<{ fields?: Array<{ name: string; value: string }> }> } = {};
    const mockFetch = ((_url: string | URL | Request, init?: RequestInit) => {
      sentPayload = JSON.parse(String(init?.body ?? "{}"));
      return Promise.resolve(new Response(null, { status: 204 }));
    }) as typeof fetch;

    const handler = createCalcomWebhookHandler({
      discordWebhookUrl: SAMPLE_WEBHOOK_URL,
      fetchImpl: mockFetch,
      onPaidSessionBooking: () => Promise.reject(new Error("Mercury CLI not authenticated")),
    });

    const res = await invokeHandler(handler, {
      method: "POST",
      url: "/webhooks/calcom",
      body: JSON.stringify({
        triggerEvent: "BOOKING_REQUESTED",
        payload: {
          uid: "bkfail1",
          type: "60min",
          attendees: [{ name: "Sam Lee", email: "sam@example.com" }],
        },
      }),
    });
    assert.equal(res.statusCode, 200);
    const fields = sentPayload.embeds?.[0]?.fields ?? [];
    const invoiceField = fields.find((f) => f.name === "Mercury Invoice");
    assert.ok(invoiceField);
    assert.ok(invoiceField.value.includes("Auto-invoice failed; check server logs."));
    assert.ok(!invoiceField.value.includes("Mercury CLI not authenticated"));
    assert.ok(invoiceField.value.includes("daas sessions invoice bkfail1"));
  });
});
