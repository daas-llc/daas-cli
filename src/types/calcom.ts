import { z } from "zod";

export const CalcomAttendeeSchema = z
  .object({
    name: z.string().optional(),
    email: z.string().optional(),
    timeZone: z.string().optional(),
  })
  .passthrough();

export const CalcomBookingSchema = z
  .object({
    uid: z.string().min(1),
    id: z.union([z.number(), z.string()]).optional(),
    title: z.string().optional(),
    status: z.string().optional(),
    start: z.string().optional(),
    startTime: z.string().optional(),
    end: z.string().optional(),
    endTime: z.string().optional(),
    duration: z.number().optional(),
    lengthInMinutes: z.number().optional(),
    eventTypeId: z.number().optional(),
    eventType: z
      .object({
        id: z.number().optional(),
        slug: z.string().optional(),
        title: z.string().optional(),
        lengthInMinutes: z.number().optional(),
        length: z.number().optional(),
      })
      .passthrough()
      .optional(),
    attendees: z.array(CalcomAttendeeSchema).optional(),
  })
  .passthrough();

export type CalcomBooking = z.infer<typeof CalcomBookingSchema>;

export const CalcomWebhookSchema = z
  .object({
    id: z.union([z.string(), z.number()]).transform((v) => String(v)),
    subscriberUrl: z.string().optional(),
    triggers: z.array(z.string()).optional(),
    active: z.boolean().optional(),
    payloadTemplate: z.string().nullable().optional(),
    secret: z.string().nullable().optional(),
  })
  .passthrough();

export type CalcomWebhook = z.infer<typeof CalcomWebhookSchema>;

export type CalcomBookingStatus = "upcoming" | "past" | "cancelled" | "recurring" | "unconfirmed";
