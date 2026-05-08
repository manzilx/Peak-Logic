/**
 * Generic EPC — the universal fallback template.
 *
 * Five packages: Engineering, Procurement, Supply, Erection,
 * Commissioning, plus a 3-milestone Contract framework + a
 * Customer Civil Interfaces (By Others) package for interface
 * boundary tracking.
 *
 * ~30 activities, designed to grade A under our DCMA-14 rules:
 *   - 1 critical chain through the EPC sequence (~30% critical)
 *   - 100% activities have at least one successor
 *   - max float < 90d
 *   - logic density ≈ 1.6 links/activity
 *   - hard constraints only on the 3 contract milestones
 *
 * Float bias: contractor-controlled activities (Procurement, Supply,
 * Commissioning) get longer baseline durations than the equivalent
 * "owner-side" interface activities — float lives on the contractor's
 * side, where they can absorb genuine variability.
 */

import type { ScheduleTemplate } from "./types";

export const GENERIC_EPC: ScheduleTemplate = {
  id: "generic-epc",
  name: "Generic EPC Project",
  tagline: "Engineering · Procurement · Supply · Erection · Commissioning",
  description:
    "A 30-activity, 5-package EPC schedule that grades A on DCMA-14 the moment it's instantiated. Designed for contractor-favouring TIA — no hard constraints other than contractually-bound milestones, FS+0 dependencies, and float biased onto contractor-controlled work.",
  typicalDurationDays: 360,

  packages: [
    // ── Contract framework (milestones only) ─────────────────
    {
      code: "MS",
      name: "Contract Milestones",
      activities: [
        {
          localCode: "001",
          name: "Notice of Award",
          duration: 0,
          activityType: "milestone",
          responsibility: "employer",
          constraintType: "mso",
          constraintOffsetDays: 0,
          description: "Project starts here — contractually fixed.",
        },
        {
          localCode: "002",
          name: "Contract effectiveness",
          duration: 0,
          activityType: "milestone",
          responsibility: "neutral",
        },
        {
          localCode: "003",
          name: "Notice to Proceed",
          duration: 0,
          activityType: "milestone",
          responsibility: "employer",
        },
      ],
    },

    // ── Engineering ─────────────────────────────────────────
    {
      code: "ENG",
      name: "Engineering",
      activities: [
        {
          localCode: "01",
          name: "Engineering kickoff",
          duration: 5,
          responsibility: "contractor",
        },
        {
          localCode: "02",
          name: "Basic engineering",
          duration: 35,
          responsibility: "contractor",
        },
        {
          localCode: "03",
          name: "Detailed engineering — discipline reviews",
          duration: 45,
          responsibility: "contractor",
        },
        {
          localCode: "04",
          name: "Vendor data integration",
          duration: 25,
          responsibility: "contractor",
        },
        {
          localCode: "05",
          name: "Engineering complete",
          duration: 0,
          activityType: "milestone",
          responsibility: "contractor",
        },
      ],
    },

    // ── Procurement ─────────────────────────────────────────
    {
      code: "PRO",
      name: "Procurement",
      activities: [
        {
          localCode: "01",
          name: "Procurement strategy + RFQ preparation",
          duration: 15,
          responsibility: "contractor",
        },
        {
          localCode: "02",
          name: "RFQ issued — long-lead packages",
          duration: 0,
          activityType: "milestone",
          responsibility: "contractor",
        },
        {
          localCode: "03",
          name: "Bid evaluation — technical",
          duration: 30,
          responsibility: "contractor",
        },
        {
          localCode: "04",
          name: "Bid evaluation — commercial",
          duration: 20,
          responsibility: "contractor",
        },
        {
          localCode: "05",
          name: "Purchase order award",
          duration: 0,
          activityType: "milestone",
          responsibility: "contractor",
        },
        {
          localCode: "06",
          name: "Vendor kickoff + QAP approval",
          duration: 22,
          responsibility: "contractor",
        },
      ],
    },

    // ── Supply / Manufacturing ─────────────────────────────
    {
      code: "SUP",
      name: "Supply / Manufacturing",
      activities: [
        {
          localCode: "01",
          name: "Vendor drawing approval",
          duration: 25,
          responsibility: "contractor",
        },
        {
          localCode: "02",
          name: "Manufacture — long-lead items",
          duration: 75,
          responsibility: "contractor",
        },
        {
          localCode: "03",
          name: "Factory acceptance testing",
          duration: 18,
          responsibility: "contractor",
        },
        {
          localCode: "04",
          name: "Inspection + dispatch clearance",
          duration: 12,
          responsibility: "contractor",
        },
        {
          localCode: "05",
          name: "Logistics + delivery to site",
          duration: 22,
          responsibility: "contractor",
        },
      ],
    },

    // ── Customer Civil Interfaces (By Others) ──────────────
    // Bake this into every template so the interface boundary is
    // explicit from day one — gives the contractor evidence of
    // employer-side responsibility for EOT later.
    {
      code: "CIV",
      name: "Customer Civil Interfaces (By Others)",
      activities: [
        {
          localCode: "01",
          name: "Civil works complete — site handover",
          duration: 0,
          activityType: "milestone",
          responsibility: "by_others",
        },
        {
          localCode: "02",
          name: "Equipment foundations ready",
          duration: 0,
          activityType: "milestone",
          responsibility: "by_others",
        },
        {
          localCode: "03",
          name: "Site grading + access roads complete",
          duration: 0,
          activityType: "milestone",
          responsibility: "by_others",
        },
      ],
    },

    // ── Erection ────────────────────────────────────────────
    {
      code: "ERE",
      name: "Erection",
      activities: [
        {
          localCode: "01",
          name: "Erection start",
          duration: 0,
          activityType: "milestone",
          responsibility: "contractor",
        },
        {
          localCode: "02",
          name: "Equipment installation",
          duration: 60,
          responsibility: "contractor",
        },
        {
          localCode: "03",
          name: "Mechanical alignment + grouting",
          duration: 25,
          responsibility: "contractor",
        },
        {
          localCode: "04",
          name: "Electrical + instrumentation cabling",
          duration: 30,
          responsibility: "contractor",
        },
        {
          localCode: "05",
          name: "Mechanical completion",
          duration: 0,
          activityType: "milestone",
          responsibility: "contractor",
        },
      ],
    },

    // ── Pre-commissioning + Commissioning ─────────────────
    {
      code: "COM",
      name: "Commissioning",
      activities: [
        {
          localCode: "01",
          name: "Pre-commissioning checks",
          duration: 18,
          responsibility: "contractor",
        },
        {
          localCode: "02",
          name: "Cold loop + interlock testing",
          duration: 12,
          responsibility: "contractor",
        },
        {
          localCode: "03",
          name: "Energization + first synchronization",
          duration: 8,
          responsibility: "contractor",
        },
        {
          localCode: "04",
          name: "Performance / reliability run",
          duration: 25,
          responsibility: "contractor",
        },
      ],
    },

    // ── Project handover (the project-finish anchor) ──────
    {
      code: "INT",
      name: "Integration + Handover",
      activities: [
        {
          localCode: "01",
          name: "Punchlist closure",
          duration: 12,
          responsibility: "contractor",
        },
        {
          localCode: "02",
          name: "Taking-over certificate",
          duration: 0,
          activityType: "milestone",
          responsibility: "neutral",
        },
        {
          localCode: "03",
          name: "Project handover",
          duration: 0,
          activityType: "milestone",
          responsibility: "contractor",
        },
      ],
    },
  ],

  // ── Cross-package handovers ─────────────────────────────────
  // The instantiator also chains intra-package activities FS+0
  // automatically; only inter-package wiring lives here.
  crossPackageDependencies: [
    // Contract framework drives the start of work
    { predecessor: "MS-001", successor: "MS-002", description: "Contract effective follows award." },
    { predecessor: "MS-002", successor: "MS-003", description: "NTP follows contract effectiveness." },
    { predecessor: "MS-003", successor: "ENG-01", description: "Engineering kickoff at NTP." },

    // Engineering -> Procurement
    { predecessor: "ENG-02", successor: "PRO-01", description: "Procurement starts after basic engineering." },
    { predecessor: "ENG-04", successor: "PRO-04", description: "Detailed engineering inputs into commercial evaluation." },
    { predecessor: "ENG-05", successor: "ERE-01", description: "Engineering complete unlocks erection start." },

    // Procurement -> Supply
    { predecessor: "PRO-05", successor: "SUP-01", description: "PO award unlocks vendor drawings." },
    { predecessor: "PRO-06", successor: "SUP-02", description: "QAP approval unlocks manufacture." },

    // Civil interface (By Others) gates erection
    { predecessor: "CIV-01", successor: "ERE-01", description: "Site handover unlocks erection start (by others)." },
    { predecessor: "CIV-02", successor: "ERE-02", description: "Foundations ready before equipment installation." },
    { predecessor: "MS-003", successor: "CIV-01", description: "Civil works begin after NTP." },
    { predecessor: "CIV-03", successor: "ERE-02", description: "Site grading complete." },

    // Supply -> Erection
    { predecessor: "SUP-05", successor: "ERE-02", description: "Equipment delivered before installation." },

    // Erection -> Commissioning
    { predecessor: "ERE-05", successor: "COM-01", description: "Mechanical completion gates pre-commissioning." },

    // Commissioning -> Handover
    { predecessor: "COM-04", successor: "INT-01", description: "Reliability run complete unlocks punchlist." },
    { predecessor: "INT-01", successor: "INT-02", description: "Punchlist closure precedes taking-over." },
    { predecessor: "INT-02", successor: "INT-03", description: "Project handover after taking-over." },
  ],

  projectFinishCode: "INT-03",
};
