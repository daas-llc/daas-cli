import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { DiscordEmbed, DiscordWebhookPayload } from "../types/index.js";
import { buildDiscordPayload, sendDiscordWebhook } from "./discord.js";

const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_CALCOM_TIMEZONE = "America/Chicago";

/**
 * Default event label rules matched case-insensitively against Cal.com event slug
 * (`type`, `eventType.slug`) or booking title. Override with `customProductMap`.
 */
export interface EventLabelRule {
  match: RegExp;
  label: string;
}

export const DEFAULT_EVENT_LABEL_RULES: readonly EventLabelRule[] = [
  {
    match: /\b(half[-_\s]?day|workshop|3\s?h(?:r|our)?s?|180\s?min)\b/i,
    label: "Half-Day Workshop",
  },
  { match: /\b(deep[-_\s]?dive|90\s?min)\b/i, label: "Deep-Dive Working Session" },
  {
    match: /\b(working[-_\s]?session|60\s?min|paid[-_\s]?session)\b/i,
    label: "Paid Working Session",
  },
  {
    match: /\b(intro|15\s?min|free[-_\s]?intro|consultation)\b/i,
    label: "15-Min Intro Call",
  },
];

export interface CalcomWebhookData {
  triggerEvent: string;
  createdAt?: string;
  uid?: string;
  type?: string;
  title?: string;
  description?: string;
  startTime?: string;
  endTime?: string;
  length?: number;
  status?: string;
  location?: string;
  cancellationReason?: string;
  cancelledByEmail?: string;
  cancelledBy?: string;
  rejectionReason?: string;
  rescheduleReason?: string;
  attendeeName?: string;
  attendeeEmail?: string;
  eventTypeSlug?: string;
  eventTypeTitle?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractResponseValue(
  responses: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const entry = asRecord(responses?.[key]);
  if (!entry) return nonEmptyString(responses?.[key]);
  return nonEmptyString(entry.value);
}

function firstFiniteNumber(values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

/**
 * Normalize either Cal.com's nested webhook payload (`{ triggerEvent, payload: { ... } }`)
 * or a flattened payload (`{ triggerEvent, title, startTime, ... }`).
 */
export function normalizeCalcomWebhookPayload(raw: Record<string, unknown>): CalcomWebhookData {
  const inner = asRecord(raw.payload) ?? raw;
  const attendees = Array.isArray(inner.attendees) ? inner.attendees : [];
  const firstAttendee = asRecord(attendees[0]);
  const eventType = asRecord(inner.eventType);
  const responses = asRecord(inner.responses);

  const rawLength = firstFiniteNumber([
    inner.length,
    inner.lengthInMinutes,
    eventType?.lengthInMinutes,
    eventType?.length,
  ]);

  const attendeeEmail =
    nonEmptyString(firstAttendee?.email) ?? extractResponseValue(responses, "email");
  const attendeeName =
    nonEmptyString(firstAttendee?.name) ??
    extractResponseValue(responses, "name") ??
    (attendeeEmail ? attendeeEmail.split("@")[0] : undefined);

  return {
    triggerEvent:
      nonEmptyString(raw.triggerEvent) ?? nonEmptyString(inner.triggerEvent) ?? "BOOKING_EVENT",
    createdAt: nonEmptyString(raw.createdAt) ?? nonEmptyString(inner.createdAt),
    uid: nonEmptyString(inner.uid) ?? nonEmptyString(inner.bookingUid),
    type: nonEmptyString(inner.type),
    title: nonEmptyString(inner.title),
    description: nonEmptyString(inner.description),
    startTime: nonEmptyString(inner.startTime) ?? nonEmptyString(inner.start),
    endTime: nonEmptyString(inner.endTime) ?? nonEmptyString(inner.end),
    length: rawLength,
    status: nonEmptyString(inner.status),
    location: nonEmptyString(inner.location),
    cancellationReason:
      nonEmptyString(inner.cancellationReason) ??
      extractResponseValue(responses, "cancellationReason"),
    cancelledByEmail: nonEmptyString(inner.cancelledByEmail),
    cancelledBy: nonEmptyString(inner.cancelledBy),
    rejectionReason:
      nonEmptyString(inner.rejectionReason) ?? extractResponseValue(responses, "rejectionReason"),
    rescheduleReason:
      nonEmptyString(inner.rescheduleReason) ?? extractResponseValue(responses, "rescheduleReason"),
    attendeeName,
    attendeeEmail,
    eventTypeSlug: nonEmptyString(eventType?.slug),
    eventTypeTitle: nonEmptyString(eventType?.title),
  };
}

const DURATION_LABELS: Record<number, string> = {
  15: "15-Min Intro Call",
  60: "Paid Working Session",
  90: "Deep-Dive Working Session",
  180: "Half-Day Workshop",
};

function findCustomLabel(
  candidates: readonly string[],
  customProductMap?: Record<string, string>,
): string | undefined {
  if (!customProductMap) return undefined;
  for (const candidate of candidates) {
    const exact = customProductMap[candidate] ?? customProductMap[candidate.toLowerCase()];
    if (exact?.trim()) return exact.trim();
  }
  return undefined;
}

function findRuleLabel(
  candidates: readonly string[],
  fallbackTitle: string | undefined,
): string | undefined {
  for (const candidate of candidates) {
    if (/\bsecret\b/i.test(candidate)) {
      return fallbackTitle ?? "Secret meeting";
    }
    const matched = DEFAULT_EVENT_LABEL_RULES.find((rule) => rule.match.test(candidate));
    if (matched) return matched.label;
  }
  return undefined;
}

/**
 * Resolve a Cal.com booking to a human-readable event label.
 */
export function resolveEventLabel(
  data: Pick<CalcomWebhookData, "eventTypeSlug" | "type" | "eventTypeTitle" | "title" | "length">,
  customProductMap?: Record<string, string>,
): string {
  const candidates = [data.eventTypeSlug, data.type, data.eventTypeTitle, data.title]
    .filter((v): v is string => Boolean(v?.trim()))
    .map((v) => v.trim());
  const fallbackTitle = data.eventTypeTitle ?? data.title;

  return (
    findCustomLabel(candidates, customProductMap) ??
    findRuleLabel(candidates, fallbackTitle) ??
    (data.length !== undefined ? DURATION_LABELS[data.length] : undefined) ??
    fallbackTitle ??
    data.type ??
    "a meeting"
  );
}

export function getCalcomDurationMinutes(
  data: Pick<CalcomWebhookData, "length" | "startTime" | "endTime">,
): number | undefined {
  if (typeof data.length === "number" && Number.isFinite(data.length) && data.length > 0) {
    return Math.round(data.length);
  }
  if (data.startTime && data.endTime) {
    const ms = Date.parse(data.endTime) - Date.parse(data.startTime);
    if (Number.isFinite(ms) && ms > 0) {
      return Math.round(ms / 60_000);
    }
  }
  return undefined;
}

export function formatDurationHuman(minutes: number | undefined): string {
  if (minutes === undefined || !Number.isFinite(minutes) || minutes <= 0) {
    return "a scheduled time";
  }
  if (minutes === 60) return "1 hour";
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} hours`;
  }
  if (minutes === 1) return "1 minute";
  return `${minutes} minutes`;
}

/**
 * Format an ISO-8601 UTC timestamp into `MM/DD/YYYY` and `h:mm AM/PM TZ` in the target timezone
 * (defaults to `America/Chicago`, outputting `CST` or `CDT`).
 */
export function formatDateTimeForTimezone(
  isoTimestamp: string | undefined,
  timeZone: string = DEFAULT_CALCOM_TIMEZONE,
): { date: string; time: string } | null {
  if (!isoTimestamp) return null;
  const parsed = new Date(isoTimestamp);
  if (Number.isNaN(parsed.getTime())) return null;

  const date = new Intl.DateTimeFormat("en-US", {
    timeZone,
    month: "2-digit",
    day: "2-digit",
    year: "numeric",
  }).format(parsed);

  const time = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZoneName: "short",
  }).format(parsed);

  return { date, time };
}

function getEventPresentation(event: string): {
  verbPhrase: string;
  prep: "on" | "to";
  color: number;
} {
  switch (event) {
    case "BOOKING_CREATED":
      return { verbPhrase: "has booked", prep: "on", color: 0x16a34a };
    case "BOOKING_REQUESTED":
      return { verbPhrase: "has requested", prep: "on", color: 0xf59e0b };
    case "BOOKING_RESCHEDULED":
      return { verbPhrase: "has rescheduled", prep: "to", color: 0x2563eb };
    case "BOOKING_CANCELLED":
      return { verbPhrase: "has cancelled", prep: "on", color: 0xdc2626 };
    case "BOOKING_REJECTED":
      return { verbPhrase: "had a booking rejected for", prep: "on", color: 0xdc2626 };
    case "BOOKING_PAID":
      return { verbPhrase: "has paid for", prep: "on", color: 0x15803d };
    default:
      return { verbPhrase: `triggered ${event} for`, prep: "on", color: 0x64748b };
  }
}

export interface AutoInvoiceResult {
  status: "invoiced" | "already_tracked" | "skipped" | "failed";
  invoiceNumber?: string;
  amountUsd?: number;
  dueDate?: string;
  sendMode?: "draft" | "sent";
  error?: string;
}

export interface FormatCalcomDiscordOptions {
  mentionUserId?: string;
  username?: string;
  timeZone?: string;
  productMap?: Record<string, string>;
  autoInvoice?: AutoInvoiceResult;
}

function getEventReason(data: CalcomWebhookData): string | undefined {
  if (data.triggerEvent === "BOOKING_REJECTED") return data.rejectionReason;
  if (data.triggerEvent === "BOOKING_RESCHEDULED") return data.rescheduleReason;
  return data.cancellationReason;
}

function formatAutoInvoiceField(
  inv: AutoInvoiceResult,
  bookingUid?: string,
): DiscordEmbed["fields"] {
  if (inv.status === "invoiced" && inv.invoiceNumber) {
    const amount = inv.amountUsd !== undefined ? `$${inv.amountUsd.toFixed(2)}` : "";
    const mode = inv.sendMode === "sent" ? "sent" : "draft (DontSend)";
    const due = inv.dueDate ? ` · due ${inv.dueDate}` : "";
    return [
      {
        name: "Mercury Invoice",
        value: `\`${inv.invoiceNumber}\` (${amount} · ${mode}${due})`,
        inline: false,
      },
    ];
  }
  if (inv.status === "already_tracked" && inv.invoiceNumber) {
    return [
      {
        name: "Mercury Invoice",
        value: `\`${inv.invoiceNumber}\` (already tracked)`,
        inline: false,
      },
    ];
  }
  if (inv.status === "failed") {
    const hint = bookingUid
      ? `run \`daas sessions invoice ${bookingUid}\``
      : "run `daas sessions sync`";
    return [
      {
        name: "Mercury Invoice",
        value: `Auto-invoice failed (${inv.error ?? "unknown error"}) — ${hint}`,
        inline: false,
      },
    ];
  }
  return [];
}

/**
 * Format a Cal.com webhook event into a natural plain-English Discord notification,
 * including cancellation/rejection/reschedule reasons when present.
 */
export function formatCalcomWebhookForDiscord(
  rawPayload: Record<string, unknown>,
  opts: FormatCalcomDiscordOptions = {},
): DiscordWebhookPayload {
  const data = normalizeCalcomWebhookPayload(rawPayload);
  const person = data.attendeeName ?? "Someone";
  const product = resolveEventLabel(data, opts.productMap);
  const duration = formatDurationHuman(getCalcomDurationMinutes(data));
  const when = formatDateTimeForTimezone(data.startTime, opts.timeZone ?? DEFAULT_CALCOM_TIMEZONE);
  const { verbPhrase, prep, color } = getEventPresentation(data.triggerEvent);

  const sentence = when
    ? `${person} ${verbPhrase} ${product} for ${duration} ${prep} ${when.date} at ${when.time}.`
    : `${person} ${verbPhrase} ${product} for ${duration}.`;

  const lines: string[] = [sentence];
  const reason = getEventReason(data);
  if (reason) lines.push(`**Reason:** ${reason}`);

  const cancelledBy = data.cancelledByEmail ?? data.cancelledBy;
  if (data.triggerEvent === "BOOKING_CANCELLED" && cancelledBy) {
    lines.push(`**Cancelled by:** ${cancelledBy}`);
  }

  const fields: NonNullable<DiscordEmbed["fields"]> = [];
  if (data.attendeeEmail) fields.push({ name: "Email", value: data.attendeeEmail, inline: true });
  if (data.uid) fields.push({ name: "Booking UID", value: `\`${data.uid}\``, inline: true });
  if (opts.autoInvoice) fields.push(...(formatAutoInvoiceField(opts.autoInvoice, data.uid) ?? []));

  const embed: DiscordEmbed = {
    color,
    timestamp: data.createdAt,
    footer: { text: "daas-cli · Cal.com Webhook" },
  };
  if (fields.length > 0) embed.fields = fields;

  return buildDiscordPayload({
    mentionUserId: opts.mentionUserId,
    username: opts.username ?? "Cal.com",
    content: lines.join("\n"),
    embeds: [embed],
  });
}

/**
 * Verify Cal.com's `X-Cal-Signature-256` HMAC-SHA256 hex digest using constant-time comparison.
 */
export function verifyCalcomWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string,
): { valid: boolean; reason?: string } {
  if (!signatureHeader?.trim()) {
    return { valid: false, reason: "Missing X-Cal-Signature-256 header" };
  }
  const provided = signatureHeader.trim().replace(/^sha256=/i, "");
  if (!/^[a-f0-9]{64}$/i.test(provided)) {
    return { valid: false, reason: "Malformed X-Cal-Signature-256 header" };
  }
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  const expectedBuf = Buffer.from(expected, "hex");
  const providedBuf = Buffer.from(provided, "hex");
  if (expectedBuf.length !== providedBuf.length) {
    return { valid: false, reason: "Signature length mismatch" };
  }
  const valid = timingSafeEqual(expectedBuf, providedBuf);
  return valid ? { valid: true } : { valid: false, reason: "Invalid HMAC signature" };
}

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        rejectPromise(new Error("Request body exceeds limit"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolvePromise(Buffer.concat(chunks)));
    req.on("error", rejectPromise);
  });
}

export interface CalcomWebhookServerOptions {
  discordWebhookUrl: string;
  mentionUserId?: string;
  username?: string;
  webhookSecret?: string;
  timeZone?: string;
  productMap?: Record<string, string>;
  path?: string;
  fetchImpl?: typeof fetch;
  onPaidSessionBooking?: (data: CalcomWebhookData) => Promise<AutoInvoiceResult | undefined>;
  onLog?: (level: "info" | "warn" | "error", message: string) => void;
}

function writeJsonResponse(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function parseJsonObjectBody(rawBody: Buffer): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(rawBody.toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function runAutoInvoice(
  normalized: CalcomWebhookData,
  opts: CalcomWebhookServerOptions,
  log: (level: "info" | "warn" | "error", message: string) => void,
): Promise<AutoInvoiceResult | undefined> {
  const shouldInvoice =
    opts.onPaidSessionBooking &&
    (normalized.triggerEvent === "BOOKING_REQUESTED" ||
      normalized.triggerEvent === "BOOKING_CREATED");
  if (!(shouldInvoice && opts.onPaidSessionBooking)) return undefined;

  try {
    const result = await opts.onPaidSessionBooking(normalized);
    if (result?.status === "invoiced") {
      log(
        "info",
        `Auto-invoiced ${normalized.uid ?? "no-uid"} -> ${result.invoiceNumber ?? "unknown"} (${result.sendMode ?? "draft"})`,
      );
    }
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log("error", `Auto-invoice failed for ${normalized.uid ?? "no-uid"}: ${message}`);
    // Do not leak raw internal error text into HTTP webhook responses (CodeQL js/stack-trace-exposure).
    return { status: "failed", error: "Auto-invoice failed; check server logs." };
  }
}

/**
 * Create a reusable Node HTTP request handler for Cal.com webhooks.
 * Verifies `X-Cal-Signature-256` (when `webhookSecret` is set) and posts
 * plain-English CST-formatted Discord messages with cancellation reasons.
 */
function verifyCalcomRequestIfConfigured(
  req: IncomingMessage,
  res: ServerResponse,
  rawBody: Buffer,
  webhookSecret: string | undefined,
  log: (level: "info" | "warn" | "error", message: string) => void,
): boolean {
  if (!webhookSecret) return true;
  const headerVal = req.headers["x-cal-signature-256"];
  const header = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  const check = verifyCalcomWebhookSignature(rawBody, header, webhookSecret);
  if (!check.valid) {
    log("warn", `Rejected Cal.com webhook: ${check.reason ?? "invalid signature"}`);
    writeJsonResponse(res, 401, { error: check.reason ?? "Invalid signature" });
    return false;
  }
  return true;
}

async function readVerifiedCalcomPayload(
  req: IncomingMessage,
  res: ServerResponse,
  opts: CalcomWebhookServerOptions,
  log: (level: "info" | "warn" | "error", message: string) => void,
): Promise<Record<string, unknown> | null> {
  let rawBody: Buffer;
  try {
    rawBody = await readRequestBody(req, MAX_WEBHOOK_BODY_BYTES);
  } catch {
    writeJsonResponse(res, 413, { error: "Payload too large" });
    return null;
  }
  if (!verifyCalcomRequestIfConfigured(req, res, rawBody, opts.webhookSecret, log)) return null;
  const payload = parseJsonObjectBody(rawBody);
  if (!payload) {
    writeJsonResponse(res, 400, { error: "Invalid JSON body" });
    return null;
  }
  return payload;
}

async function forwardCalcomPayloadToDiscord(
  payload: Record<string, unknown>,
  normalized: CalcomWebhookData,
  autoInvoice: AutoInvoiceResult | undefined,
  opts: CalcomWebhookServerOptions,
  res: ServerResponse,
  log: (level: "info" | "warn" | "error", message: string) => void,
): Promise<void> {
  try {
    const discordPayload = formatCalcomWebhookForDiscord(payload, {
      mentionUserId: opts.mentionUserId,
      username: opts.username,
      timeZone: opts.timeZone,
      productMap: opts.productMap,
      autoInvoice,
    });
    await sendDiscordWebhook(opts.discordWebhookUrl, discordPayload, {
      fetchImpl: opts.fetchImpl,
    });
    log("info", `Forwarded ${normalized.triggerEvent} (${normalized.uid ?? "no-uid"}) to Discord`);
    writeJsonResponse(res, 200, {
      ok: true,
      triggerEvent: normalized.triggerEvent,
      ...(autoInvoice ? { autoInvoice } : {}),
    });
  } catch (err) {
    log(
      "error",
      `Failed forwarding ${normalized.triggerEvent}: ${err instanceof Error ? err.message : String(err)}`,
    );
    writeJsonResponse(res, 502, { error: "Failed to forward webhook event" });
  }
}

export function createCalcomWebhookHandler(
  opts: CalcomWebhookServerOptions,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const routePath = opts.path ?? "/webhooks/calcom";
  const log = opts.onLog ?? (() => undefined);

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const urlPath = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && urlPath === "/health") {
      writeJsonResponse(res, 200, { ok: true, service: "daas-calcom-webhook-bridge" });
      return;
    }
    if (req.method !== "POST" || urlPath !== routePath) {
      writeJsonResponse(res, 404, { error: "Not found" });
      return;
    }

    const payload = await readVerifiedCalcomPayload(req, res, opts, log);
    if (!payload) return;

    const normalized = normalizeCalcomWebhookPayload(payload);
    const autoInvoice = await runAutoInvoice(normalized, opts, log);
    await forwardCalcomPayloadToDiscord(payload, normalized, autoInvoice, opts, res, log);
  };
}

/**
 * Create an HTTP server that receives Cal.com webhooks and posts plain-English
 * CST-formatted messages to Discord.
 */
export function createCalcomWebhookServer(opts: CalcomWebhookServerOptions): Server {
  return createServer(createCalcomWebhookHandler(opts));
}
