import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Command } from "commander";
import {
  buildDiscordChannelUrl,
  buildDiscordPayload,
  sendDiscordWebhook,
  validateDiscordUserId,
  validateDiscordWebhookUrl,
} from "../core/discord.js";
import {
  buildCreateInvoiceArgs,
  buildLedgerCsvs,
  MERCURY_NATIVE_WEBHOOK_EVENT_TYPES,
  MercuryClient,
} from "../core/mercury.js";
import {
  buildInvoiceLifecycleEvent,
  createDefaultMercuryRegistry,
  createMercuryWebhookServer,
  detectInvoiceEvents,
  extractInvoiceAmount,
  loadNotificationState,
  resolveNotificationStatePath,
  saveNotificationState,
} from "../core/notifications.js";
import { type InvoicePayload, InvoicePayloadSchema, IsoDateSchema } from "../types/index.js";
import { getGlobalOptions } from "../utils/cliOptions.js";
import { loadConfig } from "../utils/config.js";
import { ValidationError } from "../utils/errors.js";
import { writeFileAtomic } from "../utils/fs.js";
import { logger } from "../utils/logger.js";
import { writeJson, writeStdout } from "../utils/output.js";
import { formatUsd } from "../utils/redact.js";

function parsePositiveInt(raw: string, label: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new ValidationError(`Invalid ${label} '${raw}'. Expected a positive integer.`);
  }
  return n;
}

function parseCsvList(raw?: string): string[] {
  if (!raw?.trim()) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function getContext(cmd: Command) {
  const globals = getGlobalOptions(cmd);
  const { config } = loadConfig({ customConfigPath: globals.config });
  const client = new MercuryClient({ binary: config.mercury.binary });
  return { globals, config, client };
}

function printCreatedInvoiceResult(
  globals: ReturnType<typeof getGlobalOptions>,
  created: { id: string; invoiceNumber?: string },
  fallbackNumber: string,
): void {
  if (globals.json) {
    writeJson(created);
    return;
  }
  writeStdout(`Created invoice ${created.invoiceNumber ?? fallbackNumber} (ID: ${created.id})`);
}

async function handleCreateInvoiceAction(
  opts: {
    payload: string;
    customerId?: string;
    destinationAccountId?: string;
    sendNow: boolean;
    enableAchDebit: boolean;
    enableCard: boolean;
    useRealAccountNumber: boolean;
  },
  cmd: Command,
): Promise<void> {
  const { globals, config, client } = getContext(cmd);
  const payload = loadValidatedInvoicePayload(opts.payload);
  const customerId =
    opts.customerId ?? payload.customer_id ?? (globals.dryRun ? "<CUSTOMER_ID>" : undefined);
  const destinationAccountId =
    opts.destinationAccountId ??
    payload.destination_account_id ??
    config.mercury.destinationAccountId ??
    (globals.dryRun ? "<ACCOUNT_ID>" : undefined);
  const invoiceOpts = {
    customerId,
    destinationAccountId,
    sendNow: opts.sendNow,
    enableAchDebit: opts.enableAchDebit,
    enableCard: opts.enableCard,
    useRealAccountNumber: opts.useRealAccountNumber,
  };
  const cliArgs = buildCreateInvoiceArgs(payload, invoiceOpts);

  if (globals.dryRun) {
    const preview = {
      dryRun: true,
      invoiceNumber: payload.invoice_number,
      dueDate: payload.due_date,
      lineItems: payload.line_items,
      args: cliArgs,
    };
    if (globals.json) writeJson(preview);
    else logger.info(preview, "[DRY-RUN] Validated Mercury invoice preview");
    return;
  }

  const created = await client.createInvoice(payload, invoiceOpts);
  if (opts.sendNow || payload.send_email_option === "SendNow") {
    await notifyInvoiceSent(config, payload, created);
  }
  printCreatedInvoiceResult(globals, created, payload.invoice_number);
}

function loadValidatedInvoicePayload(filePath: string): InvoicePayload {
  const payloadPath = resolve(filePath);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(readFileSync(payloadPath, "utf8"));
  } catch (err) {
    throw new ValidationError(
      `Invalid JSON in payload file '${payloadPath}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const validated = InvoicePayloadSchema.safeParse(parsedJson);
  if (!validated.success) {
    const details = validated.error.issues
      .map((i) => `${i.path.join(".") || "payload"}: ${i.message}`)
      .join("; ");
    throw new ValidationError(`Invalid invoice payload: ${details}`);
  }
  return validated.data;
}

async function notifyInvoiceSent(
  config: ReturnType<typeof loadConfig>["config"],
  payload: InvoicePayload,
  created: { id: string; invoiceNumber?: string; dueDate?: string; status?: string },
): Promise<void> {
  if (
    !(
      config.discord.mercuryWebhookUrl &&
      config.notifications.enabledEvents.includes("invoice.sent")
    )
  ) {
    return;
  }
  try {
    const registry = createDefaultMercuryRegistry();
    const event = buildInvoiceLifecycleEvent("invoice.sent", {
      invoiceId: created.id,
      invoiceNumber: created.invoiceNumber ?? payload.invoice_number,
      amount: extractInvoiceAmount(created),
      dueDate: created.dueDate ?? payload.due_date,
      status: created.status ?? "open",
      customerName: payload.client_name,
      customerEmail: payload.client_email,
    });
    await sendDiscordWebhook(
      config.discord.mercuryWebhookUrl,
      registry.formatForDiscord(event, { mentionUserId: config.discord.mentionUserId }),
    );
  } catch (err) {
    logger.warn(
      `Invoice created, but failed to send Discord notification: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function resolveMercuryDiscordOptions(
  webhookUrl: string | undefined,
  mentionUserId: string | undefined,
  config: ReturnType<typeof loadConfig>["config"],
  requireWebhook: boolean,
): { channelUrl: string; mentionUserId?: string; discordWebhookUrl?: string } {
  const channelUrl = buildDiscordChannelUrl(
    config.discord.guildId,
    config.discord.mercuryChannelId,
  );
  const rawUserId = mentionUserId ?? config.discord.mentionUserId;
  const resolvedUserId = rawUserId ? validateDiscordUserId(rawUserId) : undefined;
  const rawWebhookUrl = webhookUrl ?? config.discord.mercuryWebhookUrl;
  const discordWebhookUrl = rawWebhookUrl ? validateDiscordWebhookUrl(rawWebhookUrl) : undefined;

  if (requireWebhook && !discordWebhookUrl) {
    throw new ValidationError(
      "Missing Discord webhook URL for Mercury invoice notifications.",
      `Create a webhook in ${channelUrl} (Channel Settings -> Integrations -> Webhooks -> New Webhook) and pass --webhook-url or set DAAS_MERCURY_DISCORD_WEBHOOK_URL.`,
    );
  }
  return { channelUrl, mentionUserId: resolvedUserId, discordWebhookUrl };
}

async function handleMercuryTestPing(
  globals: ReturnType<typeof getGlobalOptions>,
  discordWebhookUrl: string | undefined,
  mentionUserId: string | undefined,
  channelUrl: string,
): Promise<void> {
  if (globals.dryRun) {
    const preview = { dryRun: true, action: "notify-invoices.test-ping", channelUrl };
    if (globals.json) writeJson(preview);
    else logger.info(preview, "[DRY-RUN] Would send test ping to Discord");
    return;
  }
  await sendDiscordWebhook(
    discordWebhookUrl as string,
    buildDiscordPayload({
      mentionUserId,
      username: "Mercury",
      content: `Mercury invoice notifications connected for ${channelUrl}`,
    }),
  );
  if (globals.json) writeJson({ ok: true, testPingSent: true, channelUrl });
  else writeStdout(`Sent test ping to ${channelUrl}`);
}

async function dispatchInvoiceNotifications(opts: {
  dryRun: boolean;
  seedOnly: boolean;
  events: ReturnType<typeof detectInvoiceEvents>["events"];
  nextState: ReturnType<typeof detectInvoiceEvents>["nextState"];
  statePath: string;
  discordWebhookUrl?: string;
  mentionUserId?: string;
  registry: ReturnType<typeof createDefaultMercuryRegistry>;
}): Promise<number> {
  if (opts.dryRun) return 0;
  let sentCount = 0;
  if (!opts.seedOnly) {
    for (const ev of opts.events) {
      await sendDiscordWebhook(
        opts.discordWebhookUrl as string,
        opts.registry.formatForDiscord(ev, { mentionUserId: opts.mentionUserId }),
      );
      sentCount += 1;
    }
  }
  saveNotificationState(opts.statePath, opts.nextState);
  return sentCount;
}

function printNotifyInvoicesSummary(opts: {
  globals: ReturnType<typeof getGlobalOptions>;
  dryRun: boolean;
  seedOnly: boolean;
  scannedInvoices: number;
  enabledEvents: string[];
  statePath: string;
  channelUrl: string;
  events: ReturnType<typeof detectInvoiceEvents>["events"];
  sentCount: number;
}): void {
  const summary = {
    dryRun: opts.dryRun,
    seedOnly: opts.seedOnly,
    scannedInvoices: opts.scannedInvoices,
    enabledEvents: opts.enabledEvents,
    statePath: opts.statePath,
    targetChannelUrl: opts.channelUrl,
    eventsDetected: opts.events.length,
    notificationsSent: opts.sentCount,
    events: opts.events.map((e) => ({
      type: e.type,
      idempotencyKey: e.idempotencyKey,
      invoiceNumber: e.data.invoiceNumber ?? null,
      amount: e.data.amount ?? null,
      status: e.data.status ?? null,
    })),
  };
  if (opts.globals.json) {
    writeJson(summary);
    return;
  }
  if (opts.seedOnly) {
    const verb = opts.dryRun ? "[DRY-RUN] Would seed" : "Seeded";
    writeStdout(
      `${verb} ${opts.scannedInvoices} Mercury invoice(s) into ${opts.statePath} (no alerts sent).`,
    );
    return;
  }
  const prefix = opts.dryRun ? "[DRY-RUN] " : "";
  writeStdout(
    `${prefix}Scanned ${opts.scannedInvoices} Mercury invoice(s) | ${opts.events.length} event(s) detected | ${opts.sentCount} notification(s) sent.`,
  );
  for (const ev of summary.events) {
    const amt = ev.amount !== null ? formatUsd(ev.amount) : "-";
    writeStdout(
      `  • ${ev.type} | ${String(ev.invoiceNumber ?? "-")} | ${amt} | status: ${String(ev.status ?? "-")}`,
    );
  }
}

export function createMercuryCommand(): Command {
  const mercury = new Command("mercury")
    .description(
      "Mercury value-add automation: validated invoicing, ledger CSV/tax export, and Discord alerts",
    )
    .addHelpText(
      "after",
      `
Examples:
  $ daas mercury create-invoice --payload invoice.json --dry-run
  $ daas mercury sync-ledger --start 2026-12-01 --end 2026-12-31
  $ daas mercury notify-events --json
  $ daas mercury notify-invoices --seed
  $ daas mercury webhook-serve --port 8787 --reconcile-invoices

Tip: For standard accounts, customers, transactions, or webhook CRUD, run \`mercury\` directly.
`,
    );

  mercury
    .command("create-invoice")
    .description(
      "Create a Free-tier-safe Mercury invoice from a Zod-validated JSON file (+ Discord alert if sent)",
    )
    .requiredOption("--payload <file>", "Path to invoice JSON payload file")
    .option("--customer-id <id>", "Mercury customer ID (overrides payload)")
    .option(
      "--destination-account-id <id>",
      "Mercury checking account ID (overrides payload/config)",
    )
    .option("--send-now", "Email payer immediately (default: DontSend draft)", false)
    .option("--enable-ach-debit", "Opt in to ACH debit pull (may require Mercury Plus)", false)
    .option("--enable-card", "Opt in to card payments (requires Stripe linked)", false)
    .option(
      "--use-real-account-number",
      "Expose real account/routing numbers instead of virtual",
      false,
    )
    .action(handleCreateInvoiceAction);

  mercury
    .command("sync-ledger")
    .description(
      "Export Revenue & Expense CSVs with tax reserve estimate (formula-safe, 0600 perms)",
    )
    .option("--start <date>", "Start date (YYYY-MM-DD)")
    .option("--end <date>", "End date (YYYY-MM-DD)")
    .option("--out-dir <dir>", "Output directory for CSV exports")
    .option("--tax-rate <rate>", "Tax reserve decimal rate (0 to 0.60)")
    .action(
      async (
        opts: { start?: string; end?: string; outDir?: string; taxRate?: string },
        cmd: Command,
      ) => {
        const { globals, config, client } = getContext(cmd);
        const today = new Date();
        const thirtyDaysAgo = new Date(today.getTime() - 30 * 24 * 60 * 60 * 1000);
        const start = IsoDateSchema.parse(opts.start ?? thirtyDaysAgo.toISOString().slice(0, 10));
        const end = IsoDateSchema.parse(opts.end ?? today.toISOString().slice(0, 10));

        const taxRate =
          opts.taxRate !== undefined ? Number(opts.taxRate) : config.mercury.defaultTaxRate;
        if (!Number.isFinite(taxRate) || taxRate < 0 || taxRate > 0.6) {
          throw new ValidationError(
            `Invalid --tax-rate '${opts.taxRate}'. Expected a decimal between 0 and 0.60.`,
          );
        }

        const outDir = resolve(opts.outDir ?? config.mercury.exportsDir);
        const txs = await client.listTransactions({ start, end });
        const summary = buildLedgerCsvs(txs, taxRate);

        const revPath = join(outDir, `Mercury-Revenue-${start}-to-${end}.csv`);
        const expPath = join(outDir, `Mercury-Expenses-${start}-to-${end}.csv`);

        if (!globals.dryRun) {
          writeFileAtomic(revPath, summary.revenueCsv, { fileMode: 0o600, dirMode: 0o700 });
          writeFileAtomic(expPath, summary.expenseCsv, { fileMode: 0o600, dirMode: 0o700 });
        } else {
          logger.info("[DRY-RUN] Skipping CSV file writes");
        }

        const output = {
          dryRun: globals.dryRun,
          start,
          end,
          count: summary.count,
          grossInflows: summary.grossInflows,
          totalOutflows: summary.totalOutflows,
          netCashFlow: summary.netCashFlow,
          taxRate,
          recommendedTaxReserve: summary.recommendedTaxReserve,
          revenueCsvPath: revPath,
          expenseCsvPath: expPath,
        };

        if (globals.json) {
          writeJson(output);
          return;
        }
        writeStdout(`Synced ${summary.count} Mercury transaction(s) (${start} -> ${end})`);
        writeStdout(`  Gross Inflows:           ${formatUsd(summary.grossInflows)} -> ${revPath}`);
        writeStdout(`  Total Outflows:          ${formatUsd(summary.totalOutflows)} -> ${expPath}`);
        writeStdout(`  Net Cash Flow:           ${formatUsd(summary.netCashFlow)}`);
        writeStdout(
          `  Tax Reserve (${Math.round(taxRate * 100)}%):       ${formatUsd(summary.recommendedTaxReserve)}`,
        );
      },
    );

  mercury
    .command("notify-events")
    .description("List extensible Discord notification handlers and native Mercury webhook events")
    .action((_opts: unknown, cmd: Command) => {
      const { globals, config } = getContext(cmd);
      const registry = createDefaultMercuryRegistry();
      const info = {
        enabledEvents: config.notifications.enabledEvents,
        registeredHandlers: registry.list(),
        nativeMercuryWebhookEvents: [...MERCURY_NATIVE_WEBHOOK_EVENT_TYPES],
        targetChannelUrl: buildDiscordChannelUrl(
          config.discord.guildId,
          config.discord.mercuryChannelId,
        ),
      };
      if (globals.json) {
        writeJson(info);
        return;
      }
      writeStdout("Registered Notification Handlers (daas-cli):");
      for (const h of info.registeredHandlers) {
        const active = info.enabledEvents.includes(h.eventType) ? "[enabled]" : "[available]";
        writeStdout(`  • ${h.eventType.padEnd(26)} ${active.padEnd(11)} ${h.description}`);
      }
      writeStdout("");
      writeStdout("Native Mercury API Webhook Event Types:");
      for (const t of info.nativeMercuryWebhookEvents) {
        writeStdout(`  • ${t}`);
      }
    });

  mercury
    .command("notify-invoices")
    .description(
      "Detect Mercury invoice transitions (sent/paid/cancelled/overdue) and alert Discord",
    )
    .option("--limit <n>", "Maximum invoices to scan (1-1000)", "100")
    .option("--webhook-url <url>", "Discord webhook URL (or set DAAS_MERCURY_DISCORD_WEBHOOK_URL)")
    .option(
      "--mention-user-id <id>",
      "Discord user ID snowflake to tag (or set DAAS_DISCORD_USER_ID)",
    )
    .option(
      "--events <list>",
      "Comma-separated events (e.g. invoice.sent,invoice.paid,invoice.overdue)",
    )
    .option("--state-path <path>", "Override notification state ledger path")
    .option("--seed", "Baseline current invoices into state without sending Discord alerts", false)
    .option("--test-ping", "Send a test notification to the Discord webhook", false)
    .action(
      async (
        opts: {
          limit: string;
          webhookUrl?: string;
          mentionUserId?: string;
          events?: string;
          statePath?: string;
          seed: boolean;
          testPing: boolean;
        },
        cmd: Command,
      ) => {
        const { globals, config, client } = getContext(cmd);
        const { channelUrl, mentionUserId, discordWebhookUrl } = resolveMercuryDiscordOptions(
          opts.webhookUrl,
          opts.mentionUserId,
          config,
          !(opts.seed || globals.dryRun),
        );
        const registry = createDefaultMercuryRegistry();

        if (opts.testPing) {
          await handleMercuryTestPing(globals, discordWebhookUrl, mentionUserId, channelUrl);
          return;
        }

        const limit = parsePositiveInt(opts.limit, "--limit");
        const enabledEvents = opts.events
          ? parseCsvList(opts.events)
          : config.notifications.enabledEvents;
        const statePath = resolveNotificationStatePath(
          opts.statePath ?? config.notifications.statePath,
        );
        const invoices = await client.listInvoices(limit);
        const { events, nextState } = detectInvoiceEvents(
          invoices,
          loadNotificationState(statePath),
          { enabledEvents, seedOnly: opts.seed },
        );

        const sentCount = await dispatchInvoiceNotifications({
          dryRun: globals.dryRun,
          seedOnly: opts.seed,
          events,
          nextState,
          statePath,
          discordWebhookUrl,
          mentionUserId,
          registry,
        });

        printNotifyInvoicesSummary({
          globals,
          dryRun: globals.dryRun,
          seedOnly: opts.seed,
          scannedInvoices: invoices.length,
          enabledEvents,
          statePath,
          channelUrl,
          events,
          sentCount,
        });
      },
    );

  mercury
    .command("webhook-serve")
    .description(
      "Run a local HTTP bridge verifying Mercury-Signature and forwarding events to Discord",
    )
    .option("--host <host>", "Bind address (default: 127.0.0.1)", "127.0.0.1")
    .option("--port <port>", "Port to listen on", "8787")
    .option("--path <path>", "HTTP endpoint path", "/webhooks/mercury")
    .option("--webhook-url <url>", "Discord webhook URL (or set DAAS_MERCURY_DISCORD_WEBHOOK_URL)")
    .option(
      "--mention-user-id <id>",
      "Discord user ID snowflake to tag (or set DAAS_DISCORD_USER_ID)",
    )
    .option(
      "--secret <secret>",
      "Mercury webhook signing secret (or set DAAS_MERCURY_WEBHOOK_SECRET)",
    )
    .option("--events <list>", "Comma-separated events to forward (use '*' for all)")
    .option(
      "--reconcile-invoices",
      "Check Mercury invoices for sent/paid transitions on transaction webhooks",
      false,
    )
    .option("--state-path <path>", "Override notification state ledger path")
    .action(
      async (
        opts: {
          host: string;
          port: string;
          path: string;
          webhookUrl?: string;
          mentionUserId?: string;
          secret?: string;
          events?: string;
          reconcileInvoices: boolean;
          statePath?: string;
        },
        cmd: Command,
      ) => {
        const { config, client } = getContext(cmd);
        const { channelUrl, mentionUserId, discordWebhookUrl } = resolveMercuryDiscordOptions(
          opts.webhookUrl,
          opts.mentionUserId,
          config,
          true,
        );
        const port = parsePositiveInt(opts.port, "--port");
        const secret = opts.secret ?? config.notifications.webhookSecret;
        const enabledEvents = opts.events
          ? parseCsvList(opts.events)
          : config.notifications.enabledEvents;
        const statePath = resolveNotificationStatePath(
          opts.statePath ?? config.notifications.statePath,
        );
        const registry = createDefaultMercuryRegistry();

        if (!secret) {
          logger.warn(
            "No Mercury webhook signing secret configured (--secret / DAAS_MERCURY_WEBHOOK_SECRET). Signature verification is disabled.",
          );
        }

        const server = createMercuryWebhookServer({
          discordWebhookUrl: discordWebhookUrl as string,
          mentionUserId,
          webhookSecret: secret,
          path: opts.path,
          enabledEvents,
          registry,
          onLog: (level, msg) => logger[level](msg),
          onTransactionEvent: opts.reconcileInvoices
            ? async () => {
                const state = loadNotificationState(statePath);
                const invoices = await client.listInvoices(100);
                const { events, nextState } = detectInvoiceEvents(invoices, state, {
                  enabledEvents,
                });
                for (const ev of events) {
                  await sendDiscordWebhook(
                    discordWebhookUrl as string,
                    registry.formatForDiscord(ev, { mentionUserId }),
                  );
                  logger.info(`Forwarded ${ev.type} (${ev.idempotencyKey}) to Discord`);
                }
                saveNotificationState(statePath, nextState);
              }
            : undefined,
        });

        await new Promise<void>((resolveListen, rejectListen) => {
          server.once("error", rejectListen);
          server.listen(port, opts.host, () => resolveListen());
        });

        logger.info(`Mercury webhook bridge listening on http://${opts.host}:${port}${opts.path}`);
        writeStdout(`  Discord target:     ${channelUrl}`);
        writeStdout(`  Enabled events:     ${enabledEvents.join(", ")}`);
        writeStdout(`  Signature verify:   ${secret ? "enabled (HMAC-SHA256)" : "disabled"}`);
        writeStdout(
          `  Invoice reconcile:  ${opts.reconcileInvoices ? "on transaction webhooks" : "disabled"}`,
        );

        await new Promise<void>((resolveClose) => {
          const shutdown = () => {
            server.close(() => resolveClose());
          };
          process.once("SIGINT", shutdown);
          process.once("SIGTERM", shutdown);
        });
      },
    );

  return mercury;
}
