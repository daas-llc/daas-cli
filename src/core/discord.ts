import {
  type DiscordEmbed,
  type DiscordEmbedField,
  DiscordSnowflakeSchema,
  type DiscordWebhookPayload,
  DiscordWebhookUrlSchema,
} from "../types/index.js";
import { CliError, ValidationError } from "../utils/errors.js";
import { redactString } from "../utils/logger.js";

export type { DiscordEmbed, DiscordEmbedField, DiscordWebhookPayload };

export function buildDiscordChannelUrl(guildId?: string, channelId?: string): string {
  if (guildId && channelId) {
    return `https://discord.com/channels/${guildId}/${channelId}`;
  }
  return "your Discord channel";
}

export function validateDiscordWebhookUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (/^https:\/\/(?:www\.)?discord\.com\/channels\//.test(trimmed)) {
    throw new ValidationError(
      "That is a Discord channel page URL, not a Discord webhook URL.",
      "In Discord, open Channel Settings -> Integrations -> Webhooks -> New Webhook -> Copy Webhook URL (https://discord.com/api/webhooks/<id>/<token>).",
    );
  }
  const parsed = DiscordWebhookUrlSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw new ValidationError(
      parsed.error.issues[0]?.message ?? "Invalid Discord webhook URL.",
      "Create a webhook in Discord (Channel Settings -> Integrations -> Webhooks) and pass its URL.",
    );
  }
  return parsed.data;
}

export function validateDiscordUserId(rawUserId: string): string {
  const parsed = DiscordSnowflakeSchema.safeParse(rawUserId);
  if (!parsed.success) {
    throw new ValidationError(
      `Invalid Discord user ID '${rawUserId}'. Expected a numeric snowflake ID (15-25 digits).`,
      "Enable Developer Mode in Discord (Settings -> Advanced), right-click your profile, and click 'Copy User ID'.",
    );
  }
  return parsed.data;
}

/**
 * Build a Discord webhook JSON payload with safe mention handling.
 * Sets `allowed_mentions.parse = []` so accidental `@everyone`/`@here` can never fire,
 * and explicitly whitelists only `mentionUserId` when provided.
 */
export function buildDiscordPayload(opts: {
  content?: string;
  mentionUserId?: string;
  embeds?: DiscordEmbed[];
  username?: string;
}): DiscordWebhookPayload {
  const mentionUserId = opts.mentionUserId ? validateDiscordUserId(opts.mentionUserId) : undefined;
  const contentParts: string[] = [];
  if (mentionUserId) {
    contentParts.push(`<@${mentionUserId}>`);
  }
  if (opts.content?.trim()) {
    contentParts.push(opts.content.trim());
  }

  const payload: DiscordWebhookPayload = {
    allowed_mentions: mentionUserId ? { parse: [], users: [mentionUserId] } : { parse: [] },
  };
  if (contentParts.length > 0) {
    payload.content = contentParts.join(" ");
  }
  if (opts.username?.trim()) {
    payload.username = opts.username.trim().slice(0, 80);
  }
  if (opts.embeds && opts.embeds.length > 0) {
    payload.embeds = opts.embeds;
  }
  return payload;
}

/**
 * Build a Cal.com webhook `--payload-template` JSON string formatted for Discord.
 * Cal.com renders Handlebars placeholders (`{{title}}`, `{{attendees.0.name}}`, etc.)
 * before POSTing directly to the Discord webhook URL.
 *
 * Note: Cal.com's direct `payloadTemplate` only performs placeholder substitution
 * (no timezone conversion or dynamic branching). For custom event names,
 * `MM/DD/YYYY` CST/CDT times, and conditional cancellation reasons, use
 * `daas calcom webhook-serve`.
 */
export function buildCalcomDiscordPayloadTemplate(
  opts: { mentionUserId?: string; username?: string; headerText?: string } = {},
): string {
  const mentionUserId = opts.mentionUserId ? validateDiscordUserId(opts.mentionUserId) : undefined;
  const header = opts.headerText?.trim() || "{{attendees.0.name}} — {{title}} ({{triggerEvent}})";
  const payload = buildDiscordPayload({
    mentionUserId,
    content: header,
    username: opts.username ?? "Cal.com",
    embeds: [
      {
        title: "{{title}}",
        description: [
          "**{{attendees.0.name}}** · {{type}} ({{length}} min)",
          "When (UTC): {{startTime}} – {{endTime}}",
          "Cancellation reason (if any): {{cancellationReason}}",
        ].join("\n"),
        color: 0x2563eb,
        fields: [
          { name: "Attendee", value: "{{attendees.0.name}}", inline: true },
          { name: "Email", value: "{{attendees.0.email}}", inline: true },
          { name: "Booking UID", value: "{{uid}}", inline: true },
        ],
        footer: { text: "daas-cli · Cal.com Webhook" },
      },
    ],
  });
  return JSON.stringify(payload);
}

export interface SendDiscordOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface SendDiscordResult {
  status: number;
  ok: boolean;
}

/**
 * POST a JSON payload to a validated Discord webhook URL.
 * Redacts webhook tokens in any thrown error message.
 */
export async function sendDiscordWebhook(
  webhookUrl: string,
  payload: DiscordWebhookPayload,
  opts: SendDiscordOptions = {},
): Promise<SendDiscordResult> {
  const validUrl = validateDiscordWebhookUrl(webhookUrl);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;

  let res: Response;
  try {
    res = await fetchImpl(validUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new CliError(`Failed to send Discord webhook notification: ${redactString(msg)}`, {
      hint: "Check network connectivity and verify the Discord webhook URL is still valid.",
    });
  }

  if (!res.ok) {
    let bodyText: string;
    try {
      bodyText = (await res.text()).slice(0, 300);
    } catch {
      bodyText = "";
    }
    const detail = bodyText ? `: ${redactString(bodyText)}` : "";
    throw new CliError(`Discord webhook returned HTTP ${res.status}${detail}`, {
      hint: "Verify the webhook URL has not been deleted in Discord Channel Settings -> Integrations -> Webhooks.",
    });
  }

  return { status: res.status, ok: true };
}
