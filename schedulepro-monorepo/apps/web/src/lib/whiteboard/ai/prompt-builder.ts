/**
 * TypeScript port of the Python _build_prompt from generate_schedule.py.
 * Constructs the Grok prompt for CPM schedule generation.
 */

interface ScopePackageInput {
  name: string;
  included: boolean;
  customerScope: boolean;
}

interface PromptInput {
  projectType: string;
  projectName: string;
  scopePackages: ScopePackageInput[];
  durationMonths: number;
  notes: string;
}

export function buildSchedulePrompt(input: PromptInput): string {
  let scopeLines = "";

  if (input.scopePackages.length > 0) {
    const included = input.scopePackages.filter(
      (sp) => sp.included && !sp.customerScope
    );
    const customer = input.scopePackages.filter((sp) => sp.customerScope);
    const excluded = input.scopePackages.filter(
      (sp) => !sp.included && !sp.customerScope
    );

    if (included.length > 0) {
      scopeLines +=
        "INCLUDED scope packages (generate activities for these):\n";
      scopeLines += included.map((sp) => `  - ${sp.name}`).join("\n") + "\n\n";
    }
    if (customer.length > 0) {
      scopeLines +=
        "ON CUSTOMER SCOPE (do NOT generate activities, but add interface milestones):\n";
      scopeLines += customer.map((sp) => `  - ${sp.name}`).join("\n") + "\n\n";
    }
    if (excluded.length > 0) {
      scopeLines += "EXCLUDED packages (ignore completely):\n";
      scopeLines += excluded.map((sp) => `  - ${sp.name}`).join("\n") + "\n\n";
    }
  }

  const notesSection = input.notes
    ? `\nAdditional context from user:\n${input.notes}\n`
    : "";

  return `You are an expert CPM scheduler for large EPC construction/infrastructure projects.
Generate a realistic CPM schedule for the following project:

PROJECT TYPE: ${input.projectType}
PROJECT NAME: ${input.projectName}
TARGET DURATION: ${input.durationMonths} months
${scopeLines}${notesSection}
REQUIREMENTS:
1. Generate a hierarchical WBS (Work Breakdown Structure) with 2-3 levels.
   - Level 1: Major phases/areas (e.g., "Engineering", "Procurement", "Construction", "Commissioning")
   - Level 2: Disciplines/systems within each phase
   - Level 3 (optional): Sub-systems or work packages

2. Generate activities under each WBS node. Each activity should have:
   - A unique code (format: XXXX-YYYY where XXXX is WBS prefix, YYYY is sequence)
   - A descriptive name
   - Duration in working days (realistic for the scope)
   - Type: "task" or "milestone" (milestones have 0 duration)

3. Generate dependencies (predecessor-successor relationships):
   - Use FS (Finish-to-Start), SS (Start-to-Start), FF (Finish-to-Finish), SF (Start-to-Finish)
   - Include lag days where appropriate
   - Ensure logical construction sequence
   - Create a connected network (no orphan activities)

4. Include key milestones:
   - Project Start, Engineering Complete, Material on Site, Mechanical Completion,
     First Synchronization/First Fire/First Output (as applicable), Performance Test, COD

5. For customer scope items, add only interface milestones (0-day milestones marking handover points).

6. Generate 50-200 activities depending on project complexity.

Return the schedule as structured JSON with "wbs", "activities", and "dependencies" arrays.`;
}
