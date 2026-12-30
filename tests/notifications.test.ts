import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, it } from "vitest";
import {
  createDefaultMercuryRegistry,
  createEmptyNotificationState,
  createMercuryWebhookHandler,
  detectInvoiceEvents,
  resolveMercuryWebhookEventType,
  verifyMercuryWebhookSignature,
} from "../src/core/notifications.js";

const SAMPLE_DISCORD_URL =
  "https://discord.com/api/webhooks/123456789012345678/abcDEF_123-xyzTokenSecret";
const SAMPLE_USER_ID = "987654321098765432";

function signBody(body: string, secret: string, timestamp: number): string {
  const sig = createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("hex");
  return `t=${timestamp},v1=${sig}`;
}

describe("core/notifications extensible registry", () => {
  it("registers default invoice events and allows adding custom ones easily", () => {
    const registry = createDefaultMercuryRegistry();
    assert.ok(registry.has("invoice.sent"));
    assert.ok(registry.has("invoice.paid"));
    assert.ok(registry.has("transaction.created"));

    registry.register({
      eventType: "invoice.refunded",
      description: "Custom refunded invoice event",
      toDiscordEmbed: (event) => ({
        title: `Refunded: ${String(event.data.invoiceNumber)}`,
        color: 0x991b1b,
      }),
    });

    const payload = registry.formatForDiscord(
      {
        type: "invoice.refunded",
        idempotencyKey: "invoice.refunded:inv-1",
        occurredAt: "2027-01-15T12:00:00Z",
        source: "test",
        data: { invoiceNumber: "DAAS-101" },
      },
      { mentionUserId: SAMPLE_USER_ID },
    );
    assert.equal(payload.content, `<@${SAMPLE_USER_ID}>`);
    assert.equal(payload.embeds?.[0]?.title, "Refunded: DAAS-101");
  });
});

describe("core/notifications invoice transition detection", () => {
  const now = new Date("2027-01-20T12:00:00Z");

  it("emits invoice.sent once and invoice.paid once across polls", () => {
    const initial = createEmptyNotificationState();

    const first = detectInvoiceEvents(
      [
        {
          id: "inv-1",
          invoiceNumber: "INV-001",
          status: "open",
          totalAmount: 250,
          dueDate: "2027-01-25",
        },
      ],
      initial,
      { enabledEvents: ["invoice.sent", "invoice.paid"], now },
    );
    assert.deepEqual(
      first.events.map((e) => e.type),
      ["invoice.sent"],
    );

    const repeat = detectInvoiceEvents(
      [
        {
          id: "inv-1",
          invoiceNumber: "INV-001",
          status: "open",
          totalAmount: 250,
          dueDate: "2027-01-25",
        },
      ],
      first.nextState,
      { enabledEvents: ["invoice.sent", "invoice.paid"], now },
    );
    assert.equal(repeat.events.length, 0);

    const paid = detectInvoiceEvents(
      [
        {
          id: "inv-1",
          invoiceNumber: "INV-001",
          status: "paid",
          totalAmount: 250,
          dueDate: "2027-01-25",
        },
      ],
      repeat.nextState,
      { enabledEvents: ["invoice.sent", "invoice.paid"], now },
    );
    assert.deepEqual(
      paid.events.map((e) => e.type),
      ["invoice.paid"],
    );
  });

  it("supports seedOnly mode and opt-in overdue/cancelled events", () => {
    const seeded = detectInvoiceEvents(
      [
        {
          id: "inv-old",
          invoiceNumber: "INV-000",
          status: "open",
          totalAmount: 100,
          dueDate: "2027-01-01",
        },
      ],
      createEmptyNotificationState(),
      { enabledEvents: ["invoice.sent", "invoice.paid", "invoice.overdue"], seedOnly: true, now },
    );
    assert.equal(seeded.events.length, 0);

    const cancelled = detectInvoiceEvents(
      [
        {
          id: "inv-old",
          invoiceNumber: "INV-000",
          status: "cancelled",
          totalAmount: 100,
          dueDate: "2027-01-01",
        },
      ],
      seeded.nextState,
      { enabledEvents: ["invoice.cancelled"], now },
    );
    assert.deepEqual(
      cancelled.events.map((e) => e.type),
      ["invoice.cancelled"],
    );
  });
});

describe("core/notifications Mercury signature verification & bridge server", () => {
  const secret = "whsec_test_mercury_secret_123";

  it("verifies valid HMAC-SHA256 signatures and rejects invalid/stale ones", () => {
    const body = JSON.stringify({
      id: "ev-1",
      resourceType: "transaction",
      operationType: "create",
    });
    const nowSec = 1_700_000_000;
    const validHeader = signBody(body, secret, nowSec);

    assert.equal(
      verifyMercuryWebhookSignature(body, validHeader, secret, { nowSeconds: nowSec }).valid,
      true,
    );
    assert.equal(
      verifyMercuryWebhookSignature(`${body} `, validHeader, secret, { nowSeconds: nowSec }).valid,
      false,
    );
    assert.equal(
      verifyMercuryWebhookSignature(body, validHeader, secret, { nowSeconds: nowSec + 600 }).valid,
      false,
    );
    assert.equal(
      verifyMercuryWebhookSignature(body, undefined, secret, { nowSeconds: nowSec }).valid,
      false,
    );
    assert.equal(resolveMercuryWebhookEventType(JSON.parse(body)), "transaction.created");
  });

  it("forwards signed webhooks to Discord and invokes transaction callback", async () => {
    const forwarded: Array<Record<string, unknown>> = [];
    let callbackCount = 0;

    const handler = createMercuryWebhookHandler({
      discordWebhookUrl: SAMPLE_DISCORD_URL,
      mentionUserId: SAMPLE_USER_ID,
      webhookSecret: secret,
      enabledEvents: ["transaction.created"],
      fetchImpl: (_url, init) => {
        forwarded.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Promise.resolve(new Response(null, { status: 204 }));
      },
      onTransactionEvent: () => {
        callbackCount += 1;
        return Promise.resolve();
      },
    });

    async function invoke(reqInit: {
      method: string;
      url: string;
      headers: Record<string, string>;
      body: string;
    }): Promise<{ statusCode: number; body: string }> {
      const req = Readable.from([Buffer.from(reqInit.body, "utf8")]) as IncomingMessage;
      req.method = reqInit.method;
      req.url = reqInit.url;
      req.headers = reqInit.headers;

      let statusCode = 200;
      let responseBody = "";
      const res = {
        writeHead(code: number) {
          statusCode = code;
          return res;
        },
        end(chunk?: string | Buffer) {
          if (chunk) responseBody += chunk.toString();
          return res;
        },
      } as unknown as ServerResponse;

      await handler(req, res);
      return { statusCode, body: responseBody };
    }

    const body = JSON.stringify({
      id: "ev-42",
      resourceType: "transaction",
      operationType: "create",
      resourceId: "tx-99",
      mergePatch: { amount: 250, counterpartyName: "Acme LLC", status: "pending" },
    });
    const ts = Math.floor(Date.now() / 1000);

    // Unsigned request must be rejected
    const badRes = await invoke({
      method: "POST",
      url: "/webhooks/mercury",
      headers: { "content-type": "application/json" },
      body,
    });
    assert.equal(badRes.statusCode, 401);

    // Valid signed request succeeds and forwards to Discord
    const okRes = await invoke({
      method: "POST",
      url: "/webhooks/mercury",
      headers: {
        "content-type": "application/json",
        "mercury-signature": signBody(body, secret, ts),
      },
      body,
    });
    assert.equal(okRes.statusCode, 200);
    assert.equal(forwarded.length, 1);
    assert.equal(callbackCount, 1);
    assert.equal(forwarded[0]?.content, `<@${SAMPLE_USER_ID}>`);
  });
});
