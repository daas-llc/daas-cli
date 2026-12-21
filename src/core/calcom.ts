import {
  type CalcomBooking,
  CalcomBookingSchema,
  type CalcomBookingStatus,
  type CalcomWebhook,
  CalcomWebhookSchema,
} from "../types/index.js";
import { AuthOrPlanError, CliError, ValidationError } from "../utils/errors.js";
import {
  type BinaryRunner,
  type ExecResult,
  runBinaryAsync,
  runWithBackoff,
} from "../utils/exec.js";
import { parseJsonObject, parseJsonRecords } from "../utils/jsonStream.js";

export type { CalcomBookingStatus };

export interface CalcomClientOptions {
  binary?: string;
  runner?: BinaryRunner;
  timeoutMs?: number;
}

export function resolveCalcomBinary(configuredBinary?: string): string {
  const envOverride = process.env.DAAS_CALCOM_BIN ?? process.env.CALCOM_BIN;
  if (envOverride?.trim()) return envOverride.trim();
  if (configuredBinary?.trim()) return configuredBinary.trim();
  return "calcom";
}

export function isCalcomAuthError(message: string): boolean {
  const lower = message.toLowerCase();
  return [
    "no credentials found",
    "calcom login",
    "unauthorized",
    "401",
    "403",
    "invalid api key",
  ].some((token) => lower.includes(token));
}

export function getBookingStart(booking: CalcomBooking): string | undefined {
  return booking.start ?? booking.startTime;
}

export function getBookingEnd(booking: CalcomBooking): string | undefined {
  return booking.end ?? booking.endTime;
}

export function getBookingDurationMinutes(booking: CalcomBooking): number | undefined {
  if (typeof booking.lengthInMinutes === "number") return booking.lengthInMinutes;
  if (typeof booking.duration === "number") return booking.duration;
  if (typeof booking.eventType?.lengthInMinutes === "number") {
    return booking.eventType.lengthInMinutes;
  }
  if (typeof booking.eventType?.length === "number") {
    return booking.eventType.length;
  }
  const start = getBookingStart(booking);
  const end = getBookingEnd(booking);
  if (start && end) {
    const ms = Date.parse(end) - Date.parse(start);
    if (Number.isFinite(ms) && ms > 0) {
      return Math.round(ms / 60_000);
    }
  }
  return undefined;
}

export function getPrimaryAttendee(booking: CalcomBooking): { name: string; email: string } | null {
  const attendee = booking.attendees?.find((a) => Boolean(a.email?.trim()));
  if (!attendee?.email) return null;
  const email = attendee.email.trim();
  const name = attendee.name?.trim() || email.split("@")[0] || email;
  return { name, email };
}

export function buildBookingsListArgs(
  opts: {
    status?: CalcomBookingStatus;
    eventTypeId?: number;
    attendeeEmail?: string;
    take?: number;
  } = {},
): string[] {
  const args: string[] = ["bookings", "list"];
  if (opts.status) args.push("--status", opts.status);
  if (opts.eventTypeId !== undefined) {
    if (!Number.isInteger(opts.eventTypeId) || opts.eventTypeId <= 0) {
      throw new ValidationError("eventTypeId must be a positive integer.");
    }
    args.push("--event-type-id", String(opts.eventTypeId));
  }
  if (opts.attendeeEmail?.trim()) {
    args.push("--attendee-email", opts.attendeeEmail.trim());
  }
  if (opts.take !== undefined) {
    if (!Number.isInteger(opts.take) || opts.take < 1 || opts.take > 200) {
      throw new ValidationError("take must be an integer between 1 and 200.");
    }
    args.push("--take", String(opts.take));
  }
  args.push("--json");
  return args;
}

export function buildWebhooksListArgs(opts: { take?: number; skip?: number } = {}): string[] {
  const args: string[] = ["webhooks", "list"];
  if (opts.take !== undefined) {
    if (!Number.isInteger(opts.take) || opts.take < 1 || opts.take > 200) {
      throw new ValidationError("take must be an integer between 1 and 200.");
    }
    args.push("--take", String(opts.take));
  }
  if (opts.skip !== undefined) {
    if (!Number.isInteger(opts.skip) || opts.skip < 0) {
      throw new ValidationError("skip must be a non-negative integer.");
    }
    args.push("--skip", String(opts.skip));
  }
  args.push("--json");
  return args;
}

export function buildCreateWebhookArgs(opts: {
  subscriberUrl: string;
  triggers: readonly string[];
  active?: boolean;
  secret?: string;
  payloadTemplate?: string;
}): string[] {
  const url = opts.subscriberUrl.trim();
  if (!url) throw new ValidationError("subscriberUrl is required.");
  const triggers = opts.triggers.map((t) => t.trim()).filter(Boolean);
  if (triggers.length === 0) {
    throw new ValidationError("At least one webhook trigger is required.");
  }
  const args: string[] = [
    "webhooks",
    "create",
    "--subscriber-url",
    url,
    "--triggers",
    triggers.join(","),
    "--active",
    String(opts.active ?? true),
  ];
  if (opts.secret?.trim()) args.push("--secret", opts.secret.trim());
  if (opts.payloadTemplate?.trim()) args.push("--payload-template", opts.payloadTemplate.trim());
  args.push("--json");
  return args;
}

export function buildUpdateWebhookArgs(
  webhookId: string,
  opts: {
    subscriberUrl?: string;
    triggers?: readonly string[];
    active?: boolean;
    secret?: string;
    payloadTemplate?: string;
  },
): string[] {
  const id = webhookId.trim();
  if (!id) throw new ValidationError("Webhook ID is required.");
  const args: string[] = ["webhooks", "update", id];
  if (opts.subscriberUrl?.trim()) args.push("--subscriber-url", opts.subscriberUrl.trim());
  if (opts.triggers && opts.triggers.length > 0) {
    const cleaned = opts.triggers.map((t) => t.trim()).filter(Boolean);
    if (cleaned.length > 0) args.push("--triggers", cleaned.join(","));
  }
  if (opts.active !== undefined) args.push("--active", String(opts.active));
  if (opts.secret?.trim()) args.push("--secret", opts.secret.trim());
  if (opts.payloadTemplate?.trim()) args.push("--payload-template", opts.payloadTemplate.trim());
  args.push("--json");
  return args;
}

function unwrapEnvelope(obj: Record<string, unknown>): Record<string, unknown> {
  const inner = obj.data;
  if (inner && typeof inner === "object" && !Array.isArray(inner)) {
    return inner as Record<string, unknown>;
  }
  return obj;
}

/**
 * Minimal internal client wrapping only the @calcom/cli commands required by
 * `daas sessions` and `daas calcom setup-discord-webhook`.
 */
export class CalcomClient {
  private readonly binary: string;
  private readonly runner: BinaryRunner;
  private readonly timeoutMs: number;

  constructor(options: CalcomClientOptions = {}) {
    this.binary = resolveCalcomBinary(options.binary);
    this.runner = options.runner ?? runBinaryAsync;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  private async exec(args: readonly string[]): Promise<ExecResult> {
    const res = await runWithBackoff(() =>
      this.runner(this.binary, args, { timeoutMs: this.timeoutMs }),
    );
    if (res.error) {
      throw new CliError(`Failed to run '${this.binary}': ${res.error.message}`, {
        hint: "Install @calcom/cli (`npm install -g @calcom/cli`) and authenticate via `calcom login`.",
        cause: res.error,
      });
    }
    if (res.status !== 0) {
      const combined = `${res.stderr}\n${res.stdout}`.trim();
      if (isCalcomAuthError(combined)) {
        throw new AuthOrPlanError(
          combined || "Cal.com authentication required.",
          "Run `calcom login` (API key) or `calcom login --oauth` to authenticate.",
        );
      }
      throw new CliError(combined || `calcom exited with status ${res.status}`);
    }
    return res;
  }

  async listBookings(
    opts: {
      status?: CalcomBookingStatus;
      eventTypeId?: number;
      attendeeEmail?: string;
      take?: number;
    } = {},
  ): Promise<CalcomBooking[]> {
    const args = buildBookingsListArgs(opts);
    const res = await this.exec(args);
    return parseJsonRecords(res.stdout).map((rec) => CalcomBookingSchema.parse(rec));
  }

  async getBooking(bookingUid: string): Promise<CalcomBooking> {
    const uid = bookingUid.trim();
    if (!uid) throw new ValidationError("Booking UID is required.");
    const res = await this.exec(["bookings", "get", uid, "--json"]);
    const obj = parseJsonObject(res.stdout) ?? parseJsonRecords(res.stdout)[0];
    if (!obj) {
      throw new CliError(`Cal.com returned no data for booking '${uid}'.`);
    }
    return CalcomBookingSchema.parse(unwrapEnvelope(obj));
  }

  async confirmBooking(bookingUid: string): Promise<Record<string, unknown>> {
    const uid = bookingUid.trim();
    if (!uid) throw new ValidationError("Booking UID is required.");
    const res = await this.exec(["bookings", "confirm", uid, "--json"]);
    return parseJsonObject(res.stdout) ?? { uid, status: "confirmed" };
  }

  async declineBooking(bookingUid: string, reason?: string): Promise<Record<string, unknown>> {
    const uid = bookingUid.trim();
    if (!uid) throw new ValidationError("Booking UID is required.");
    const args: string[] = ["bookings", "decline", uid];
    if (reason?.trim()) args.push("--reason", reason.trim());
    args.push("--json");
    const res = await this.exec(args);
    return parseJsonObject(res.stdout) ?? { uid, status: "declined" };
  }

  async listWebhooks(opts: { take?: number; skip?: number } = {}): Promise<CalcomWebhook[]> {
    const res = await this.exec(buildWebhooksListArgs(opts));
    return parseJsonRecords(res.stdout).map((rec) => CalcomWebhookSchema.parse(rec));
  }

  async createWebhook(opts: {
    subscriberUrl: string;
    triggers: readonly string[];
    active?: boolean;
    secret?: string;
    payloadTemplate?: string;
  }): Promise<CalcomWebhook> {
    let res: ExecResult;
    try {
      res = await this.exec(buildCreateWebhookArgs(opts));
    } catch (err) {
      if (
        err instanceof CliError &&
        err.message.toLowerCase().includes("subscriber url already exists")
      ) {
        throw new CliError(err.message, {
          exitCode: err.exitCode,
          hint: "A webhook for this Discord URL already exists. Re-run with --update-id <webhookId> to update it.",
          cause: err,
        });
      }
      throw err;
    }
    const obj = parseJsonObject(res.stdout) ?? parseJsonRecords(res.stdout)[0];
    if (!obj) {
      throw new CliError("Cal.com returned an empty response when creating webhook.");
    }
    return CalcomWebhookSchema.parse(unwrapEnvelope(obj));
  }

  async upsertWebhook(opts: {
    subscriberUrl: string;
    triggers: readonly string[];
    active?: boolean;
    secret?: string;
    payloadTemplate?: string;
    updateId?: string;
  }): Promise<{ webhook: CalcomWebhook; updated: boolean }> {
    const payload = {
      subscriberUrl: opts.subscriberUrl,
      triggers: opts.triggers,
      active: opts.active,
      secret: opts.secret,
      payloadTemplate: opts.payloadTemplate,
    };
    if (opts.updateId) {
      return { webhook: await this.updateWebhook(opts.updateId, payload), updated: true };
    }

    const targetUrl = opts.subscriberUrl.trim();
    const existing = (await this.listWebhooks({ take: 100 })).find(
      (hook) => hook.subscriberUrl?.trim() === targetUrl,
    );
    if (existing) {
      return { webhook: await this.updateWebhook(existing.id, payload), updated: true };
    }

    return { webhook: await this.createWebhook(payload), updated: false };
  }

  async updateWebhook(
    webhookId: string,
    opts: {
      subscriberUrl?: string;
      triggers?: readonly string[];
      active?: boolean;
      secret?: string;
      payloadTemplate?: string;
    },
  ): Promise<CalcomWebhook> {
    const res = await this.exec(buildUpdateWebhookArgs(webhookId, opts));
    const obj = parseJsonObject(res.stdout) ?? parseJsonRecords(res.stdout)[0];
    if (!obj) {
      throw new CliError(`Cal.com returned no data when updating webhook '${webhookId}'.`);
    }
    return CalcomWebhookSchema.parse(unwrapEnvelope(obj));
  }
}
