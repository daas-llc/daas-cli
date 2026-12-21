import { Command } from "commander";
import { CalcomClient } from "../core/calcom.js";
import {
  type AutoInvoiceResult,
  type CalcomWebhookData,
  createCalcomWebhookServer,
  DEFAULT_CALCOM_TIMEZONE,
} from "../core/calcomWebhook.js";
import {
  buildCalcomDiscordPayloadTemplate,
  buildDiscordChannelUrl,
  buildDiscordPayload,
  sendDiscordWebhook,
  validateDiscordUserId,
  validateDiscordWebhookUrl,
} from "../core/discord.js";
import { MercuryClient } from "../core/mercury.js";
import {
  bookingMatchesSessionFilter,
  invoiceBooking,
  loadSessionLedger,
  resolveStatePath,
  saveSessionLedger,
} from "../core/sessions.js";
import type { CalcomBooking } from "../types/index.js";
import { getGlobalOptions } from "../utils/cliOptions.js";
import { loadConfig } from "../utils/config.js";
import { ValidationError } from "../utils/errors.js";
import { logger, redactString, redactValue } from "../utils/logger.js";
import { writeJson, writeStdout } from "../utils/output.js";

const DEFAULT_CALCOM_TRIGGERS = [
  "BOOKING_CREATED",
  "BOOKING_RESCHEDULED",
  "BOOKING_CANCELLED",
  "BOOKING_REQUESTED",
  "BOOKING_REJECTED",
  "BOOKING_PAID",
];

function parseTriggers(raw: string): string[] {
  const list = raw
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  if (list.length === 0) {
    throw new ValidationError("At least one trigger is required (comma-separated).");
  }
  return list;
}

function parsePositiveInt(raw: string, label: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new ValidationError(`Invalid ${label} '${raw}'. Expected a positive integer.`);
  }
  return n;
}

function validateTimezone(raw: string): string {
  const tz = raw.trim();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(new Date());
    return tz;
  } catch {
    throw new ValidationError(
      `Invalid IANA timezone '${raw}'.`,
      "Use a valid IANA timezone such as America/Chicago.",
    );
  }
}

export function createCalcomCommand(): Command {
  const calcom = new Command("calcom")
    .description("Cal.com value-add integrations (use `calcom` directly for standard CRUD)")
    .addHelpText(
      "after",
      `
Examples:
  $ daas calcom setup-discord-webhook --dry-run
  $ daas calcom setup-discord-webhook --mention-user-id <DISCORD_USER_ID> --test-ping
  $ daas calcom webhook-serve --port 8788 --timezone America/Chicago

Tip: For standard event types, bookings, or webhook CRUD, run the official \`calcom\` CLI directly.
`,
    );

  calcom
    .command("setup-discord-webhook")
    .description(
      "Register a Cal.com webhook posting formatted embeds directly to Discord with user tagging",
    )
    .option("--webhook-url <url>", "Discord webhook URL (or set DAAS_CALCOM_DISCORD_WEBHOOK_URL)")
    .option(
      "--mention-user-id <id>",
      "Discord user ID snowflake to tag (or set DAAS_DISCORD_USER_ID)",
    )
    .option(
      "--triggers <triggers>",
      "Comma-separated Cal.com triggers",
      DEFAULT_CALCOM_TRIGGERS.join(","),
    )
    .option("--username <name>", "Discord webhook display name", "Cal.com")
    .option("--header <text>", "Custom message line above the embed")
    .option("--update-id <webhookId>", "Update an existing Cal.com webhook ID instead of creating")
    .option("--test-ping", "Send a test notification to the Discord webhook immediately", false)
    .action(
      async (
        opts: {
          webhookUrl?: string;
          mentionUserId?: string;
          triggers: string;
          username: string;
          header?: string;
          updateId?: string;
          testPing: boolean;
        },
        cmd: Command,
      ) => {
        const globals = getGlobalOptions(cmd);
        const { config } = loadConfig({ customConfigPath: globals.config });
        const client = new CalcomClient({ binary: config.calcom.binary });

        const channelUrl = buildDiscordChannelUrl(
          config.discord.guildId,
          config.discord.calcomChannelId,
        );
        const rawWebhookUrl = opts.webhookUrl ?? config.discord.calcomWebhookUrl;
        if (!rawWebhookUrl) {
          throw new ValidationError(
            "Missing Discord webhook URL for Cal.com notifications.",
            `Create a webhook in ${channelUrl} (Channel Settings -> Integrations -> Webhooks -> New Webhook) and pass --webhook-url or set DAAS_CALCOM_DISCORD_WEBHOOK_URL.`,
          );
        }

        const webhookUrl = validateDiscordWebhookUrl(rawWebhookUrl);
        const rawUserId = opts.mentionUserId ?? config.discord.mentionUserId;
        const mentionUserId = rawUserId ? validateDiscordUserId(rawUserId) : undefined;
        const triggers = parseTriggers(opts.triggers);
        const payloadTemplate = buildCalcomDiscordPayloadTemplate({
          mentionUserId,
          username: opts.username,
          headerText: opts.header,
        });

        if (globals.dryRun) {
          const preview = {
            dryRun: true,
            action: opts.updateId ? "webhooks.update" : "webhooks.create",
            updateId: opts.updateId ?? null,
            targetChannelUrl: channelUrl,
            discordWebhookUrl: redactString(webhookUrl),
            mentionUserId: mentionUserId ?? null,
            triggers,
            payloadTemplate: JSON.parse(payloadTemplate),
          };
          if (globals.json) {
            writeJson(preview);
            return;
          }
          logger.info(preview, "[DRY-RUN] Would configure Cal.com -> Discord webhook");
          return;
        }

        const { webhook: result, updated } = await client.upsertWebhook({
          subscriberUrl: webhookUrl,
          triggers,
          active: true,
          payloadTemplate,
          updateId: opts.updateId,
        });

        if (opts.testPing) {
          await sendDiscordWebhook(
            webhookUrl,
            buildDiscordPayload({
              mentionUserId,
              username: opts.username,
              content: `Cal.com webhook #${result.id} connected for ${channelUrl}`,
            }),
          );
        }

        const safe = redactValue({
          webhook: result,
          channelUrl,
          mentionUserId: mentionUserId ?? null,
          triggers,
          testPingSent: opts.testPing,
        });
        if (globals.json) {
          writeJson(safe);
          return;
        }
        writeStdout(
          `${updated ? "Updated" : "Created"} Cal.com -> Discord webhook #${result.id} for ${channelUrl}`,
        );
        if (mentionUserId) writeStdout(`  Tagging user: <@${mentionUserId}>`);
        writeStdout(`  Triggers: ${triggers.join(", ")}`);
        if (opts.testPing) writeStdout("  Sent test ping to Discord.");
      },
    );

  calcom
    .command("webhook-serve")
    .description(
      "Run a local Cal.com webhook bridge posting plain-English CST messages (with cancellation reasons) to Discord",
    )
    .option("--host <host>", "Host interface to bind", "127.0.0.1")
    .option("--port <port>", "Port to listen on", "8788")
    .option("--path <path>", "Webhook route path", "/webhooks/calcom")
    .option("--webhook-url <url>", "Discord webhook URL (or set DAAS_CALCOM_DISCORD_WEBHOOK_URL)")
    .option(
      "--mention-user-id <id>",
      "Discord user ID snowflake to tag (or set DAAS_DISCORD_USER_ID)",
    )
    .option("--username <name>", "Discord webhook display name", "Cal.com")
    .option(
      "--secret <secret>",
      "Cal.com webhook signing secret for X-Cal-Signature-256 verification (or set DAAS_CALCOM_WEBHOOK_SECRET)",
    )
    .option(
      "--timezone <tz>",
      `IANA timezone for booking dates/times (default: ${DEFAULT_CALCOM_TIMEZONE})`,
    )
    .option(
      "--auto-invoice",
      "Automatically create an idempotent Mercury ACH draft invoice for paid 60-min session bookings",
      false,
    )
    .option(
      "--send-now",
      "Email Mercury invoices immediately when --auto-invoice is enabled (default: DontSend draft)",
      false,
    )
    .option("--destination-account-id <id>", "Mercury checking account ID for --auto-invoice")
    .option("--price <amount>", "Override paid session price in USD for --auto-invoice")
    .action(
      async (
        opts: {
          host: string;
          port: string;
          path: string;
          webhookUrl?: string;
          mentionUserId?: string;
          username: string;
          secret?: string;
          timezone?: string;
          autoInvoice: boolean;
          sendNow: boolean;
          destinationAccountId?: string;
          price?: string;
        },
        cmd: Command,
      ) => {
        const globals = getGlobalOptions(cmd);
        const { config } = loadConfig({ customConfigPath: globals.config });
        const channelUrl = buildDiscordChannelUrl(
          config.discord.guildId,
          config.discord.calcomChannelId,
        );
        const rawWebhookUrl = opts.webhookUrl ?? config.discord.calcomWebhookUrl;
        if (!rawWebhookUrl) {
          throw new ValidationError(
            "Missing Discord webhook URL for Cal.com notifications.",
            `Create a webhook in ${channelUrl} (Channel Settings -> Integrations -> Webhooks -> New Webhook) and pass --webhook-url or set DAAS_CALCOM_DISCORD_WEBHOOK_URL.`,
          );
        }

        const discordWebhookUrl = validateDiscordWebhookUrl(rawWebhookUrl);
        const rawUserId = opts.mentionUserId ?? config.discord.mentionUserId;
        const mentionUserId = rawUserId ? validateDiscordUserId(rawUserId) : undefined;
        const port = parsePositiveInt(opts.port, "--port");
        const secret = opts.secret ?? config.calcom.webhookSecret;
        const timeZone = validateTimezone(opts.timezone ?? config.calcom.timezone);

        if (!secret) {
          logger.warn(
            "No Cal.com webhook signing secret configured (--secret / DAAS_CALCOM_WEBHOOK_SECRET). Signature verification is disabled.",
          );
        }

        let onPaidSessionBooking:
          | ((data: CalcomWebhookData) => Promise<AutoInvoiceResult | undefined>)
          | undefined;

        if (opts.autoInvoice) {
          const mercury = new MercuryClient({ binary: config.mercury.binary });
          const statePath = resolveStatePath(config.sessions.statePath);
          const destinationAccountId =
            opts.destinationAccountId ?? config.mercury.destinationAccountId;
          const overridePrice =
            opts.price !== undefined ? Number(opts.price) : config.sessions.priceUsd;
          if (!Number.isFinite(overridePrice) || overridePrice <= 0) {
            throw new ValidationError(
              `Invalid --price '${opts.price}'. Expected a positive number.`,
            );
          }
          const sessionConfig = { ...config.sessions, priceUsd: overridePrice };

          onPaidSessionBooking = async (
            data: CalcomWebhookData,
          ): Promise<AutoInvoiceResult | undefined> => {
            if (!data.uid || !data.attendeeEmail) {
              return { status: "skipped" };
            }
            const syntheticBooking: CalcomBooking = {
              uid: data.uid,
              title: data.title,
              startTime: data.startTime,
              endTime: data.endTime,
              duration: data.length,
              eventType: {
                slug: data.eventTypeSlug ?? data.type,
                lengthInMinutes: data.length,
              },
              attendees: [
                {
                  name: data.attendeeName ?? data.attendeeEmail.split("@")[0],
                  email: data.attendeeEmail,
                },
              ],
            };

            const matches = bookingMatchesSessionFilter(syntheticBooking, {
              eventTypeId: sessionConfig.eventTypeId,
              eventTypeSlug: sessionConfig.eventTypeSlug,
              durationMinutes: sessionConfig.durationMinutes,
            });
            if (!matches) {
              return { status: "skipped" };
            }

            const ledger = loadSessionLedger(statePath);
            const result = await invoiceBooking(syntheticBooking, ledger, {
              mercury,
              sessionConfig,
              destinationAccountId,
              sendNow: opts.sendNow,
              dryRun: globals.dryRun,
            });
            if (!globals.dryRun && !result.alreadyTracked) {
              saveSessionLedger(statePath, ledger);
            }
            if (result.alreadyTracked) {
              return {
                status: "already_tracked",
                invoiceNumber: result.entry.invoiceNumber,
                amountUsd: result.entry.amountUsd,
                dueDate: result.entry.dueDate,
              };
            }
            return {
              status: "invoiced",
              invoiceNumber: result.entry.invoiceNumber,
              amountUsd: result.entry.amountUsd,
              dueDate: result.entry.dueDate,
              sendMode: opts.sendNow ? "sent" : "draft",
            };
          };
        }

        const server = createCalcomWebhookServer({
          discordWebhookUrl,
          mentionUserId,
          username: opts.username,
          webhookSecret: secret,
          timeZone,
          path: opts.path,
          onPaidSessionBooking,
          onLog: (level, msg) => logger[level](msg),
        });

        await new Promise<void>((resolveListen, rejectListen) => {
          server.once("error", rejectListen);
          server.listen(port, opts.host, () => resolveListen());
        });

        logger.info(`Cal.com webhook bridge listening on http://${opts.host}:${port}${opts.path}`);
        writeStdout(`  Discord target:     ${channelUrl}`);
        writeStdout(`  Timezone:           ${timeZone}`);
        writeStdout(`  Signature verify:   ${secret ? "enabled (HMAC-SHA256)" : "disabled"}`);
        const autoInvoiceMode = opts.sendNow ? "SendNow" : "DontSend draft";
        const autoInvoiceLabel = opts.autoInvoice ? `enabled (${autoInvoiceMode})` : "disabled";
        writeStdout(`  Auto-invoice:       ${autoInvoiceLabel}`);

        await new Promise<void>((resolveClose) => {
          const shutdown = () => {
            server.close(() => resolveClose());
          };
          process.once("SIGINT", shutdown);
          process.once("SIGTERM", shutdown);
        });
      },
    );

  return calcom;
}
