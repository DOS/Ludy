import re

with open('modules/projects/src/today.ts', 'r', encoding='utf-8') as f:
    content = f.read()

content = content.replace("const PROJECT_TODAY_MILESTONE_BILLING_LIMIT = 500;",
"const PROJECT_TODAY_MILESTONE_BILLING_LIMIT = 500;\nconst PROJECT_TODAY_RETAINER_LIMIT = 200;")

promise_destruct = "const [rows, budgetAggRes, okrSlipRes, milestoneBillingRes] = await Promise.all(["
promise_destruct_new = "const [rows, budgetAggRes, okrSlipRes, milestoneBillingRes, retainerRows] = await Promise.all(["
content = content.replace(promise_destruct, promise_destruct_new)

# Insert the retainer query before the end of the Promise.all array
retainer_query = """
      // Strictly org-manager-only (owner/admin) & caller RLS retainer aggregate (Wave 29D Slice 3, #9793).
      // Private projects invisible to the caller never enter this read; members and viewers receive [].
      (async (): Promise<ProjectTodayRetainerRow[]> => {
        if (ctx.role !== 'owner' && ctx.role !== 'admin') return [];
        const activeRetainers = await ctx.trx
          .selectFrom('ludy_projects.project as p')
          .select([
            'p.id',
            'p.retainer_cadence',
            'p.retainer_hours_cap',
            'p.retainer_rollover_mode',
            'p.retainer_rollover_cap_hours',
            'p.retainer_renewal_on',
          ])
          .where('p.org_id', '=', ctx.orgId)
          .where('p.is_template', '=', false)
          .where('p.status', '=', 'active')
          .where('p.billing_mode', '=', 'retainer')
          .orderBy('p.updated_at', 'desc')
          .orderBy('p.id', 'asc')
          .limit(PROJECT_TODAY_RETAINER_LIMIT)
          .execute();
        if (activeRetainers.length === 0) return [];
        const healthMap = await loadActiveRetainerHealthBatch(
          ctx.trx,
          ctx.orgId,
          activeRetainers.map((r) => ({
            id: r.id,
            retainer_cadence: r.retainer_cadence as ProjectRetainerCadence | null,
            retainer_hours_cap: r.retainer_hours_cap,
            retainer_rollover_mode: r.retainer_rollover_mode as ProjectRetainerRolloverMode,
            retainer_rollover_cap_hours: r.retainer_rollover_cap_hours,
            retainer_renewal_on: r.retainer_renewal_on,
          })),
          todayVn,
        );
        const out: ProjectTodayRetainerRow[] = [];
        for (const r of activeRetainers) {
          const entry = healthMap.get(r.id);
          if (!entry) continue;
          out.push({
            projectId: r.id,
            burnStatus: entry.burn.burnStatus,
            renewalStatus: entry.burn.renewalStatus,
          });
        }
        return out;
      })(),
    ]);"""

content = re.sub(r'LIMIT \${PROJECT_TODAY_MILESTONE_BILLING_LIMIT}`\.execute\(ctx\.trx\),\s*\]\);',
                 "LIMIT ${PROJECT_TODAY_MILESTONE_BILLING_LIMIT}`.execute(ctx.trx),\n" + retainer_query, content)

content = content.replace("milestoneBillingRows,\n      ...(totalCount === undefined ? {} : { totalCount }),",
"milestoneBillingRows,\n      retainerRows,\n      ...(totalCount === undefined ? {} : { totalCount }),")

with open('modules/projects/src/today.ts', 'w', encoding='utf-8') as f:
    f.write(content)
print("Injected Promise!")
