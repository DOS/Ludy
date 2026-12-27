// SPDX-License-Identifier: AGPL-3.0-only
// Stage 47 S47-3 (#13212): UI SSR, formula-safe CSV export, strict UUID evidence file guard,
// safe upload purpose invariant, 4 deterministic checks strip, Renewal Drawer, Global/VN parity,
// and Vy deep-links for certifications, training, and skills readiness matrix.
import { QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HR_CERTIFICATE_CATEGORIES,
  HR_CERTIFICATE_CHECK_CODES,
  HR_CERTIFICATE_COMPLETION_STATUSES,
  HR_CERTIFICATE_PROFICIENCY_LEVELS,
  HR_CERTIFICATE_RECORD_KINDS,
  type HrCertificateComplianceSummaryResult,
  type HrCertificateListResult,
  type HrCertificateView,
  type HrDepartmentView,
  type HrEmployeeSummary,
  type HrSelfCertificateListResult,
  type HrSkillsMatrixResult,
  type LegalEntity,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  hrTodayWatchHref,
  hrWatchHref,
  hrWatchStatus,
} from '../src/lib/vy-hr-watches.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr'] }),
}));

const apiMocks = vi.hoisted(() => ({
  fetchFile: vi.fn(),
  uploadFiles: vi.fn(),
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  renew: vi.fn(),
  revoke: vi.fn(),
  complianceSummary: vi.fn(),
}));

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createContext, createElement: h, useContext, useEffect } = await import('react');
  const SheetCtx = createContext<{ open: boolean; onOpenChange?: ((open: boolean) => void) | undefined }>({ open: false });
  return {
    Sheet: ({
      open = false,
      onOpenChange,
      children,
    }: {
      open?: boolean | undefined;
      onOpenChange?: ((open: boolean) => void) | undefined;
      children?: ReactNode;
    }) =>
      open
        ? h(SheetCtx.Provider, { value: { open, onOpenChange } }, h('div', { 'data-slot': 'sheet' }, children))
        : null,
    SheetContent: ({
      children,
      closeLabel,
      showCloseButton = true,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel: string;
      showCloseButton?: boolean | undefined;
      [k: string]: unknown;
    }) => {
      const { open, onOpenChange } = useContext(SheetCtx);
      useEffect(() => {
        if (!open) return;
        const onKeyDown = (event: KeyboardEvent) => {
          if (event.key === 'Escape') onOpenChange?.(false);
        };
        document.addEventListener('keydown', onKeyDown);
        return () => document.removeEventListener('keydown', onKeyDown);
      }, [open, onOpenChange]);
      return h(
        'section',
        { role: 'dialog', 'data-slot': 'sheet-content', 'data-close-label': closeLabel, ...rest },
        children,
        showCloseButton
          ? h(
              'button',
              {
                type: 'button',
                'data-slot': 'sheet-close',
                'aria-label': closeLabel,
                onClick: () => onOpenChange?.(false),
              },
              closeLabel,
            )
          : null,
      );
    },
    SheetHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', rest, children),
    SheetTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('h2', rest, children),
    SheetDescription: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('p', rest, children),
    SheetBody: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', rest, children),
    SheetFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', rest, children),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const key = [...path, opts?.input ?? {}];
            return {
              queryKey: key,
              queryFn: () => {
                const cached = cache.current.getQueryData(key);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.reject(new Error('not fetched'));
              },
            };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      hr: {
        certificates: {
          list: apiMocks.list,
          create: apiMocks.create,
          update: apiMocks.update,
          renew: apiMocks.renew,
          revoke: apiMocks.revoke,
          complianceSummary: apiMocks.complianceSummary,
        },
      },
    },
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
    uploadFiles: apiMocks.uploadFiles,
    fetchFile: apiMocks.fetchFile,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  HrCertificateChecksStrip,
  HrSkillsMatrixPanel,
  buildSkillsMatrixCsv,
  escapeSkillsMatrixCsvCell,
  neutralizeSkillsMatrixFormula,
  previewCertificateFile,
  safeCertificateFileHref,
  skillsMatrixCsvFilename,
} = await import('../src/components/hr/hr-skills-matrix-panel.tsx');
const {
  HrCertificateRenewalDrawer,
  HrCertificatesWorkspace,
  HrEmployeeCertificatesPanel,
  HrSelfCertificatesCard,
} = await import('../src/components/hr-certificates-panels.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const EMP_1 = '00000000-0000-7000-8000-000000004701';
const EMP_2 = '00000000-0000-7000-8000-000000004702';
const LE_ID = '00000000-0000-7000-8000-000000004703';
const DEPT_ID = '00000000-0000-7000-8000-000000004704';
const CERT_1 = '00000000-0000-7000-8000-000000004705';
const FILE_1 = '00000000-0000-7000-8000-0000000047FF';

const ENTITIES: LegalEntity[] = [
  {
    id: LE_ID,
    name: 'Ludy Global LLC',
    kind: 'company',
    taxCode: '0312345678',
    parentId: null,
    isDefault: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

const DEPARTMENTS: HrDepartmentView[] = [
  {
    id: DEPT_ID,
    legalEntityId: LE_ID,
    name: 'Operations',
    code: 'OPS',
    payFunction: 'production',
    managerUserId: null,
    managerName: null,
    archivedAt: null,
    activeEmployees: 2,
    activeBaseWageTotal: '0',
  },
];

const EMPLOYEES: HrEmployeeSummary[] = [
  {
    id: EMP_1,
    legalEntityId: LE_ID,
    departmentId: DEPT_ID,
    departmentName: 'Operations',
    displayName: 'Nguyễn Minh An',
    jobTitle: 'Lead Tech',
    status: 'active',
    endedOn: null,
    isForeign: false,
    workPermitExempt: false,
    workPermitExpiresOn: null,
    hasWorkPermitNumber: false,
    hasIdentityNumber: false,
    hasAccountNumber: false,
    linkedUserId: null,
    linkedMemberName: null,
    contractAlerts: [],
    current: null,
  },
  {
    id: EMP_2,
    legalEntityId: LE_ID,
    departmentId: DEPT_ID,
    departmentName: 'Operations',
    displayName: '=CMD("calc")',
    jobTitle: 'Technician',
    status: 'active',
    endedOn: null,
    isForeign: false,
    workPermitExempt: false,
    workPermitExpiresOn: null,
    hasWorkPermitNumber: false,
    hasIdentityNumber: false,
    hasAccountNumber: false,
    linkedUserId: null,
    linkedMemberName: null,
    contractAlerts: [],
    current: null,
  },
];

const CERT_ITEM: HrCertificateView = {
  id: CERT_1,
  employeeId: EMP_1,
  employeeName: 'Nguyễn Minh An',
  employeeStatus: 'active',
  legalEntityId: LE_ID,
  departmentName: 'Operations',
  category: 'ehs_safety',
  recordKind: 'training',
  skillArea: 'Forklift Ops',
  proficiencyLevel: 'proficient',
  trainingHours: '12.50',
  completionStatus: 'completed',
  isMandatory: true,
  fileId: FILE_1.toLowerCase(),
  title: 'EHS Safety Certification',
  issuer: 'OSHA Partner',
  certificateNo: 'EHS-99',
  issuedOn: '2026-01-10',
  expiresOn: '2026-12-30',
  renewalReminderDays: 30,
  note: 'Mandatory annual renewal',
  status: 'valid',
  expiryState: 'expiring_soon',
  daysRemaining: 3,
  renewedFromId: null,
  revokedAt: null,
  revokeReason: null,
  createdBy: null,
  createdAt: '2026-01-10T00:00:00.000Z',
  updatedAt: '2026-01-10T00:00:00.000Z',
};

const MATRIX_FIXTURE: HrSkillsMatrixResult = {
  asOfDate: '2026-12-27',
  orgTimezone: 'America/New_York',
  localizationPack: 'global',
  columns: [
    {
      key: 'skill:forklift ops',
      label: 'Forklift Ops',
      category: 'ehs_safety',
      skillArea: 'Forklift Ops',
      isMandatory: true,
      validHolders: 0,
      expiringSoonHolders: 1,
      expiredHolders: 0,
      missingHolders: 1,
      coveragePct: '50.0',
      singlePointOfFailure: true,
    },
    {
      key: 'cat:data_privacy',
      label: 'Data privacy & security awareness',
      category: 'data_privacy',
      skillArea: null,
      isMandatory: false,
      validHolders: 1,
      expiringSoonHolders: 0,
      expiredHolders: 0,
      missingHolders: 1,
      coveragePct: '50.0',
      singlePointOfFailure: false,
    },
  ],
  employees: [
    {
      employeeId: EMP_1,
      employeeName: 'Nguyễn Minh An',
      departmentName: 'Operations',
      cells: {
        'skill:forklift ops': {
          status: 'expiring_soon',
          recordId: CERT_1,
          recordKind: 'training',
          proficiencyLevel: 'proficient',
          trainingHours: '12.50',
          expiresOn: '2026-12-30',
          daysRemaining: 3,
          hasEvidenceFile: false,
          isMandatory: true,
        },
        'cat:data_privacy': {
          status: 'valid',
          recordId: null,
          recordKind: 'certificate',
          proficiencyLevel: 'expert',
          trainingHours: '4.00',
          expiresOn: null,
          daysRemaining: null,
          hasEvidenceFile: true,
          isMandatory: false,
        },
      },
      mandatoryTotal: 1,
      mandatorySatisfied: 1,
      mandatoryGaps: 0,
      readinessPct: '100.0',
      totalTrainingHours: '16.50',
    },
    {
      employeeId: EMP_2,
      employeeName: '=CMD("calc")',
      departmentName: 'Operations',
      cells: {
        'skill:forklift ops': {
          status: 'missing',
          recordId: null,
          recordKind: null,
          proficiencyLevel: null,
          trainingHours: null,
          expiresOn: null,
          daysRemaining: null,
          hasEvidenceFile: false,
          isMandatory: true,
        },
        'cat:data_privacy': {
          status: 'missing',
          recordId: null,
          recordKind: null,
          proficiencyLevel: null,
          trainingHours: null,
          expiresOn: null,
          daysRemaining: null,
          hasEvidenceFile: false,
          isMandatory: false,
        },
      },
      mandatoryTotal: 1,
      mandatorySatisfied: 0,
      mandatoryGaps: 1,
      readinessPct: '0.0',
      totalTrainingHours: '0.00',
    },
  ],
  summary: {
    activeEmployees: 2,
    trackedColumns: 2,
    mandatoryColumns: 1,
    overallCoveragePct: '50.0',
    mandatoryCoveragePct: '50.0',
    mandatoryGapCount: 1,
    missingEvidenceCount: 1,
    singlePointOfFailureCount: 1,
    expiredMandatoryCount: 0,
    expiring30dCount: 1,
    totalTrainingHours: '16.50',
  },
  deterministicChecks: [
    { code: 'cert_expired_mandatory', severity: 'info', count: 0, message: 'No mandatory certificates expired.' },
    { code: 'cert_expiring_30d_cluster', severity: 'warn', count: 1, message: '1 certificate expires in 30d.' },
    { code: 'cert_missing_evidence_file', severity: 'warn', count: 1, message: '1 mandatory record missing file.' },
    { code: 'skill_single_point_of_failure', severity: 'warn', count: 1, message: '1 SPOF skill detected.' },
  ],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  for (const opt of node.options) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function wrap(ui: React.ReactNode, locale: 'vi' | 'en'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe('HR Stage 47 S47-3 training, skills matrix & renewal UI (#13212)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    cache.current.clear();
    apiMocks.fetchFile.mockReset();
    apiMocks.uploadFiles.mockReset();
    apiMocks.list.mockReset();
    apiMocks.create.mockReset();
    apiMocks.update.mockReset();
    apiMocks.renew.mockReset();
    apiMocks.revoke.mockReset();
    apiMocks.complianceSummary.mockReset();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  async function mountDom(ui: ReactNode, locale: 'vi' | 'en' = 'en') {
    const body = domHarness.installScopedDom();
    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const renderUi = async (next: ReactNode) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={cache.current}>
            <I18nProvider>{next}</I18nProvider>
          </QueryClientProvider>,
        );
        await Promise.resolve();
      });
    };
    await renderUi(ui);
    return { container, renderUi };
  }

  it('strictly validates UUIDs for /api/files/:id evidence links', () => {
    expect(safeCertificateFileHref(FILE_1)).toBe(`/api/files/${FILE_1.toLowerCase()}`);
    expect(safeCertificateFileHref(`  ${FILE_1}  `)).toBe(`/api/files/${FILE_1.toLowerCase()}`);
    for (const bad of [
      null,
      undefined,
      '',
      '../secret',
      'javascript:alert(1)',
      `${FILE_1}?redirect=https://evil.example`,
      `${FILE_1}/extra`,
      'not-a-uuid',
    ]) {
      expect(safeCertificateFileHref(bad), String(bad)).toBeNull();
    }
  });

  it('neutralizes spreadsheet formula triggers including leading whitespace and invisible unicode', () => {
    for (const payload of [
      '=1+1',
      '+1+1',
      '-1+1',
      '@SUM(A1)',
      '\t=1+1',
      '\r=1+1',
      '   =HYPERLINK("http://evil")',
      '\u200b=CMD("calc")',
      '\ufeff+100',
      '\u00a0@cmd',
      '\u2028-50',
    ]) {
      expect(neutralizeSkillsMatrixFormula(payload).startsWith("'"), JSON.stringify(payload)).toBe(true);
      expect(escapeSkillsMatrixCsvCell(payload).startsWith(`"'`), JSON.stringify(payload)).toBe(true);
    }
    expect(neutralizeSkillsMatrixFormula('Forklift Ops')).toBe('Forklift Ops');
    expect(escapeSkillsMatrixCsvCell('A "quoted" value')).toBe('"A ""quoted"" value"');
    expect(skillsMatrixCsvFilename('Công Ty ABC', '2026-12-27')).toBe('cong-ty-abc-hr-skills-matrix-2026-12-27.csv');

    const csv = buildSkillsMatrixCsv(MATRIX_FIXTURE, {
      employee: 'Employee',
      department: 'Department',
      readinessPct: 'Readiness',
      mandatoryProgress: 'Mandatory',
      mandatoryGaps: 'Gaps',
      trainingHours: 'Hours',
      mandatoryTag: 'Mandatory',
      spofTag: 'SPOF',
      missingEvidenceTag: 'Missing evidence',
      statusLabels: {
        valid: 'Ready',
        expiring_soon: 'Expiring soon',
        expired: 'Expired',
        in_progress: 'In progress',
        enrolled: 'Enrolled',
        missing: 'Missing',
      },
      proficiencyLabels: {
        beginner: 'Beginner',
        intermediate: 'Intermediate',
        proficient: 'Proficient',
        expert: 'Expert',
      },
    });
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain(`"'=CMD(""calc"")"`);
    expect(csv).toContain('[Mandatory, SPOF] (50.0%)');
    expect(csv).toContain('Missing evidence');
    expect(csv).toContain('\r\n');
  });

  it('forces attachment download for non-allowlisted MIME types and previews allowlisted PDF inline', async () => {
    const clicked: Array<{ href: string; download: string }> = [];
    const openedWin = { opener: {} as unknown, closed: false, location: { href: '' }, close: vi.fn() };
    const createObjectURL = vi.fn(() => 'blob:https://ludy.test/evidence-1');
    const revokeObjectURL = vi.fn();
    const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
    const hadDocument = Object.prototype.hasOwnProperty.call(globalThis, 'document');
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const prevCreate = URL.createObjectURL;
    const prevRevoke = URL.revokeObjectURL;

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        open: vi.fn(() => openedWin),
        setTimeout: () => 0,
      },
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: {
        createElement: () => {
          const el = {
            href: '',
            download: '',
            style: { display: '' },
            parentNode: { removeChild: vi.fn() },
            click: () => clicked.push({ href: el.href, download: el.download }),
          };
          return el;
        },
        body: { appendChild: vi.fn() },
      },
    });
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;

    try {
      // Malicious HTML/SVG must close the blank tab and download as attachment instead of rendering inline.
      apiMocks.fetchFile.mockResolvedValueOnce(new Blob(['<svg onload=alert(1)>'], { type: 'image/svg+xml; charset=utf-8' }));
      await previewCertificateFile(FILE_1, 'evidence.svg');
      expect(openedWin.close).toHaveBeenCalledTimes(1);
      expect(clicked).toEqual([{ href: 'blob:https://ludy.test/evidence-1', download: 'evidence.svg' }]);

      // Allowlisted PDF with MIME parameter previews inline inside the opener-nulled tab.
      openedWin.close.mockClear();
      clicked.length = 0;
      apiMocks.fetchFile.mockResolvedValueOnce(new Blob(['%PDF-1.4'], { type: 'application/pdf; charset=binary' }));
      await previewCertificateFile(FILE_1, 'evidence.pdf');
      expect(openedWin.opener).toBeNull();
      expect(openedWin.close).not.toHaveBeenCalled();
      expect(openedWin.location.href).toBe('blob:https://ludy.test/evidence-1');
      expect(clicked).toHaveLength(0);
    } finally {
      if (hadWindow && prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
      else delete (globalThis as { window?: unknown }).window;
      if (hadDocument && prevDocument) Object.defineProperty(globalThis, 'document', prevDocument);
      else delete (globalThis as { document?: unknown }).document;
      URL.createObjectURL = prevCreate;
      URL.revokeObjectURL = prevRevoke;
    }
  });

  it('uses dedicated isolated purpose hr_evidence (never agreement or document) for certificate evidence uploads and camelCase skillsMatrix oRPC route', () => {
    const src = readFileSync(
      resolve(import.meta.dirname, '../src/components/hr-certificates-panels.tsx'),
      'utf8',
    );
    const matrixSrc = readFileSync(
      resolve(import.meta.dirname, '../src/components/hr/hr-skills-matrix-panel.tsx'),
      'utf8',
    );
    expect(src).toContain("const CERTIFICATE_UPLOAD_PURPOSE = 'hr_evidence' as const");
    expect(src).not.toContain("const CERTIFICATE_UPLOAD_PURPOSE = 'agreement' as const");
    expect(src).toContain('uploadSeqRef');
    expect(src).toContain('summarySeqRef');
    expect(src).toContain('cancelMatrixLookup');
    expect(src).toContain("completionStatus === 'completed'");
    expect(src).toContain('key={item.id}');
    expect(src).toContain('cur?.id === renewedId ? null : cur');
    expect(src).toContain('employeeId,');
    expect(src).not.toMatch(/uploadFiles\([^)]*['"]document['"]/);
    expect(src).not.toMatch(/Hỏi\s+Ly/);
    expect(matrixSrc).toContain('orpc.hr.certificates.skillsMatrix.queryOptions');
    expect(matrixSrc).toContain('onLegalEntityChange');
    expect(matrixSrc).not.toContain('skills_matrix');
  });

  it('renders Skills Matrix panel, 4 deterministic checks strip, and Global pack badge in vi and en', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = wrap(
        <HrSkillsMatrixPanel
          entities={ENTITIES}
          departments={DEPARTMENTS}
          orgSlug="ludy-global"
          initialMatrix={MATRIX_FIXTURE}
          onSelectRecord={() => undefined}
        />,
        locale,
      );
      expect(html).toContain('data-testid="hr-skills-matrix-panel"');
      expect(html).toContain('data-testid="hr-matrix-pack-badge"');
      expect(html).toContain('data-testid="hr-matrix-summary"');
      expect(html).toContain('data-testid="hr-cert-checks-strip"');
      expect(html).toContain('data-testid="hr-matrix-spof-badge"');
      expect(html).toContain('data-testid="hr-matrix-missing-evidence-badge"');
      expect(html).toContain('data-testid="hr-matrix-cell-btn"');
      expect(html).toContain('max-md:min-h-11');
      expect(html).not.toMatch(/[\u2013\u2014]/u);
      expect(html).not.toMatch(/Hỏi\s+(?:Ly|Vy|Dy|Uy|My|Ty)/);
      for (const code of HR_CERTIFICATE_CHECK_CODES) {
        expect(html).toContain(`data-testid="hr-cert-check-${code}"`);
      }
    }

    const checksHtml = wrap(<HrCertificateChecksStrip checks={MATRIX_FIXTURE.deterministicChecks} />, 'en');
    expect(checksHtml).toContain('Works fully with AI off');
  });

  it('renders workspace matrix view, ledger evidence preview, summary checks, and self card in vi and en', () => {
    const listResult: HrCertificateListResult = {
      todayVn: '2026-12-27',
      orgTimezone: 'America/New_York',
      items: [CERT_ITEM],
      counts: {
        total: 1,
        valid: 1,
        expiring30d: 1,
        expiring60d: 1,
        expired: 0,
        renewed: 0,
        revoked: 0,
      },
    };
    const summary: HrCertificateComplianceSummaryResult = {
      status: 'off',
      tainted: false,
      summary: 'Deterministic summary with AI off.',
      checklist: ['Renew EHS Safety Certification.'],
      deterministicSummary: 'Deterministic summary with AI off.',
      deterministicChecklist: ['Renew EHS Safety Certification.'],
      checks: MATRIX_FIXTURE.deterministicChecks,
      asOfDate: '2026-12-27',
      orgTimezone: 'America/New_York',
      counts: {
        activeEmployees: 2,
        expiredCount: 0,
        expiring30dCount: 1,
        expiring60dCount: 1,
        expiredMandatoryCount: 0,
        missingEvidenceCount: 1,
        singlePointOfFailureCount: 1,
      },
    };
    const selfList: HrSelfCertificateListResult = {
      todayVn: '2026-12-27',
      orgTimezone: 'America/New_York',
      items: [
        {
          id: CERT_ITEM.id,
          category: CERT_ITEM.category,
          recordKind: CERT_ITEM.recordKind,
          skillArea: CERT_ITEM.skillArea,
          proficiencyLevel: CERT_ITEM.proficiencyLevel,
          trainingHours: CERT_ITEM.trainingHours,
          completionStatus: 'in_progress',
          isMandatory: CERT_ITEM.isMandatory,
          fileId: CERT_ITEM.fileId,
          title: CERT_ITEM.title,
          issuer: CERT_ITEM.issuer,
          certificateNo: CERT_ITEM.certificateNo,
          issuedOn: CERT_ITEM.issuedOn,
          expiresOn: CERT_ITEM.expiresOn,
          renewalReminderDays: CERT_ITEM.renewalReminderDays,
          status: CERT_ITEM.status,
          expiryState: 'valid',
          daysRemaining: 120,
        },
      ],
      counts: { total: 1, valid: 1, expiringSoon: 1, expired: 0 },
    };

    cache.current.setQueryData(['hr', 'certificates', 'list', { status: 'valid' }], listResult);
    cache.current.setQueryData(['hr', 'self', 'certificates', 'list', {}], selfList);

    for (const locale of ['vi', 'en'] as const) {
      const ledgerHtml = wrap(
        <HrCertificatesWorkspace
          employees={EMPLOYEES}
          entities={ENTITIES}
          departments={DEPARTMENTS}
          orgSlug="ludy-global"
          initialSummaryResult={summary}
        />,
        locale,
      );
      expect(ledgerHtml).toContain('id="hr-certificates-workspace"');
      expect(ledgerHtml).toContain('data-testid="hr-cert-view-ledger"');
      expect(ledgerHtml).toContain('data-testid="hr-cert-view-matrix"');
      expect(ledgerHtml).toContain('data-testid="hr-cert-view-evidence-btn"');
      expect(ledgerHtml).toContain('data-testid="hr-cert-checks-strip"');
      expect(ledgerHtml).toContain('12.50h');
      expect(ledgerHtml).not.toMatch(/[\u2013\u2014]/u);

      const matrixHtml = wrap(
        <HrCertificatesWorkspace
          employees={EMPLOYEES}
          entities={ENTITIES}
          departments={DEPARTMENTS}
          orgSlug="ludy-global"
          initialView="matrix"
          initialMatrixResult={MATRIX_FIXTURE}
        />,
        locale,
      );
      expect(matrixHtml).toContain('data-testid="hr-skills-matrix-panel"');
      expect(matrixHtml).not.toMatch(/[\u2013\u2014]/u);

      const selfHtml = wrap(<HrSelfCertificatesCard />, locale);
      expect(selfHtml).toContain('data-testid="hr-my-cert-view-evidence-btn"');
      expect(selfHtml).toContain('data-testid="hr-my-cert-completion-badge"');
      expect(selfHtml).toContain('Forklift Ops');
      expect(selfHtml).toContain(
        locale === 'vi'
          ? viMessages.hrMy.certificates.completionStatuses.in_progress
          : en.hrMy.certificates.completionStatuses.in_progress,
      );
      expect(selfHtml).not.toMatch(/[\u2013\u2014]/u);
    }
  });

  it('maintains full VI/EN i18n key parity for Stage 47 fields and checks with zero em/en dashes', () => {
    const deepKeys = (obj: Record<string, unknown>, prefix = ''): string[] => {
      const out: string[] = [];
      for (const [k, v] of Object.entries(obj)) {
        const key = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          out.push(...deepKeys(v as Record<string, unknown>, key));
        } else {
          out.push(key);
        }
      }
      return out.sort();
    };

    expect(deepKeys(viMessages.hrEmployees.certificates)).toEqual(
      deepKeys(en.hrEmployees.certificates),
    );
    expect(deepKeys(viMessages.hrMy.certificates)).toEqual(
      deepKeys(en.hrMy.certificates),
    );

    expect(Object.keys(viMessages.hrEmployees.certificates.categories).sort()).toEqual(
      [...HR_CERTIFICATE_CATEGORIES].sort(),
    );
    expect(Object.keys(viMessages.hrEmployees.certificates.recordKinds).sort()).toEqual(
      [...HR_CERTIFICATE_RECORD_KINDS].sort(),
    );
    expect(Object.keys(viMessages.hrEmployees.certificates.proficiencyLevels).sort()).toEqual(
      [...HR_CERTIFICATE_PROFICIENCY_LEVELS].sort(),
    );
    expect(Object.keys(viMessages.hrEmployees.certificates.completionStatuses).sort()).toEqual(
      [...HR_CERTIFICATE_COMPLETION_STATUSES].sort(),
    );
    expect(Object.keys(viMessages.hrEmployees.certificates.checkCodes).sort()).toEqual(
      [...HR_CERTIFICATE_CHECK_CODES].sort(),
    );

    const serialized = JSON.stringify([
      viMessages.hrEmployees.certificates,
      en.hrEmployees.certificates,
      viMessages.hrMy.certificates,
      en.hrMy.certificates,
    ]);
    expect(serialized).not.toMatch(/[\u2013\u2014]/u);
  });

  it('maps certificate Vy watches and deep-links accurately', () => {
    expect(hrWatchStatus({ category: 'certificates', bucket: 'overdue' })).toBe('needsInput');
    expect(hrWatchStatus({ category: 'certificates', bucket: 'within_7d' })).toBe('needsInput');
    expect(hrWatchStatus({ category: 'certificates', bucket: 'days_8_15' })).toBe('tracking');
    expect(hrWatchHref({ href: '/hr/employees', tabHint: 'certificates', category: 'certificates' })).toBe(
      '/hr/employees?tab=records&section=certificates',
    );
    expect(hrTodayWatchHref('certificates-expiring')).toBe('/hr/employees?tab=records&section=certificates');
    expect(hrTodayWatchHref('certificates-expired')).toBe('/hr/employees?tab=records&section=certificates');
    expect(hrWatchHref({ href: 'https://evil.example/hr', tabHint: 'certificates', category: 'certificates' })).toBeNull();
  });

  it('matches HrSelfCertificatesCard completionStatus status-column parity in manager ledger and employee detail (#13235)', () => {
    const inProgressCert: HrCertificateView = {
      ...CERT_ITEM,
      completionStatus: 'in_progress',
      expiryState: 'valid',
      daysRemaining: 120,
    };
    const unfinishedList: HrCertificateListResult = {
      todayVn: '2026-12-27',
      orgTimezone: 'America/New_York',
      items: [inProgressCert],
      counts: {
        total: 1,
        valid: 1,
        expiring30d: 0,
        expiring60d: 0,
        expired: 0,
        renewed: 0,
        revoked: 0,
      },
    };
    cache.current.setQueryData(['hr', 'certificates', 'list', { status: 'valid' }], unfinishedList);
    cache.current.setQueryData(['hr', 'certificates', 'list', { employeeId: EMP_1, status: 'all' }], unfinishedList);

    for (const locale of ['vi', 'en'] as const) {
      const expectedStatus =
        locale === 'vi'
          ? viMessages.hrEmployees.certificates.completionStatuses.in_progress
          : en.hrEmployees.certificates.completionStatuses.in_progress;
      const validLabel =
        locale === 'vi'
          ? viMessages.hrEmployees.certificates.expiryStates.valid
          : en.hrEmployees.certificates.expiryStates.valid;

      const ledgerHtml = wrap(
        <HrCertificatesWorkspace
          employees={EMPLOYEES}
          entities={ENTITIES}
          departments={DEPARTMENTS}
          orgSlug="ludy-global"
        />,
        locale,
      );
      expect(ledgerHtml).toContain(`data-testid="hr-cert-expiry-badge"`);
      expect(ledgerHtml).toContain(expectedStatus);
      expect(ledgerHtml).not.toContain(`data-testid="hr-cert-expiry-badge">${validLabel}<`);

      const detailHtml = wrap(<HrEmployeeCertificatesPanel employeeId={EMP_1} active orgSlug="ludy-global" />, locale);
      expect(detailHtml).toContain(`data-testid="hr-cert-expiry-badge"`);
      expect(detailHtml).toContain(expectedStatus);
      expect(detailHtml).not.toContain(`data-testid="hr-cert-expiry-badge">${validLabel}<`);

      // A revoked unfinished training must still display the revoked status badge (not in_progress).
      const revokedInProgress: HrCertificateListResult = {
        ...unfinishedList,
        items: [{ ...inProgressCert, status: 'revoked', expiryState: 'revoked', daysRemaining: null }],
      };
      const revokedLabel =
        locale === 'vi'
          ? viMessages.hrEmployees.certificates.expiryStates.revoked
          : en.hrEmployees.certificates.expiryStates.revoked;
      cache.current.setQueryData(['hr', 'certificates', 'list', { status: 'valid' }], revokedInProgress);
      cache.current.setQueryData(['hr', 'certificates', 'list', { employeeId: EMP_1, status: 'all' }], revokedInProgress);
      const revokedLedgerHtml = wrap(
        <HrCertificatesWorkspace
          employees={EMPLOYEES}
          entities={ENTITIES}
          departments={DEPARTMENTS}
          orgSlug="ludy-global"
        />,
        locale,
      );
      expect(revokedLedgerHtml).toContain(`data-testid="hr-cert-expiry-badge">${revokedLabel}<`);
      const revokedDetailHtml = wrap(<HrEmployeeCertificatesPanel employeeId={EMP_1} active orgSlug="ludy-global" />, locale);
      expect(revokedDetailHtml).toContain(`data-testid="hr-cert-expiry-badge">${revokedLabel}<`);
      cache.current.setQueryData(['hr', 'certificates', 'list', { status: 'valid' }], unfinishedList);
      cache.current.setQueryData(['hr', 'certificates', 'list', { employeeId: EMP_1, status: 'all' }], unfinishedList);
    }
  });

  it('locks Renewal Drawer closing while renewal is pending and guards stale parent clear (#13235)', async () => {
    const renewGate = deferred<{ certificateId: string; status: 'valid'; renewedFromId: string }>();
    apiMocks.renew.mockReturnValueOnce(renewGate.promise);

    const onClose = vi.fn();
    const doneIds: string[] = [];
    const onDone = vi.fn((id: string) => {
      doneIds.push(id);
    });

    const { container, renderUi } = await mountDom(
      <HrCertificateRenewalDrawer
        open
        item={CERT_ITEM}
        today="2026-12-27"
        orgSlug="ludy-global"
        onClose={onClose}
        onDone={onDone}
      />,
      'en',
    );

    expect(container.querySelector('[data-testid="hr-cert-renewal-drawer"]')).not.toBeNull();
    expect(container.querySelector('[data-slot="sheet-close"]')).not.toBeNull();

    const drawer = container.querySelector('[data-testid="hr-cert-renewal-drawer"]')!;
    const form = drawer.querySelector('form')!;
    const cancelBtn = container.querySelector('button[data-testid="hr-renew-cancel-btn"]')!;
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    // While pending: close button hidden, cancel disabled, Escape ignored.
    expect(apiMocks.renew).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-slot="sheet-close"]')).toBeNull();
    expect(cancelBtn.disabled).toBe(true);
    await act(async () => {
      for (const entry of (globalThis.document as unknown as { _listeners: Map<string, Set<{ fn: (e: unknown) => void }>> })._listeners.get('keydown') ?? []) {
        entry.fn({ key: 'Escape' });
      }
      await Promise.resolve();
    });
    expect(onClose).not.toHaveBeenCalled();

    // Resolve renewal: onDone receives original CERT_1 id and drawer unlocks.
    await act(async () => {
      renewGate.resolve({
        certificateId: '00000000-0000-7000-8000-000000004799',
        status: 'valid',
        renewedFromId: CERT_1,
      });
      await renewGate.promise;
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    expect(doneIds).toEqual([CERT_1]);
    expect(container.querySelector('[data-slot="sheet-close"]')).not.toBeNull();

    // Closing after settle invokes onClose cleanly.
    await act(async () => {
      clickNode(container.querySelector('[data-slot="sheet-close"]')!);
      await Promise.resolve();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    await renderUi(null);
  });

  it('pins explicit orgSlug on CertificateEvidenceField uploads and drops stale out-of-order upload completions (#13235)', async () => {
    const firstUpload = deferred<{ files: Array<{ fileId: string }> }>();
    const secondUpload = deferred<{ files: Array<{ fileId: string }> }>();
    apiMocks.uploadFiles
      .mockReturnValueOnce(firstUpload.promise)
      .mockReturnValueOnce(secondUpload.promise);

    const { container } = await mountDom(
      <HrCertificateRenewalDrawer
        open
        item={CERT_ITEM}
        today="2026-12-27"
        orgSlug="ludy-global"
        onClose={() => undefined}
        onDone={() => undefined}
      />,
      'en',
    );

    const fileInput = container.querySelector('[data-testid="hr-renew-file-input"]')! as unknown as FakeDomNode & {
      files?: unknown[];
    };
    const fileA = { name: 'old.pdf', type: 'application/pdf', size: 100 } as unknown as File;
    const fileB = { name: 'new.pdf', type: 'application/pdf', size: 120 } as unknown as File;

    fileInput.files = [fileA];
    await act(async () => {
      fileInput.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      await Promise.resolve();
    });
    fileInput.files = [fileB];
    await act(async () => {
      fileInput.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      await Promise.resolve();
    });

    expect(apiMocks.uploadFiles).toHaveBeenNthCalledWith(1, [fileA], 'hr_evidence', 'ludy-global');
    expect(apiMocks.uploadFiles).toHaveBeenNthCalledWith(2, [fileB], 'hr_evidence', 'ludy-global');

    const newFileId = 'bbbbbbbb-0000-7000-8000-000000000002';
    const staleFileId = 'aaaaaaaa-0000-7000-8000-000000000001';
    await act(async () => {
      secondUpload.resolve({ files: [{ fileId: newFileId }] });
      await secondUpload.promise;
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="hr-renew-file-badge"]')?.textContent).toContain('bbbbbbbb');

    // Late resolution of first upload must NOT overwrite the newer attached fileId.
    await act(async () => {
      firstUpload.resolve({ files: [{ fileId: staleFileId }] });
      await firstUpload.promise;
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="hr-renew-file-badge"]')?.textContent).toContain('bbbbbbbb');
    expect(container.querySelector('[data-testid="hr-renew-file-badge"]')?.textContent).not.toContain('aaaaaaaa');
  });

  it('invalidates in-flight matrixLookupSeqRef lookups on view switch, entity change, and create/edit actions (#13235)', async () => {
    const emptyList: HrCertificateListResult = {
      todayVn: '2026-12-27',
      orgTimezone: 'America/New_York',
      items: [],
      counts: { total: 0, valid: 0, expiring30d: 0, expiring60d: 0, expired: 0, renewed: 0, revoked: 0 },
    };
    const twoEntities: LegalEntity[] = [
      ENTITIES[0]!,
      {
        id: '00000000-0000-7000-8000-000000004709',
        name: 'Branch B',
        kind: 'branch',
        taxCode: null,
        parentId: LE_ID,
        isDefault: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    const lateLookupResult = (cert: HrCertificateView): HrCertificateListResult => ({
      ...emptyList,
      items: [cert],
      counts: { ...emptyList.counts, total: 1, valid: 1 },
    });

    // 1. Cancelled by view switch to ledger.
    cache.current.setQueryData(['hr', 'certificates', 'list', { status: 'valid' }], emptyList);
    const lookup1 = deferred<HrCertificateListResult>();
    apiMocks.list.mockReturnValueOnce(lookup1.promise);

    const { container, renderUi } = await mountDom(
      <HrCertificatesWorkspace
        employees={EMPLOYEES}
        entities={twoEntities}
        departments={DEPARTMENTS}
        orgSlug="ludy-global"
        initialView="matrix"
        initialMatrixResult={MATRIX_FIXTURE}
      />,
      'en',
    );
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-matrix-cell-btn"]')!);
      await Promise.resolve();
    });
    expect(apiMocks.list).toHaveBeenCalledTimes(1);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-cert-view-ledger"]')!);
      await Promise.resolve();
    });
    await act(async () => {
      lookup1.resolve(lateLookupResult(CERT_ITEM));
      await lookup1.promise;
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="hr-cert-renewal-drawer"]')).toBeNull();

    // 2. Cancelled by entity change on matrix panel.
    cache.current.setQueryData(
      ['hr', 'certificates', 'skillsMatrix', { legalEntityId: twoEntities[1]!.id, language: 'en' }],
      MATRIX_FIXTURE,
    );
    const lookup2 = deferred<HrCertificateListResult>();
    apiMocks.list.mockReturnValueOnce(lookup2.promise);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-cert-view-matrix"]')!);
      await Promise.resolve();
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-matrix-cell-btn"]')!);
      await Promise.resolve();
    });
    expect(apiMocks.list).toHaveBeenCalledTimes(2);
    const entitySelect = container.querySelector('[data-testid="hr-matrix-entity-filter"]')!;
    await act(async () => {
      setSelectValue(entitySelect, twoEntities[1]!.id);
      await Promise.resolve();
    });
    await act(async () => {
      lookup2.resolve(lateLookupResult(CERT_ITEM));
      await lookup2.promise;
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="hr-cert-renewal-drawer"]')).toBeNull();

    // 3. Cancelled by clicking Add (create form): late unfinished lookup must NOT flip create -> edit.
    const lookup3 = deferred<HrCertificateListResult>();
    apiMocks.list.mockReturnValueOnce(lookup3.promise);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-matrix-cell-btn"]')!);
      await Promise.resolve();
    });
    expect(apiMocks.list).toHaveBeenCalledTimes(3);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-cert-add-toggle"]')!);
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="hr-cert-form"]')).not.toBeNull();
    await act(async () => {
      lookup3.resolve(
        lateLookupResult({ ...CERT_ITEM, completionStatus: 'in_progress', title: 'Stale Lookup Title' }),
      );
      await lookup3.promise;
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="hr-cert-renewal-drawer"]')).toBeNull();
    expect(container.querySelector('[data-testid="hr-cert-form"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="hr-cert-title"]')?.value).toBe('');

    await renderUi(null);
  });
});
