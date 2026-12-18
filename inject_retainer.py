import re

with open('modules/projects/src/today.ts', 'r', encoding='utf-8') as f:
    content = f.read()

# 1. Add imports
content = content.replace("import { canManageProject } from './shared.ts';",
"import { loadActiveRetainerHealthBatch } from './retainer.ts';\nimport { canManageProject } from './shared.ts';")

content = content.replace("  type ProjectMilestoneStatus,\n",
"  type ProjectMilestoneStatus,\n  type ProjectRetainerBurnStatus,\n  type ProjectRetainerCadence,\n  type ProjectRetainerRenewalStatus,\n  type ProjectRetainerRolloverMode,\n")

# 2. Add ProjectTodayRetainerRow interface
retainer_interface = """
export interface ProjectTodayRetainerRow {
  projectId: string;
  burnStatus: ProjectRetainerBurnStatus;
  renewalStatus: ProjectRetainerRenewalStatus;
}
"""
content = content.replace("export interface ProjectTodayMilestoneBillingRow {", retainer_interface + "\nexport interface ProjectTodayMilestoneBillingRow {")

# 3. Add to projectsTodayItemsOf arguments
content = content.replace("milestoneBillingRows?: readonly ProjectTodayMilestoneBillingRow[] | undefined;\n  },",
"milestoneBillingRows?: readonly ProjectTodayMilestoneBillingRow[] | undefined;\n    retainerRows?: readonly ProjectTodayRetainerRow[] | undefined;\n  },")

# 4. Add retainer logic inside projectsTodayItemsOf
retainer_logic = """
  // Deterministic 0-LLM PII-free Retainer burn & renewal alerts for org managers only (owner/admin; Wave 29D Slice 3, #9793).
  // Members and viewers receive zero retainer Today alerts. Emits numeric counts only (zero project/client free text).
  if (role === 'owner' || role === 'admin') {
    let retainerCapOverCount = 0;
    let retainerCapWarningCount = 0;
    let retainerRenewalDueCount = 0;

    for (const r of options.retainerRows ?? []) {
      if (r.burnStatus === 'over_100') {
        retainerCapOverCount++;
      } else if (r.burnStatus === 'warning_80') {
        retainerCapWarningCount++;
      }
      if (r.renewalStatus === 'expired' || r.renewalStatus === 'urgent_7d' || r.renewalStatus === 'upcoming_30d') {
        retainerRenewalDueCount++;
      }
    }

    if (retainerCapOverCount > 0) {
      prioritized.push({
        priority: 0,
        sortMs: -70,
        dedupeKey: `retainer_cap_over`,
        taskId: '',
        projectId: '',
        item: {
          kind: 'flag',
          app: 'projects',
          id: `retainer-cap-over`,
          title: { key: 'projects.retainerHoursCapOver', params: { count: retainerCapOverCount } },
          severity: 'block',
          href: '/projects?tab=projects',
        },
      });
    } else if (retainerCapWarningCount > 0) {
      prioritized.push({
        priority: 1,
        sortMs: -69,
        dedupeKey: `retainer_cap_warn`,
        taskId: '',
        projectId: '',
        item: {
          kind: 'flag',
          app: 'projects',
          id: `retainer-cap-warn`,
          title: { key: 'projects.retainerHoursCapWarning', params: { count: retainerCapWarningCount } },
          severity: 'warn',
          href: '/projects?tab=projects',
        },
      });
    }

    if (retainerRenewalDueCount > 0) {
      prioritized.push({
        priority: 0,
        sortMs: -71,
        dedupeKey: `retainer_renewal_due`,
        taskId: '',
        projectId: '',
        item: {
          kind: 'flag',
          app: 'projects',
          id: `retainer-renewal-due`,
          title: { key: 'projects.retainerRenewalDue', params: { count: retainerRenewalDueCount } },
          severity: 'block',
          href: '/projects?tab=projects',
        },
      });
    }
  }
"""
content = content.replace("  const slippingProjectsByOkr = new Map<string, Set<string>>();", retainer_logic + "\n  const slippingProjectsByOkr = new Map<string, Set<string>>();")

with open('modules/projects/src/today.ts', 'w', encoding='utf-8') as f:
    f.write(content)
print("Injected into projectsTodayItemsOf!")
