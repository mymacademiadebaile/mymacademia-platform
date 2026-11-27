import { z } from "zod";
import { optionalDniSchema } from "../../common/dni";

// Shared by reception and administrative imports. Keep their identity rules identical.
export const contactFieldsSchema = z.object({
  branchId: z.string().regex(/^[a-f\d]{24}$/i, "El identificador no es válido"),
  firstName: z.string().trim().min(2).max(80), lastName: z.string().trim().min(2).max(80),
  email: z.union([z.email(), z.literal("")]).optional(), phone: z.string().trim().max(40).optional(),
  dni: optionalDniSchema,
  notes: z.string().trim().max(1000).optional(),
  source: z.object({ platform: z.string().trim().min(1).max(80), campaign: z.string().max(160).optional(),
    advertisement: z.string().max(160).optional(), externalId: z.string().max(160).optional() }).optional(),
  preferences: z.object({ emailReminders: z.boolean(), marketing: z.boolean() }).optional()
});
export const contactCreateSchema = contactFieldsSchema.extend({ creationKey: z.string().min(16).max(100) });
