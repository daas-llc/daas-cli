import { z } from "zod";

export const MercuryNotificationInvoiceSnapshotSchema = z.object({
  invoiceId: z.string().min(1),
  invoiceNumber: z.string().optional(),
  status: z.string().min(1),
  displayStatus: z.string().optional(),
  amount: z.number().nonnegative().optional(),
  dueDate: z.string().optional(),
  customerId: z.string().optional(),
  notifiedEvents: z.array(z.string()).default([]),
  updatedAt: z.string().min(1),
});

export type MercuryNotificationInvoiceSnapshot = z.infer<
  typeof MercuryNotificationInvoiceSnapshotSchema
>;

export const MercuryNotificationStateSchema = z.object({
  version: z.literal(1),
  invoices: z.record(z.string(), MercuryNotificationInvoiceSnapshotSchema).default({}),
  processedEventIds: z.array(z.string()).default([]),
});

export type MercuryNotificationState = z.infer<typeof MercuryNotificationStateSchema>;

export interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface DiscordEmbed {
  title?: string;
  description?: string;
  url?: string;
  color?: number;
  timestamp?: string;
  fields?: DiscordEmbedField[];
  footer?: { text: string };
}

export interface DiscordWebhookPayload {
  content?: string;
  username?: string;
  embeds?: DiscordEmbed[];
  allowed_mentions?: {
    parse: string[];
    users?: string[];
  };
}

export interface NotificationEvent<T = Record<string, unknown>> {
  type: string;
  idempotencyKey: string;
  occurredAt: string;
  source: string;
  data: T;
}

export interface NotificationHandler<T = Record<string, unknown>> {
  eventType: string;
  description: string;
  toDiscordEmbed(event: NotificationEvent<T>): DiscordEmbed;
}
