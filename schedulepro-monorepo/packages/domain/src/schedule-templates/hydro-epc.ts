/**
 * Hydro Power Plant EPC — derived from the user's
 * hydro_power_project_epc_quality_fixed.xer (which grades A under
 * our DCMA-14 rules: 31.5% critical, max float 133d, no open ends).
 *
 * Three primary equipment chains: HM (Hydro-Mechanical),
 * EM (Electro-Mechanical / turbine-generator), SWY (Switchyard).
 * Each chain follows Engineering → Procurement → Supply → Erection
 * → Pre-commissioning → Commissioning. They converge on the
 * project-handover milestone (INT-005).
 *
 * Customer Civil Interfaces (By Others) is forked into per-package
 * handover sub-milestones (HM-CIV-XX, EM-CIV-XX, SWY-CIV-XX) so
 * the interface boundary is explicit on every chain.
 */

import type { ScheduleTemplate } from "./types";

export const HYDRO_EPC: ScheduleTemplate = {
  id: "hydro-epc",
  name: "Hydro Power Plant (EPC)",
  tagline: "HM + EM + SWY chains, civil interface by others, INT handover",
  description:
    "EPC schedule for a hydro power plant with three equipment packages — Hydro-Mechanical (intake/penstock/butterfly valves), Electro-Mechanical (turbine, generator, governor, exciter), and Switchyard (transformers, GIS, protection). Mirrors the structure of a real grade-A reference programme. ~140 activities, ~30% critical-path coverage, max float < 150d.",
  typicalDurationDays: 720,

  packages: [
    // ── Contract framework ────────────────────────────────
    {
      code: "MS",
      name: "Contract Milestones",
      activities: [
        { localCode: "001", name: "Notice of Award", duration: 0, activityType: "milestone", responsibility: "employer", constraintType: "mso", constraintOffsetDays: 0 },
        { localCode: "002", name: "Contract effectiveness", duration: 0, activityType: "milestone", responsibility: "neutral" },
        { localCode: "002A", name: "Project mobilization, kickoff, baseline schedule", duration: 25, responsibility: "contractor" },
        { localCode: "003", name: "Notice to Proceed", duration: 0, activityType: "milestone", responsibility: "employer" },
        { localCode: "004", name: "Site possession + access roads", duration: 0, activityType: "milestone", responsibility: "by_others" },
        { localCode: "005", name: "Common facilities engineering start", duration: 0, activityType: "milestone", responsibility: "contractor" },
      ],
    },

    // ── HYDRO-MECHANICAL ───────────────────────────────────
    {
      code: "HM-ENG",
      name: "HM Engineering",
      activities: [
        { localCode: "01", name: "Engineering start", duration: 0, activityType: "milestone", responsibility: "contractor" },
        { localCode: "02", name: "Basic engineering — intake gates + penstock", duration: 30, responsibility: "contractor" },
        { localCode: "03", name: "Detailed engineering reviews", duration: 35, responsibility: "contractor" },
        { localCode: "04", name: "Engineering complete", duration: 0, activityType: "milestone", responsibility: "contractor" },
      ],
    },
    {
      code: "HM-PRO",
      name: "HM Procurement",
      activities: [
        { localCode: "01", name: "Procurement strategy + RFQ prep", duration: 12, responsibility: "contractor" },
        { localCode: "02", name: "Issue RFQ for intake gates, butterfly valves", duration: 0, activityType: "milestone", responsibility: "contractor" },
        { localCode: "03", name: "Bid evaluation — technical", duration: 22, responsibility: "contractor" },
        { localCode: "04", name: "Bid evaluation — commercial", duration: 18, responsibility: "contractor" },
        { localCode: "05", name: "Technical bid evaluation complete", duration: 0, activityType: "milestone", responsibility: "contractor" },
        { localCode: "06", name: "Commercial evaluation + negotiations", duration: 12, responsibility: "contractor" },
        { localCode: "07", name: "Purchase order award", duration: 0, activityType: "milestone", responsibility: "contractor" },
        { localCode: "08", name: "Vendor kickoff + QAP + expediting plan", duration: 18, responsibility: "contractor" },
      ],
    },
    {
      code: "HM-SUP",
      name: "HM Supply / Manufacturing",
      activities: [
        { localCode: "01", name: "Supply start", duration: 0, activityType: "milestone", responsibility: "contractor" },
        { localCode: "02", name: "Vendor drawing approval", duration: 22, responsibility: "contractor" },
        { localCode: "03", name: "Manufacture — intake gates + stoplogs", duration: 60, responsibility: "contractor" },
        { localCode: "04", name: "Fabricate penstock + butterfly valves", duration: 65, responsibility: "contractor" },
        { localCode: "05", name: "Inspection + dispatch clearance", duration: 14, responsibility: "contractor" },
        { localCode: "06", name: "Logistics + delivery to site", duration: 25, responsibility: "contractor" },
      ],
      // Gates/stoplogs and penstock/valves are separate fabrication
      // lines — run them in parallel off drawing approval.
      internalDependencies: [
        { predecessor: "01", successor: "02" },
        { predecessor: "02", successor: "03" },
        { predecessor: "02", successor: "04" },
        { predecessor: "03", successor: "05" },
        { predecessor: "04", successor: "05" },
        { predecessor: "05", successor: "06" },
      ],
    },
    {
      code: "HM-CIV",
      name: "Customer Civil Interfaces — HM (By Others)",
      activities: [
        { localCode: "01", name: "Intake structure ready", duration: 0, activityType: "milestone", responsibility: "by_others" },
        { localCode: "02", name: "Penstock alignment ready", duration: 0, activityType: "milestone", responsibility: "by_others" },
        { localCode: "03", name: "Butterfly valve foundation ready", duration: 0, activityType: "milestone", responsibility: "by_others" },
      ],
      // Lags model the customer's civil-work durations between
      // interface handovers (the by-others work itself isn't in the
      // contractor's scope, so it appears as elapsed time only).
      internalDependencies: [
        { predecessor: "01", successor: "02", lagDays: 40 },
        { predecessor: "02", successor: "03", lagDays: 30 },
      ],
    },
    {
      code: "HM-ERE",
      name: "HM Erection",
      activities: [
        { localCode: "01", name: "Erection start", duration: 0, activityType: "milestone", responsibility: "contractor" },
        { localCode: "02", name: "Receipt inspection + preservation", duration: 8, responsibility: "contractor" },
        { localCode: "03", name: "Intake gates + stoplog erection", duration: 28, responsibility: "contractor" },
        { localCode: "04", name: "Penstock erection", duration: 35, responsibility: "contractor" },
        { localCode: "05", name: "Butterfly valve installation", duration: 18, responsibility: "contractor" },
        { localCode: "06", name: "HM mechanical completion", duration: 0, activityType: "milestone", responsibility: "contractor" },
      ],
    },

    // ── ELECTRO-MECHANICAL (turbine + generator) ──────────
    {
      code: "EM-ENG",
      name: "EM Engineering",
      activities: [
        { localCode: "01", name: "Engineering start", duration: 0, activityType: "milestone", responsibility: "contractor" },
        { localCode: "02", name: "Basic engineering — runner + generator", duration: 32, responsibility: "contractor" },
        { localCode: "03", name: "Detailed engineering — auxiliary systems", duration: 38, responsibility: "contractor" },
        { localCode: "04", name: "Engineering complete", duration: 0, activityType: "milestone", responsibility: "contractor" },
      ],
    },
    {
      code: "EM-PRO",
      name: "EM Procurement",
      activities: [
        { localCode: "01", name: "Procurement strategy + RFQ prep", duration: 14, responsibility: "contractor" },
        { localCode: "02", name: "Issue RFQ for turbine, generator, governor, exciter", duration: 0, activityType: "milestone", responsibility: "contractor" },
        { localCode: "03", name: "Bid evaluation — technical, hydro turbine", duration: 24, responsibility: "contractor" },
        { localCode: "04", name: "Bid evaluation — technical, generator", duration: 22, responsibility: "contractor" },
        { localCode: "05", name: "Bid evaluation — commercial", duration: 16, responsibility: "contractor" },
        { localCode: "06", name: "Receive vendor offers", duration: 12, responsibility: "contractor" },
        { localCode: "07", name: "Technical bid evaluation, hydro turbine", duration: 18, responsibility: "contractor" },
        { localCode: "08", name: "Technical bid evaluation, generator", duration: 18, responsibility: "contractor" },
        { localCode: "09", name: "Commercial evaluation + negotiations", duration: 14, responsibility: "contractor" },
        { localCode: "10", name: "PO award — turbine generator", duration: 0, activityType: "milestone", responsibility: "contractor" },
        { localCode: "11", name: "PO award — brackets, exciter", duration: 0, activityType: "milestone", responsibility: "contractor" },
        { localCode: "12", name: "Vendor kickoff + QAP + expediting plan", duration: 18, responsibility: "contractor" },
      ],
    },
    {
      code: "EM-SUP",
      name: "EM Supply / Manufacturing",
      activities: [
        { localCode: "01", name: "Supply start", duration: 0, activityType: "milestone", responsibility: "contractor" },
        { localCode: "02", name: "Vendor drawing approval", duration: 28, responsibility: "contractor" },
        { localCode: "03", name: "Manufacture spiral case", duration: 75, responsibility: "contractor" },
        { localCode: "04", name: "Manufacture guide vane assembly, head cover, bottom ring", duration: 65, responsibility: "contractor" },
        { localCode: "05", name: "Manufacture runner + shaft", duration: 80, responsibility: "contractor" },
        { localCode: "06", name: "Manufacture stator core + frame", duration: 75, responsibility: "contractor" },
        { localCode: "07", name: "Manufacture governor + exciter", duration: 55, responsibility: "contractor" },
        { localCode: "08", name: "Manufacture rotor, poles", duration: 70, responsibility: "contractor" },
        { localCode: "09", name: "Manufacture DE bracket + auxiliaries", duration: 45, responsibility: "contractor" },
        { localCode: "10", name: "Shop assembly, routine + type tests", duration: 35, responsibility: "contractor" },
        { localCode: "11", name: "Dispatch clearance", duration: 14, responsibility: "contractor" },
        { localCode: "12", name: "Transportation of spiral case", duration: 18, responsibility: "contractor" },
        { localCode: "13", name: "Transportation of runner, shaft, stator", duration: 22, responsibility: "contractor" },
        { localCode: "14", name: "Supply complete at site", duration: 0, activityType: "milestone", responsibility: "contractor" },
      ],
      // Manufacturing runs on parallel vendor lines — the default
      // serial FS+0 chain would put ~465d of shop work end-to-end and
      // inflate the whole project by years.
      internalDependencies: [
        { predecessor: "01", successor: "02" },
        // Vendor drawing approval releases every manufacturing line.
        { predecessor: "02", successor: "03" },
        { predecessor: "02", successor: "05" },
        { predecessor: "02", successor: "06" },
        { predecessor: "02", successor: "07" },
        { predecessor: "02", successor: "08" },
        { predecessor: "02", successor: "09" },
        // Guide vanes/head cover follow the spiral case on the same line.
        { predecessor: "03", successor: "04" },
        // Shop assembly + type tests need the rotating and stator parts.
        { predecessor: "05", successor: "10" },
        { predecessor: "06", successor: "10" },
        { predecessor: "07", successor: "10" },
        { predecessor: "08", successor: "10" },
        { predecessor: "09", successor: "10" },
        // Dispatch clearance covers embedded parts and tested assemblies.
        { predecessor: "04", successor: "11" },
        { predecessor: "10", successor: "11" },
        // Transports run in parallel.
        { predecessor: "11", successor: "12" },
        { predecessor: "11", successor: "13" },
        { predecessor: "12", successor: "14" },
        { predecessor: "13", successor: "14" },
      ],
    },
    {
      code: "EM-CIV",
      name: "Customer Civil Interfaces — EM (By Others)",
      activities: [
        { localCode: "01", name: "Powerhouse ready for EM erection", duration: 0, activityType: "milestone", responsibility: "by_others" },
        { localCode: "02", name: "Crane beam ready", duration: 0, activityType: "milestone", responsibility: "by_others" },
        { localCode: "03", name: "Generator floor ready", duration: 0, activityType: "milestone", responsibility: "by_others" },
      ],
      // Lags model the customer's civil-work durations between
      // interface handovers (by-others work shown as elapsed time only).
      internalDependencies: [
        { predecessor: "01", successor: "02", lagDays: 40 },
        { predecessor: "02", successor: "03", lagDays: 40 },
      ],
    },
    {
      code: "EM-ERE",
      name: "EM Erection",
      activities: [
        { localCode: "01", name: "Erection start", duration: 0, activityType: "milestone", responsibility: "contractor" },
        { localCode: "02", name: "Receipt inspection + preservation", duration: 10, responsibility: "contractor" },
        { localCode: "03", name: "Spiral case, stay ring, bottom ring", duration: 28, responsibility: "contractor" },
        { localCode: "04", name: "Further spiral case + draft tube liner", duration: 22, responsibility: "contractor" },
        { localCode: "05", name: "Guide vane assembly, head cover, operating ring", duration: 26, responsibility: "contractor" },
        { localCode: "06", name: "Runner, shaft, guide bearing + thrust bearing", duration: 30, responsibility: "contractor" },
        { localCode: "07", name: "Generator stator erection + alignment", duration: 25, responsibility: "contractor" },
        { localCode: "08", name: "Rotor, DE bracket assembly", duration: 22, responsibility: "contractor" },
        { localCode: "09", name: "Further generator auxiliaries", duration: 18, responsibility: "contractor" },
        { localCode: "10", name: "Governor, excitation system installation", duration: 16, responsibility: "contractor" },
        { localCode: "12", name: "Cabling, instrumentation, SCADA wiring", duration: 28, responsibility: "contractor" },
        { localCode: "13", name: "Protection, control + SCADA wiring", duration: 22, responsibility: "contractor" },
        { localCode: "14", name: "Alignment, coupling, mechanical run readiness", duration: 14, responsibility: "contractor" },
        { localCode: "15", name: "EM mechanical completion", duration: 0, activityType: "milestone", responsibility: "contractor" },
      ],
    },

    // ── SWITCHYARD ─────────────────────────────────────────
    {
      code: "SWY-ENG",
      name: "SWY Engineering",
      activities: [
        { localCode: "01", name: "Engineering start", duration: 0, activityType: "milestone", responsibility: "contractor" },
        { localCode: "02", name: "Basic engineering — GIS, transformers", duration: 28, responsibility: "contractor" },
        { localCode: "03", name: "Detailed engineering — protection + control", duration: 30, responsibility: "contractor" },
        { localCode: "04", name: "Engineering complete", duration: 0, activityType: "milestone", responsibility: "contractor" },
      ],
    },
    {
      code: "SWY-PRO",
      name: "SWY Procurement",
      activities: [
        { localCode: "01", name: "Procurement strategy + RFQ prep", duration: 12, responsibility: "contractor" },
        { localCode: "02", name: "Issue RFQ for transformers, GIS, bus ducts", duration: 0, activityType: "milestone", responsibility: "contractor" },
        { localCode: "03", name: "Bid evaluation — technical", duration: 22, responsibility: "contractor" },
        { localCode: "04", name: "Bid evaluation — commercial", duration: 16, responsibility: "contractor" },
        { localCode: "05", name: "Technical bid evaluation complete", duration: 0, activityType: "milestone", responsibility: "contractor" },
        { localCode: "06", name: "Commercial evaluation + negotiations", duration: 12, responsibility: "contractor" },
        { localCode: "07", name: "Purchase order award", duration: 0, activityType: "milestone", responsibility: "contractor" },
        { localCode: "08", name: "Vendor kickoff + QAP + expediting plan", duration: 16, responsibility: "contractor" },
      ],
    },
    {
      code: "SWY-SUP",
      name: "SWY Supply / Manufacturing",
      activities: [
        { localCode: "01", name: "Supply start", duration: 0, activityType: "milestone", responsibility: "contractor" },
        { localCode: "02", name: "Vendor drawing approval", duration: 22, responsibility: "contractor" },
        { localCode: "03", name: "Manufacture transformers, GIS + protection", duration: 70, responsibility: "contractor" },
        { localCode: "04", name: "Manufacture bus ducts, cables, yard structures", duration: 50, responsibility: "contractor" },
        { localCode: "05", name: "Inspection + dispatch clearance", duration: 14, responsibility: "contractor" },
      ],
      // Transformers/GIS and bus ducts/structures are separate vendor
      // lines — parallel off drawing approval.
      internalDependencies: [
        { predecessor: "01", successor: "02" },
        { predecessor: "02", successor: "03" },
        { predecessor: "02", successor: "04" },
        { predecessor: "03", successor: "05" },
        { predecessor: "04", successor: "05" },
      ],
    },
    {
      code: "SWY-CIV",
      name: "Customer Civil Interfaces — SWY (By Others)",
      activities: [
        { localCode: "01", name: "Switchyard area graded + fenced", duration: 0, activityType: "milestone", responsibility: "by_others" },
        { localCode: "02", name: "Equipment foundations ready", duration: 0, activityType: "milestone", responsibility: "by_others" },
      ],
      // Lag models the customer's civil-work duration between handovers.
      internalDependencies: [
        { predecessor: "01", successor: "02", lagDays: 50 },
      ],
    },
    {
      code: "SWY-ERE",
      name: "SWY Erection",
      activities: [
        { localCode: "01", name: "Erection start", duration: 0, activityType: "milestone", responsibility: "contractor" },
        { localCode: "02", name: "Receipt inspection + preservation", duration: 8, responsibility: "contractor" },
        { localCode: "03", name: "Transformer, GIS + major equipment", duration: 28, responsibility: "contractor" },
        { localCode: "04", name: "Switchyard steel, bus supports + panels", duration: 22, responsibility: "contractor" },
        { localCode: "05", name: "Cable tray, grounding + bus duct installation", duration: 24, responsibility: "contractor" },
        { localCode: "06", name: "Cable laying + termination", duration: 26, responsibility: "contractor" },
        { localCode: "07", name: "Protection, control + SCADA wiring", duration: 20, responsibility: "contractor" },
        { localCode: "08", name: "Battery, charger + auxiliary systems", duration: 14, responsibility: "contractor" },
        { localCode: "09", name: "Mechanical + electrical completion walkdown", duration: 10, responsibility: "contractor" },
      ],
    },

    // ── Pre-commissioning + Commissioning ────────────────
    {
      code: "EM-PRE",
      name: "EM Pre-Commissioning",
      activities: [
        { localCode: "01", name: "Pre-commissioning start", duration: 0, activityType: "milestone", responsibility: "contractor" },
        { localCode: "02", name: "Pre-commissioning checks", duration: 14, responsibility: "contractor" },
        { localCode: "03", name: "Lube oil + cooling system flushing", duration: 8, responsibility: "contractor" },
        { localCode: "04", name: "Generator excitation tests", duration: 6, responsibility: "contractor" },
        { localCode: "06", name: "Governor + protection trip tests", duration: 8, responsibility: "contractor" },
      ],
    },
    {
      code: "EM-COM",
      name: "EM Commissioning",
      activities: [
        { localCode: "01", name: "Pre-commissioning complete", duration: 0, activityType: "milestone", responsibility: "contractor" },
        { localCode: "02", name: "Commissioning start", duration: 0, activityType: "milestone", responsibility: "contractor" },
        { localCode: "03", name: "Dry commissioning trials", duration: 12, responsibility: "contractor" },
        { localCode: "04", name: "No-load run + speed tests", duration: 10, responsibility: "contractor" },
        { localCode: "05", name: "Unit acceptance tests", duration: 14, responsibility: "contractor" },
        { localCode: "06", name: "Wet commissioning + load tests", duration: 18, responsibility: "contractor" },
        { localCode: "07", name: "Electromechanical handover walkdown", duration: 6, responsibility: "contractor" },
      ],
    },

    // ── Project handover (the project-finish anchor) ─────
    {
      code: "INT",
      name: "Integration + Handover",
      activities: [
        { localCode: "003", name: "First unit synchronization", duration: 0, activityType: "milestone", responsibility: "contractor" },
        { localCode: "004", name: "15-day reliability + performance run", duration: 18, responsibility: "contractor" },
        { localCode: "005", name: "Hydro project handover milestone", duration: 0, activityType: "milestone", responsibility: "contractor" },
      ],
    },
  ],

  // ── Cross-package handovers ─────────────────────────────
  crossPackageDependencies: [
    // Contract framework
    { predecessor: "MS-001", successor: "MS-002" },
    { predecessor: "MS-002", successor: "MS-002A" },
    { predecessor: "MS-002A", successor: "MS-003" },
    { predecessor: "MS-003", successor: "MS-004" },
    { predecessor: "MS-004", successor: "MS-005" },

    // NTP unlocks the engineering chains. EM (turbine + generator) is
    // the long-lead driver and mobilizes immediately; HM and SWY
    // engineering mobilize later per the procurement plan — without
    // the stagger those whole streams idle-float 300-500d against the
    // EM-driven finish.
    { predecessor: "MS-005", successor: "EM-ENG-01" },
    { predecessor: "MS-005", successor: "HM-ENG-01", lagDays: 300 },
    { predecessor: "MS-005", successor: "SWY-ENG-01", lagDays: 250 },

    // Engineering -> Procurement
    { predecessor: "HM-ENG-02", successor: "HM-PRO-01" },
    { predecessor: "EM-ENG-02", successor: "EM-PRO-01" },
    { predecessor: "SWY-ENG-02", successor: "SWY-PRO-01" },

    // Engineering complete gates vendor drawing approval — contractor
    // engineering must be done before vendor drawings can be checked.
    { predecessor: "HM-ENG-04", successor: "HM-SUP-02" },
    { predecessor: "EM-ENG-04", successor: "EM-SUP-02" },
    { predecessor: "SWY-ENG-04", successor: "SWY-SUP-02" },

    // Procurement -> Supply
    { predecessor: "HM-PRO-07", successor: "HM-SUP-01" },
    { predecessor: "HM-PRO-08", successor: "HM-SUP-02" },
    { predecessor: "EM-PRO-10", successor: "EM-SUP-01" },
    { predecessor: "EM-PRO-12", successor: "EM-SUP-02" },
    { predecessor: "SWY-PRO-07", successor: "SWY-SUP-01" },
    { predecessor: "SWY-PRO-08", successor: "SWY-SUP-02" },

    // Engineering complete gates erection start — IFC drawings must
    // exist before site erection can begin. Without these the ENG
    // chains dangle and carry years of float.
    { predecessor: "HM-ENG-04", successor: "HM-ERE-01" },
    { predecessor: "EM-ENG-04", successor: "EM-ERE-01" },
    { predecessor: "SWY-ENG-04", successor: "SWY-ERE-01" },

    // Civil interfaces (by others) gate erection. Lags model the
    // customer's civil-works duration from site possession to each
    // first handover — aligned to when erection actually needs them.
    { predecessor: "MS-004", successor: "HM-CIV-01", lagDays: 370 },
    { predecessor: "MS-004", successor: "EM-CIV-01", lagDays: 300 },
    { predecessor: "MS-004", successor: "SWY-CIV-01", lagDays: 300 },
    { predecessor: "HM-CIV-01", successor: "HM-ERE-01" },
    { predecessor: "EM-CIV-01", successor: "EM-ERE-01" },
    { predecessor: "SWY-CIV-01", successor: "SWY-ERE-01" },
    // Each civil "ready" milestone gates the specific erection work it
    // enables — closes the CIV chain tails that otherwise dangle.
    { predecessor: "HM-CIV-02", successor: "HM-ERE-04" }, // penstock alignment → penstock erection
    { predecessor: "HM-CIV-03", successor: "HM-ERE-05" }, // valve foundation → valve installation
    { predecessor: "EM-CIV-02", successor: "EM-ERE-03" }, // crane beam → first heavy lift
    { predecessor: "EM-CIV-03", successor: "EM-ERE-07" }, // generator floor → stator erection
    { predecessor: "SWY-CIV-02", successor: "SWY-ERE-03" }, // foundations → major equipment

    // Supply -> Erection
    { predecessor: "HM-SUP-06", successor: "HM-ERE-02" },
    { predecessor: "EM-SUP-14", successor: "EM-ERE-02" },
    { predecessor: "SWY-SUP-05", successor: "SWY-ERE-02" },

    // Erection -> Pre-commissioning
    { predecessor: "EM-ERE-15", successor: "EM-PRE-01" },
    { predecessor: "HM-ERE-06", successor: "EM-PRE-01" },
    { predecessor: "SWY-ERE-09", successor: "EM-PRE-01" },

    // Pre-commissioning -> Commissioning
    { predecessor: "EM-PRE-06", successor: "EM-COM-01" },

    // Commissioning -> Handover
    { predecessor: "EM-COM-07", successor: "INT-003" },
    { predecessor: "INT-003", successor: "INT-004" },
    { predecessor: "INT-004", successor: "INT-005" },
  ],

  projectFinishCode: "INT-005",
};
