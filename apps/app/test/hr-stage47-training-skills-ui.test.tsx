// SPDX-License-Identifier: AGPL-3.0-only
// Stage 47 S47-3 (#13212): UI SSR, formula-safe CSV export, strict UUID evidence file guard,
// safe upload purpose invariant, 4 deterministic checks strip, Renewal Drawer, Global/VN parity,
// and Vy deep-links for certifications, training, and skills readiness matrix.
import { QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr'] }),
}));

const apiMocks = vi.hoisted(() => ({
  fetchFile: vi.fn(),
  uploadFiles: vi.fn(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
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
          list: vi.fn(),
          create: vi.fn(),
          update: vi.fn(),
          renew: vi.fn(),
          revoke: vi.fn(),
          complianceSummary: vi.fn(),
        },
      },
    },
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
    uploadFiles: apiMocks.uploadFiles,
    fetchFile: apiMocks.fetchFile,
  };
});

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
  HrCertificatesWorkspace,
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

function wrap(ui: React.ReactNode, locale: 'vi' | 'en'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe('HR Stage 47 S47-3 training, skills matrix & renewal UI (#13212)', () => {
  beforeEach(() => {
    cache.current.clear();
  });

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
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevCreate = URL.createObjectURL;
    const prevRevoke = URL.revokeObjectURL;

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        open: vi.fn(() => openedWin),
        setTimeout: () => 0,
      },
    });
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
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
      Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWindow });
      Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDocument });
      URL.createObjectURL = prevCreate;
      URL.revokeObjectURL = prevRevoke;
    }
  });

  it('uses isolated purpose agreement (never document) for certificate evidence uploads and camelCase skillsMatrix oRPC route', () => {
    const src = readFileSync(
      resolve(import.meta.dirname, '../src/components/hr-certificates-panels.tsx'),
      'utf8',
    );
    const matrixSrc = readFileSync(
      resolve(import.meta.dirname, '../src/components/hr/hr-skills-matrix-panel.tsx'),
      'utf8',
    );
    expect(src).toContain("const CERTIFICATE_UPLOAD_PURPOSE = 'agreement' as const");
    expect(src).toContain('uploadSeqRef');
    expect(src).toContain('summarySeqRef');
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
});
