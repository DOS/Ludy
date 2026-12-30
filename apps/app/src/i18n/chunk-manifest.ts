// SPDX-License-Identifier: AGPL-3.0-only
// Declarative build/load-time locale chunk manifest (#12172).
// Pure data with zero imports of vi.ts/en.ts so Vite build config, browser runtime, router, and tests can share it
// without touching TypeScript catalog types (#11162, #11923).

export const LOCALE_CHUNK_IDS = [
  'public-core',
  'public-sign',
  'public-quote',
  'public-misc',
  'core',
  'projects',
  'sign',
  'meetings',
  'social',
  'hr',
  'crm',
  'email-ads',
  'notes',
  'finance',
  'settings',
  'kernel-errors',
  'commands',
] as const;

export type LocaleChunkId = (typeof LOCALE_CHUNK_IDS)[number];

// CI gzip budgets (#12172).
export const WORKSPACE_INITIAL_LOCALE_BUDGET_GZIP_BYTES = 200 * 1024;
export const PUBLIC_INITIAL_LOCALE_BUDGET_GZIP_BYTES = 100 * 1024;

export interface PartialNamespaceSpec {
  /** Include all top-level string leaves of this namespace. */
  readonly scalars?: boolean;
  /** Top-level nested keys to include from this namespace. */
  readonly keys?: readonly string[];
  /** Two-level nested keys (`parent.child`) to include from this namespace. */
  readonly nested?: Readonly<Record<string, readonly string[]>>;
}

export interface LocaleChunkSpec {
  /** Full top-level namespaces included in this chunk. */
  readonly namespaces: readonly string[];
  /** Optional partial namespace slices included in this chunk (merged losslessly when full chunk loads). */
  readonly partials?: Readonly<Record<string, PartialNamespaceSpec>>;
}

export const LOCALE_CHUNK_SPECS: Readonly<Record<LocaleChunkId, LocaleChunkSpec>> = {
  // Minimal chunk for public token pages (/-/sign, /-/quote, /-/review, /-/b, /-/invite, etc.).
  'public-core': {
    namespaces: ['common', 'legal', 'decimalInput', 'aiAction'],
    partials: {
      // RecordingChip / RecordingHost mount at the root route and call useTranslations('meetings').
      meetings: { keys: ['chip'] },
      // Shared upload/download ClientError keys in lib/api.ts and lib/sign-api.ts.
      inbox: { keys: ['fileTooLarge', 'socialFileTooLarge', 'storageUploadFailed', 'storageDownloadFailed'] },
      // ClientError('FILE_TOO_LARGE') in lib/api.ts and early boot ACCOUNT_NOT_ALLOWED (#13412).
      kernelErrors: { nested: { codes: ['FILE_TOO_LARGE', 'ACCOUNT_NOT_ALLOWED'] } },
    },
  },

  // Public signing pages (/-/sign, /-/sign/d, /-/sign/p/$orgSlug, /-/sign/verify).
  'public-sign': {
    namespaces: ['proposalSurface'],
    partials: {
      sign: {
        scalars: true,
        keys: [
          'branding',
          'bulkPublicV2',
          'ceremony',
          'ceremonyDeposit',
          'ceremonyDraft',
          'ceremonyPreview',
          'changeRequests',
          'comments',
          'compactReader',
          'direct',
          'evidence',
          'fields',
          'hashAnchor',
          'installments',
          'packet',
          'pricingTable',
          'publicHub',
          'qrHandoff',
          'sentDetailV2',
          'sharedSummary',
          'verify',
          'verifyVisual',
        ],
      },
    },
  },

  // Public quote, sales order tracking/payment, unified customer hub, gift card balance, and CSAT collector pages (/-/quote, /-/order, /-/customer, /-/gift, /-/feedback).
  'public-quote': {
    namespaces: ['quoteDocument', 'orderDocument', 'customerPortal', 'giftCardPublic', 'feedbackPublic'],
  },

  // Small public token pages (/-/b, /-/invite, /-/minutes, /-/doc-upload, /-/balance-confirm, /-/note, /-/wiki, /careers, /-/interview, /-/preboard, /kiosk).
  'public-misc': {
    namespaces: [
      'booking',
      'invite',
      'minutesPage',
      'docUploadPage',
      'balanceConfirmPage',
      'balanceConfirmation',
      'publicNote',
      'publicWiki',
      'careersPublic',
      'interviewBookingPublic',
      'preboardingPublic',
      'hrKiosk',
      'publicHelp',
    ],
    partials: {
      nav: { keys: ['support'] },
      memberRoles: { keys: ['roles'] },
    },
  },

  // Workspace shell & shared UI chunk loaded on first render of authenticated / auth / onboarding pages.
  core: {
    namespaces: [
      'common',
      'nav',
      'palette',
      'myWork',
      'today',
      'notifications',
      'overview',
      'coworkerChat',
      'vyWorkspace',
      'proposalSurface',
      'modules',
      'taxCalendar',
      'personalData',
      'auth',
      'twoFactor',
      'resetPassword',
      'onboarding',
      'filterChips',
      'savedViews',
      'aiWritten',
      'aiAction',
      'decimalInput',
      'mailSourceLinks',
      'partyPicker',
      'legal',
      'legalCitation',
      'glossary',
      'roles',
      'workingHours',
      'calendarScreen',
      'tasks',
      'guide',
      'clients',
      'invite',
      'extensionConnect',
      'connectDone',
      'oauthConsent',
      'documentRequestPanel',
      'documentRequests',
      'analyticsPage',
    ],
    partials: {
      meetings: { keys: ['chip'] },
      deals: { keys: ['preMeetingBrief'] },
      social: { keys: ['notifications', 'providerBioInquiry', 'providerSandbox'] },
      inbox: { keys: ['fileTooLarge', 'socialFileTooLarge', 'storageUploadFailed', 'storageDownloadFailed'] },
      kernelErrors: { nested: { codes: ['FILE_TOO_LARGE', 'ACCOUNT_NOT_ALLOWED'] } },
    },
  },

  projects: {
    namespaces: ['projects', 'projectRetainerOps', 'projectCashInflows', 'portal', 'tasks'],
  },

  sign: {
    namespaces: ['sign'],
  },

  meetings: {
    namespaces: ['meetings', 'minutesTemplates'],
  },

  social: {
    namespaces: ['social'],
  },

  hr: {
    namespaces: [
      'hrEmployees',
      'hrPayroll',
      'hrMy',
      'hrAttendance',
      'hrRecruiting',
      'hrDeclarations',
      'hrStage8d',
      'hrOkr',
      'hrKiosk',
      'hrPreboarding',
      'hrTeam',
      'hrBankTemplates',
      'hrMinutesCopy',
      'offboarding',
    ],
  },

  crm: {
    namespaces: [
      'deals',
      'quotes',
      'conversations',
      'contacts',
      'crmCustomFields',
      'bookings',
      'messenger',
      'contactImport',
      'whatsappTemplates',
      'booking',
      'eventTypes',
      'feedback',
      'orderReturns',
      'reports',
      'servicePacks',
      'giftCards',
      'affiliates',
      'leadScoring',
      'repMailbox',
      'helpCenter',
    ],
  },

  'email-ads': {
    namespaces: ['email', 'ads', 'ludyMail'],
  },

  notes: {
    namespaces: ['notes', 'publicNote', 'publicWiki'],
    partials: {
      kernelErrors: {
        nested: {
          codes: [
            'FILE_TOO_LARGE',
            'NOTE_IMPORT_INVALID_XML',
            'NOTE_IMPORT_UNSAFE_XML',
            'NOTE_IMPORT_EMPTY',
            'NOTE_ATTACHMENT_LIMIT',
          ],
        },
      },
    },
  },

  finance: {
    namespaces: [
      'financeOverview',
      'financeCfoFlash',
      'financeVarianceMemo',
      'financeCashflowTaxTrends',
      'financeCloseSummaryDraft',
      'financeClosingDossier',
      'lyAutopilot',
      'vnComplianceFlux',
      'stock',
      'inboxDetail',
      'financeMonthEndHub',
      'inbox',
      'bank',
      'household',
      'salesInvoices',
      'vat',
      'portalList',
      'marketplaceConnections',
      'fixedAssets',
      'paymentReminders',
      'ledger',
      'vendors',
      'accountingAdvances',
      'financeIntake',
      'vouchers',
      'riskControl',
      'financeCashForecast',
      'bankFeeds',
      'taxAuditDossier',
      'financeBudgets',
      'fct',
      'marketplaceActions',
      'recurringSalesInvoices',
      'financeTaxCalendar',
      'citEvidence',
      'openingBalance',
      'invoiceChecks',
      'tingeeCollection',
      'balanceConfirmation',
      'misaAmisPreview',
      'supplierRisk',
      'financeAskBooks',
      'accountingPartnerSettings',
      'einvoiceConnections',
      'einvoicePull',
      'exportLifecycleGuard',
      'booksRegime',
      'globalBooks',
      'openingInvoiceDraft',
      'exportTemplates',
      'misaCatalog',
      'documents',
      'accountRules',
      'financeRules',
      'tt58Profile',
      'form01Tndn',
      'htkkDraftSuite',
      'misaAmisPush',
      'misaCheck',
      'accounts',
      'financeReports',
      'misaAmisConnections',
      'customers',
      'accountingPartnerInbox',
      'journalVoucher',
      'costObject',
      'financeCosting',
      'marketplaceVatRate',
      'voucherRecovery',
      'marketplaceBalance',
      'journal',
      'accountingWorkbench',
      'financeDebtOffset',
      'tt58Statements',
      'reversal',
      'bankAccountNumbers',
      'yearArchive',
      'accountingPartnerDiscovery',
      'tt58Books',
      'misaGoods',
      'periodLock',
      'bankRules',
      'booksHealth',
      'salesGaps',
      'adInvoicePosting',
      'bankAccountRules',
      'misaAmisUnits',
      'misaAmisNames',
      'einvoiceSeries',
      'voucherPrint',
      'yearClosing',
    ],
  },

  settings: {
    namespaces: [
      'settings',
      'aiMeter',
      'audit',
      'agents',
      'agentProfile',
      'orgMcpGrants',
      'integrationsHub',
      'sessions',
      'memberRoles',
      'externalMcp',
      'orgMcpWake',
      'orgApps',
      'orgExtensionDevices',
      'extensionDevices',
      'legalEntities',
      'approvalPreset',
      'members',
      'appsHubPage',
      'aiUsagePage',
      'aiConnectionsPage',
      'aiFlowsPage',
      'integrations',
      'integrationProbe',
      'connectorProbe',
      'wormVerifier',
      'mailHosted',
    ],
  },

  'kernel-errors': {
    namespaces: ['kernelErrors'],
  },

  commands: {
    namespaces: ['commands'],
  },
};

/**
 * Budget targets checked at build time (Vite plugin) and in CI tests.
 */
export const LOCALE_CHUNK_BUDGETS: ReadonlyArray<{
  readonly label: string;
  readonly chunks: readonly LocaleChunkId[];
  readonly maxGzipBytes: number;
}> = [
  { label: 'workspace shell (core)', chunks: ['core'], maxGzipBytes: WORKSPACE_INITIAL_LOCALE_BUDGET_GZIP_BYTES },
  { label: 'public /-/sign', chunks: ['public-core', 'public-sign'], maxGzipBytes: PUBLIC_INITIAL_LOCALE_BUDGET_GZIP_BYTES },
  { label: 'public /-/quote', chunks: ['public-core', 'public-quote'], maxGzipBytes: PUBLIC_INITIAL_LOCALE_BUDGET_GZIP_BYTES },
  { label: 'public /-/review & /-/report', chunks: ['public-core', 'social'], maxGzipBytes: PUBLIC_INITIAL_LOCALE_BUDGET_GZIP_BYTES },
  { label: 'public /-/b, /-/invite & misc', chunks: ['public-core', 'public-misc'], maxGzipBytes: PUBLIC_INITIAL_LOCALE_BUDGET_GZIP_BYTES },
];

function isPathOrPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/**
 * Determines the minimal initial locale chunk(s) to fetch during app boot for a given URL pathname.
 */
export function initialChunksForPath(pathname: string): readonly LocaleChunkId[] {
  const p = pathname || '/';
  if (isPathOrPrefix(p, '/-/sign')) return ['public-core', 'public-sign'];
  if (
    isPathOrPrefix(p, '/-/quote') ||
    isPathOrPrefix(p, '/-/order') ||
    isPathOrPrefix(p, '/-/customer') ||
    isPathOrPrefix(p, '/-/gift') ||
    isPathOrPrefix(p, '/-/feedback')
  ) {
    return ['public-core', 'public-quote'];
  }
  if (isPathOrPrefix(p, '/-/review') || isPathOrPrefix(p, '/-/report')) return ['public-core', 'social'];
  if (
    isPathOrPrefix(p, '/-/b') ||
    isPathOrPrefix(p, '/-/invite') ||
    isPathOrPrefix(p, '/-/minutes') ||
    isPathOrPrefix(p, '/-/doc-upload') ||
    isPathOrPrefix(p, '/-/balance-confirm') ||
    isPathOrPrefix(p, '/-/note') ||
    isPathOrPrefix(p, '/-/wiki') ||
    isPathOrPrefix(p, '/-/help') ||
    isPathOrPrefix(p, '/careers') ||
    isPathOrPrefix(p, '/-/interview') ||
    isPathOrPrefix(p, '/kiosk')
  ) {
    return ['public-core', 'public-misc'];
  }
  if (isPathOrPrefix(p, '/-/preboard')) return ['public-core', 'public-misc', 'hr'];
  if (
    isPathOrPrefix(p, '/-/roadmap') ||
    isPathOrPrefix(p, '/-/portal') ||
    isPathOrPrefix(p, '/-/intake') ||
    isPathOrPrefix(p, '/-/work-order')
  ) {
    return ['public-core', 'projects'];
  }
  return ['core'];
}

/**
 * Set of all top-level namespaces explicitly assigned to at least one chunk.
 */
export function allAssignedNamespaces(): ReadonlySet<string> {
  const assigned = new Set<string>();
  for (const spec of Object.values(LOCALE_CHUNK_SPECS)) {
    for (const ns of spec.namespaces) assigned.add(ns);
  }
  return assigned;
}

/**
 * Extracts a single chunk's slice from a full locale catalog object.
 * Any top-level namespace not assigned to any chunk is automatically included in `core` so newly added namespaces
 * never cause missing-key crashes in production (while CI size budgets guard `core` growth).
 */
export function extractChunkFromCatalog(
  fullCatalog: Readonly<Record<string, unknown>>,
  chunkId: LocaleChunkId,
): Record<string, unknown> {
  const spec = LOCALE_CHUNK_SPECS[chunkId];
  const out: Record<string, unknown> = {};

  for (const ns of spec.namespaces) {
    if (Object.hasOwn(fullCatalog, ns)) {
      out[ns] = fullCatalog[ns];
    }
  }

  if (chunkId === 'core') {
    const assigned = allAssignedNamespaces();
    for (const [ns, value] of Object.entries(fullCatalog)) {
      if (!assigned.has(ns) && !Object.hasOwn(out, ns)) {
        out[ns] = value;
      }
    }
  }

  if (spec.partials) {
    for (const [ns, partialSpec] of Object.entries(spec.partials)) {
      const source = fullCatalog[ns];
      if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
      const sourceObj = source as Record<string, unknown>;
      const picked: Record<string, unknown> =
        out[ns] && typeof out[ns] === 'object' && !Array.isArray(out[ns]) ? { ...(out[ns] as Record<string, unknown>) } : {};

      if (partialSpec.scalars) {
        for (const [k, v] of Object.entries(sourceObj)) {
          if (typeof v === 'string') picked[k] = v;
        }
      }
      if (partialSpec.keys) {
        for (const k of partialSpec.keys) {
          if (Object.hasOwn(sourceObj, k)) picked[k] = sourceObj[k];
        }
      }
      if (partialSpec.nested) {
        for (const [parentKey, childKeys] of Object.entries(partialSpec.nested)) {
          const parentSource = sourceObj[parentKey];
          if (!parentSource || typeof parentSource !== 'object' || Array.isArray(parentSource)) continue;
          const parentObj = parentSource as Record<string, unknown>;
          const parentPicked: Record<string, unknown> =
            picked[parentKey] && typeof picked[parentKey] === 'object' && !Array.isArray(picked[parentKey])
              ? { ...(picked[parentKey] as Record<string, unknown>) }
              : {};
          for (const childKey of childKeys) {
            if (Object.hasOwn(parentObj, childKey)) parentPicked[childKey] = parentObj[childKey];
          }
          picked[parentKey] = parentPicked;
        }
      }
      out[ns] = picked;
    }
  }

  return out;
}

/**
 * Lossless deep merge of a newly loaded chunk into an existing (possibly partial) catalog object.
 * Returns a fresh top-level object so React/use-intl sees a new reference.
 */
export function mergeCatalogPart(
  target: Readonly<Record<string, unknown>>,
  part: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...target };
  for (const [key, value] of Object.entries(part)) {
    const existing = next[key];
    if (
      existing &&
      typeof existing === 'object' &&
      !Array.isArray(existing) &&
      value &&
      typeof value === 'object' &&
      !Array.isArray(value)
    ) {
      next[key] = mergeCatalogPart(existing as Record<string, unknown>, value as Record<string, unknown>);
    } else {
      next[key] = value;
    }
  }
  return next;
}
