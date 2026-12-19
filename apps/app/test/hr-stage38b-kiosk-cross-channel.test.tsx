// SPDX-License-Identifier: AGPL-3.0-only
// Stage 38B Slice 5 (S38B-5, #10098): Web cross-channel verification suite covering:
//   - Zero plaintext PIN persisted on disk (localStorage / sessionStorage / IndexedDB) statically & behaviorally
//   - Zero FaceID/biometric references across Stage 38B Web components, i18n, and rendered markup
//   - Zero "Hoi Ly" / "Ask Ly" buttons or coworker chat drawers (#1210) across Stage 38B Web surfaces
//   - VyTasksRail watch routing (kiosk-offline-pending, kiosk-anomaly-review) with 1-click navigation & viewer fail-closed
//   - Strict vi/en i18n key + placeholder parity, full Vietnamese diacritics, and zero Unicode em/en dashes
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrActionFeedItem,
  HrKioskAnomalyItem,
  HrKioskDeviceListResult,
  HrKioskOfflinePunchListResult,
  HrKioskPinListResult,
  HrSelfKioskPinStatusResult,
  HrWorkLocationView,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';
import type { KioskOfflineQueueEntry } from '../src/routes/hr-kiosk.tsx';

const LE_ID = '00000000-0000-7000-8000-000000009901';
const LOC_Q1_ID = '00000000-0000-7000-8000-000000009911';
const EMP_1_ID = '00000000-0000-7000-8000-000000009921';
const DEV_1_ID = '00000000-0000-7000-8000-000000009931';
const PUNCH_1_ID = '00000000-0000-7000-8000-000000009941';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['kernel', 'finance', 'hr'] as string[],
  search: {} as Record<string, unknown>,
  desktop: true,
  canUseVy: true,
  navigated: [] as Array<{ to?: string; href?: string; params?: Record<string, string>; search?: unknown }>,
  hrActionFeed: { items: [] as HrActionFeedItem[] } as { items: HrActionFeedItem[] } | null,
  tasksList: [] as Array<{ id: string; title: string; status: string; createdAt?: string }>,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'hoa-mai' }),
    useSearch: () => state.search,
    useNavigate: () => (opts: { to?: string; href?: string; params?: Record<string, string>; search?: unknown }) => {
      state.navigated.push(opts);
    },
    Link: ({
      children,
      to,
      params,
      search,
      hash,
      className,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
      hash?: string;
      className?: string;
      [k: string]: unknown;
    }) => {
      const base = to.replace(/\$(\w+)/g, (_m, name: string) => params?.[name] ?? '');
      const entries = search ? Object.entries(search).filter(([, v]) => v !== undefined && v !== '') : [];
      const query = entries.length > 0 ? `?${new URLSearchParams(entries).toString()}` : '';
      return createElement('a', { href: `${base}${query}${hash ? `#${hash}` : ''}`, className, ...rest }, children);
    },
  };
});

vi.mock('../src/lib/media.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/media.ts')>();
  return {
    ...actual,
    useMediaQuery: (query: string) => (query === '(min-width: 64rem)' ? state.desktop : actual.useMediaQuery(query)),
  };
});

vi.mock('../src/lib/permissions.ts', () => ({
  useOrgPermissions: () => ({ orgDetail: { isSuccess: true }, canUseVy: state.canUseVy }),
}));

vi.mock('../src/lib/org-modules.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  installedModules: () => state.modules,
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: state.modules, mailEnabled: true }),
}));

vi.mock('../src/lib/http-fetch.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/http-fetch.ts')>();
  return {
    ...actual,
    getCurrentOrg: () => 'hoa-mai',
  };
});

vi.mock('../src/lib/coworker-chat.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/coworker-chat.ts')>();
  return {
    ...actual,
    listCoworkers: vi.fn(async () => ({
      enabled: true,
      coworkers: [
        {
          id: 'ent-gm',
          coworkerKey: 'gm' as const,
          status: 'active' as const,
          externalAgentId: 'ext-gm',
          externalGrantId: 'grant-gm',
          updatedAt: '2026-12-19T00:00:00Z',
          updatedBy: null,
        },
      ],
    })),
    listThreads: vi.fn(async () => ({ threads: [] })),
    listEvents: vi.fn(async () => ({ events: [] })),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => {
            const queryKey = options?.input === undefined ? path : [...path, options.input];
            return {
              queryKey,
              queryFn: () => {
                const key = path.join('.');
                if (key === 'me.get') {
                  return Promise.resolve({ orgs: [{ slug: 'hoa-mai', orgId: 'org-hoa-mai' }] });
                }
                if (key === 'ai.meter') {
                  return Promise.resolve({
                    aiOn: true,
                    percent: 10,
                    state: 'ok',
                    scope: 'org',
                    resetAt: '2026-12-31T00:00:00Z',
                    used: 10,
                    limit: 100,
                    remaining: 90,
                  });
                }
                if (key === 'hr.today.actionFeed') {
                  if (state.hrActionFeed === null) {
                    return Promise.reject(Object.assign(new Error('Forbidden'), { status: 403 }));
                  }
                  return Promise.resolve({
                    asOfDate: '2026-12-19',
                    windowDays: 30,
                    legalEntityId: LE_ID,
                    llmCost: 0,
                    bucketCounts: {
                      total: state.hrActionFeed.items.length,
                      overdue: 0,
                      within_7d: 0,
                      days_8_15: 0,
                      days_16_30: 0,
                      attention: state.hrActionFeed.items.length,
                    },
                    items: state.hrActionFeed.items,
                    weeklyBrief: [],
                  });
                }
                if (key === 'tasks.list') {
                  return Promise.resolve(state.tasksList);
                }
                return Promise.reject(new Error(`unmocked query ${key}`));
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return () => ({ mutationFn: vi.fn() });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    queryClient: state.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
  };
});

// Bootstrap a scoped DOM once so react-dom/client can evaluate safely under Node.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const {
  HrKioskPage,
  KIOSK_DEVICE_TOKEN_KEY,
  KIOSK_OFFLINE_QUEUE_KEY,
  buildOfflineQueueItem,
  hasForbiddenQueryToken,
  readOfflineQueue,
  writeOfflineQueue,
} = await import('../src/routes/hr-kiosk.tsx');
const { HrKioskPanel } = await import('../src/components/hr-kiosk-panel.tsx');
const { HrKioskOfflineQueue } = await import('../src/components/hr-kiosk-offline-queue.tsx');
const { HrSelfKioskPinCard } = await import('../src/components/hr-self-kiosk-pin-card.tsx');
const { hrWatchHref, hrWatchStatus, hrWatchesToTasks, safeHrHref } = await import('../src/lib/vy-hr-watches.ts');
const { VyWorkspacePage } = await import('../src/routes/vy-workspace.tsx');

const APP_ROOT = join(import.meta.dirname, '..');

const STAGE_38B_WEB_FILES = [
  'src/routes/hr-kiosk.tsx',
  'src/components/hr-kiosk-panel.tsx',
  'src/components/hr-kiosk-offline-queue.tsx',
  'src/components/hr-self-kiosk-pin-card.tsx',
  'src/lib/qr-svg.ts',
  'src/lib/vy-hr-watches.ts',
] as const;

const VI_DIACRITIC_RE = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;
const ASCII_STRIPPED_VI_RE =
  /\b(cham cong|ngoai tuyen|chi nhanh|bang cong|ky luong|nhan vien|quan ly|tu choi|canh bao|bat thuong|khong hop le|het han|tam khoa|xac thuc|thiet bi)\b/i;

function stripJsComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/gm, '$1');
}

function collectLeafStrings(obj: unknown, prefix = '', out = new Map<string, string>()): Map<string, string> {
  if (typeof obj === 'string') {
    out.set(prefix, obj);
    return out;
  }
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      const next = prefix ? `${prefix}.${k}` : k;
      collectLeafStrings(v, next, out);
    }
  }
  return out;
}

function extractPlaceholders(text: string): string[] {
  return [...new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!))].sort();
}

function renderStatic(element: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <I18nProvider>{element}</I18nProvider>
    </QueryClientProvider>,
  );
}

function createMemoryStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> & {
  readonly data: Map<string, string>;
} {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  };
}

describe('HR Stage 38B S38B-5 Web cross-channel security & compliance verification (#10098)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.modules = ['kernel', 'finance', 'hr'];
    state.search = {};
    state.desktop = true;
    state.canUseVy = true;
    state.navigated = [];
    state.hrActionFeed = { items: [] };
    state.tasksList = [];
    setActiveLocale('vi');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    state.qc.clear();
    setActiveLocale('vi');
  });

  it('proves zero plaintext PIN persisted on disk (localStorage, sessionStorage, IndexedDB)', () => {
    for (const rel of STAGE_38B_WEB_FILES) {
      const raw = readFileSync(join(APP_ROOT, rel), 'utf8');
      const code = stripJsComments(raw);
      expect(code, `${rel} must never touch sessionStorage or IndexedDB`).not.toMatch(
        /\bsessionStorage\b|\bindexedDB\b|\bopenDatabase\b|\blocalForage\b/i,
      );
      if (rel !== 'src/routes/hr-kiosk.tsx') {
        expect(code, `${rel} must never touch localStorage`).not.toMatch(/\blocalStorage\b/);
      }
    }

    // Verify hr-kiosk.tsx only uses localStorage for KIOSK_DEVICE_TOKEN_KEY and KIOSK_OFFLINE_QUEUE_KEY
    const kioskSrc = stripJsComments(readFileSync(join(APP_ROOT, 'src/routes/hr-kiosk.tsx'), 'utf8'));
    expect(kioskSrc).not.toMatch(/localStorage\.setItem\([^)]*pin/i);
    expect(KIOSK_DEVICE_TOKEN_KEY).toBe('ludy.hr.kiosk.deviceToken');
    expect(KIOSK_OFFLINE_QUEUE_KEY).toBe('ludy.hr.kiosk.offlineQueue');

    // Behavioral check: writeOfflineQueue & readOfflineQueue strip any injected plaintext PIN fields
    const storage = createMemoryStorage();
    const baseItem = buildOfflineQueueItem({
      clientPunchId: 'pin-free-1',
      kioskCode: 'nv0042',
      action: 'check_in',
      now: new Date('2026-12-19T08:00:00Z'),
    });
    const forgedWithPin = {
      ...baseItem,
      pin: '987654',
      pinHash: 'deadbeef',
      password: 'secret',
    } as unknown as KioskOfflineQueueEntry;

    writeOfflineQueue(storage, [forgedWithPin]);
    const serialized = storage.data.get(KIOSK_OFFLINE_QUEUE_KEY) ?? '';
    expect(serialized).not.toContain('987654');
    expect(serialized).not.toContain('"pin"');
    expect(serialized).not.toContain('pinHash');
    expect(serialized).not.toContain('password');

    // Even if raw storage is tampered with a pin property, readOfflineQueue drops it strictly
    storage.data.set(
      KIOSK_OFFLINE_QUEUE_KEY,
      JSON.stringify([{ ...baseItem, pin: '123456', pinHash: 'leaked' }]),
    );
    const loaded = readOfflineQueue(storage);
    expect(loaded).toHaveLength(1);
    expect(Object.keys(loaded[0]!).sort()).toEqual(['action', 'clientPunchId', 'deviceRecordedAt', 'kioskCode']);
    expect('pin' in loaded[0]!).toBe(false);

    // Query token check rejects tokens passed in URL query strings
    expect(hasForbiddenQueryToken('?token=lksk_secret')).toBe(true);
    expect(hasForbiddenQueryToken('?kioskToken=lksk_secret')).toBe(true);
    expect(hasForbiddenQueryToken('?kiosk_token=lksk_secret')).toBe(true);
    expect(hasForbiddenQueryToken('?access_token=lksk_secret')).toBe(true);
    expect(hasForbiddenQueryToken('?lang=vi')).toBe(false);
  });

  it('proves zero FaceID/biometric features and zero "Hoi Ly" / coworker chat drawers (#1210)', () => {
    const forbiddenBiometricSourceRe =
      /FaceID|Face ID|TouchID|Touch ID|biometric|webauthn|navigator\.credentials|face-api|sinh trắc|nhận diện khuôn mặt/i;
    const forbiddenBiometricFeatureRe =
      /FaceID|Face ID|TouchID|Touch ID|webauthn|navigator\.credentials|face-api|nhận diện khuôn mặt|quét khuôn mặt|vân tay/i;
    const forbiddenCoworkerChatRe =
      /Hỏi Ly|Ask Ly|trợ lý Ly|assistant Ly|Cộng sự nhân sự Ly|chatbot|coworker-chat-drawer|coworkerChatSwitcher/i;

    for (const rel of STAGE_38B_WEB_FILES) {
      const raw = readFileSync(join(APP_ROOT, rel), 'utf8');
      const code = stripJsComments(raw);
      expect(code, `${rel} forbidden FaceID/biometric reference`).not.toMatch(forbiddenBiometricSourceRe);
      expect(code, `${rel} forbidden coworker chat framing (#1210)`).not.toMatch(forbiddenCoworkerChatRe);
      expect(raw, `${rel} must not contain Unicode em/en dashes`).not.toMatch(/[\u2014\u2013]/);
    }

    // Seed caches and render every Stage 38B Web component in both vi and en
    const sampleLocation: HrWorkLocationView = {
      id: LOC_Q1_ID,
      legalEntityId: LE_ID,
      code: 'CN-Q1',
      name: 'Chi nhánh Quận 1',
      address: '100 Lê Lợi',
      managerUserId: null,
      managerName: null,
      archivedAt: null,
      createdAt: '2026-12-19T00:00:00Z',
      updatedAt: '2026-12-19T00:00:00Z',
    };
    const sampleDevices: HrKioskDeviceListResult = {
      legalEntityId: LE_ID,
      devices: [
        {
          id: DEV_1_ID,
          legalEntityId: LE_ID,
          workLocationId: LOC_Q1_ID,
          workLocationCode: 'CN-Q1',
          workLocationName: 'Chi nhánh Quận 1',
          deviceName: 'Kiosk Quầy 1',
          status: 'active',
          pinEnabled: true,
          qrEnabled: true,
          lastSeenAt: '2026-12-19T01:00:00Z',
          createdAt: '2026-12-18T00:00:00Z',
          updatedAt: '2026-12-19T01:00:00Z',
          revokedAt: null,
        },
      ],
    };
    const samplePins: HrKioskPinListResult = {
      legalEntityId: LE_ID,
      items: [
        {
          employeeId: EMP_1_ID,
          displayName: 'Nguyễn Văn An',
          homeLocationId: LOC_Q1_ID,
          homeLocationCode: 'CN-Q1',
          homeLocationName: 'Chi nhánh Quận 1',
          kioskCode: 'NV001',
          hasPin: true,
          isLocked: false,
          lockedUntil: null,
          failedAttempts: 0,
          updatedAt: '2026-12-19T01:00:00Z',
        },
      ],
    };
    const sampleOfflineQueue: HrKioskOfflinePunchListResult = {
      legalEntityId: LE_ID,
      pendingCount: 1,
      hasMore: false,
      items: [
        {
          id: PUNCH_1_ID,
          legalEntityId: LE_ID,
          kioskDeviceId: DEV_1_ID,
          deviceName: 'Kiosk Quầy 1',
          workLocationId: LOC_Q1_ID,
          workLocationCode: 'CN-Q1',
          workLocationName: 'Chi nhánh Quận 1',
          employeeId: EMP_1_ID,
          employeeName: 'Nguyễn Văn An',
          kioskCode: 'NV001',
          clientPunchId: 'offline-web-1',
          punchKind: 'check_in',
          workDate: '2026-12-19',
          deviceRecordedAt: '2026-12-19T01:00:00Z',
          serverReceivedAt: '2026-12-19T01:20:00Z',
          clockSkewSeconds: 1200,
          highClockSkew: true,
          pinVerified: false,
          reviewStatus: 'pending',
          reviewedBy: null,
          reviewedAt: null,
          reviewNote: null,
          attendanceLogId: null,
        },
      ],
    };
    const sampleAnomalies: readonly HrKioskAnomalyItem[] = [
      {
        kind: 'kiosk_offline_skew',
        severity: 'high',
        employeeId: EMP_1_ID,
        employeeName: 'Nguyễn Văn An',
        deviceId: DEV_1_ID,
        deviceName: 'Kiosk Quầy 1',
        workDate: '2026-12-19',
        count: 1,
        clockSkewSeconds: 1200,
        detail: '20m clock skew',
      },
    ];
    const sampleSelfPin: HrSelfKioskPinStatusResult = {
      employeeId: EMP_1_ID,
      legalEntityId: LE_ID,
      kioskEnabled: true,
      hasPin: true,
      kioskCode: 'NV001',
      isLocked: false,
      lockedUntil: null,
      updatedAt: '2026-12-19T01:00:00Z',
    };

    state.qc.setQueryData(['hr', 'kiosk', 'device', 'list', { legalEntityId: LE_ID, includeRevoked: false }], sampleDevices);
    state.qc.setQueryData(['hr', 'kiosk', 'pin', 'list', { legalEntityId: LE_ID }], samplePins);
    state.qc.setQueryData(
      ['hr', 'kiosk', 'offlinePunch', 'list', { legalEntityId: LE_ID, reviewStatus: 'pending', limit: 100 }],
      sampleOfflineQueue,
    );
    state.qc.setQueryData(['hr', 'self', 'kiosk', 'pin', 'status', {}], sampleSelfPin);

    for (const locale of ['vi', 'en'] as const) {
      const renderedViews = [
        { name: 'HrKioskPage', html: renderStatic(<HrKioskPage />, locale) },
        {
          name: 'HrKioskPanel',
          html: renderStatic(
            <HrKioskPanel legalEntityId={LE_ID} workLocations={[sampleLocation]} canManage={true} />,
            locale,
          ),
        },
        {
          name: 'HrKioskOfflineQueue',
          html: renderStatic(
            <HrKioskOfflineQueue
              legalEntityId={LE_ID}
              workLocations={[sampleLocation]}
              kioskAnomalies={sampleAnomalies}
            />,
            locale,
          ),
        },
        { name: 'HrSelfKioskPinCard', html: renderStatic(<HrSelfKioskPinCard enabled={true} />, locale) },
      ];
      for (const view of renderedViews) {
        expect(view.html.length, `${view.name} (${locale}) rendered`).toBeGreaterThan(0);
        expect(view.html, `${view.name} (${locale}) no FaceID/biometric feature`).not.toMatch(forbiddenBiometricFeatureRe);
        expect(view.html, `${view.name} (${locale}) no Hoi Ly/chatbot (#1210)`).not.toMatch(forbiddenCoworkerChatRe);
        expect(view.html, `${view.name} (${locale}) no em/en dash`).not.toMatch(/[\u2014\u2013]/);
      }
    }
  });

  it('routes kiosk-offline-pending and kiosk-anomaly-review watches in VyTasksRail and fails closed for viewer', async () => {
    const offlineWatch: HrActionFeedItem = {
      id: 'kiosk-offline-pending',
      category: 'kiosk_offline_pending',
      bucket: 'attention',
      count: 4,
      dueDate: null,
      daysRemaining: null,
      severity: 'warn',
      href: '/hr/attendance',
      tabHint: 'kiosk_offline',
    };
    const anomalyWatch: HrActionFeedItem = {
      id: 'kiosk-anomaly-review',
      category: 'kiosk_anomaly_review',
      bucket: 'attention',
      count: 2,
      dueDate: null,
      daysRemaining: null,
      severity: 'warn',
      href: '/hr/attendance',
      tabHint: 'kiosk_anomalies',
    };

    expect(hrWatchStatus(offlineWatch)).toBe('needsInput');
    expect(hrWatchStatus(anomalyWatch)).toBe('readyForReview');
    expect(hrWatchHref(offlineWatch)).toBe('/hr/attendance?tab=kiosk');
    expect(hrWatchHref(anomalyWatch)).toBe('/hr/attendance?tab=kiosk');
    expect(safeHrHref('//evil.example/hr/attendance?tab=kiosk')).toBeNull();
    expect(safeHrHref('/hr/../kiosk')).toBeNull();
    expect(safeHrHref('javascript:alert(1)')).toBeNull();

    const mapped = hrWatchesToTasks([offlineWatch, anomalyWatch], {
      ownerName: 'Ly',
      title: (id) => id,
      count: (n) => `${n}`,
      due: (d) => d,
      noDue: 'Không hạn',
      sourceType: 'HR',
      openStep: 'Mở Chấm công Kiosk',
    });
    expect(mapped.map((t) => ({ id: t.id, owner: t.owner, status: t.status, href: t.href }))).toEqual([
      { id: 'hr-watch:kiosk-offline-pending', owner: 'Ly', status: 'needsInput', href: '/hr/attendance?tab=kiosk' },
      { id: 'hr-watch:kiosk-anomaly-review', owner: 'Ly', status: 'readyForReview', href: '/hr/attendance?tab=kiosk' },
    ]);

    // Interactive VyWorkspacePage 1-click navigation for both kiosk watches
    state.hrActionFeed = { items: [offlineWatch, anomalyWatch] };
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <VyWorkspacePage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    for (let i = 0; i < 30; i += 1) {
      if (container.querySelectorAll('[data-testid="vy-rail-hr-watch"]').length === 2) break;
      await act(async () => {
        await Promise.resolve();
      });
    }

    const watchButtons = container.querySelectorAll('[data-testid="vy-rail-hr-watch"]');
    expect(watchButtons).toHaveLength(2);

    await act(async () => {
      watchButtons[0]!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      watchButtons[1]!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(state.navigated).toEqual([
      { href: '/hoa-mai/hr/attendance?tab=kiosk' },
      { href: '/hoa-mai/hr/attendance?tab=kiosk' },
    ]);

    // Viewer fails closed on hr.today.actionFeed -> 0 kiosk watch buttons
    await domHarness.teardownScopedDom();
    state.qc.clear();
    state.navigated = [];
    state.canUseVy = false;
    state.hrActionFeed = null;

    const bodyViewer = domHarness.installScopedDom();
    const containerViewer = new FakeDomNode(1, 'div');
    bodyViewer.appendChild(containerViewer);
    const rootViewer = createRoot(containerViewer as unknown as Element);
    domHarness.setMountedRoot(rootViewer);

    await act(async () => {
      rootViewer.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <VyWorkspacePage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    for (let i = 0; i < 30; i += 1) {
      const feedState = state.qc.getQueryState(['hr', 'today', 'actionFeed', { windowDays: 30 }]);
      if (containerViewer.querySelector('[data-testid="coworker-chat-status"]') !== null && feedState?.status === 'error') {
        break;
      }
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(state.qc.getQueryState(['hr', 'today', 'actionFeed', { windowDays: 30 }])?.status).toBe('error');
    expect(containerViewer.querySelectorAll('[data-testid="vy-rail-hr-watch"]')).toHaveLength(0);
  });

  it('enforces strict vi/en i18n parity, full Vietnamese diacritics, and zero Unicode em/en dashes', () => {
    const groups: ReadonlyArray<{ name: string; viObj: unknown; enObj: unknown }> = [
      { name: 'hrKiosk', viObj: viMessages.hrKiosk, enObj: enMessages.hrKiosk },
      { name: 'hrMy.kioskPin', viObj: viMessages.hrMy.kioskPin, enObj: enMessages.hrMy.kioskPin },
      { name: 'hrAttendance.kiosk', viObj: viMessages.hrAttendance.kiosk, enObj: enMessages.hrAttendance.kiosk },
      {
        name: 'hrEmployees.actionFeed.items.stage38b',
        viObj: {
          'kiosk-offline-pending': viMessages.hrEmployees.actionFeed.items['kiosk-offline-pending'],
          'kiosk-anomaly-review': viMessages.hrEmployees.actionFeed.items['kiosk-anomaly-review'],
        },
        enObj: {
          'kiosk-offline-pending': enMessages.hrEmployees.actionFeed.items['kiosk-offline-pending'],
          'kiosk-anomaly-review': enMessages.hrEmployees.actionFeed.items['kiosk-anomaly-review'],
        },
      },
    ];

    let totalViStrings = 0;
    let viStringsWithDiacritics = 0;

    for (const g of groups) {
      const viMap = collectLeafStrings(g.viObj);
      const enMap = collectLeafStrings(g.enObj);
      expect([...viMap.keys()].sort(), `${g.name} key parity`).toEqual([...enMap.keys()].sort());
      expect(viMap.size, `${g.name} non-empty group`).toBeGreaterThan(0);

      for (const [key, viVal] of viMap.entries()) {
        const enVal = enMap.get(key)!;
        totalViStrings += 1;
        if (VI_DIACRITIC_RE.test(viVal)) {
          viStringsWithDiacritics += 1;
        }
        expect(viVal.trim().length, `${g.name}.${key} vi non-empty`).toBeGreaterThan(0);
        expect(enVal.trim().length, `${g.name}.${key} en non-empty`).toBeGreaterThan(0);
        expect(extractPlaceholders(viVal), `${g.name}.${key} placeholder parity`).toEqual(extractPlaceholders(enVal));
        expect(viVal, `${g.name}.${key} vi no em/en dash`).not.toMatch(/[\u2014\u2013]/);
        expect(enVal, `${g.name}.${key} en no em/en dash`).not.toMatch(/[\u2014\u2013]/);
        expect(viVal, `${g.name}.${key} vi full diacritics (no stripped ASCII Vietnamese)`).not.toMatch(
          ASCII_STRIPPED_VI_RE,
        );
        expect(viVal, `${g.name}.${key} vi no FaceID/TouchID/facial-recognition`).not.toMatch(
          /FaceID|Face ID|TouchID|Touch ID|webauthn|nhận diện khuôn mặt|quét khuôn mặt|vân tay/i,
        );
        expect(enVal, `${g.name}.${key} en no FaceID/TouchID/facial-recognition`).not.toMatch(
          /FaceID|Face ID|TouchID|Touch ID|webauthn|facial recognition|fingerprint/i,
        );
        // Any mention of "sinh trắc" / "biometric" in Stage 38B copy is allowed ONLY inside negated PDPL privacy disclaimers
        const fullKey = `${g.name}.${key}`;
        if (/sinh trắc/i.test(viVal)) {
          expect(viVal, `${fullKey} vi biometric mention must be negated PDPL disclaimer`).toMatch(
            /không\s+(thu thập|cần dùng)[^.]{0,30}sinh trắc/i,
          );
        }
        if (/biometric/i.test(enVal)) {
          expect(enVal, `${fullKey} en biometric mention must be negated PDPL disclaimer`).toMatch(
            /zero\s+(photos\s+or\s+|photos,\s+and\s+zero\s+)?biometric/i,
          );
        }
        expect(viVal, `${g.name}.${key} vi no Hoi Ly/chatbot (#1210)`).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|chatbot/i);
        expect(enVal, `${g.name}.${key} en no Ask Ly/chatbot (#1210)`).not.toMatch(/Hỏi Ly|Ask Ly|assistant Ly|chatbot/i);
      }
    }

    // Virtually every Vietnamese label carries diacritics (allowing rare naturally diacritic-free phrases like "Ra ca")
    expect(viStringsWithDiacritics / totalViStrings).toBeGreaterThanOrEqual(0.95);
  });
});
