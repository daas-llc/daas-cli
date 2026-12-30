import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type CalcomBooking,
  type InvoicePayload,
  type SessionInvoicingConfig,
  type SessionLedger,
  type SessionLedgerEntry,
  SessionLedgerSchema,
} from "../types/index.js";
import { getDefaultStatePath } from "../utils/config.js";
import { CliError, ValidationError } from "../utils/errors.js";
import { assertNotSymlink, writeFileAtomic } from "../utils/fs.js";
import {
  type CalcomClient,
  getBookingDurationMinutes,
  getBookingEnd,
  getBookingStart,
  getPrimaryAttendee,
} from "./calcom.js";
import { type MercuryClient, sumPaymentAmounts } from "./mercury.js";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function createEmptyLedger(): SessionLedger {
  return { version: 1, entries: {} };
}

export function resolveStatePath(configured?: string): string {
  return configured ? resolve(configured) : getDefaultStatePath();
}

export function loadSessionLedger(filePath: string): SessionLedger {
  if (!existsSync(filePath)) {
    return createEmptyLedger();
  }
  assertNotSymlink(filePath);
  const raw = readFileSync(filePath, "utf8");
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (err) {
    throw new ValidationError(
      `Invalid JSON in session ledger '${filePath}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const validated = SessionLedgerSchema.safeParse(parsedJson);
  if (!validated.success) {
    const details = validated.error.issues
      .map((i) => `${i.path.join(".") || "ledger"}: ${i.message}`)
      .join("; ");
    throw new ValidationError(`Invalid session ledger '${filePath}': ${details}`);
  }
  return validated.data;
}

export function saveSessionLedger(filePath: string, ledger: SessionLedger): void {
  const validated = SessionLedgerSchema.parse(ledger);
  writeFileAtomic(filePath, `${JSON.stringify(validated, null, 2)}\n`, {
    fileMode: 0o600,
    dirMode: 0o700,
  });
}

/**
 * Generate a deterministic, collision-resistant Mercury invoice number from a booking UID.
 */
export function buildSessionInvoiceNumber(
  prefix: string,
  bookingUid: string,
  dateIso: string,
): string {
  const yyyymmdd = dateIso.slice(0, 10).replaceAll("-", "");
  const cleanUid = bookingUid
    .replaceAll(/[^A-Za-z0-9]/g, "")
    .toUpperCase()
    .slice(0, 8);
  return `${prefix}-${yyyymmdd}-${cleanUid || "BOOKING"}`;
}

/**
 * Compute invoice due date safely:
 *  - If session start is known, aim for `dueDaysBeforeSession` days before start,
 *    never earlier than `today`.
 *  - Otherwise default to `today + defaultDueDaysFromNow`.
 */
export function computeSessionDueDate(
  bookingStartIso: string | undefined,
  opts: { dueDaysBeforeSession: number; defaultDueDaysFromNow: number; now?: Date },
): string {
  const now = opts.now ?? new Date();
  const todayIso = now.toISOString().slice(0, 10);
  const todayMs = Date.parse(`${todayIso}T00:00:00Z`);

  if (!bookingStartIso) {
    return new Date(todayMs + opts.defaultDueDaysFromNow * MS_PER_DAY).toISOString().slice(0, 10);
  }

  const startMs = Date.parse(bookingStartIso);
  if (!Number.isFinite(startMs)) {
    return new Date(todayMs + opts.defaultDueDaysFromNow * MS_PER_DAY).toISOString().slice(0, 10);
  }

  const targetMs = startMs - opts.dueDaysBeforeSession * MS_PER_DAY;
  const clampedMs = Math.max(todayMs, targetMs);
  return new Date(clampedMs).toISOString().slice(0, 10);
}

export function bookingMatchesSessionFilter(
  booking: CalcomBooking,
  filter: { eventTypeId?: number; eventTypeSlug?: string; durationMinutes?: number },
): boolean {
  if (filter.eventTypeId !== undefined) {
    const id = booking.eventTypeId ?? booking.eventType?.id;
    if (id !== filter.eventTypeId) return false;
  }
  if (filter.eventTypeSlug) {
    const slug = booking.eventType?.slug;
    if (!slug || slug.toLowerCase() !== filter.eventTypeSlug.toLowerCase()) return false;
  }
  if (filter.durationMinutes !== undefined) {
    const duration = getBookingDurationMinutes(booking);
    if (duration !== undefined && duration !== filter.durationMinutes) return false;
  }
  return true;
}

export interface SessionSyncSummary {
  dryRun: boolean;
  scannedBookings: number;
  invoiced: Array<{
    bookingUid: string;
    attendeeEmail: string;
    invoiceNumber: string;
    mercuryInvoiceId: string;
    amountUsd: number;
    dueDate: string;
    customerCreated: boolean;
  }>;
  skippedAlreadyTracked: string[];
  skippedInvalid: Array<{ bookingUid: string; reason: string }>;
  confirmed: Array<{ bookingUid: string; invoiceNumber: string; paidAmountUsd: number }>;
  stillPending: Array<{
    bookingUid: string;
    invoiceNumber: string;
    dueDate: string;
    paidAmountUsd: number;
  }>;
  cancelledUnpaid: Array<{ bookingUid: string; invoiceNumber: string; dueDate: string }>;
}

export interface SessionWorkflowOptions {
  calcom: CalcomClient;
  mercury: MercuryClient;
  sessionConfig: SessionInvoicingConfig;
  destinationAccountId?: string;
  statePath: string;
  dryRun?: boolean;
  sendNow?: boolean;
  autoConfirm?: boolean;
  cancelUnpaid?: boolean;
  now?: Date;
}

async function resolveMercuryCustomer(opts: {
  mercury: MercuryClient;
  attendee: { name: string; email: string };
  customerIdOverride?: string;
  dryRun?: boolean;
}): Promise<{ customerId: string; customerCreated: boolean }> {
  const override = opts.customerIdOverride?.trim();
  if (override) return { customerId: override, customerCreated: false };
  if (opts.dryRun) {
    const existingCustomer = await safeFindCustomer(opts.mercury, opts.attendee.email);
    return {
      customerId: existingCustomer?.id ?? "<NEW_CUSTOMER_ID>",
      customerCreated: !existingCustomer,
    };
  }
  const existingCustomer = await opts.mercury.findCustomerByEmail(opts.attendee.email);
  if (existingCustomer) return { customerId: existingCustomer.id, customerCreated: false };
  const created = await opts.mercury.createCustomer(opts.attendee.name, opts.attendee.email);
  return { customerId: created.id, customerCreated: true };
}

function resolveSessionAmountAndAccount(
  destinationAccountId: string | undefined,
  amountOverride: number | undefined,
  defaultPriceUsd: number,
  dryRun?: boolean,
): { destAccountId: string; amountUsd: number } {
  const destAccountId = destinationAccountId?.trim() || (dryRun ? "<MERCURY_ACCOUNT_ID>" : "");
  if (!destAccountId) {
    throw new ValidationError(
      "Missing Mercury destination account ID.",
      "Pass --destination-account-id, set DAAS_MERCURY_ACCOUNT_ID, or add mercury.destinationAccountId to config.",
    );
  }
  const amountUsd = amountOverride ?? defaultPriceUsd;
  if (!Number.isFinite(amountUsd) || amountUsd <= 0) {
    throw new ValidationError(`Invalid session price '${amountUsd}'. Expected positive amount.`);
  }
  return { destAccountId, amountUsd };
}

/**
 * Invoice a single Cal.com booking in Mercury (idempotent via ledger).
 */
export async function invoiceBooking(
  booking: CalcomBooking,
  ledger: SessionLedger,
  opts: {
    mercury: MercuryClient;
    sessionConfig: SessionInvoicingConfig;
    destinationAccountId?: string;
    customerIdOverride?: string;
    amountOverride?: number;
    dueDateOverride?: string;
    sendNow?: boolean;
    dryRun?: boolean;
    now?: Date;
  },
): Promise<{
  entry: SessionLedgerEntry;
  customerCreated: boolean;
  alreadyTracked: boolean;
}> {
  const existing = ledger.entries[booking.uid];
  if (existing) {
    return { entry: existing, customerCreated: false, alreadyTracked: true };
  }
  const attendee = getPrimaryAttendee(booking);
  if (!attendee) {
    throw new ValidationError(`Booking '${booking.uid}' has no attendee email address.`);
  }
  const { destAccountId, amountUsd } = resolveSessionAmountAndAccount(
    opts.destinationAccountId,
    opts.amountOverride,
    opts.sessionConfig.priceUsd,
    opts.dryRun,
  );

  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const todayIso = nowIso.slice(0, 10);
  const start = getBookingStart(booking);
  const end = getBookingEnd(booking);
  const dueDate =
    opts.dueDateOverride ??
    computeSessionDueDate(start, {
      dueDaysBeforeSession: opts.sessionConfig.dueDaysBeforeSession,
      defaultDueDaysFromNow: opts.sessionConfig.defaultDueDaysFromNow,
      now,
    });
  const invoiceNumber = buildSessionInvoiceNumber(
    opts.sessionConfig.invoicePrefix,
    booking.uid,
    todayIso,
  );
  const sessionDateLabel = start ? start.slice(0, 10) : todayIso;
  const payload: InvoicePayload = {
    invoice_number: invoiceNumber,
    client_name: attendee.name,
    client_email: attendee.email,
    invoice_date: todayIso,
    due_date: dueDate,
    currency_code: opts.sessionConfig.currencyCode,
    payer_memo: [
      opts.sessionConfig.payerMemo ??
        "Thank you for booking! Your session will be confirmed on Cal.com once ACH payment is received.",
      `Booking ref: ${booking.uid}`,
    ].join(" — "),
    internal_note: `calcom_booking_uid=${booking.uid}`,
    send_email_option: opts.sendNow ? "SendNow" : opts.sessionConfig.sendEmailOption,
    line_items: [
      {
        name: `${opts.sessionConfig.lineItemPrefix} (${sessionDateLabel})`,
        unitPrice: amountUsd.toFixed(2),
        quantity: 1,
      },
    ],
  };

  const { customerId, customerCreated } = await resolveMercuryCustomer({
    mercury: opts.mercury,
    attendee,
    customerIdOverride: opts.customerIdOverride,
    dryRun: opts.dryRun,
  });
  let mercuryInvoiceId = "<DRY_RUN_INVOICE_ID>";
  if (!opts.dryRun) {
    const invoice = await opts.mercury.createInvoice(payload, {
      customerId,
      destinationAccountId: destAccountId,
      sendNow: opts.sendNow,
    });
    mercuryInvoiceId = invoice.id;
  }

  const entry: SessionLedgerEntry = {
    bookingUid: booking.uid,
    eventTypeId: booking.eventTypeId ?? booking.eventType?.id,
    eventTypeSlug: booking.eventType?.slug,
    title: booking.title,
    start,
    end,
    attendeeName: attendee.name,
    attendeeEmail: attendee.email,
    mercuryCustomerId: customerId,
    mercuryInvoiceId,
    invoiceNumber,
    amountUsd,
    currencyCode: opts.sessionConfig.currencyCode,
    dueDate,
    status: "invoiced",
    paidAmountUsd: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  if (!opts.dryRun) {
    ledger.entries[booking.uid] = entry;
  }
  return { entry, customerCreated, alreadyTracked: false };
}

async function safeFindCustomer(
  mercury: MercuryClient,
  email: string,
): Promise<{ id: string } | undefined> {
  try {
    return await mercury.findCustomerByEmail(email);
  } catch {
    return undefined;
  }
}

async function reconcilePaidEntry(
  entry: SessionLedgerEntry,
  paidAmountUsd: number,
  opts: { calcom: CalcomClient; autoConfirm: boolean; dryRun?: boolean; nowIso: string },
): Promise<"confirmed" | "pending"> {
  if (!opts.dryRun) {
    entry.paidAmountUsd = paidAmountUsd;
    entry.status = "paid";
    entry.updatedAt = opts.nowIso;
  }
  if (!opts.autoConfirm) return "pending";
  if (!opts.dryRun) {
    await opts.calcom.confirmBooking(entry.bookingUid);
    entry.status = "confirmed";
    entry.confirmedAt = opts.nowIso;
    entry.updatedAt = opts.nowIso;
  }
  return "confirmed";
}

/**
 * Reconcile all tracked `invoiced` sessions against Mercury payments and invoice status.
 * Automatically confirms paid bookings on Cal.com and optionally cancels unpaid overdue ones.
 */
async function reconcileUnpaidEntry(
  entry: SessionLedgerEntry,
  isCancelledExternally: boolean,
  opts: { calcom: CalcomClient; mercury: MercuryClient; dryRun?: boolean; nowIso: string },
): Promise<{ bookingUid: string; invoiceNumber: string; dueDate: string }> {
  const reason = isCancelledExternally
    ? "Associated Mercury invoice was cancelled"
    : `Invoice ${entry.invoiceNumber} remained unpaid past due date ${entry.dueDate}`;
  if (!opts.dryRun) {
    if (!isCancelledExternally) await opts.mercury.cancelInvoice(entry.mercuryInvoiceId);
    await opts.calcom.declineBooking(entry.bookingUid, reason);
    entry.status = "cancelled";
    entry.cancelledAt = opts.nowIso;
    entry.cancelReason = reason;
    entry.updatedAt = opts.nowIso;
  }
  return {
    bookingUid: entry.bookingUid,
    invoiceNumber: entry.invoiceNumber,
    dueDate: entry.dueDate,
  };
}

async function reconcileSingleEntry(
  entry: SessionLedgerEntry,
  opts: {
    calcom: CalcomClient;
    mercury: MercuryClient;
    autoConfirm: boolean;
    cancelUnpaid: boolean;
    dryRun?: boolean;
    nowIso: string;
    todayIso: string;
  },
): Promise<
  | {
      kind: "confirmed";
      item: { bookingUid: string; invoiceNumber: string; paidAmountUsd: number };
    }
  | {
      kind: "pending";
      item: {
        bookingUid: string;
        invoiceNumber: string;
        dueDate: string;
        paidAmountUsd: number;
      };
    }
  | { kind: "cancelled"; item: { bookingUid: string; invoiceNumber: string; dueDate: string } }
> {
  const [invoice, payments] = await Promise.all([
    opts.mercury.getInvoice(entry.mercuryInvoiceId),
    opts.mercury.getInvoicePayments(entry.mercuryInvoiceId),
  ]);
  const paidTotal = sumPaymentAmounts(payments);
  const invoiceStatus = (invoice.status ?? "").toLowerCase();
  const isPaid =
    entry.status === "paid" || paidTotal >= entry.amountUsd - 0.009 || invoiceStatus === "paid";

  if (isPaid) {
    const paidAmountUsd = Math.max(paidTotal, entry.amountUsd);
    const outcome = await reconcilePaidEntry(entry, paidAmountUsd, opts);
    return outcome === "confirmed"
      ? {
          kind: "confirmed",
          item: { bookingUid: entry.bookingUid, invoiceNumber: entry.invoiceNumber, paidAmountUsd },
        }
      : {
          kind: "pending",
          item: {
            bookingUid: entry.bookingUid,
            invoiceNumber: entry.invoiceNumber,
            dueDate: entry.dueDate,
            paidAmountUsd,
          },
        };
  }

  const isCancelledExternally = invoiceStatus === "cancelled" || invoiceStatus === "void";
  if (opts.cancelUnpaid && (entry.dueDate < opts.todayIso || isCancelledExternally)) {
    return {
      kind: "cancelled",
      item: await reconcileUnpaidEntry(entry, isCancelledExternally, opts),
    };
  }
  if (!opts.dryRun) {
    entry.paidAmountUsd = paidTotal;
    entry.updatedAt = opts.nowIso;
  }
  return {
    kind: "pending",
    item: {
      bookingUid: entry.bookingUid,
      invoiceNumber: entry.invoiceNumber,
      dueDate: entry.dueDate,
      paidAmountUsd: paidTotal,
    },
  };
}

export async function reconcileSessions(
  ledger: SessionLedger,
  opts: {
    calcom: CalcomClient;
    mercury: MercuryClient;
    autoConfirm?: boolean;
    cancelUnpaid?: boolean;
    dryRun?: boolean;
    now?: Date;
  },
): Promise<{
  confirmed: Array<{ bookingUid: string; invoiceNumber: string; paidAmountUsd: number }>;
  stillPending: Array<{
    bookingUid: string;
    invoiceNumber: string;
    dueDate: string;
    paidAmountUsd: number;
  }>;
  cancelledUnpaid: Array<{ bookingUid: string; invoiceNumber: string; dueDate: string }>;
}> {
  const nowIso = (opts.now ?? new Date()).toISOString();
  const ctx = {
    calcom: opts.calcom,
    mercury: opts.mercury,
    autoConfirm: opts.autoConfirm ?? true,
    cancelUnpaid: opts.cancelUnpaid ?? false,
    dryRun: opts.dryRun,
    nowIso,
    todayIso: nowIso.slice(0, 10),
  };
  const confirmed: Array<{ bookingUid: string; invoiceNumber: string; paidAmountUsd: number }> = [];
  const stillPending: Array<{
    bookingUid: string;
    invoiceNumber: string;
    dueDate: string;
    paidAmountUsd: number;
  }> = [];
  const cancelledUnpaid: Array<{ bookingUid: string; invoiceNumber: string; dueDate: string }> = [];

  for (const entry of Object.values(ledger.entries)) {
    if (entry.status !== "invoiced" && entry.status !== "paid") continue;
    const outcome = await reconcileSingleEntry(entry, ctx);
    if (outcome.kind === "confirmed") confirmed.push(outcome.item);
    else if (outcome.kind === "cancelled") cancelledUnpaid.push(outcome.item);
    else stillPending.push(outcome.item);
  }

  return { confirmed, stillPending, cancelledUnpaid };
}

/**
 * Full end-to-end paid-session sync:
 *   1. Find unconfirmed Cal.com bookings matching the 60-min session filter.
 *   2. Create idempotent Mercury ACH invoices ($0 Free-tier safe).
 *   3. Check payment status of previously invoiced bookings and auto-confirm paid ones.
 */
export async function syncPaidSessions(opts: SessionWorkflowOptions): Promise<SessionSyncSummary> {
  const dryRun = Boolean(opts.dryRun);
  const ledger = loadSessionLedger(opts.statePath);
  const now = opts.now ?? new Date();

  const bookings = await opts.calcom.listBookings({
    status: "unconfirmed",
    eventTypeId: opts.sessionConfig.eventTypeId,
  });

  const matching = bookings.filter((b) =>
    bookingMatchesSessionFilter(b, {
      eventTypeId: opts.sessionConfig.eventTypeId,
      eventTypeSlug: opts.sessionConfig.eventTypeSlug,
      durationMinutes: opts.sessionConfig.durationMinutes,
    }),
  );

  const summary: SessionSyncSummary = {
    dryRun,
    scannedBookings: matching.length,
    invoiced: [],
    skippedAlreadyTracked: [],
    skippedInvalid: [],
    confirmed: [],
    stillPending: [],
    cancelledUnpaid: [],
  };

  for (const booking of matching) {
    if (ledger.entries[booking.uid]) {
      summary.skippedAlreadyTracked.push(booking.uid);
      continue;
    }
    try {
      const result = await invoiceBooking(booking, ledger, {
        mercury: opts.mercury,
        sessionConfig: opts.sessionConfig,
        destinationAccountId: opts.destinationAccountId,
        sendNow: opts.sendNow,
        dryRun,
        now,
      });
      summary.invoiced.push({
        bookingUid: result.entry.bookingUid,
        attendeeEmail: result.entry.attendeeEmail,
        invoiceNumber: result.entry.invoiceNumber,
        mercuryInvoiceId: result.entry.mercuryInvoiceId,
        amountUsd: result.entry.amountUsd,
        dueDate: result.entry.dueDate,
        customerCreated: result.customerCreated,
      });
    } catch (err) {
      summary.skippedInvalid.push({
        bookingUid: booking.uid,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const reconciled = await reconcileSessions(ledger, {
    calcom: opts.calcom,
    mercury: opts.mercury,
    autoConfirm: opts.autoConfirm ?? opts.sessionConfig.autoConfirmOnPaid,
    cancelUnpaid: opts.cancelUnpaid ?? false,
    dryRun,
    now,
  });

  summary.confirmed = reconciled.confirmed;
  summary.stillPending = reconciled.stillPending;
  summary.cancelledUnpaid = reconciled.cancelledUnpaid;

  if (!dryRun) {
    saveSessionLedger(opts.statePath, ledger);
  }

  return summary;
}

/**
 * Cancel a tracked session in both Mercury (invoice) and Cal.com (booking).
 */
export async function cancelTrackedSession(
  bookingUid: string,
  opts: {
    calcom: CalcomClient;
    mercury: MercuryClient;
    statePath: string;
    reason?: string;
    dryRun?: boolean;
    now?: Date;
  },
): Promise<{ bookingUid: string; mercuryInvoiceId?: string; dryRun: boolean; status: string }> {
  const uid = bookingUid.trim();
  if (!uid) throw new ValidationError("Booking UID is required.");
  const ledger = loadSessionLedger(opts.statePath);
  const entry = ledger.entries[uid];
  const reason = opts.reason?.trim() || "Session cancelled";
  const nowIso = (opts.now ?? new Date()).toISOString();

  if (opts.dryRun) {
    return {
      bookingUid: uid,
      mercuryInvoiceId: entry?.mercuryInvoiceId,
      dryRun: true,
      status: "would-cancel",
    };
  }

  if (entry && entry.status !== "cancelled") {
    try {
      await opts.mercury.cancelInvoice(entry.mercuryInvoiceId);
    } catch (err) {
      throw new CliError(
        `Failed to cancel Mercury invoice '${entry.mercuryInvoiceId}': ${err instanceof Error ? err.message : String(err)}`,
        { hint: "Check invoice status with `daas mercury invoices list` before retrying." },
      );
    }
  }

  await opts.calcom.declineBooking(uid, reason);

  if (entry) {
    entry.status = "cancelled";
    entry.cancelledAt = nowIso;
    entry.cancelReason = reason;
    entry.updatedAt = nowIso;
    saveSessionLedger(opts.statePath, ledger);
  }

  return {
    bookingUid: uid,
    mercuryInvoiceId: entry?.mercuryInvoiceId,
    dryRun: false,
    status: "cancelled",
  };
}
