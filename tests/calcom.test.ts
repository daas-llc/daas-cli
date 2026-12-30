import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  buildBookingsListArgs,
  buildCreateWebhookArgs,
  buildUpdateWebhookArgs,
  buildWebhooksListArgs,
  CalcomClient,
  getBookingDurationMinutes,
  getPrimaryAttendee,
} from "../src/core/calcom.js";
import { AuthOrPlanError, CliError, ValidationError } from "../src/utils/errors.js";

describe("core/calcom helpers", () => {
  it("builds explicit booking list arguments", () => {
    const args = buildBookingsListArgs({
      status: "unconfirmed",
      eventTypeId: 42,
      attendeeEmail: "client@example.com",
      take: 50,
    });
    assert.deepEqual(args, [
      "bookings",
      "list",
      "--status",
      "unconfirmed",
      "--event-type-id",
      "42",
      "--attendee-email",
      "client@example.com",
      "--take",
      "50",
      "--json",
    ]);
  });

  it("rejects invalid eventTypeId", () => {
    assert.throws(() => buildBookingsListArgs({ eventTypeId: -1 }), ValidationError);
  });

  it("derives duration and primary attendee cleanly", () => {
    const booking = {
      uid: "bk-1",
      start: "2027-02-01T15:00:00Z",
      end: "2027-02-01T16:00:00Z",
      attendees: [{ name: "Jane Doe", email: "jane@example.com" }],
    };
    assert.equal(getBookingDurationMinutes(booking), 60);
    assert.deepEqual(getPrimaryAttendee(booking), {
      name: "Jane Doe",
      email: "jane@example.com",
    });
  });

  it("maps missing credentials error to AuthOrPlanError", async () => {
    const client = new CalcomClient({
      binary: "calcom",
      runner: async () => ({
        status: 1,
        stdout: "",
        stderr: 'No credentials found. Run "calcom login".',
      }),
    });
    await assert.rejects(() => client.listBookings(), AuthOrPlanError);
  });

  it("builds explicit webhook create/update arguments", () => {
    const createArgs = buildCreateWebhookArgs({
      subscriberUrl: "https://discord.com/api/webhooks/1/tok",
      triggers: ["BOOKING_CREATED", "BOOKING_PAID"],
      active: true,
      payloadTemplate: '{"content":"hi"}',
    });
    assert.deepEqual(createArgs, [
      "webhooks",
      "create",
      "--subscriber-url",
      "https://discord.com/api/webhooks/1/tok",
      "--triggers",
      "BOOKING_CREATED,BOOKING_PAID",
      "--active",
      "true",
      "--payload-template",
      '{"content":"hi"}',
      "--json",
    ]);

    const updateArgs = buildUpdateWebhookArgs("wh-9", { active: false });
    assert.deepEqual(updateArgs, ["webhooks", "update", "wh-9", "--active", "false", "--json"]);
  });

  it("creates Cal.com webhooks via runner", async () => {
    const client = new CalcomClient({
      binary: "calcom",
      runner: async () => ({
        status: 0,
        stdout: JSON.stringify({ data: { id: "wh-2", triggers: ["BOOKING_PAID"], active: true } }),
        stderr: "",
      }),
    });
    const created = await client.createWebhook({
      subscriberUrl: "https://example.com/hook",
      triggers: ["BOOKING_PAID"],
    });
    assert.equal(created.id, "wh-2");
  });

  it("builds webhook list args and unwraps webhook lists", async () => {
    assert.deepEqual(buildWebhooksListArgs({ take: 100, skip: 0 }), [
      "webhooks",
      "list",
      "--take",
      "100",
      "--skip",
      "0",
      "--json",
    ]);
    assert.throws(() => buildWebhooksListArgs({ take: 0 }), ValidationError);

    const client = new CalcomClient({
      binary: "calcom",
      runner: async () => ({
        status: 0,
        stdout: JSON.stringify({
          webhooks: [{ id: "wh-1", subscriberUrl: "https://discord.com/api/webhooks/1/tok" }],
        }),
        stderr: "",
      }),
    });
    const hooks = await client.listWebhooks({ take: 100 });
    assert.equal(hooks.length, 1);
    assert.equal(hooks[0]?.id, "wh-1");
  });

  it("updates an existing webhook when upsertWebhook finds a matching subscriber URL", async () => {
    const calls: string[][] = [];
    const client = new CalcomClient({
      binary: "calcom",
      runner: (_bin, args) => {
        calls.push([...args]);
        if (args[1] === "list") {
          return Promise.resolve({
            status: 0,
            stdout: JSON.stringify({
              data: [
                { id: "wh-existing", subscriberUrl: "https://discord.com/api/webhooks/1/tok" },
              ],
            }),
            stderr: "",
          });
        }
        return Promise.resolve({
          status: 0,
          stdout: JSON.stringify({ data: { id: "wh-existing", active: true } }),
          stderr: "",
        });
      },
    });
    const res = await client.upsertWebhook({
      subscriberUrl: "https://discord.com/api/webhooks/1/tok",
      triggers: ["BOOKING_CREATED"],
      active: true,
    });
    assert.equal(res.updated, true);
    assert.equal(res.webhook.id, "wh-existing");
    assert.equal(calls[0]?.[1], "list");
    assert.equal(calls[1]?.[1], "update");
    assert.equal(calls[1]?.[2], "wh-existing");
  });

  it("creates a webhook when upsertWebhook finds no matching subscriber URL", async () => {
    const calls: string[][] = [];
    const client = new CalcomClient({
      binary: "calcom",
      runner: (_bin, args) => {
        calls.push([...args]);
        if (args[1] === "list") {
          return Promise.resolve({ status: 0, stdout: JSON.stringify({ data: [] }), stderr: "" });
        }
        return Promise.resolve({
          status: 0,
          stdout: JSON.stringify({ data: { id: "wh-new", active: true } }),
          stderr: "",
        });
      },
    });
    const res = await client.upsertWebhook({
      subscriberUrl: "https://discord.com/api/webhooks/1/tok",
      triggers: ["BOOKING_CREATED"],
      active: true,
    });
    assert.equal(res.updated, false);
    assert.equal(res.webhook.id, "wh-new");
    assert.equal(calls[0]?.[1], "list");
    assert.equal(calls[1]?.[1], "create");
  });

  it("adds an actionable hint when createWebhook fails on duplicate subscriber URL", async () => {
    const client = new CalcomClient({
      binary: "calcom",
      runner: async () => ({
        status: 1,
        stdout: "",
        stderr: "Error: Webhook with this subscriber url already exists for this user",
      }),
    });
    await assert.rejects(
      () =>
        client.createWebhook({
          subscriberUrl: "https://discord.com/api/webhooks/1/tok",
          triggers: ["BOOKING_CREATED"],
        }),
      (err: unknown) => err instanceof CliError && Boolean(err.hint?.includes("--update-id")),
    );
  });
});
