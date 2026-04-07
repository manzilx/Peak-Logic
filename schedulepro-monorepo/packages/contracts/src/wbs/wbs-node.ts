import { z } from "zod";

export const WbsNodeSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  parentId: z.string().nullable(),
  code: z.string().min(1),
  name: z.string().min(1),
  sortOrder: z.number().int(),
  activityCount: z.number().int().optional()
});

export type WbsNode = z.infer<typeof WbsNodeSchema>;

export const WbsTreeNodeSchema: z.ZodType<WbsTreeNode> = z.lazy(() =>
  WbsNodeSchema.extend({
    children: z.array(WbsTreeNodeSchema)
  })
);

export type WbsTreeNode = z.infer<typeof WbsNodeSchema> & {
  children: WbsTreeNode[];
};

export const CreateWbsNodeSchema = z.object({
  projectId: z.string().min(1),
  parentId: z.string().nullable().default(null),
  code: z.string().min(1),
  name: z.string().min(1),
  sortOrder: z.number().int().default(0)
});

export type CreateWbsNode = z.infer<typeof CreateWbsNodeSchema>;

export const UpdateWbsNodeSchema = CreateWbsNodeSchema.omit({
  projectId: true
}).partial();

export type UpdateWbsNode = z.infer<typeof UpdateWbsNodeSchema>;
