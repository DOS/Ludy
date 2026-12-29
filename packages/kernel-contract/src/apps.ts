// SPDX-License-Identifier: AGPL-3.0-only
// Canonical hierarchy across Ludy (Suite -> App -> Feature Group -> Module):
// - App (AppId): a top-level user workspace in the shell switcher and on ludy.vn.
// - Feature Group: a sidebar section inside an App (defined in screens.ts / apps.ts).
// - Module (ModuleId): an independently deployed (LUDY_MODULES) and org-toggleable (ADR-0053) unit.

// The 13 Apps in switcher order (Model B1 collaboration split, #13691): Messenger, Mail, Calendar, Meetings, Work, Notes, Finance, CRM, Marketing, HR, eSign, Analytics, Ludy AI.
export const APP_IDS = ['messenger', 'mail', 'calendar', 'meetings', 'work', 'notes', 'finance', 'crm', 'marketing', 'hr', 'sign', 'analytics', 'ai'] as const;
export type AppId = (typeof APP_IDS)[number];

// Every Module the build ships (plan Decision 12, ADR-0031). `kernel` is always on; the rest can be left out per deployment or toggled per org.
export const MODULE_IDS = ['kernel', 'finance', 'social', 'ads', 'crm', 'notes', 'hr', 'meetings', 'projects', 'sign', 'email', 'analytics', 'messenger', 'mail'] as const;
export type ModuleId = (typeof MODULE_IDS)[number];

export type SwitchableModuleId = Exclude<ModuleId, 'kernel'>;

export interface ModuleCatalogEntry {
  // Primary App where this module's switches and screens live (`null` for `kernel`, which spans core, Work tasks, Calendar, Finance inbox, and Ludy AI).
  readonly app: AppId | null;
  readonly switchable: boolean;
}

// Authoritative mapping from each technical Module to its primary App.
export const MODULE_CATALOG: Readonly<Record<ModuleId, ModuleCatalogEntry>> = {
  kernel: { app: null, switchable: false },
  notes: { app: 'notes', switchable: true },
  projects: { app: 'work', switchable: true },
  meetings: { app: 'meetings', switchable: true },
  mail: { app: 'mail', switchable: true },
  messenger: { app: 'messenger', switchable: true },
  finance: { app: 'finance', switchable: true },
  social: { app: 'marketing', switchable: true },
  crm: { app: 'crm', switchable: true },
  ads: { app: 'marketing', switchable: true },
  email: { app: 'marketing', switchable: true },
  hr: { app: 'hr', switchable: true },
  sign: { app: 'sign', switchable: true },
  analytics: { app: 'analytics', switchable: true },
};

// Switchable modules ordered by App (APP_IDS) and menu placement within each App.
export const SWITCHABLE_MODULE_IDS = ['messenger', 'notes', 'projects', 'meetings', 'mail', 'finance', 'crm', 'social', 'ads', 'email', 'hr', 'sign', 'analytics'] as const satisfies readonly SwitchableModuleId[];

// Guard against catalog flags and SWITCHABLE_MODULE_IDS drifting out of lockstep at runtime.
if (new Set(SWITCHABLE_MODULE_IDS).size !== SWITCHABLE_MODULE_IDS.length) {
  throw new Error('SWITCHABLE_MODULE_IDS contains duplicate module IDs');
}
for (const id of SWITCHABLE_MODULE_IDS) {
  if (!MODULE_CATALOG[id].switchable) throw new Error(`Switchable module ${id} is marked non-switchable in MODULE_CATALOG`);
}
for (const id of MODULE_IDS) {
  if (MODULE_CATALOG[id].switchable && !(SWITCHABLE_MODULE_IDS as readonly string[]).includes(id)) {
    throw new Error(`Module ${id} is switchable in MODULE_CATALOG but missing from SWITCHABLE_MODULE_IDS`);
  }
}

// What a new org says it is when it is created (ADR-0053 amendment, 2026-11-25, owner decision on #4802). `solo` ("Một mình tôi") leaves on only the modules
// a one-person company uses: Tài chính (finance), Cộng tác (notes, projects, meetings) and Ludy AI (the kernel, always on). `team` ("Có nhân viên") leaves every module
// on, which is also what an org created with no type has. The type is not stored: it is the list of modules the org starts with off.
export const ORG_KINDS = ['solo', 'team'] as const;
export type OrgKind = (typeof ORG_KINDS)[number];

// The modules switched off at creation for each type. Analytics is opt-in (OFF by default per org, owner decision D-1 #8804 / #9060).
export const ORG_KIND_APPS_OFF: Readonly<Record<OrgKind, readonly SwitchableModuleId[]>> = {
  solo: ['social', 'crm', 'ads', 'email', 'hr', 'sign', 'analytics'],
  team: ['analytics'],
};

/** Return true when `id` is a canonical module shipped by the codebase, regardless of whether it is enabled in `LUDY_MODULES`. */
export function isKnownModule(id: string): id is ModuleId {
  return (MODULE_IDS as readonly string[]).includes(id);
}

/** Return true when `id` is a per-org switchable module (any known module except `kernel`). */
export function isSwitchableModule(id: string): id is SwitchableModuleId {
  return (SWITCHABLE_MODULE_IDS as readonly string[]).includes(id);
}

/** Return the primary App for `moduleId`, or `null` for `kernel` or unknown modules. */
export function appOfModule(moduleId: string): AppId | null {
  return isKnownModule(moduleId) ? MODULE_CATALOG[moduleId].app : null;
}

/** Return the switchable modules that belong to `appId`, in canonical display order. */
export function modulesOfApp(appId: AppId): SwitchableModuleId[] {
  return SWITCHABLE_MODULE_IDS.filter((id) => MODULE_CATALOG[id].app === appId);
}
