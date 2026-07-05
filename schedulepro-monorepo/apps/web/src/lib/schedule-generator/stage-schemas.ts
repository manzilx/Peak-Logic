import { z } from "zod";

/**
 * Wire schemas for the STAGED schedule generator.
 *
 * The old one-shot generator asked the model for a complete 50-200
 * activity schedule in a single response — which hit token limits
 * and failed schema validation often enough that users saw opaque
 * 500s. The staged pipeline makes several small calls instead:
 *
 *   Stage 1  /api/generate-schedule/wbs           → WBS + per-package plan
 *   Stage 2  /api/generate-schedule/activities    → activities for ONE package
 *   Stage 3  /api/generate-schedule/dependencies  → cross-package links
 *   Refine   /api/generate-schedule/refine        → patch ops from chat
 *
 * Each response is small (≤ ~4k tokens), so truncation and parse
 * failures effectively disappear — and the client can show live
 * progress between stages.
 */

// ── Common pieces ──────────────────────────────────────────

export const GenWbsNodeSchema = z.object({
  code: z.string().min(1),
  name: z.string().min(1),
  parentCode: z.string().nullable(),
});
export type GenWbsNode = z.infer<typeof GenWbsNodeSchema>;

/** Matches the CPM engine's InlineActivitySchema and the domain
 *  ConstraintType — lowercase on the wire. */
export const GenConstraintTypeSchema = z.enum([
  "asap",
  "alap",
  "snet",
  "snlt",
  "fnet",
  "fnlt",
  "mso",
  "mfo",
]);
export type GenConstraintType = z.infer<typeof GenConstraintTypeSchema>;

export const GenResponsibilitySchema = z.enum([
  "contractor",
  "employer",
  "neutral",
  "by_others",
]);
export type GenResponsibility = z.infer<typeof GenResponsibilitySchema>;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export const GenActivitySchema = z.object({
  code: z.string().min(1),
  name: z.string().min(1),
  wbsCode: z.string().min(1),
  duration: z.number().int().min(0),
  activityType: z.enum(["task", "milestone"]),
  // Rich fields — optional so every pre-existing payload still
  // parses. Written by the dedicated set_* ops, not update_activity.
  responsibility: GenResponsibilitySchema.optional(),
  constraintType: GenConstraintTypeSchema.nullable().optional(),
  constraintDate: z.string().regex(ISO_DATE).nullable().optional(),
  description: z.string().optional(),
});
export type GenActivity = z.infer<typeof GenActivitySchema>;

export const GenDependencySchema = z.object({
  predecessorCode: z.string().min(1),
  successorCode: z.string().min(1),
  depType: z.enum(["FS", "SS", "FF", "SF"]).default("FS"),
  lag: z.number().int().default(0),
});
export type GenDependency = z.infer<typeof GenDependencySchema>;

// ── Stage 1: WBS + package plan ───────────────────────────

export const ScopePackageInputSchema = z.object({
  name: z.string(),
  included: z.boolean(),
  customerScope: z.boolean(),
});

export const WbsStageRequestSchema = z.object({
  projectType: z.string(),
  projectName: z.string(),
  durationMonths: z.number().int().min(1).max(240),
  scopePackages: z.array(ScopePackageInputSchema),
  notes: z.string().default(""),
});
export type WbsStageRequest = z.infer<typeof WbsStageRequestSchema>;

export const PackagePlanSchema = z.object({
  /** Leaf WBS code this plan generates into. */
  wbsCode: z.string().min(1),
  packageName: z.string().min(1),
  /** How many activities stage 2 should produce for this package. */
  activityCount: z.number().int().min(2).max(40),
  /** One-line guidance for the stage-2 call ("focus on absorber
   *  erection sequence incl. internals, spray banks, mist
   *  eliminators"). */
  guidance: z.string().default(""),
});
export type PackagePlan = z.infer<typeof PackagePlanSchema>;

export const WbsStageResponseSchema = z.object({
  wbs: z.array(GenWbsNodeSchema).min(1),
  packagePlans: z.array(PackagePlanSchema).min(1),
  /** Project-level milestones generated up-front (NTP, COD, key
   *  interfaces). Stage 3 wires them to the network. */
  milestones: z.array(GenActivitySchema),
});
export type WbsStageResponse = z.infer<typeof WbsStageResponseSchema>;

// ── Stage 2: activities for one package ───────────────────

export const ActivitiesStageRequestSchema = z.object({
  projectType: z.string(),
  projectName: z.string(),
  durationMonths: z.number().int(),
  plan: PackagePlanSchema,
  /** Compact context: other package codes+names so the model knows
   *  what NOT to generate (boundaries). */
  otherPackages: z.array(z.object({ wbsCode: z.string(), name: z.string() })),
  notes: z.string().default(""),
});
export type ActivitiesStageRequest = z.infer<
  typeof ActivitiesStageRequestSchema
>;

export const ActivitiesStageResponseSchema = z.object({
  activities: z.array(GenActivitySchema).min(1),
  /** Dependencies BETWEEN activities of this package only. */
  internalDependencies: z.array(GenDependencySchema),
});
export type ActivitiesStageResponse = z.infer<
  typeof ActivitiesStageResponseSchema
>;

// ── Stage 3: cross-package dependencies ────────────────────

export const DependenciesStageRequestSchema = z.object({
  projectType: z.string(),
  durationMonths: z.number().int(),
  /** Compact activity list: code + name + wbsCode + type. */
  activities: z.array(
    z.object({
      code: z.string(),
      name: z.string(),
      wbsCode: z.string(),
      activityType: z.enum(["task", "milestone"]),
    })
  ),
  notes: z.string().default(""),
});
export type DependenciesStageRequest = z.infer<
  typeof DependenciesStageRequestSchema
>;

export const DependenciesStageResponseSchema = z.object({
  dependencies: z.array(GenDependencySchema),
});
export type DependenciesStageResponse = z.infer<
  typeof DependenciesStageResponseSchema
>;

// ── Refine: conversational patch ops ──────────────────────

export const RefineOpSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("add_activity"), activity: GenActivitySchema }),
  z.object({
    op: z.literal("update_activity"),
    code: z.string(),
    patch: z.object({
      name: z.string().optional(),
      duration: z.number().int().min(0).optional(),
      wbsCode: z.string().optional(),
      activityType: z.enum(["task", "milestone"]).optional(),
    }),
  }),
  z.object({ op: z.literal("delete_activity"), code: z.string() }),
  z.object({ op: z.literal("add_dependency"), dependency: GenDependencySchema }),
  z.object({
    op: z.literal("delete_dependency"),
    predecessorCode: z.string(),
    successorCode: z.string(),
  }),
  z.object({ op: z.literal("add_wbs"), wbs: GenWbsNodeSchema }),
  // ── Extended ops (additive — older responses parse unchanged) ──
  z.object({
    op: z.literal("update_dependency"),
    predecessorCode: z.string(),
    successorCode: z.string(),
    patch: z.object({
      depType: z.enum(["FS", "SS", "FF", "SF"]).optional(),
      lag: z.number().int().optional(),
    }),
  }),
  z.object({
    op: z.literal("update_wbs"),
    code: z.string(),
    // Rename only — parentCode moves risk WBS cycles.
    patch: z.object({ name: z.string().min(1) }),
  }),
  z.object({
    op: z.literal("delete_wbs"),
    code: z.string(),
    /** Required when the node still has activities; they move here. */
    reassignTo: z.string().optional(),
  }),
  z.object({
    op: z.literal("set_constraint"),
    code: z.string(),
    /** null clears the constraint (and its date). */
    constraintType: GenConstraintTypeSchema.nullable(),
    constraintDate: z.string().regex(ISO_DATE).nullable().optional(),
  }),
  z.object({
    op: z.literal("set_responsibility"),
    code: z.string(),
    responsibility: GenResponsibilitySchema,
  }),
  z.object({
    op: z.literal("set_description"),
    code: z.string(),
    description: z.string(),
  }),
  z.object({
    op: z.literal("scale_durations"),
    /** Exactly one selector: explicit codes OR a WBS subtree. */
    codes: z.array(z.string()).optional(),
    wbsCode: z.string().optional(),
    /** Exactly one of factor|delta. Delta in working days. */
    factor: z.number().min(0.1).max(10).optional(),
    delta: z.number().int().optional(),
  }),
]);
export type RefineOp = z.infer<typeof RefineOpSchema>;

export const RefineRequestSchema = z.object({
  instruction: z.string().min(1),
  /** Compact current schedule so the model can reference codes. */
  schedule: z.object({
    wbs: z.array(GenWbsNodeSchema),
    activities: z.array(GenActivitySchema),
    dependencies: z.array(GenDependencySchema),
  }),
  /** Optional project context (name, target duration, start date,
   *  site notes) rendered into the refine prompt. Fully backward
   *  compatible — requests without it parse exactly as before. */
  context: z
    .object({
      projectName: z.string(),
      durationMonths: z.number().int().positive(),
      startDate: z.string(),
      notes: z.string(),
    })
    .partial()
    .optional(),
});
export type RefineRequest = z.infer<typeof RefineRequestSchema>;

export const RefineResponseSchema = z.object({
  /** One-sentence summary of what changed ("Added 5 FGD ductwork
   *  activities and linked them after absorber erection"). */
  summary: z.string(),
  ops: z.array(RefineOpSchema),
});
export type RefineResponse = z.infer<typeof RefineResponseSchema>;
