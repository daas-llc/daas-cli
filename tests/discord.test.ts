import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  buildCalcomDiscordPayloadTemplate,
  buildDiscordChannelUrl,
  buildDiscordPayload,
  sendDiscordWebhook,
  validateDiscordUserId,
  validateDiscordWebhookUrl,
} from "../src/core/discord.js";
import { CliError, ValidationError } from "../src/utils/errors.js";
import { redactString, redactValue } from "../src/utils/logger.js";

const SAMPLE_WEBHOOK_URL =
  "https://discord.com/api/webhooks/123456789012345678/abcDEF_123-xyzTokenSecret";
const SAMPLE_USER_ID = "987654321098765432";

describe("core/discord validation and payload builders", () => {
  it("builds Discord channel URLs from guild and channel snowflakes", () => {
    assert.equal(
      buildDiscordChannelUrl("111111111111111111", "222222222222222222"),
      "https://discord.com/channels/111111111111111111/222222222222222222",
    );
    assert.equal(buildDiscordChannelUrl(), "your Discord channel");
  });

  it("accepts valid Discord webhook URLs and rejects channel page URLs", () => {
    assert.equal(validateDiscordWebhookUrl(SAMPLE_WEBHOOK_URL), SAMPLE_WEBHOOK_URL);
    assert.throws(
      () =>
        validateDiscordWebhookUrl(
          "https://discord.com/channels/111111111111111111/222222222222222222",
        ),
      (err: unknown) => {
        assert.ok(err instanceof ValidationError);
        assert.ok(err.message.includes("channel page URL"));
        return true;
      },
    );
    assert.throws(
      () => validateDiscordWebhookUrl("http://discord.com/api/webhooks/1/tok"),
      ValidationError,
    );
    assert.throws(
      () => validateDiscordWebhookUrl("https://evil.example/api/webhooks/1/tok"),
      ValidationError,
    );
  });

  it("validates Discord user snowflake IDs", () => {
    assert.equal(validateDiscordUserId(SAMPLE_USER_ID), SAMPLE_USER_ID);
    assert.throws(() => validateDiscordUserId("not-a-snowflake"), ValidationError);
  });

  it("builds safe mention payloads without wildcard parsing", () => {
    const payload = buildDiscordPayload({
      mentionUserId: SAMPLE_USER_ID,
      content: "New booking!",
      username: "Cal.com",
    });
    assert.equal(payload.content, `<@${SAMPLE_USER_ID}> New booking!`);
    assert.deepEqual(payload.allowed_mentions, { parse: [], users: [SAMPLE_USER_ID] });
  });

  it("builds valid JSON Handlebars payload template for Cal.com", () => {
    const raw = buildCalcomDiscordPayloadTemplate({ mentionUserId: SAMPLE_USER_ID });
    const parsed = JSON.parse(raw) as {
      content?: string;
      allowed_mentions?: { parse: string[]; users?: string[] };
      embeds?: Array<{ title?: string; fields?: Array<{ name: string; value: string }> }>;
    };
    assert.ok(parsed.content?.includes(`<@${SAMPLE_USER_ID}>`));
    assert.ok(parsed.content?.includes("{{triggerEvent}}"));
    assert.ok(parsed.content?.includes("{{attendees.0.name}}"));
    assert.deepEqual(parsed.allowed_mentions, { parse: [], users: [SAMPLE_USER_ID] });
    assert.equal(parsed.embeds?.[0]?.title, "{{title}}");
    assert.ok(parsed.embeds?.[0]?.fields?.some((f) => f.value === "{{attendees.0.email}}"));
    const withDesc = JSON.parse(raw) as {
      embeds?: Array<{ description?: string; footer?: { text?: string } }>;
    };
    assert.ok(withDesc.embeds?.[0]?.description?.includes("{{cancellationReason}}"));
    assert.equal(withDesc.embeds?.[0]?.footer?.text, "daas-cli · Cal.com Webhook");
  });

  it("redacts Discord webhook tokens in strings and objects", () => {
    const redacted = redactString(`POST ${SAMPLE_WEBHOOK_URL} failed`);
    assert.ok(!redacted.includes("abcDEF_123-xyzTokenSecret"));
    assert.ok(redacted.includes("[REDACTED]"));

    const safeObj = redactValue({
      calcomWebhookUrl: SAMPLE_WEBHOOK_URL,
      nested: { note: SAMPLE_WEBHOOK_URL },
    }) as { calcomWebhookUrl: string; nested: { note: string } };
    assert.equal(safeObj.calcomWebhookUrl, "[REDACTED]");
    assert.ok(!safeObj.nested.note.includes("abcDEF_123-xyzTokenSecret"));
  });

  it("sends webhook payload and redacts token on HTTP errors", async () => {
    let capturedBody = "";
    const okRes = await sendDiscordWebhook(
      SAMPLE_WEBHOOK_URL,
      buildDiscordPayload({ content: "hello" }),
      {
        fetchImpl: (_url, init) => {
          capturedBody = String(init?.body ?? "");
          return Promise.resolve(new Response(null, { status: 204 }));
        },
      },
    );
    assert.equal(okRes.status, 204);
    assert.ok(capturedBody.includes("hello"));

    await assert.rejects(
      () =>
        sendDiscordWebhook(SAMPLE_WEBHOOK_URL, buildDiscordPayload({ content: "fail" }), {
          fetchImpl: () =>
            Promise.resolve(new Response(`bad token ${SAMPLE_WEBHOOK_URL}`, { status: 400 })),
        }),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.ok(!err.message.includes("abcDEF_123-xyzTokenSecret"));
        return true;
      },
    );
  });
});
