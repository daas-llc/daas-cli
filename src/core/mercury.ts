import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type CreateInvoiceOptions,
  EmailSchema,
  type InvoicePayload,
  InvoicePayloadSchema,
  IsoDateSchema,
  type LedgerSummary,
  type MercuryCustomer,
  MercuryCustomerSchema,
  type MercuryInvoice,
  MercuryInvoiceSchema,
  type MercuryPayment,
  MercuryPaymentSchema,
} from "../types/index.js";
import { AuthOrPlanError, CliError, ValidationError } from "../utils/errors.js";
import {
  type BinaryRunner,
  type ExecResult,
  runBinaryAsync,
  runWithBackoff,
} from "../utils/exec.js";
import { parseJsonObject, parseJsonRecords } from "../utils/jsonStream.js";
import { csvEscape } from "../utils/redact.js";

export type { CreateInvoiceOptions, LedgerSummary };

export const MERCURY_NATIVE_WEBHOOK_EVENT_TYPES = [
  "transaction.created",
  "transaction.updated",
  "checkingAccount.balance.updated",
  "savingsAccount.balance.updated",
  "treasuryAccount.balance.updated",
  "investmentAccount.balance.updated",
  "creditAccount.balance.updated",
  "approvalRequest.created",
  "approvalRequest.updated",
] as const;

export interface MercuryClientOptions {
  binary?: string;
  runner?: BinaryRunner;
  timeoutMs?: number;
}

export function resolveMercuryBinary(configuredBinary?: string): string {
  if (configuredBinary && existsSync(configuredBinary)) {
    return configuredBinary;
  }
  const envOverride = process.env.DAAS_MERCURY_BIN ?? process.env.MERCURY_BIN;
  if (envOverride && existsSync(envOverride)) {
    return envOverride;
  }
  const localBin = join(homedir(), ".local", "bin", "mercury");
  if (existsSync(localBin)) {
    return localBin;
  }
  return configuredBinary || "mercury";
}

export function isMercuryPlanOrAuthError(message: string): boolean {
  const lower = message.toLowerCase();
  return [
    "401",
    "402",
    "403",
    "unauthorized",
    "not logged in",
    "mercury plus",
    "upgrade",
    "not available on your plan",
  ].some((token) => lower.includes(token));
}

function resolveInvoiceParties(
  payload: InvoicePayload,
  opts: CreateInvoiceOptions,
): { customerId: string; destAccountId: string } {
  const customerId = (opts.customerId ?? payload.customer_id ?? "").trim();
  const destAccountId = (opts.destinationAccountId ?? payload.destination_account_id ?? "").trim();
  if (!customerId) {
    throw new ValidationError(
      "Missing customer ID.",
      "Pass --customer-id or set customer_id in the payload. Run `mercury customers list`.",
    );
  }
  if (!destAccountId) {
    throw new ValidationError(
      "Missing destination account ID.",
      "Pass --destination-account-id, set DAAS_MERCURY_ACCOUNT_ID, or run `mercury accounts list`.",
    );
  }
  return { customerId, destAccountId };
}

function appendOptionalInvoiceArgs(
  args: string[],
  payload: InvoicePayload,
  opts: CreateInvoiceOptions,
): void {
  const optionalPairs: [string, string | undefined][] = [
    ["--payer-memo", payload.payer_memo],
    ["--internal-note", payload.internal_note],
    ["--po-number", payload.po_number],
    ["--service-period-start-date", payload.service_period_start],
    ["--service-period-end-date", payload.service_period_end],
  ];
  for (const [flag, value] of optionalPairs) {
    if (value) args.push(flag, value);
  }
  for (const cc of payload.cc_emails ?? []) {
    args.push("--cc-email", cc);
  }
  for (const item of payload.line_items) {
    args.push(
      "--line-item",
      JSON.stringify({ name: item.name, unitPrice: item.unitPrice, quantity: item.quantity }),
    );
  }
  // Free-tier-safe defaults: virtual account ACH transfer ($0 fees)
  if (opts.useRealAccountNumber) args.push("--use-real-account-number");
  if (opts.enableAchDebit) args.push("--ach-debit-enabled");
  if (opts.enableCard) args.push("--credit-card-enabled");
}

/**
 * Validate an invoice payload with Zod and build explicit Mercury CLI args.
 * Defaults to Free-tier-safe virtual-account ACH transfer ($0 fees) and DontSend.
 */
export function buildCreateInvoiceArgs(
  rawPayload: InvoicePayload,
  opts: CreateInvoiceOptions = {},
): string[] {
  const parsed = InvoicePayloadSchema.safeParse(rawPayload);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "payload"}: ${issue.message}`)
      .join("; ");
    throw new ValidationError(`Invalid invoice payload: ${details}`);
  }
  const payload = parsed.data;
  const { customerId, destAccountId } = resolveInvoiceParties(payload, opts);
  const sendOption = opts.sendNow ? "SendNow" : (payload.send_email_option ?? "DontSend");
  const args: string[] = [
    "invoices",
    "create",
    "--customer-id",
    customerId,
    "--destination-account-id",
    destAccountId,
    "--invoice-date",
    payload.invoice_date,
    "--due-date",
    payload.due_date,
    "--currency-code",
    payload.currency_code,
    "--invoice-number",
    payload.invoice_number,
    "--send-email-option",
    sendOption,
  ];
  appendOptionalInvoiceArgs(args, payload, opts);
  return args;
}

export function buildLedgerCsvs(
  transactions: Record<string, unknown>[],
  taxReserveRate = 0.3,
): LedgerSummary {
  const revLines = ["TxDate,MercuryTxId,Counterparty,GrossUsd,TaxReserveUsd,Status,Note"];
  const expLines = ["TxDate,MercuryTxId,Vendor,Category,AmountUsd,Status,Note"];

  let grossInflows = 0;
  let totalOutflows = 0;

  for (const tx of transactions) {
    const amount = Number(tx.amount ?? 0);
    if (!Number.isFinite(amount)) continue;
    const rawDate = String(tx.postedAt ?? tx.createdAt ?? "");
    const dateStr = rawDate.slice(0, 10);
    const id = String(tx.id ?? "");
    const counterparty = String(tx.counterpartyName ?? tx.bankDescription ?? "");
    const status = String(tx.status ?? "");
    const note = String(tx.note ?? "");
    const category = String(tx.mercuryCategory ?? "Uncategorized");

    if (amount >= 0) {
      grossInflows += amount;
      revLines.push(
        [
          dateStr,
          id,
          counterparty,
          amount.toFixed(2),
          (amount * taxReserveRate).toFixed(2),
          status,
          note,
        ]
          .map(csvEscape)
          .join(","),
      );
    } else {
      const absAmt = Math.abs(amount);
      totalOutflows += absAmt;
      expLines.push(
        [dateStr, id, counterparty, category, absAmt.toFixed(2), status, note]
          .map(csvEscape)
          .join(","),
      );
    }
  }

  const netCashFlow = grossInflows - totalOutflows;
  const recommendedTaxReserve = Math.max(0, netCashFlow * taxReserveRate);

  return {
    count: transactions.length,
    grossInflows,
    totalOutflows,
    netCashFlow,
    recommendedTaxReserve,
    revenueCsv: `${revLines.join("\n")}\n`,
    expenseCsv: `${expLines.join("\n")}\n`,
  };
}

export function sumPaymentAmounts(payments: readonly MercuryPayment[]): number {
  let total = 0;
  for (const payment of payments) {
    const val = typeof payment.amount === "number" ? payment.amount : Number(payment.amount ?? 0);
    if (Number.isFinite(val) && val > 0) {
      total += val;
    }
  }
  return Math.round(total * 100) / 100;
}

/**
 * Minimal internal client wrapping only the Mercury CLI calls required by
 * `daas sessions` and `daas mercury` value-add workflows.
 */
export class MercuryClient {
  private readonly binary: string;
  private readonly runner: BinaryRunner;
  private readonly timeoutMs: number;

  constructor(options: MercuryClientOptions = {}) {
    this.binary = resolveMercuryBinary(options.binary);
    this.runner = options.runner ?? runBinaryAsync;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  private async exec(
    args: readonly string[],
    options: { formatJson?: boolean } = {},
  ): Promise<ExecResult> {
    const fullArgs = options.formatJson ? ["--format", "json", ...args] : [...args];
    const res = await runWithBackoff(() =>
      this.runner(this.binary, fullArgs, { timeoutMs: this.timeoutMs }),
    );
    if (res.error) {
      throw new CliError(`Failed to run '${this.binary}': ${res.error.message}`, {
        hint: "Install the official Mercury CLI and authenticate via `mercury login`.",
        cause: res.error,
      });
    }
    if (res.status !== 0) {
      const combined = `${res.stderr}\n${res.stdout}`.trim();
      if (isMercuryPlanOrAuthError(combined)) {
        throw new AuthOrPlanError(
          combined || "Mercury authentication or plan error.",
          "Authenticate via `mercury login`. For $0 Free-tier invoicing, omit --enable-ach-debit and --enable-card.",
        );
      }
      throw new CliError(combined || `mercury exited with status ${res.status}`);
    }
    return res;
  }

  async listCustomers(): Promise<MercuryCustomer[]> {
    const res = await this.exec(["customers", "list"], { formatJson: true });
    return parseJsonRecords(res.stdout).map((rec) => MercuryCustomerSchema.parse(rec));
  }

  async findCustomerByEmail(email: string): Promise<MercuryCustomer | undefined> {
    const normalized = email.trim().toLowerCase();
    const customers = await this.listCustomers();
    return customers.find((c) => c.email?.trim().toLowerCase() === normalized);
  }

  async createCustomer(name: string, email: string): Promise<MercuryCustomer> {
    const cleanName = name.trim();
    if (!cleanName) throw new ValidationError("Customer name is required.");
    const cleanEmail = EmailSchema.parse(email);
    const res = await this.exec(
      ["customers", "create", "--name", cleanName, "--email", cleanEmail],
      { formatJson: true },
    );
    const obj = parseJsonObject(res.stdout) ?? parseJsonRecords(res.stdout)[0];
    if (!obj) {
      throw new CliError("Mercury returned an empty response when creating customer.");
    }
    return MercuryCustomerSchema.parse(obj);
  }

  async listInvoices(limit = 25): Promise<MercuryInvoice[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new ValidationError("Invoice limit must be an integer between 1 and 1000.");
    }
    const res = await this.exec(["invoices", "list", "--limit", String(limit)], {
      formatJson: true,
    });
    return parseJsonRecords(res.stdout).map((rec) => MercuryInvoiceSchema.parse(rec));
  }

  async getInvoice(invoiceId: string): Promise<MercuryInvoice> {
    const id = invoiceId.trim();
    if (!id) throw new ValidationError("Invoice ID is required.");
    const res = await this.exec(["invoices", "get", "--invoice-id", id], { formatJson: true });
    const obj = parseJsonObject(res.stdout) ?? parseJsonRecords(res.stdout)[0];
    if (!obj) {
      throw new CliError(`Mercury returned no data for invoice '${id}'.`);
    }
    return MercuryInvoiceSchema.parse(obj);
  }

  async createInvoice(
    payload: InvoicePayload,
    opts: CreateInvoiceOptions = {},
  ): Promise<MercuryInvoice> {
    const args = buildCreateInvoiceArgs(payload, opts);
    const res = await this.exec(args, { formatJson: true });
    const obj = parseJsonObject(res.stdout) ?? parseJsonRecords(res.stdout)[0];
    if (!obj) {
      throw new CliError("Mercury returned an empty response when creating invoice.");
    }
    return MercuryInvoiceSchema.parse(obj);
  }

  async cancelInvoice(invoiceId: string): Promise<string> {
    const id = invoiceId.trim();
    if (!id) throw new ValidationError("Invoice ID is required.");
    const res = await this.exec(["invoices", "cancel", "--invoice-id", id], { formatJson: true });
    return res.stdout.trim();
  }

  async getInvoicePayments(invoiceId: string): Promise<MercuryPayment[]> {
    const id = invoiceId.trim();
    if (!id) throw new ValidationError("Invoice ID is required.");
    const res = await this.exec(["invoices", "retrieve-payments", "--invoice-id", id], {
      formatJson: true,
    });
    return parseJsonRecords(res.stdout).map((rec) => MercuryPaymentSchema.parse(rec));
  }

  async listTransactions(
    opts: { start?: string; end?: string; limit?: number } = {},
  ): Promise<Record<string, unknown>[]> {
    const args: string[] = ["transactions", "list", "--order", "desc"];
    if (opts.start) args.push("--start", IsoDateSchema.parse(opts.start));
    if (opts.end) args.push("--end", IsoDateSchema.parse(opts.end));
    if (opts.limit !== undefined) {
      if (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > 1000) {
        throw new ValidationError("Transaction limit must be an integer between 1 and 1000.");
      }
      args.push("--limit", String(opts.limit));
    }
    const res = await this.exec(args, { formatJson: true });
    return parseJsonRecords(res.stdout);
  }
}
