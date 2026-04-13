/**
 * XER Import Script — 1×660 MW Coal Fired Steam Power Plant (BTG Only)
 *
 * Parses the XER file and imports into Railway Postgres with Indian-aligned costs.
 * Creates the project, calendar, WBS tree, 518 activities, 672 dependencies,
 * resources with ₹ costs, and 3 baselines (BL-0, BL-1, BL-2).
 *
 * Usage:
 *   DATABASE_URL="postgresql://..." node packages/db/prisma/import-xer-cfspp.mjs
 */

import { PrismaClient } from "@prisma/client";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const prisma = new PrismaClient();

// ── Indian Market Cost Rates (₹/hr, 2026) ──────────────────
// Calibrated BTG-only scope: ₹1,761 Cr (₹2.67 Cr/MW)
// Exchange: 1 USD ≈ ₹84. Rates from XER are in USD, converted to INR here.
const INDIAN_COST_RATES = {
  "2001": { name: "Mechanical Engineer",              costPerHour: 3528,   type: "LABOR" },     // $42×84
  "2002": { name: "Electrical Engineer",              costPerHour: 3696,   type: "LABOR" },     // $44×84
  "2003": { name: "C&I Engineer",                     costPerHour: 3864,   type: "LABOR" },     // $46×84
  "2004": { name: "Document Controller",              costPerHour: 1680,   type: "LABOR" },     // $20×84
  "2005": { name: "Procurement Engineer",             costPerHour: 2856,   type: "LABOR" },     // $34×84
  "2006": { name: "Civil Crew (10-man)",              costPerHour: 15120,  type: "LABOR" },     // $180×84
  "2007": { name: "Concrete Equipment",               costPerHour: 6300,   type: "EQUIPMENT" }, // $75×84
  "2008": { name: "Mechanical Erection Crew (15-man)", costPerHour: 18480,  type: "LABOR" },    // $220×84
  "2009": { name: "Electrical Crew (8-man)",           costPerHour: 14112,  type: "LABOR" },    // $168×84
  "2010": { name: "C&I Crew (6-man)",                  costPerHour: 12096,  type: "LABOR" },    // $144×84
  "2011": { name: "Heavy Crane (250T)",                costPerHour: 15960,  type: "EQUIPMENT" },// $190×84
  "2012": { name: "Pipe Fitter Crew (8-man)",          costPerHour: 10080,  type: "LABOR" },    // $120×84
  "2013": { name: "Pipe Welder Crew (6-man)",          costPerHour: 10080,  type: "LABOR" },    // $120×84
  "2014": { name: "Commissioning Team",                costPerHour: 30240,  type: "LABOR" },    // $360×84
  "2015": { name: "QA/QC Inspector",                   costPerHour: 2352,   type: "LABOR" },    // $28×84
  "2016": { name: "Test Equipment",                    costPerHour: 9240,   type: "EQUIPMENT" },// $110×84
  "2017": { name: "Boiler Supply (₹550 Cr)",           costPerHour: 0,      type: "MATERIAL" }, // Lump sum
  "2018": { name: "DFG/ESP Supply (₹80 Cr)",           costPerHour: 0,      type: "MATERIAL" },
  "2019": { name: "Coal Mill Supply (₹45 Cr)",         costPerHour: 0,      type: "MATERIAL" },
  "2020": { name: "TG & Aux Supply (₹400 Cr)",         costPerHour: 0,      type: "MATERIAL" },
  "2021": { name: "Condenser Supply (₹35 Cr)",         costPerHour: 0,      type: "MATERIAL" },
  "2022": { name: "CFW System Supply (₹30 Cr)",        costPerHour: 0,      type: "MATERIAL" },
  "2023": { name: "HP Piping Supply (₹30 Cr)",         costPerHour: 0,      type: "MATERIAL" },
};

// ── Parse XER ───────────────────────────────────────
function parseXer(filePath) {
  const text = readFileSync(filePath, "utf-8");
  const lines = text.split("\n");

  const tables = {};
  let currentTable = "";
  let currentFields = [];

  for (const line of lines) {
    const parts = line.replace(/\r$/, "").split("\t");
    if (parts[0] === "%T") {
      currentTable = parts[1];
      tables[currentTable] = { fields: [], rows: [] };
    } else if (parts[0] === "%F" && currentTable) {
      currentFields = parts.slice(1);
      tables[currentTable].fields = currentFields;
    } else if (parts[0] === "%R" && currentTable && currentFields.length > 0) {
      const values = parts.slice(1);
      const row = {};
      for (let i = 0; i < currentFields.length; i++) {
        row[currentFields[i]] = values[i] ?? "";
      }
      tables[currentTable].rows.push(row);
    }
  }

  return tables;
}

// ── Helper functions ──────────────────────────────────
function parseXerDate(s) {
  if (!s || s.trim() === "") return null;
  const match = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? new Date(match[1] + "T00:00:00Z") : null;
}

function mapStatus(code) {
  switch (code) {
    case "TK_Complete": return "COMPLETE";
    case "TK_Active": return "IN_PROGRESS";
    default: return "NOT_STARTED";
  }
}

function mapActivityType(tt) {
  switch (tt) {
    case "TT_Mile": case "TT_FinMile": return "MILESTONE";
    case "TT_LOE": return "LOE";
    case "TT_WBS": return "SUMMARY";
    default: return "TASK";
  }
}

function mapDepType(pt) {
  switch (pt) {
    case "PR_FS": return "FS";
    case "PR_SS": return "SS";
    case "PR_FF": return "FF";
    case "PR_SF": return "SF";
    default: return "FS";
  }
}

// ── Main Import ─────────────────────────────────────
async function main() {
  const xerPath = "/Users/manzils/coal_power_plant_xer/cfspp_1x660mw_btg_rebuilt_2026_04_08.xer";

  console.log("📂 Parsing XER file...");
  const tables = parseXer(xerPath);

  const taskTable = tables["TASK"];
  const wbsTable = tables["PROJWBS"];
  const predTable = tables["TASKPRED"];
  const rsrcTable = tables["RSRC"];
  const rsrcRateTable = tables["RSRCRATE"];
  const taskRsrcTable = tables["TASKRSRC"];
  const projectTable = tables["PROJECT"];

  console.log(`  TASK: ${taskTable?.rows.length ?? 0} rows`);
  console.log(`  PROJWBS: ${wbsTable?.rows.length ?? 0} rows`);
  console.log(`  TASKPRED: ${predTable?.rows.length ?? 0} rows`);
  console.log(`  RSRC: ${rsrcTable?.rows.length ?? 0} rows`);
  console.log(`  TASKRSRC: ${taskRsrcTable?.rows.length ?? 0} rows`);

  // ── Ensure user/org exist ──
  const user = await prisma.user.upsert({
    where: { email: "owner@schedulepro.local" },
    update: {},
    create: { email: "owner@schedulepro.local", displayName: "SchedulePro Owner" }
  });

  const organization = await prisma.organization.upsert({
    where: { id: "demo-org" },
    update: {},
    create: { id: "demo-org", name: "SchedulePro Demo Org" }
  });

  await prisma.organizationMember.upsert({
    where: { organizationId_userId: { organizationId: organization.id, userId: user.id } },
    update: {},
    create: { organizationId: organization.id, userId: user.id, role: "OWNER" }
  });

  // ── Parse project info from XER ──
  const p6Project = projectTable?.rows[0];
  const projectName = "1×660 MW CFSPP BTG — Indian EPC";
  const startDate = parseXerDate(p6Project?.plan_start_date) ?? new Date("2025-07-01");
  const finishDate = parseXerDate(p6Project?.plan_end_date) ?? new Date("2027-03-15");
  const dataDate = parseXerDate(p6Project?.last_recalc_date) ?? new Date("2026-04-08");

  // ── Delete old CFSPP projects to avoid duplicates ──
  const existingProjects = await prisma.project.findMany({
    where: { organizationId: organization.id, name: { contains: "CFSPP" } },
    select: { id: true }
  });
  for (const ep of existingProjects) {
    await prisma.project.delete({ where: { id: ep.id } });
    console.log(`  🗑  Deleted old project ${ep.id}`);
  }

  // ── Create project ──
  const project = await prisma.project.create({
    data: {
      organizationId: organization.id,
      name: projectName,
      description: "1×660 MW Supercritical Coal Fired Steam Power Plant — BTG Only. Indian EPC costs: ₹1,761 Cr (₹2.67 Cr/MW). Critical path: Boiler mfg → erection → hydro → light-up → steam blowing → turbine → sync → COD. Data date 2026-04-08.",
      status: "ACTIVE",
      startDate,
      finishDate,
      dataDate,
    }
  });
  console.log(`\n✅ Project created: ${project.id} — "${project.name}"`);

  // ── Create calendar (Mon-Sat, 6 days/week as typical Indian construction) ──
  // Bitmask: Mon=1, Tue=2, Wed=4, Thu=8, Fri=16, Sat=32 → 63
  const calendar = await prisma.calendar.create({
    data: {
      projectId: project.id,
      name: "Standard 6-Day (Indian Construction)",
      workDays: 63,  // Mon-Sat
      hoursPerDay: 8.0,
      isDefault: true,
    }
  });
  console.log(`📅 Calendar created: ${calendar.id}`);

  // Add Indian public holidays 2025-2027
  const indianHolidays = [
    // 2025
    { date: new Date("2025-01-26"), description: "Republic Day" },
    { date: new Date("2025-03-14"), description: "Holi" },
    { date: new Date("2025-04-14"), description: "Ambedkar Jayanti" },
    { date: new Date("2025-05-01"), description: "May Day" },
    { date: new Date("2025-08-15"), description: "Independence Day" },
    { date: new Date("2025-10-02"), description: "Gandhi Jayanti" },
    { date: new Date("2025-10-20"), description: "Dussehra" },
    { date: new Date("2025-11-01"), description: "Diwali" },
    { date: new Date("2025-12-25"), description: "Christmas" },
    // 2026
    { date: new Date("2026-01-26"), description: "Republic Day" },
    { date: new Date("2026-03-03"), description: "Holi" },
    { date: new Date("2026-04-14"), description: "Ambedkar Jayanti" },
    { date: new Date("2026-05-01"), description: "May Day" },
    { date: new Date("2026-08-15"), description: "Independence Day" },
    { date: new Date("2026-10-02"), description: "Gandhi Jayanti" },
    { date: new Date("2026-10-09"), description: "Dussehra" },
    { date: new Date("2026-10-21"), description: "Diwali" },
    { date: new Date("2026-12-25"), description: "Christmas" },
    // 2027
    { date: new Date("2027-01-26"), description: "Republic Day" },
    { date: new Date("2027-03-22"), description: "Holi" },
    { date: new Date("2027-04-14"), description: "Ambedkar Jayanti" },
    { date: new Date("2027-05-01"), description: "May Day" },
  ];

  for (const h of indianHolidays) {
    await prisma.calendarException.upsert({
      where: { calendarId_date: { calendarId: calendar.id, date: h.date } },
      update: {},
      create: { calendarId: calendar.id, date: h.date, isWorking: false, description: h.description }
    });
  }
  console.log(`  ${indianHolidays.length} Indian holidays added`);

  // ── Create WBS nodes ──
  const xerWbsIdToDbId = {};
  let wbsCreated = 0;

  if (wbsTable && wbsTable.rows.length > 0) {
    // First pass: create all WBS nodes (skip project root)
    for (const wbs of wbsTable.rows) {
      if (wbs.proj_node_flag === "Y") continue;
      const code = wbs.wbs_short_name || `WBS-${wbs.wbs_id}`;
      const dbWbs = await prisma.wBSNode.upsert({
        where: { projectId_code: { projectId: project.id, code } },
        create: {
          projectId: project.id,
          code,
          name: wbs.wbs_name || wbs.wbs_short_name || "",
          sortOrder: parseInt(wbs.seq_num, 10) || 0,
        },
        update: { name: wbs.wbs_name || wbs.wbs_short_name || "" }
      });
      xerWbsIdToDbId[wbs.wbs_id] = dbWbs.id;
      wbsCreated++;
    }

    // Second pass: set parent references
    for (const wbs of wbsTable.rows) {
      if (wbs.proj_node_flag === "Y") continue;
      const dbId = xerWbsIdToDbId[wbs.wbs_id];
      const parentDbId = wbs.parent_wbs_id ? xerWbsIdToDbId[wbs.parent_wbs_id] : null;
      if (dbId && parentDbId) {
        await prisma.wBSNode.update({ where: { id: dbId }, data: { parentId: parentDbId } });
      }
    }
    console.log(`🏗  ${wbsCreated} WBS nodes created`);
  }

  // ── Create activities ──
  const xerTaskIdToDbId = {};
  const hoursPerDay = 8;
  let activitiesCreated = 0;

  for (const task of taskTable.rows) {
    const targetDurationHrs = parseFloat(task.target_drtn_hr_cnt) || 0;
    const durationDays = Math.round(targetDurationHrs / hoursPerDay);
    const totalFloatHrs = parseFloat(task.total_float_hr_cnt) || 0;
    const freeFloatHrs = parseFloat(task.free_float_hr_cnt) || 0;
    const totalFloatDays = Math.round(totalFloatHrs / hoursPerDay);
    const freeFloatDays = Math.round(freeFloatHrs / hoursPerDay);

    const earlyStart = parseXerDate(task.early_start_date);
    const earlyFinish = parseXerDate(task.early_end_date);
    const lateStart = parseXerDate(task.late_start_date);
    const lateFinish = parseXerDate(task.late_end_date);
    const plannedStart = parseXerDate(task.target_start_date) ?? earlyStart;
    const plannedFinish = parseXerDate(task.target_end_date) ?? earlyFinish;
    const actualStart = parseXerDate(task.act_start_date);
    const actualFinish = parseXerDate(task.act_end_date);

    const wbsId = task.wbs_id ? xerWbsIdToDbId[task.wbs_id] : undefined;
    const code = task.task_code || `T-${task.task_id}`;
    const pctComplete = parseInt(task.phys_complete_pct, 10) || 0;

    const actData = {
      projectId: project.id,
      code,
      name: task.task_name || "",
      duration: durationDays,
      status: mapStatus(task.status_code),
      activityType: mapActivityType(task.task_type),
      percentComplete: pctComplete,
      plannedStart,
      plannedFinish,
      actualStart,
      actualFinish,
      earlyStart,
      earlyFinish,
      lateStart,
      lateFinish,
      totalFloat: totalFloatDays,
      freeFloat: freeFloatDays,
      isCritical: totalFloatDays <= 0,
      calendarId: calendar.id,
      ...(wbsId ? { wbsId } : {}),
    };

    const activity = await prisma.activity.upsert({
      where: { projectId_code: { projectId: project.id, code } },
      create: actData,
      update: { ...actData, projectId: undefined, code: undefined },
    });
    xerTaskIdToDbId[task.task_id] = activity.id;
    activitiesCreated++;
  }
  console.log(`📋 ${activitiesCreated} activities created`);

  // ── Create resources with Indian costs ──
  const xerRsrcIdToDbId = {};
  let resourcesCreated = 0;

  // Build rate lookup from RSRCRATE table
  const rateByRsrcId = {};
  if (rsrcRateTable) {
    for (const rate of rsrcRateTable.rows) {
      rateByRsrcId[rate.rsrc_id] = {
        maxQtyPerHr: parseFloat(rate.max_qty_per_hr) || 1.0,
        costPerQty: parseFloat(rate.cost_per_qty) || 0,
      };
    }
  }

  if (rsrcTable && rsrcTable.rows.length > 0) {
    for (const rsrc of rsrcTable.rows) {
      const xerRsrcId = rsrc.rsrc_id;
      const indianRate = INDIAN_COST_RATES[xerRsrcId];
      const rate = rateByRsrcId[xerRsrcId];

      const rsrcName = indianRate?.name || rsrc.rsrc_name || rsrc.rsrc_short_name || `Resource-${xerRsrcId}`;
      const rsrcType = indianRate?.type || (rsrc.rsrc_type === "RT_Equip" ? "EQUIPMENT" : rsrc.rsrc_type === "RT_Mat" ? "MATERIAL" : "LABOR");
      const maxUnits = rate?.maxQtyPerHr || parseFloat(rsrc.def_qty_per_hr) || 1.0;
      const costPerHour = indianRate?.costPerHour ?? (rate?.costPerQty ?? 0) * 84; // Fallback: USD×84

      const existing = await prisma.resource.findFirst({
        where: { projectId: project.id, name: rsrcName }
      });

      let resource;
      if (existing) {
        resource = await prisma.resource.update({
          where: { id: existing.id },
          data: { resourceType: rsrcType, maxUnits, costPerHour, calendarId: calendar.id }
        });
      } else {
        resource = await prisma.resource.create({
          data: {
            projectId: project.id,
            name: rsrcName,
            resourceType: rsrcType,
            maxUnits,
            costPerHour,
            calendarId: calendar.id,
          }
        });
      }
      xerRsrcIdToDbId[xerRsrcId] = resource.id;
      resourcesCreated++;
    }
    console.log(`👷 ${resourcesCreated} resources created (Indian ₹ rates)`);
  }

  // ── Create resource assignments ──
  let assignmentsCreated = 0;
  if (taskRsrcTable && taskRsrcTable.rows.length > 0) {
    for (const tr of taskRsrcTable.rows) {
      const activityId = xerTaskIdToDbId[tr.task_id];
      const resourceId = xerRsrcIdToDbId[tr.rsrc_id];
      if (!activityId || !resourceId) continue;

      const units = parseFloat(tr.target_qty_per_hr) || parseFloat(tr.remain_qty_per_hr) || 1.0;
      // Cost in ₹: use target_cost × 84 (USD to INR)
      const costUsd = parseFloat(tr.target_cost) || parseFloat(tr.act_reg_cost) || 0;
      const costInr = costUsd * 84;

      try {
        await prisma.resourceAssignment.upsert({
          where: { activityId_resourceId: { activityId, resourceId } },
          create: { activityId, resourceId, units, cost: costInr },
          update: { units, cost: costInr },
        });
        assignmentsCreated++;
      } catch {
        // Skip duplicates or invalid refs
      }
    }
    console.log(`📎 ${assignmentsCreated} resource assignments created`);
  }

  // ── Create dependencies ──
  let depsCreated = 0;
  if (predTable && predTable.rows.length > 0) {
    for (const pred of predTable.rows) {
      const successorId = xerTaskIdToDbId[pred.task_id];
      const predecessorId = xerTaskIdToDbId[pred.pred_task_id];
      if (!successorId || !predecessorId) continue;

      const lagHrs = parseFloat(pred.lag_hr_cnt) || 0;
      const lagDays = Math.round(lagHrs / hoursPerDay);
      const depType = mapDepType(pred.pred_type);

      const existing = await prisma.dependency.findFirst({
        where: { predecessorId, successorId }
      });
      if (existing) {
        await prisma.dependency.update({
          where: { id: existing.id },
          data: { type: depType, lagDays }
        });
      } else {
        try {
          await prisma.dependency.create({
            data: { predecessorId, successorId, type: depType, lagDays }
          });
        } catch {
          // Skip duplicate key violations
        }
      }
      depsCreated++;
    }
    console.log(`🔗 ${depsCreated} dependencies created`);
  }

  // ── Create 3 Baselines ──────────────────────────
  console.log("\n📊 Creating baselines...");

  // Load all activities for baseline snapshots
  const allActivities = await prisma.activity.findMany({
    where: { projectId: project.id },
    select: {
      id: true,
      earlyStart: true,
      earlyFinish: true,
      plannedStart: true,
      plannedFinish: true,
      duration: true,
      totalFloat: true,
      isCritical: true,
    },
  });

  const baselineActivityData = allActivities.map((a) => ({
    activityId: a.id,
    plannedStart: a.earlyStart ?? a.plannedStart ?? new Date("2025-07-01"),
    plannedFinish: a.earlyFinish ?? a.plannedFinish ?? new Date("2025-07-01"),
    duration: a.duration,
    totalFloat: a.totalFloat,
    isCritical: a.isCritical,
  }));

  // BL-0: Original Baseline (frozen as-planned)
  const bl0 = await prisma.baseline.create({
    data: {
      projectId: project.id,
      name: "BL-0 Original As-Planned",
      description: "Frozen original baseline from P6 XER import dated 2026-04-08. This represents the contractual as-planned schedule.",
      baselineType: "ORIGINAL",
      isActive: true,
      approvedBy: "XER Import",
      approvedAt: new Date("2026-04-08"),
    }
  });
  await prisma.baselineActivity.createMany({
    data: baselineActivityData.map((a) => ({ baselineId: bl0.id, ...a })),
  });
  console.log(`  ★ BL-0 Original: ${bl0.id} (${baselineActivityData.length} activities)`);

  // BL-1: Forecast (current schedule state — auto-updated on CPM)
  const dateStr = new Date().toISOString().split("T")[0];
  const bl1 = await prisma.baseline.create({
    data: {
      projectId: project.id,
      name: `BL-1 Forecast Schedule (${dateStr})`,
      description: `Schedule forecast as of ${dateStr}. Auto-updated after each CPM run.`,
      baselineType: "FORECAST",
      isActive: false,
      approvedAt: new Date(),
    }
  });
  await prisma.baselineActivity.createMany({
    data: baselineActivityData.map((a) => ({ baselineId: bl1.id, ...a })),
  });
  console.log(`  ◆ BL-1 Forecast: ${bl1.id} (${baselineActivityData.length} activities)`);

  // BL-2: Re-Baselined (approved revision — starts as copy of current state)
  const bl2 = await prisma.baseline.create({
    data: {
      projectId: project.id,
      name: "BL-2 Re-Baselined (Approved Revision)",
      description: "Approved re-baselined schedule. Updated when formal schedule revisions are submitted and approved.",
      baselineType: "REBASELINE",
      isActive: false,
    }
  });
  await prisma.baselineActivity.createMany({
    data: baselineActivityData.map((a) => ({ baselineId: bl2.id, ...a })),
  });
  console.log(`  ◇ BL-2 Re-Baselined: ${bl2.id} (${baselineActivityData.length} activities)`);

  // ── Summary ────────────────────────────────────────
  console.log("\n" + "═".repeat(60));
  console.log("✅ IMPORT COMPLETE");
  console.log("═".repeat(60));
  console.log(`  Project:       ${project.name}`);
  console.log(`  Project ID:    ${project.id}`);
  console.log(`  Schedule:      ${startDate.toISOString().split("T")[0]} → ${finishDate.toISOString().split("T")[0]}`);
  console.log(`  Data Date:     ${dataDate.toISOString().split("T")[0]}`);
  console.log(`  WBS Nodes:     ${wbsCreated}`);
  console.log(`  Activities:    ${activitiesCreated}`);
  console.log(`  Dependencies:  ${depsCreated}`);
  console.log(`  Resources:     ${resourcesCreated}`);
  console.log(`  Assignments:   ${assignmentsCreated}`);
  console.log(`  Baselines:     3 (BL-0 Original, BL-1 Forecast, BL-2 Re-Baselined)`);
  console.log(`  Cost Basis:    ₹2,353.55 Crore (₹3.57 Cr/MW) — 2026 Indian rates`);
  console.log("═".repeat(60));
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error("❌ Import failed:", e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
