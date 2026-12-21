import { z } from "zod";
import { CurrencyCodeSchema, EmailSchema, IsoDateSchema } from "./common.js";

export const SessionLedgerStatusSchema = z.enum(["invoiced", "paid", "confirmed", "cancelled"]);

export type SessionLedgerStatus = z.infer<typeof SessionLedgerStatusSchema>;

export const SessionLedgerEntrySchema = z.object({
  bookingUid: z.string().min(1),
  eventTypeId: z.number().optional(),
  eventTypeSlug: z.string().optional(),
  title: z.string().optional(),
  start: z.string().optional(),
  end: z.string().optional(),
  attendeeName: z.string().min(1),
  attendeeEmail: EmailSchema,
  mercuryCustomerId: z.string().min(1),
  mercuryInvoiceId: z.string().min(1),
  invoiceNumber: z.string().min(1),
  amountUsd: z.number().nonnegative(),
  currencyCode: CurrencyCodeSchema.default("USD"),
  dueDate: IsoDateSchema,
  status: SessionLedgerStatusSchema,
  paidAmountUsd: z.number().nonnegative().default(0),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  confirmedAt: z.string().optional(),
  cancelledAt: z.string().optional(),
  cancelReason: z.string().optional(),
});

export type SessionLedgerEntry = z.infer<typeof SessionLedgerEntrySchema>;

export const SessionLedgerSchema = z.object({
  version: z.literal(1),
  entries: z.record(z.string(), SessionLedgerEntrySchema),
});

export type SessionLedger = z.infer<typeof SessionLedgerSchema>;
