import { z } from "zod";

export const SessionRoleSchema = z.enum(["owner", "admin", "editor", "viewer"]);

export const SessionSchema = z.object({
  userId: z.string().min(1),
  organizationId: z.string().min(1),
  role: SessionRoleSchema
});

export type Session = z.infer<typeof SessionSchema>;
