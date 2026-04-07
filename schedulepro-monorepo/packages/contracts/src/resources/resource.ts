import { z } from "zod";

export const ResourceTypeSchema = z.enum(["labor", "material", "equipment"]);

export const ResourceSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  name: z.string().min(1),
  resourceType: ResourceTypeSchema,
  maxUnits: z.number(),
  costPerHour: z.number(),
  calendarId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string()
});

export type Resource = z.infer<typeof ResourceSchema>;

export const CreateResourceSchema = z.object({
  projectId: z.string().min(1),
  name: z.string().min(1),
  resourceType: ResourceTypeSchema.default("labor"),
  maxUnits: z.number().default(1.0),
  costPerHour: z.number().default(0),
  calendarId: z.string().nullable().default(null)
});

export type CreateResource = z.infer<typeof CreateResourceSchema>;

export const UpdateResourceSchema = CreateResourceSchema.omit({
  projectId: true
}).partial();

export type UpdateResource = z.infer<typeof UpdateResourceSchema>;

// ── Resource Assignment ────────────────────────

export const ResourceAssignmentSchema = z.object({
  id: z.string().min(1),
  activityId: z.string().min(1),
  resourceId: z.string().min(1),
  units: z.number(),
  cost: z.number()
});

export type ResourceAssignment = z.infer<typeof ResourceAssignmentSchema>;

export const CreateResourceAssignmentSchema = z.object({
  activityId: z.string().min(1),
  resourceId: z.string().min(1),
  units: z.number().default(1.0),
  cost: z.number().default(0)
});

export type CreateResourceAssignment = z.infer<
  typeof CreateResourceAssignmentSchema
>;
