import { Command } from "commander";
import { CalcomClient } from "../core/calcom.js";
import { MercuryClient } from "../core/mercury.js";
import {
  cancelTrackedSession,
  invoiceBooking,
  loadSessionLedger,
  reconcileSessions,
  resolveStatePath,
  saveSessionLedger,
  syncPaidSessions,
} from "../core/sessions.js";
import { IsoDateSchema } from "../types/index.js";
import { getGlobalOptions } from "../utils/cliOptions.js";
import { loadConfig } from "../utils/config.js";
import { ValidationError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import { writeJson, writeStdout } from "../utils/output.js";
import { formatUsd } from "../utils/redact.js";

function parsePositiveNumber(raw: string, label: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new ValidationError(`Invalid ${label} '${raw}'. Expected a positive number.`);
  }
  return n;
}

function parsePositiveInt(raw: string, label: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new ValidationError(`Invalid ${label} '${raw}'. Expected a positive integer.`);
  }
  return n;
}

function getContext(cmd: Command) {
  const globals = getGlobalOptions(cmd);
  const resolved = loadConfig({ customConfigPath: globals.config });
  const calcom = new CalcomClient({ binary: resolved.config.calcom.binary });
  const mercury = new MercuryClient({ binary: resolved.config.mercury.binary });
  const statePath = resolveStatePath(resolved.config.sessions.statePath);
  return { globals, config: resolved.config, calcom, mercury, statePath };
}

function printSyncSummary(summary: Awaited<ReturnType<typeof syncPaidSessions>>): void {
  writeStdout(
    `${summary.dryRun ? "[DRY-RUN] " : ""}Session Sync Summary (scanned ${summary.scannedBookings} unconfirmed booking(s)):`,
  );
  writeStdout(`  Invoiced:                ${summary.invoiced.length}`);
  for (const inv of summary.invoiced) {
    const newSuffix = inv.customerCreated ? " (new customer)" : "";
    writeStdout(
      `    • ${inv.bookingUid} -> ${inv.invoiceNumber} (${formatUsd(inv.amountUsd)}, due ${inv.dueDate}) [${inv.attendeeEmail}]${newSuffix}`,
    );
  }
  writeStdout(`  Confirmed (paid):        ${summary.confirmed.length}`);
  for (const c of summary.confirmed) {
    writeStdout(`    • ${c.bookingUid} (${c.invoiceNumber}, paid ${formatUsd(c.paidAmountUsd)})`);
  }
  writeStdout(`  Still awaiting payment:  ${summary.stillPending.length}`);
  writeStdout(`  Cancelled (unpaid):      ${summary.cancelledUnpaid.length}`);
  writeStdout(`  Skipped (already tracked): ${summary.skippedAlreadyTracked.length}`);
  if (summary.skippedInvalid.length > 0) {
    writeStdout(`  Skipped (invalid):       ${summary.skippedInvalid.length}`);
    for (const s of summary.skippedInvalid) {
      writeStdout(`    ! ${s.bookingUid}: ${s.reason}`);
    }
  }
}

export function createSessionsCommand(): Command {
  const sessions = new Command("sessions")
    .description(
      "Paid 60-minute session invoicing: Cal.com bookings -> Mercury ACH invoices -> auto-confirm (zero Cal.com fees)",
    )
    .addHelpText(
      "after",
      `
Workflow (0% Cal.com payment fees):
  1. Set your 60-min Cal.com event type to FREE with "Requires confirmation" ON.
  2. Run \`daas sessions sync --dry-run\` to preview invoices & confirmations.
  3. Run \`daas sessions sync --send-now\` to invoice pending bookings via Mercury ACH.
  4. Re-run \`daas sessions sync\` (or \`daas sessions reconcile\`) to confirm paid bookings automatically.

Examples:
  $ daas sessions sync --dry-run
  $ daas sessions sync --price 250 --event-slug 60min --destination-account-id <ACCT_ID>
  $ daas sessions invoice <bookingUid> --price 300 --send-now
  $ daas sessions reconcile --cancel-unpaid --dry-run
  $ daas sessions status --json
`,
    );

  sessions
    .command("sync")
    .description("Invoice new unconfirmed Cal.com bookings via Mercury and confirm paid ones")
    .option("--event-type-id <id>", "Filter to a specific Cal.com event type ID")
    .option("--event-slug <slug>", "Filter to a specific Cal.com event type slug")
    .option("--duration <minutes>", "Filter by session duration in minutes (default: 60)")
    .option("--price <amount>", "Session fee in USD (overrides config)")
    .option("--destination-account-id <id>", "Mercury checking account ID (overrides config)")
    .option(
      "--send-now",
      "Send Mercury invoice emails immediately (default: DontSend draft)",
      false,
    )
    .option("--no-auto-confirm", "Do not auto-confirm Cal.com bookings when paid")
    .option("--cancel-unpaid", "Cancel overdue unpaid invoices and decline their bookings", false)
    .action(
      async (
        opts: {
          eventTypeId?: string;
          eventSlug?: string;
          duration?: string;
          price?: string;
          destinationAccountId?: string;
          sendNow: boolean;
          autoConfirm: boolean;
          cancelUnpaid: boolean;
        },
        cmd: Command,
      ) => {
        const { globals, config, calcom, mercury, statePath } = getContext(cmd);
        const sessionConfig = {
          ...config.sessions,
          eventTypeId:
            opts.eventTypeId !== undefined
              ? parsePositiveInt(opts.eventTypeId, "--event-type-id")
              : config.sessions.eventTypeId,
          eventTypeSlug: opts.eventSlug ?? config.sessions.eventTypeSlug,
          durationMinutes:
            opts.duration !== undefined
              ? parsePositiveInt(opts.duration, "--duration")
              : config.sessions.durationMinutes,
          priceUsd:
            opts.price !== undefined
              ? parsePositiveNumber(opts.price, "--price")
              : config.sessions.priceUsd,
        };

        const destinationAccountId =
          opts.destinationAccountId ?? config.mercury.destinationAccountId;

        if (globals.dryRun) {
          logger.info("Running session sync in DRY-RUN mode (no external changes will be made).");
        }

        const summary = await syncPaidSessions({
          calcom,
          mercury,
          sessionConfig,
          destinationAccountId,
          statePath,
          dryRun: globals.dryRun,
          sendNow: opts.sendNow,
          autoConfirm: opts.autoConfirm,
          cancelUnpaid: opts.cancelUnpaid,
        });

        if (globals.json) {
          writeJson(summary);
          return;
        }
        printSyncSummary(summary);
      },
    );

  sessions
    .command("invoice")
    .description("Manually create a Mercury ACH invoice for a specific Cal.com booking UID")
    .argument("<bookingUid>", "Cal.com booking UID")
    .option("--price <amount>", "Session fee in USD (overrides config)")
    .option("--due-date <date>", "Override invoice due date (YYYY-MM-DD)")
    .option("--customer-id <id>", "Use an existing Mercury customer ID")
    .option("--destination-account-id <id>", "Mercury checking account ID (overrides config)")
    .option("--send-now", "Send Mercury invoice email immediately", false)
    .action(
      async (
        bookingUid: string,
        opts: {
          price?: string;
          dueDate?: string;
          customerId?: string;
          destinationAccountId?: string;
          sendNow: boolean;
        },
        cmd: Command,
      ) => {
        const { globals, config, calcom, mercury, statePath } = getContext(cmd);
        const ledger = loadSessionLedger(statePath);
        const booking = await calcom.getBooking(bookingUid);

        const result = await invoiceBooking(booking, ledger, {
          mercury,
          sessionConfig: config.sessions,
          destinationAccountId: opts.destinationAccountId ?? config.mercury.destinationAccountId,
          customerIdOverride: opts.customerId,
          amountOverride:
            opts.price !== undefined ? parsePositiveNumber(opts.price, "--price") : undefined,
          dueDateOverride: opts.dueDate ? IsoDateSchema.parse(opts.dueDate) : undefined,
          sendNow: opts.sendNow,
          dryRun: globals.dryRun,
        });

        if (!(globals.dryRun || result.alreadyTracked)) {
          saveSessionLedger(statePath, ledger);
        }

        if (globals.json) {
          writeJson({ dryRun: globals.dryRun, ...result });
          return;
        }
        if (result.alreadyTracked) {
          writeStdout(
            `Booking ${bookingUid} is already tracked as invoice ${result.entry.invoiceNumber} (${result.entry.status}).`,
          );
          return;
        }
        writeStdout(
          `${globals.dryRun ? "[DRY-RUN] Would invoice" : "Invoiced"} ${bookingUid} -> ${result.entry.invoiceNumber} (${formatUsd(result.entry.amountUsd)}, due ${result.entry.dueDate})`,
        );
      },
    );

  sessions
    .command("reconcile")
    .description("Check payment status for invoiced sessions and auto-confirm paid bookings")
    .option("--no-auto-confirm", "Report paid invoices without confirming on Cal.com")
    .option("--cancel-unpaid", "Cancel overdue unpaid invoices and decline their bookings", false)
    .action(async (opts: { autoConfirm: boolean; cancelUnpaid: boolean }, cmd: Command) => {
      const { globals, calcom, mercury, statePath } = getContext(cmd);
      const ledger = loadSessionLedger(statePath);
      const result = await reconcileSessions(ledger, {
        calcom,
        mercury,
        autoConfirm: opts.autoConfirm,
        cancelUnpaid: opts.cancelUnpaid,
        dryRun: globals.dryRun,
      });
      if (!globals.dryRun) {
        saveSessionLedger(statePath, ledger);
      }
      if (globals.json) {
        writeJson({ dryRun: globals.dryRun, ...result });
        return;
      }
      writeStdout(
        `${globals.dryRun ? "[DRY-RUN] " : ""}Reconciled sessions: ${result.confirmed.length} confirmed, ${result.stillPending.length} pending, ${result.cancelledUnpaid.length} cancelled.`,
      );
    });

  sessions
    .command("status")
    .description("List tracked paid sessions from the local ledger")
    .option("--status <status>", "Filter by status (invoiced, paid, confirmed, cancelled)")
    .action((opts: { status?: string }, cmd: Command) => {
      const { globals, statePath } = getContext(cmd);
      const ledger = loadSessionLedger(statePath);
      const all = Object.values(ledger.entries);
      const filtered = opts.status ? all.filter((e) => e.status === opts.status) : all;

      if (globals.json) {
        writeJson({ statePath, count: filtered.length, entries: filtered });
        return;
      }
      if (filtered.length === 0) {
        writeStdout(`No tracked sessions found (ledger: ${statePath}).`);
        return;
      }
      writeStdout(`Tracked Sessions (${filtered.length}) [ledger: ${statePath}]:`);
      for (const e of filtered) {
        writeStdout(
          `  • ${e.bookingUid} | ${e.status.padEnd(9)} | ${e.invoiceNumber} | ${formatUsd(e.amountUsd)} (paid ${formatUsd(e.paidAmountUsd)}) | Due: ${e.dueDate} | ${e.attendeeEmail}`,
        );
      }
    });

  sessions
    .command("cancel")
    .description("Cancel a session's Mercury invoice and decline its Cal.com booking")
    .argument("<bookingUid>", "Cal.com booking UID")
    .option("--reason <reason>", "Reason for cancellation")
    .action(async (bookingUid: string, opts: { reason?: string }, cmd: Command) => {
      const { globals, calcom, mercury, statePath } = getContext(cmd);
      const result = await cancelTrackedSession(bookingUid, {
        calcom,
        mercury,
        statePath,
        reason: opts.reason,
        dryRun: globals.dryRun,
      });
      if (globals.json) {
        writeJson(result);
        return;
      }
      const invoiceSuffix = result.mercuryInvoiceId ? ` (invoice ${result.mercuryInvoiceId})` : "";
      const verb = result.dryRun ? "[DRY-RUN] Would cancel" : "Cancelled";
      writeStdout(`${verb} session ${result.bookingUid}${invoiceSuffix}.`);
    });

  return sessions;
}
