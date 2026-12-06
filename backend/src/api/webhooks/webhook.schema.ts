import { z } from 'zod';
import { parseSimulation } from '../../shared/simulate';

/**
 * Deliberately small: we validate only what processing depends on and keep everything else
 * (passthrough) so the stored payload is the sender's original body.
 */
export const webhookSchema = z
  .object({
    eventId: z.string().trim().min(1).max(255),
    type: z.string().trim().min(1).max(255),
    data: z
      .object({
        orderId: z.union([z.string().trim().min(1).max(255), z.number()]),
        simulate: z
          .string()
          .nullish()
          .refine((v) => parseSimulation(v) !== null, {
            message: 'must be ok | always_fail | fail_then_succeed:N | slow:N',
          }),
      })
      .passthrough(),
  })
  .passthrough();

export type WebhookBody = z.infer<typeof webhookSchema>;
