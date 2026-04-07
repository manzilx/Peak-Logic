import { z } from "zod";

export const DependencyTypeSchema = z.enum(["fs", "ss", "ff", "sf"]);

export const DependencySchema = z.object({
  id: z.string().min(1),
  predecessorId: z.string().min(1),
  successorId: z.string().min(1),
  type: DependencyTypeSchema,
  lagDays: z.number().int()
});

export type Dependency = z.infer<typeof DependencySchema>;

export const CreateDependencySchema = z.object({
  predecessorId: z.string().min(1),
  successorId: z.string().min(1),
  type: DependencyTypeSchema.default("fs"),
  lagDays: z.number().int().default(0)
});

export type CreateDependency = z.infer<typeof CreateDependencySchema>;
