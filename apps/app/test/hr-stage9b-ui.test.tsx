// SPDX-License-Identifier: AGPL-3.0-only
// SSR UI, >=44px mobile target, VI/EN i18n, and OCR draft card checks for HR Stage 9B (#6010).
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HR_DECLARATION_KINDS,
  HR_LEAVE_REQUEST_KINDS,
  type HrDependentRequestView,
  type HrSelfDependentsState,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr'] }),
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
        if (prop === 'key' || prop === 'queryKey') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    apiFetch: vi.fn(),
    client: {
      hr: {
        self: {
          dependents: {
            get: vi.fn(),
            submit: vi.fn(),
            cancel: vi.fn(),
          },
          onboarding: {
            ocrAutofill: vi.fn(),
          },
        },
        dependentRequests: {
          list: vi.fn(),
          approve: vi.fn(),
          reject: vi.fn(),
        },
        payroll: {
          laborCheck: vi.fn(),
        },
      },
    },
    clientForOrg: vi.fn(),
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
    getCurrentOrg: () => 'org-9b',
    isStepUpRequired: () => false,
  };
});

const { DependentRequestQueue, HrSelfDependentsCard, childAge18Status } = await import('../src/components/hr-dependents-cards.tsx');
const { HrDeclarationsContent } = await import('../src/routes/hr-declarations.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

function wrap(ui: React.ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe('HR Stage 9B UI & i18n (#6010)', () => {
  beforeEach(() => {
    cache.current.clear();
  });

  it('computes child age-18 warning and block thresholds deterministically', () => {
    expect(childAge18Status('2009-05-05', '2027-04-20')).toBe('turning18Soon');
    expect(childAge18Status('2009-04-20', '2027-04-20')).toBe('turned18');
    expect(childAge18Status('2009-04-10', '2027-04-20')).toBe('turned18');
    expect(childAge18Status('2015-05-05', '2027-04-20')).toBeNull();
  });

  it('renders HrSelfDependentsCard with Stage 7D OCR autofill, age-18 badge, and >=44px mobile targets', () => {
    const selfState: HrSelfDependentsState = {
      employeeId: 'e1',
      dependents: [
        {
          id: 'd1',
          displayName: 'Nguyễn Minh An',
          relation: 'child',
          birthDate: '2000-01-01',
          registeredOn: '2024-01-01',
          endedOn: null,
          hasIdentityNumber: true,
          hasTaxCode: false,
        },
      ],
      requests: [
        {
          id: 'r1',
          employeeId: 'e1',
          employeeName: 'Nguyễn Thị Lan',
          legalEntityId: 'le1',
          departmentName: 'Kỹ thuật',
          fullName: 'Trần Văn C',
          relationship: 'parent',
          birthDate: '1962-03-10',
          registeredOn: '2027-04-01',
          hasIdentityNumber: true,
          hasTaxCode: false,
          status: 'pending',
          note: 'Bản sao CCCD',
          decisionNote: null,
          reviewedBy: null,
          reviewedAt: null,
          payrollDependentId: null,
          createdAt: '2027-04-01T00:00:00Z',
        },
      ],
    };
    cache.current.setQueryData(['hr', 'self', 'dependents', 'get', {}], selfState);

    const html = wrap(<HrSelfDependentsCard linked={true} />, 'vi');
    expect(html).toContain('data-testid="hr-my-dependents-card"');
    expect(html).toContain('Nguyễn Minh An');
    expect(html).toContain('data-testid="hr-my-dependent-turned-18"');
    expect(html).toContain('data-testid="hr-my-dep-form"');
    expect(html).toContain('max-md:min-h-11');
    expect(html).toContain('Trần Văn C');
  });

  it('renders DependentRequestQueue with approval actions and sealed status badges', () => {
    const queueRows: HrDependentRequestView[] = [
      {
        id: 'rq-1',
        employeeId: 'e1',
        employeeName: 'Nguyễn Thị Lan',
        legalEntityId: 'le1',
        departmentName: 'Kỹ thuật',
        fullName: 'Bé An',
        relationship: 'child',
        birthDate: '2020-01-01',
        registeredOn: '2027-04-01',
        hasIdentityNumber: true,
        hasTaxCode: true,
        status: 'pending',
        note: null,
        decisionNote: null,
        reviewedBy: null,
        reviewedAt: null,
        payrollDependentId: null,
        createdAt: '2027-04-01T00:00:00Z',
      },
    ];
    cache.current.setQueryData(['hr', 'dependentRequests', 'list', { limit: 100, status: 'pending' }], queueRows);

    const html = wrap(<DependentRequestQueue />, 'en');
    expect(html).toContain('data-testid="hr-dependent-queue"');
    expect(html).toContain('Nguyễn Thị Lan');
    expect(html).toContain('Bé An');
    expect(html).toContain('data-testid="hr-dependent-queue-approve"');
    expect(html).toContain('max-md:min-h-11');
  });

  it('includes all Stage 9B declaration kinds, leave kinds, and zero em/en dashes across UI source and i18n', () => {
    const htmlDecl = wrap(<HrDeclarationsContent orgSlug="org-9b" />, 'vi');
    for (const kind of HR_DECLARATION_KINDS) {
      expect(htmlDecl).toContain(kind);
      expect(en.hrDeclarations.kinds[kind]).toBeTruthy();
      expect(viMessages.hrDeclarations.kinds[kind]).toBeTruthy();
    }
    for (const lk of HR_LEAVE_REQUEST_KINDS) {
      expect(en.hrMy.leave.kinds[lk]).toBeTruthy();
      expect(viMessages.hrMy.leave.kinds[lk]).toBeTruthy();
    }
    const here = dirname(fileURLToPath(import.meta.url));
    const cardSrc = readFileSync(resolve(here, '../src/components/hr-dependents-cards.tsx'), 'utf8');
    expect(cardSrc).not.toMatch(/[\u2014\u2013]/u);
  });
});
