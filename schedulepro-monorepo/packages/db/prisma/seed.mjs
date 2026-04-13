import { PrismaClient, ProjectStatus } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  // ── User & Organization ──────────────────────
  const user = await prisma.user.upsert({
    where: { email: "owner@schedulepro.local" },
    update: {},
    create: {
      email: "owner@schedulepro.local",
      displayName: "SchedulePro Owner"
    }
  });

  const organization = await prisma.organization.upsert({
    where: { id: "demo-org" },
    update: {},
    create: {
      id: "demo-org",
      name: "SchedulePro Demo Org"
    }
  });

  await prisma.organizationMember.upsert({
    where: {
      organizationId_userId: {
        organizationId: organization.id,
        userId: user.id
      }
    },
    update: {},
    create: {
      organizationId: organization.id,
      userId: user.id,
      role: "OWNER"
    }
  });

  // ── Project ──────────────────────────────────
  const project = await prisma.project.upsert({
    where: { id: "demo-project" },
    update: {},
    create: {
      id: "demo-project",
      organizationId: organization.id,
      legacyProjectId: 1,
      name: "EPC Plant Expansion",
      description: "Demo EPC construction project for schedule management",
      status: ProjectStatus.ACTIVE,
      startDate: new Date("2026-01-05"),
      dataDate: new Date("2026-04-01")
    }
  });

  // ── Calendar & Exceptions ────────────────────
  const calendar = await prisma.calendar.upsert({
    where: { id: "demo-calendar" },
    update: {},
    create: {
      id: "demo-calendar",
      projectId: project.id,
      name: "Standard 6-Day",
      workDays: 63, // Mon-Sat bitmask (1+2+4+8+16+32)
      hoursPerDay: 8.5,
      isDefault: true
    }
  });

  // Holidays
  const holidays = [
    { date: new Date("2026-01-01"), description: "New Year's Day" },
    { date: new Date("2026-04-03"), description: "Good Friday" },
    { date: new Date("2026-05-25"), description: "Memorial Day" },
    { date: new Date("2026-07-04"), description: "Independence Day" },
    { date: new Date("2026-12-25"), description: "Christmas Day" }
  ];

  for (const h of holidays) {
    await prisma.calendarException.upsert({
      where: { calendarId_date: { calendarId: calendar.id, date: h.date } },
      update: {},
      create: {
        calendarId: calendar.id,
        date: h.date,
        isWorking: false,
        description: h.description
      }
    });
  }

  // ── WBS Tree (3 levels) ──────────────────────
  const wbsRoot = await prisma.wBSNode.upsert({
    where: { projectId_code: { projectId: project.id, code: "1" } },
    update: {},
    create: { id: "wbs-root", projectId: project.id, code: "1", name: "EPC Plant Expansion", sortOrder: 0 }
  });

  const wbsEng = await prisma.wBSNode.upsert({
    where: { projectId_code: { projectId: project.id, code: "1.1" } },
    update: {},
    create: { id: "wbs-eng", projectId: project.id, parentId: wbsRoot.id, code: "1.1", name: "Engineering", sortOrder: 1 }
  });

  const wbsProc = await prisma.wBSNode.upsert({
    where: { projectId_code: { projectId: project.id, code: "1.2" } },
    update: {},
    create: { id: "wbs-proc", projectId: project.id, parentId: wbsRoot.id, code: "1.2", name: "Procurement", sortOrder: 2 }
  });

  const wbsConst = await prisma.wBSNode.upsert({
    where: { projectId_code: { projectId: project.id, code: "1.3" } },
    update: {},
    create: { id: "wbs-const", projectId: project.id, parentId: wbsRoot.id, code: "1.3", name: "Construction", sortOrder: 3 }
  });

  const wbsCivil = await prisma.wBSNode.upsert({
    where: { projectId_code: { projectId: project.id, code: "1.3.1" } },
    update: {},
    create: { id: "wbs-civil", projectId: project.id, parentId: wbsConst.id, code: "1.3.1", name: "Civil Works", sortOrder: 1 }
  });

  const wbsMech = await prisma.wBSNode.upsert({
    where: { projectId_code: { projectId: project.id, code: "1.3.2" } },
    update: {},
    create: { id: "wbs-mech", projectId: project.id, parentId: wbsConst.id, code: "1.3.2", name: "Mechanical", sortOrder: 2 }
  });

  // ── Activities (15 in a diamond network) ─────
  const acts = [
    // Engineering
    { id: "act-01", code: "A1000", name: "Site Survey",                wbsId: wbsEng.id,   duration: 10, plannedStart: "2026-01-05", status: "COMPLETE",    pct: 100 },
    { id: "act-02", code: "A1010", name: "Preliminary Design",         wbsId: wbsEng.id,   duration: 20, plannedStart: "2026-01-19", status: "COMPLETE",    pct: 100 },
    { id: "act-03", code: "A1020", name: "Detailed Engineering",       wbsId: wbsEng.id,   duration: 40, plannedStart: "2026-02-16", status: "IN_PROGRESS", pct: 60  },
    { id: "act-04", code: "A1030", name: "Design Review & Approval",   wbsId: wbsEng.id,   duration: 5,  plannedStart: "2026-04-13", status: "NOT_STARTED", pct: 0   },
    // Procurement
    { id: "act-05", code: "A2000", name: "Long-Lead Equipment Order",  wbsId: wbsProc.id,  duration: 60, plannedStart: "2026-02-16", status: "IN_PROGRESS", pct: 30  },
    { id: "act-06", code: "A2010", name: "Structural Steel Procurement", wbsId: wbsProc.id, duration: 30, plannedStart: "2026-03-16", status: "NOT_STARTED", pct: 0   },
    { id: "act-07", code: "A2020", name: "Piping Material Procurement", wbsId: wbsProc.id,  duration: 25, plannedStart: "2026-04-13", status: "NOT_STARTED", pct: 0   },
    // Construction — Civil
    { id: "act-08", code: "A3000", name: "Site Preparation",           wbsId: wbsCivil.id,  duration: 15, plannedStart: "2026-04-20", status: "NOT_STARTED", pct: 0   },
    { id: "act-09", code: "A3010", name: "Foundation Work",            wbsId: wbsCivil.id,  duration: 25, plannedStart: "2026-05-11", status: "NOT_STARTED", pct: 0   },
    { id: "act-10", code: "A3020", name: "Underground Utilities",      wbsId: wbsCivil.id,  duration: 20, plannedStart: "2026-05-11", status: "NOT_STARTED", pct: 0   },
    // Construction — Mechanical
    { id: "act-11", code: "A3100", name: "Steel Erection",             wbsId: wbsMech.id,   duration: 30, plannedStart: "2026-06-15", status: "NOT_STARTED", pct: 0   },
    { id: "act-12", code: "A3110", name: "Equipment Installation",     wbsId: wbsMech.id,   duration: 35, plannedStart: "2026-07-27", status: "NOT_STARTED", pct: 0   },
    { id: "act-13", code: "A3120", name: "Piping Installation",        wbsId: wbsMech.id,   duration: 30, plannedStart: "2026-07-27", status: "NOT_STARTED", pct: 0   },
    // Completion
    { id: "act-14", code: "A4000", name: "Pre-Commissioning",          wbsId: wbsMech.id,   duration: 15, plannedStart: "2026-09-14", status: "NOT_STARTED", pct: 0   },
    { id: "act-15", code: "A4010", name: "Commissioning & Handover",   wbsId: wbsMech.id,   duration: 0,  plannedStart: "2026-10-05", status: "NOT_STARTED", pct: 0,  type: "MILESTONE" },
  ];

  for (const a of acts) {
    await prisma.activity.upsert({
      where: { projectId_code: { projectId: project.id, code: a.code } },
      update: {},
      create: {
        id: a.id,
        projectId: project.id,
        wbsId: a.wbsId,
        calendarId: calendar.id,
        code: a.code,
        name: a.name,
        duration: a.duration,
        activityType: a.type ?? "TASK",
        status: a.status,
        percentComplete: a.pct,
        plannedStart: new Date(a.plannedStart)
      }
    });
  }

  // ── Dependencies (diamond network) ───────────
  // Format: [predecessorId, successorId, type, lagDays]
  const deps = [
    ["act-01", "act-02", "FS", 0],  // Survey → Prelim Design
    ["act-02", "act-03", "FS", 0],  // Prelim → Detailed Eng
    ["act-02", "act-05", "SS", 0],  // Prelim → Long-Lead (start-start)
    ["act-03", "act-04", "FS", 0],  // Detailed Eng → Design Review
    ["act-03", "act-06", "FS", 0],  // Detailed Eng → Structural Steel
    ["act-04", "act-07", "FS", 0],  // Design Review → Piping Procurement
    ["act-04", "act-08", "FS", 0],  // Design Review → Site Prep
    ["act-08", "act-09", "FS", 0],  // Site Prep → Foundation
    ["act-08", "act-10", "FS", 0],  // Site Prep → Underground (parallel with foundation)
    ["act-06", "act-11", "FF", 5],  // Steel Procurement FF Steel Erection +5 lag
    ["act-09", "act-11", "FS", 0],  // Foundation → Steel Erection
    ["act-10", "act-11", "FS", 0],  // Underground → Steel Erection
    ["act-05", "act-12", "FS", 0],  // Long-Lead → Equipment Install
    ["act-11", "act-12", "FS", 0],  // Steel Erection → Equipment Install
    ["act-07", "act-13", "FS", 0],  // Piping Procurement → Piping Install
    ["act-11", "act-13", "SS", 10], // Steel Erection SS Piping Install +10 lag
    ["act-12", "act-14", "FS", 0],  // Equipment Install → Pre-Commissioning
    ["act-13", "act-14", "FS", 0],  // Piping Install → Pre-Commissioning
    ["act-14", "act-15", "FS", 0],  // Pre-Commissioning → Handover milestone
  ];

  for (const [predId, succId, type, lag] of deps) {
    await prisma.dependency.upsert({
      where: {
        predecessorId_successorId_type_lagDays: {
          predecessorId: predId,
          successorId: succId,
          type,
          lagDays: lag
        }
      },
      update: {},
      create: { predecessorId: predId, successorId: succId, type, lagDays: lag }
    });
  }

  // ── Resources ────────────────────────────────
  const resCivil = await prisma.resource.upsert({
    where: { id: "res-civil-crew" },
    update: {},
    create: {
      id: "res-civil-crew",
      projectId: project.id,
      name: "Civil Crew",
      resourceType: "LABOR",
      maxUnits: 2.0,
      costPerHour: 85.0,
      calendarId: calendar.id
    }
  });

  const resCrane = await prisma.resource.upsert({
    where: { id: "res-crane" },
    update: {},
    create: {
      id: "res-crane",
      projectId: project.id,
      name: "Tower Crane",
      resourceType: "EQUIPMENT",
      maxUnits: 1.0,
      costPerHour: 250.0,
      calendarId: calendar.id
    }
  });

  // Resource assignments
  const assignments = [
    { activityId: "act-08", resourceId: resCivil.id },
    { activityId: "act-09", resourceId: resCivil.id },
    { activityId: "act-10", resourceId: resCivil.id },
    { activityId: "act-11", resourceId: resCrane.id },
    { activityId: "act-12", resourceId: resCrane.id },
  ];

  for (const ra of assignments) {
    await prisma.resourceAssignment.upsert({
      where: { activityId_resourceId: { activityId: ra.activityId, resourceId: ra.resourceId } },
      update: {},
      create: { activityId: ra.activityId, resourceId: ra.resourceId, units: 1.0, cost: 0.0 }
    });
  }

  // ── Baseline snapshot ────────────────────────
  const baseline = await prisma.baseline.upsert({
    where: { id: "demo-baseline" },
    update: {},
    create: {
      id: "demo-baseline",
      projectId: project.id,
      name: "Original Plan",
      description: "Baseline captured at project award"
    }
  });

  for (const a of acts) {
    const finishOffset = a.duration > 0 ? a.duration : 1;
    const start = new Date(a.plannedStart);
    const finish = new Date(start);
    finish.setDate(finish.getDate() + finishOffset);

    await prisma.baselineActivity.upsert({
      where: { baselineId_activityId: { baselineId: baseline.id, activityId: a.id } },
      update: {},
      create: {
        baselineId: baseline.id,
        activityId: a.id,
        plannedStart: start,
        plannedFinish: finish,
        duration: a.duration,
        totalFloat: null,
        isCritical: false
      }
    });
  }

  // ── Delay Event ──────────────────────────────
  const delayEvent = await prisma.delayEvent.upsert({
    where: { id: "demo-delay-1" },
    update: {},
    create: {
      id: "demo-delay-1",
      projectId: project.id,
      name: "Late Design Deliverable",
      description: "Client delayed approval of detailed engineering drawings by 10 working days",
      delayType: "DURATION_EXTENSION",
      responsibility: "EMPLOYER",
      category: "DESIGN",
      startDate: new Date("2026-03-30"),
      durationDays: 10,
      status: "APPROVED"
    }
  });

  await prisma.delayEventActivity.upsert({
    where: { delayEventId_activityId: { delayEventId: delayEvent.id, activityId: "act-03" } },
    update: {},
    create: { delayEventId: delayEvent.id, activityId: "act-03" }
  });

  console.log("Seed complete: 1 org, 1 project, 1 calendar, 6 WBS nodes, 15 activities, 19 deps, 2 resources, 1 baseline, 1 delay event");
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
