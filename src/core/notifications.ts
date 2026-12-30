import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import {
  type DiscordEmbed,
  type DiscordWebhookPayload,
  type MercuryInvoice,
  type MercuryNotificationInvoiceSnapshot,
  type MercuryNotificationState,
  MercuryNotificationStateSchema,
  type NotificationEvent,
  type NotificationHandler,
} from "../types/index.js";
import { getDefaultNotificationStatePath } from "../utils/config.js";
import { ValidationError } from "../utils/errors.js";
import { assertNotSymlink, writeFileAtomic } from "../utils/fs.js";
import { formatUsd } from "../utils/redact.js";
import { buildDiscordPayload, sendDiscordWebhook } from "./discord.js";

export type { NotificationEvent, NotificationHandler };

// ---------------------------------------------------------------------------
// Extensible Notification Event Registry
// ---------------------------------------------------------------------------

/**
 * Registry mapping event types (e.g. `invoice.sent`, `invoice.paid`) to Discord formatters.
 * Adding support for a new Mercury event in the future only requires calling `.register(...)`.
 */
export class NotificationRegistry {
  private readonly handlers = new Map<string, NotificationHandler>();

  register<T = Record<string, unknown>>(handler: NotificationHandler<T>): this {
    this.handlers.set(handler.eventType, handler as unknown as NotificationHandler);
    return this;
  }

  has(eventType: string): boolean {
    return this.handlers.has(eventType);
  }

  get(eventType: string): NotificationHandler | undefined {
    return this.handlers.get(eventType) ?? this.handlers.get("*");
  }

  list(): Array<{ eventType: string; description: string }> {
    return Array.from(this.handlers.values())
      .filter((h) => h.eventType !== "*")
      .map((h) => ({ eventType: h.eventType, description: h.description }));
  }

  formatForDiscord(
    event: NotificationEvent,
    opts: { mentionUserId?: string; username?: string } = {},
  ): DiscordWebhookPayload {
    const handler = this.get(event.type);
    const embed: DiscordEmbed = handler
      ? handler.toDiscordEmbed(event)
      : {
          title: `Mercury Event: ${event.type}`,
          description: `Received event \`${event.type}\` from \`${event.source}\`.`,
          color: 0x64748b,
          timestamp: event.occurredAt,
          footer: { text: "daas-cli · Mercury" },
        };

    return buildDiscordPayload({
      mentionUserId: opts.mentionUserId,
      username: opts.username ?? "Mercury",
      embeds: [embed],
    });
  }
}

export function extractInvoiceAmount(invoice: MercuryInvoice): number | undefined {
  const raw = invoice.totalAmount ?? invoice.amount;
  if (raw === undefined || raw === null) return undefined;
  const n = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export function getInvoiceDisplayStatus(invoice: MercuryInvoice): string | undefined {
  const raw = (invoice as Record<string, unknown>).displayStatus;
  return typeof raw === "string" ? raw : undefined;
}

function buildInvoiceFields(data: Record<string, unknown>): NonNullable<DiscordEmbed["fields"]> {
  const fields: NonNullable<DiscordEmbed["fields"]> = [];
  const invoiceNumber = data.invoiceNumber ?? data.invoiceId;
  if (invoiceNumber) fields.push({ name: "Invoice", value: String(invoiceNumber), inline: true });
  if (data.amount !== undefined) {
    fields.push({ name: "Amount", value: formatUsd(data.amount), inline: true });
  }
  if (data.dueDate) fields.push({ name: "Due Date", value: String(data.dueDate), inline: true });
  if (data.status) fields.push({ name: "Status", value: String(data.status), inline: true });
  if (data.customerName || data.customerEmail) {
    const who = [data.customerName, data.customerEmail ? `<${data.customerEmail}>` : ""]
      .filter(Boolean)
      .join(" ");
    fields.push({ name: "Customer", value: who, inline: false });
  }
  if (data.invoiceId)
    fields.push({ name: "Mercury ID", value: `\`${String(data.invoiceId)}\``, inline: false });
  return fields;
}

/**
 * Create the default Mercury notification registry.
 * Add future event types (e.g. `invoice.partiallyPaid`, `invoice.refunded`, etc.) right here
 * or call `registry.register(...)` at runtime.
 */
export function createDefaultMercuryRegistry(): NotificationRegistry {
  const registry = new NotificationRegistry();

  registry.register({
    eventType: "invoice.sent",
    description: "Mercury AR invoice was sent (status moved to open/unpaid or sent via SendNow)",
    toDiscordEmbed: (event) => ({
      title: `Invoice Sent: ${String(event.data.invoiceNumber ?? event.data.invoiceId ?? "Invoice")}`,
      color: 0x3b82f6,
      timestamp: event.occurredAt,
      fields: buildInvoiceFields(event.data),
      footer: { text: `daas-cli · ${event.source}` },
    }),
  });

  registry.register({
    eventType: "invoice.paid",
    description: "Mercury AR invoice was paid",
    toDiscordEmbed: (event) => ({
      title: `Invoice Paid: ${String(event.data.invoiceNumber ?? event.data.invoiceId ?? "Invoice")}`,
      color: 0x16a34a,
      timestamp: event.occurredAt,
      fields: buildInvoiceFields(event.data),
      footer: { text: `daas-cli · ${event.source}` },
    }),
  });

  registry.register({
    eventType: "invoice.cancelled",
    description: "Mercury AR invoice was cancelled or voided",
    toDiscordEmbed: (event) => ({
      title: `Invoice Cancelled: ${String(event.data.invoiceNumber ?? event.data.invoiceId ?? "Invoice")}`,
      color: 0xef4444,
      timestamp: event.occurredAt,
      fields: buildInvoiceFields(event.data),
      footer: { text: `daas-cli · ${event.source}` },
    }),
  });

  registry.register({
    eventType: "invoice.overdue",
    description: "Mercury AR invoice passed its due date without full payment",
    toDiscordEmbed: (event) => ({
      title: `Invoice Overdue: ${String(event.data.invoiceNumber ?? event.data.invoiceId ?? "Invoice")}`,
      color: 0xf59e0b,
      timestamp: event.occurredAt,
      fields: buildInvoiceFields(event.data),
      footer: { text: `daas-cli · ${event.source}` },
    }),
  });

  registry.register({
    eventType: "transaction.created",
    description: "New Mercury bank transaction created (native Mercury webhook)",
    toDiscordEmbed: (event) => {
      const patch = (event.data.mergePatch ?? event.data) as Record<string, unknown>;
      const fields: NonNullable<DiscordEmbed["fields"]> = [];
      if (patch.amount !== undefined)
        fields.push({ name: "Amount", value: formatUsd(patch.amount), inline: true });
      if (patch.counterpartyName)
        fields.push({ name: "Counterparty", value: String(patch.counterpartyName), inline: true });
      if (patch.status) fields.push({ name: "Status", value: String(patch.status), inline: true });
      if (event.data.resourceId)
        fields.push({
          name: "Transaction ID",
          value: `\`${String(event.data.resourceId)}\``,
          inline: false,
        });
      return {
        title: "Mercury Transaction Created",
        color: 0x0ea5e9,
        timestamp: event.occurredAt,
        fields,
        footer: { text: `daas-cli · ${event.source}` },
      };
    },
  });

  registry.register({
    eventType: "transaction.updated",
    description: "Mercury bank transaction updated (native Mercury webhook)",
    toDiscordEmbed: (event) => {
      const patch = (event.data.mergePatch ?? event.data) as Record<string, unknown>;
      const fields: NonNullable<DiscordEmbed["fields"]> = [];
      if (patch.status) fields.push({ name: "Status", value: String(patch.status), inline: true });
      if (event.data.resourceId)
        fields.push({
          name: "Transaction ID",
          value: `\`${String(event.data.resourceId)}\``,
          inline: false,
        });
      return {
        title: "Mercury Transaction Updated",
        color: 0x6366f1,
        timestamp: event.occurredAt,
        fields,
        footer: { text: `daas-cli · ${event.source}` },
      };
    },
  });

  registry.register({
    eventType: "approvalRequest.created",
    description: "Mercury approval request created (native Mercury webhook)",
    toDiscordEmbed: (event) => ({
      title: "Mercury Approval Request Created",
      color: 0xf59e0b,
      timestamp: event.occurredAt,
      fields: event.data.resourceId
        ? [{ name: "Request ID", value: `\`${String(event.data.resourceId)}\``, inline: false }]
        : [],
      footer: { text: `daas-cli · ${event.source}` },
    }),
  });

  registry.register({
    eventType: "approvalRequest.updated",
    description: "Mercury approval request updated (native Mercury webhook)",
    toDiscordEmbed: (event) => ({
      title: "Mercury Approval Request Updated",
      color: 0x8b5cf6,
      timestamp: event.occurredAt,
      fields: event.data.resourceId
        ? [{ name: "Request ID", value: `\`${String(event.data.resourceId)}\``, inline: false }]
        : [],
      footer: { text: `daas-cli · ${event.source}` },
    }),
  });

  return registry;
}

// ---------------------------------------------------------------------------
// Persistent Idempotent Notification State (mode 0600)
// ---------------------------------------------------------------------------

export function createEmptyNotificationState(): MercuryNotificationState {
  return { version: 1, invoices: {}, processedEventIds: [] };
}

export function resolveNotificationStatePath(configured?: string): string {
  return configured ? resolve(configured) : getDefaultNotificationStatePath();
}

export function loadNotificationState(filePath: string): MercuryNotificationState {
  if (!existsSync(filePath)) {
    return createEmptyNotificationState();
  }
  assertNotSymlink(filePath);
  const raw = readFileSync(filePath, "utf8");
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (err) {
    throw new ValidationError(
      `Invalid JSON in notification state '${filePath}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const validated = MercuryNotificationStateSchema.safeParse(parsedJson);
  if (!validated.success) {
    const details = validated.error.issues
      .map((i) => `${i.path.join(".") || "state"}: ${i.message}`)
      .join("; ");
    throw new ValidationError(`Invalid notification state '${filePath}': ${details}`);
  }
  return validated.data;
}

export function saveNotificationState(filePath: string, state: MercuryNotificationState): void {
  // Bound processedEventIds so the file stays compact indefinitely.
  const trimmed: MercuryNotificationState = {
    ...state,
    processedEventIds: state.processedEventIds.slice(-1000),
  };
  const validated = MercuryNotificationStateSchema.parse(trimmed);
  writeFileAtomic(filePath, `${JSON.stringify(validated, null, 2)}\n`, {
    fileMode: 0o600,
    dirMode: 0o700,
  });
}

// ---------------------------------------------------------------------------
// Invoice Transition Detection (`invoice.sent`, `invoice.paid`, etc.)
// ---------------------------------------------------------------------------

export interface DetectInvoiceEventsResult {
  events: NotificationEvent[];
  nextState: MercuryNotificationState;
}

function normalizeInvoiceStatus(raw?: string): string {
  return (raw ?? "").trim().toLowerCase();
}

function collectInvoiceEventCandidates(
  status: string,
  displayStatus: string,
  dueDate: string | undefined,
  notified: Set<string>,
  todayIso: string,
): string[] {
  const isSentState =
    status === "open" || status === "unpaid" || status === "sent" || status === "processing";
  const isPaidState = status === "paid" || displayStatus === "paid";
  const isCancelledState = status === "cancelled" || status === "void";
  const isOverdueState =
    displayStatus === "overdue" ||
    (isSentState &&
      typeof dueDate === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(dueDate) &&
      dueDate < todayIso);

  const candidates: string[] = [];
  if (isSentState && !notified.has("invoice.sent")) candidates.push("invoice.sent");
  if (isPaidState && !notified.has("invoice.paid")) candidates.push("invoice.paid");
  if (isCancelledState && !notified.has("invoice.cancelled")) candidates.push("invoice.cancelled");
  if (isOverdueState && !notified.has("invoice.overdue")) candidates.push("invoice.overdue");
  return candidates;
}

/**
 * Inspect Mercury invoices against the last saved snapshot and emit idempotent
 * lifecycle events (`invoice.sent`, `invoice.paid`, `invoice.cancelled`, `invoice.overdue`).
 */
export function detectInvoiceEvents(
  invoices: readonly MercuryInvoice[],
  state: MercuryNotificationState,
  opts: {
    enabledEvents?: readonly string[];
    seedOnly?: boolean;
    now?: Date;
  } = {},
): DetectInvoiceEventsResult {
  const nowIso = (opts.now ?? new Date()).toISOString();
  const todayIso = nowIso.slice(0, 10);
  const enabled = new Set(opts.enabledEvents ?? ["invoice.sent", "invoice.paid"]);
  const nextInvoices: Record<string, MercuryNotificationInvoiceSnapshot> = { ...state.invoices };
  const events: NotificationEvent[] = [];

  for (const invoice of invoices) {
    const status = normalizeInvoiceStatus(invoice.status);
    if (!status) continue;
    const rawDisplayStatus = getInvoiceDisplayStatus(invoice);
    const displayStatus = normalizeInvoiceStatus(rawDisplayStatus);
    const amount = extractInvoiceAmount(invoice);
    const notified = new Set(state.invoices[invoice.id]?.notifiedEvents ?? []);
    const candidates = collectInvoiceEventCandidates(
      status,
      displayStatus,
      invoice.dueDate,
      notified,
      todayIso,
    );

    for (const eventType of candidates) {
      if (opts.seedOnly) {
        notified.add(eventType);
        continue;
      }
      if (!enabled.has(eventType)) continue;
      events.push({
        type: eventType,
        idempotencyKey: `${eventType}:${invoice.id}`,
        occurredAt: nowIso,
        source: "mercury-invoice-watch",
        data: {
          invoiceId: invoice.id,
          invoiceNumber: invoice.invoiceNumber,
          status: invoice.status,
          displayStatus: rawDisplayStatus,
          amount,
          dueDate: invoice.dueDate,
          customerId: invoice.customerId,
        },
      });
      notified.add(eventType);
    }

    nextInvoices[invoice.id] = {
      invoiceId: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      status,
      displayStatus: displayStatus || undefined,
      amount,
      dueDate: invoice.dueDate,
      customerId: invoice.customerId,
      notifiedEvents: Array.from(notified),
      updatedAt: nowIso,
    };
  }

  return { events, nextState: { ...state, invoices: nextInvoices } };
}

/**
 * Helper to create a direct `invoice.sent` / `invoice.paid` notification event
 * (e.g. immediately after `daas mercury invoices create --send-now`).
 */
export function buildInvoiceLifecycleEvent(
  eventType: "invoice.sent" | "invoice.paid" | "invoice.cancelled" | "invoice.overdue",
  invoice: {
    invoiceId: string;
    invoiceNumber?: string;
    amount?: number;
    dueDate?: string;
    status?: string;
    customerName?: string;
    customerEmail?: string;
  },
  opts: { source?: string; now?: Date } = {},
): NotificationEvent {
  return {
    type: eventType,
    idempotencyKey: `${eventType}:${invoice.invoiceId}`,
    occurredAt: (opts.now ?? new Date()).toISOString(),
    source: opts.source ?? "mercury-cli",
    data: { ...invoice },
  };
}

// ---------------------------------------------------------------------------
// Mercury Webhook HMAC-SHA256 Signature Verification
// ---------------------------------------------------------------------------

export function parseMercurySignatureHeader(header: string): {
  timestamp: string;
  signature: string;
} | null {
  let timestamp = "";
  let signature = "";
  for (const part of header.split(",")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key === "t") timestamp = val;
    if (key === "v1") signature = val;
  }
  const validTimestamp = /^\d+$/.test(timestamp);
  const validSignature = /^[a-fA-F0-9]+$/.test(signature);
  if (!(timestamp && signature && validTimestamp && validSignature)) {
    return null;
  }
  return { timestamp, signature };
}

export function verifyMercuryWebhookSignature(
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
  secret: string,
  opts: { toleranceSeconds?: number; nowSeconds?: number } = {},
): { valid: boolean; reason?: string } {
  if (!signatureHeader?.trim()) {
    return { valid: false, reason: "Missing Mercury-Signature header" };
  }
  const parsed = parseMercurySignatureHeader(signatureHeader);
  if (!parsed) {
    return { valid: false, reason: "Malformed Mercury-Signature header" };
  }

  const tolerance = opts.toleranceSeconds ?? 300;
  const nowSec = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  const tsSec = Number.parseInt(parsed.timestamp, 10);
  if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > tolerance) {
    return { valid: false, reason: "Webhook signature timestamp outside tolerance window" };
  }

  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody;
  const expectedHex = createHmac("sha256", secret)
    .update(`${parsed.timestamp}.${bodyStr}`, "utf8")
    .digest("hex");

  const sigBuf = Buffer.from(parsed.signature.toLowerCase(), "hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (sigBuf.length !== expectedBuf.length) {
    return { valid: false, reason: "Signature mismatch" };
  }

  if (!timingSafeEqual(sigBuf, expectedBuf)) {
    return { valid: false, reason: "Signature mismatch" };
  }

  return { valid: true };
}

/**
 * Derive a normalized event type string (e.g. `transaction.created`) from a raw
 * Mercury webhook payload.
 */
export function resolveMercuryWebhookEventType(payload: Record<string, unknown>): string {
  if (typeof payload.eventType === "string" && payload.eventType.trim()) {
    return payload.eventType.trim();
  }
  const resourceType = typeof payload.resourceType === "string" ? payload.resourceType.trim() : "";
  const opRaw =
    typeof payload.operationType === "string" ? payload.operationType.trim().toLowerCase() : "";
  const opMap: Record<string, string> = {
    create: "created",
    created: "created",
    update: "updated",
    updated: "updated",
    delete: "deleted",
    deleted: "deleted",
  };
  const op = opMap[opRaw] ?? opRaw;
  if (resourceType && op) return `${resourceType}.${op}`;
  if (resourceType) return resourceType;
  return "mercury.unknown";
}

// ---------------------------------------------------------------------------
// Zero-Dependency Mercury Webhook -> Discord Bridge Server
// ---------------------------------------------------------------------------

const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024; // 1 MiB

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        rejectPromise(new Error("Payload too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolvePromise(Buffer.concat(chunks)));
    req.on("error", rejectPromise);
  });
}

export interface MercuryWebhookServerOptions {
  discordWebhookUrl: string;
  mentionUserId?: string;
  webhookSecret?: string;
  path?: string;
  enabledEvents?: readonly string[];
  registry?: NotificationRegistry;
  fetchImpl?: typeof fetch;
  onTransactionEvent?: (event: NotificationEvent) => Promise<void>;
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
}

function writeMercuryJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function parseMercuryJsonBody(rawBody: Buffer): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(rawBody.toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Create a reusable Node HTTP request handler for Mercury webhooks.
 * Verifies `Mercury-Signature` (when `webhookSecret` is set), dispatches through
 * the extensible `NotificationRegistry`, and forwards formatted embeds to Discord.
 */
function verifyMercuryRequestIfConfigured(
  req: IncomingMessage,
  res: ServerResponse,
  rawBody: Buffer,
  webhookSecret: string | undefined,
  log: (level: "info" | "warn" | "error", message: string) => void,
): boolean {
  if (!webhookSecret) return true;
  const headerVal = req.headers["mercury-signature"];
  const header = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  const check = verifyMercuryWebhookSignature(rawBody, header, webhookSecret);
  if (!check.valid) {
    log("warn", `Rejected Mercury webhook: ${check.reason ?? "invalid signature"}`);
    writeMercuryJson(res, 401, { error: check.reason ?? "Invalid signature" });
    return false;
  }
  return true;
}

async function readVerifiedMercuryPayload(
  req: IncomingMessage,
  res: ServerResponse,
  opts: MercuryWebhookServerOptions,
  log: (level: "info" | "warn" | "error", message: string) => void,
): Promise<Record<string, unknown> | null> {
  let rawBody: Buffer;
  try {
    rawBody = await readRequestBody(req, MAX_WEBHOOK_BODY_BYTES);
  } catch {
    writeMercuryJson(res, 413, { error: "Payload too large" });
    return null;
  }
  if (!verifyMercuryRequestIfConfigured(req, res, rawBody, opts.webhookSecret, log)) return null;
  const payload = parseMercuryJsonBody(rawBody);
  if (!payload) {
    writeMercuryJson(res, 400, { error: "Invalid JSON body" });
    return null;
  }
  return payload;
}

function buildMercuryNotificationEvent(payload: Record<string, unknown>): {
  eventId: string;
  event: NotificationEvent;
} {
  const eventType = resolveMercuryWebhookEventType(payload);
  const eventId = typeof payload.id === "string" && payload.id ? payload.id : `${Date.now()}`;
  const occurredAt =
    typeof payload.occurredAt === "string" && payload.occurredAt
      ? payload.occurredAt
      : new Date().toISOString();
  return {
    eventId,
    event: {
      type: eventType,
      idempotencyKey: `${eventType}:${eventId}`,
      occurredAt,
      source: "mercury-webhook",
      data: payload,
    },
  };
}

async function forwardMercuryEventToDiscord(
  eventId: string,
  event: NotificationEvent,
  enabled: Set<string> | undefined,
  registry: NotificationRegistry,
  opts: MercuryWebhookServerOptions,
  res: ServerResponse,
  log: (level: "info" | "warn" | "error", message: string) => void,
): Promise<void> {
  try {
    if (!enabled || enabled.has(event.type) || enabled.has("*")) {
      const discordPayload = registry.formatForDiscord(event, {
        mentionUserId: opts.mentionUserId,
      });
      await sendDiscordWebhook(opts.discordWebhookUrl, discordPayload, {
        fetchImpl: opts.fetchImpl,
      });
      log("info", `Forwarded ${event.type} (${eventId}) to Discord`);
    } else {
      log("info", `Ignored ${event.type} (not in enabledEvents)`);
    }
    const isTx = event.type === "transaction.created" || event.type === "transaction.updated";
    if (opts.onTransactionEvent && isTx) {
      await opts.onTransactionEvent(event);
    }
    writeMercuryJson(res, 200, { ok: true, eventType: event.type });
  } catch (err) {
    log(
      "error",
      `Failed processing ${event.type}: ${err instanceof Error ? err.message : String(err)}`,
    );
    writeMercuryJson(res, 502, { error: "Failed to forward webhook event" });
  }
}

export function createMercuryWebhookHandler(
  opts: MercuryWebhookServerOptions,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const registry = opts.registry ?? createDefaultMercuryRegistry();
  const routePath = opts.path ?? "/webhooks/mercury";
  const enabled =
    opts.enabledEvents && opts.enabledEvents.length > 0 ? new Set(opts.enabledEvents) : undefined;
  const log = opts.onLog ?? (() => undefined);

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const urlPath = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && urlPath === "/health") {
      writeMercuryJson(res, 200, { ok: true, service: "daas-mercury-webhook-bridge" });
      return;
    }
    if (req.method !== "POST" || urlPath !== routePath) {
      writeMercuryJson(res, 404, { error: "Not found" });
      return;
    }

    const payload = await readVerifiedMercuryPayload(req, res, opts, log);
    if (!payload) return;
    const { eventId, event } = buildMercuryNotificationEvent(payload);
    await forwardMercuryEventToDiscord(eventId, event, enabled, registry, opts, res, log);
  };
}

/**
 * Create an HTTP server that receives Mercury webhooks, verifies `Mercury-Signature`
 * (when `webhookSecret` is set), dispatches them through the extensible `NotificationRegistry`,
 * and forwards formatted embeds to Discord.
 */
export function createMercuryWebhookServer(opts: MercuryWebhookServerOptions): Server {
  return createServer(createMercuryWebhookHandler(opts));
}
