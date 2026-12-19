// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 38B Slice 3 (#10096): /kiosk shared terminal, rotating branch QR,
// paired device admin, PIN-free offline queue, manager offline review queue, self PIN card, and Vy watches.
import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrActionFeedItem,
  HrKioskAnomalyItem,
  HrKioskDeviceListResult,
  HrKioskEdgeQrResult,
  HrKioskEdgeStatusResult,
  HrKioskOfflinePunchListResult,
  HrKioskPinListResult,
  HrSelfKioskPinStatusResult,
  HrWorkLocationView,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { isReservedNonOrgSlug, parseOrgPathname } from '../src/lib/org-path.ts';
import { hrWatchHref, hrWatchStatus, hrWatchesToTasks } from '../src/lib/vy-hr-watches.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'demo-org' }),
  Link: ({ children, ...rest }: Record<string, unknown>) => <a {...rest}>{children as never}</a>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC({ defaultOptions: { queries: { retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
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
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

const {
  HrKioskPage,
  KIOSK_OFFLINE_QUEUE_KEY,
  buildOfflineQueueItem,
  hasForbiddenQueryToken,
  maskKioskCodeLocal,
  parseKioskPairingHash,
  readOfflineQueue,
  selectActiveRotatingQr,
  writeOfflineQueue,
} = await import('../src/routes/hr-kiosk.tsx');
const {
  HrKioskPanel,
  buildKioskPairingUrl,
  filterManagedWorkLocations,
} = await import('../src/components/hr-kiosk-panel.tsx');
const { HrKioskOfflineQueue } = await import('../src/components/hr-kiosk-offline-queue.tsx');
const { HrSelfKioskPinCard } = await import('../src/components/hr-self-kiosk-pin-card.tsx');

function wrap(ui: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

function collectLeafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectLeafKeys(v as Record<string, unknown>, next));
    } else {
      out.push(next);
    }
  }
  return out.sort();
}

const LE_ID = '00000000-0000-7000-8000-000000003801';
const BRANCH_ID = '00000000-0000-7000-8000-000000003802';
const DEV_ID = '00000000-0000-7000-8000-000000003803';
const EMP_ID = '00000000-0000-7000-8000-000000003804';
const PUNCH_ID = '00000000-0000-7000-8000-000000003805';

describe('HR Stage 38B Slice 3: Kiosk Web UI & Rotating QR (#10096)', () => {
  beforeEach(() => {
    cache.current.clear();
  });

  it('keeps vi/en i18n keys in lockstep with zero em/en dashes and zero Ask Ly strings', () => {
    expect(collectLeafKeys(viMessages.hrKiosk)).toEqual(collectLeafKeys(enMessages.hrKiosk));
    expect(collectLeafKeys(viMessages.hrMy.kioskPin)).toEqual(collectLeafKeys(enMessages.hrMy.kioskPin));
    expect(collectLeafKeys(viMessages.hrAttendance.kiosk)).toEqual(collectLeafKeys(enMessages.hrAttendance.kiosk));

    const dump = JSON.stringify({
      vi: {
        hrKiosk: viMessages.hrKiosk,
        kioskPin: viMessages.hrMy.kioskPin,
        kioskAdmin: viMessages.hrAttendance.kiosk,
      },
      en: {
        hrKiosk: enMessages.hrKiosk,
        kioskPin: enMessages.hrMy.kioskPin,
        kioskAdmin: enMessages.hrAttendance.kiosk,
      },
    });
    expect(dump).not.toMatch(/[\u2014\u2013]/);
    expect(dump).not.toMatch(/Hỏi Ly|Ask Ly|FaceID/i);
  });

  it('reserves /kiosk as a non-org static route prefix', () => {
    expect(isReservedNonOrgSlug('kiosk')).toBe(true);
    expect(parseOrgPathname('/kiosk')).toBeNull();
  });

  it('parses #token= fragments safely, rejects query tokens, and builds #token= pairing URLs', () => {
    const sampleToken = 'ludy_kiosk_dev_token_1234567890abcdef';
    expect(parseKioskPairingHash(`#token=${sampleToken}`)).toBe(sampleToken);
    expect(parseKioskPairingHash(`#${sampleToken}`)).toBe(sampleToken);
    expect(parseKioskPairingHash('#token=short')).toBeNull();
    expect(parseKioskPairingHash('')).toBeNull();

    expect(hasForbiddenQueryToken('?token=abc')).toBe(true);
    expect(hasForbiddenQueryToken('?kioskToken=abc')).toBe(true);
    expect(hasForbiddenQueryToken('?kiosk_token=abc')).toBe(true);
    expect(hasForbiddenQueryToken('?access_token=abc')).toBe(true);
    expect(hasForbiddenQueryToken('?device_token=abc')).toBe(true);
    expect(hasForbiddenQueryToken('?t=abc')).toBe(true);
    expect(hasForbiddenQueryToken('?tab=kiosk')).toBe(false);

    const url = buildKioskPairingUrl(sampleToken, 'https://app.ludy.vn');
    expect(url).toBe(`https://app.ludy.vn/kiosk#token=${encodeURIComponent(sampleToken)}`);
    expect(url).not.toContain('?token=');
  });

  it('stores strictly PIN-free offline punch queue entries and strips unexpected fields', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };

    const item = buildOfflineQueueItem({
      kioskCode: 'nv001',
      action: 'check_in',
      now: new Date('2026-12-19T01:02:00.000Z'),
      clientPunchId: 'kiosk-test-0001',
    });
    expect(item).toEqual({
      clientPunchId: 'kiosk-test-0001',
      kioskCode: 'NV001',
      action: 'check_in',
      deviceRecordedAt: '2026-12-19T01:02:00.000Z',
    });

    writeOfflineQueue(storage, [item]);
    const serialized = store.get(KIOSK_OFFLINE_QUEUE_KEY) ?? '';
    expect(serialized).not.toContain('"pin"');
    expect(readOfflineQueue(storage)).toEqual([item]);

    // Simulate tampered entry with a pin key in storage -> readOfflineQueue strips it completely.
    store.set(
      KIOSK_OFFLINE_QUEUE_KEY,
      JSON.stringify([{ ...item, pin: '123456' }]),
    );
    const cleaned = readOfflineQueue(storage);
    expect(cleaned).toEqual([item]);
    expect(Object.keys(cleaned[0]!).sort()).toEqual([
      'action',
      'clientPunchId',
      'deviceRecordedAt',
      'kioskCode',
    ]);
    expect(maskKioskCodeLocal('NV001')).toBe('NV***01');
  });

  it('rolls rotating QR cleanly from current token to nextToken across expiry boundary', () => {
    const qr: HrKioskEdgeQrResult = {
      token: 'ludy_rqr_current_token_abc',
      expiresAt: '2026-12-19T01:00:45.000Z',
      nextToken: 'ludy_rqr_next_token_def',
      nextExpiresAt: '2026-12-19T01:01:30.000Z',
      rotationSeconds: 45,
      serverNow: '2026-12-19T01:00:15.000Z',
    };

    const active = selectActiveRotatingQr(qr, Date.parse('2026-12-19T01:00:15.000Z'), 0);
    expect(active).toEqual({
      token: 'ludy_rqr_current_token_abc',
      secondsLeft: 30,
      rotationSeconds: 45,
      usingNext: false,
      needsRefresh: false,
    });

    const rolled = selectActiveRotatingQr(qr, Date.parse('2026-12-19T01:00:50.000Z'), 0);
    expect(rolled).toEqual({
      token: 'ludy_rqr_next_token_def',
      secondsLeft: 40,
      rotationSeconds: 45,
      usingNext: true,
      needsRefresh: true,
    });
  });

  it('renders unpaired and paired /kiosk screens with rotating QR SVG, numeric keypad, and zero employee PII', () => {
    const unpairedHtml = wrap(<HrKioskPage initialDeviceToken={null} />);
    expect(unpairedHtml).toContain('data-testid="hr-kiosk-unpaired"');
    expect(unpairedHtml).toContain('data-testid="hr-kiosk-pair-form"');

    const status: HrKioskEdgeStatusResult = {
      orgName: 'Cong ty ABC',
      branchName: 'Chi nhanh Quan 1',
      branchCode: 'Q1',
      deviceName: 'Tablet Le Tan',
      serverNow: '2026-12-19T01:00:15.000Z',
      pinEnabled: true,
      qrEnabled: true,
    };
    const qr: HrKioskEdgeQrResult = {
      token: 'ludy_rqr_live_demo_token_001',
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
      nextToken: 'ludy_rqr_live_demo_token_002',
      nextExpiresAt: new Date(Date.now() + 75_000).toISOString(),
      rotationSeconds: 45,
      serverNow: new Date().toISOString(),
    };

    const pairedHtml = wrap(
      <HrKioskPage
        initialDeviceToken="ludy_kiosk_dev_token_1234567890abcdef"
        initialStatus={status}
        initialQr={qr}
      />,
    );
    expect(pairedHtml).toContain('data-testid="hr-kiosk-screen"');
    expect(pairedHtml).toContain('Cong ty ABC');
    expect(pairedHtml).toContain('Chi nhanh Quan 1');
    expect(pairedHtml).toContain('data-testid="hr-kiosk-qr-svg"');
    expect(pairedHtml).toContain('viewBox="0 0 ');
    expect(pairedHtml).toContain('<path d="M');
    expect(pairedHtml).toContain('data-testid="hr-kiosk-key-5"');
    expect(pairedHtml).toContain('data-testid="hr-kiosk-checkin-btn"');
    expect(pairedHtml).toContain('data-testid="hr-kiosk-checkout-btn"');

    // Offline-booted paired kiosk (stored token, no status yet) keeps paired screen ready for PIN-free offline queue and reconnect recovery.
    const offlineBootHtml = wrap(
      <HrKioskPage initialDeviceToken="ludy_kiosk_dev_token_1234567890abcdef" />,
    );
    expect(offlineBootHtml).toContain('data-testid="hr-kiosk-screen"');
    expect(offlineBootHtml).toContain('data-testid="hr-kiosk-pin-card"');
  });

  it('scopes non-admin branch managers strictly to their managed work locations', () => {
    const MGR_A = '00000000-0000-7000-8000-000000003810';
    const MGR_B = '00000000-0000-7000-8000-000000003811';
    const BRANCH_Q7 = '00000000-0000-7000-8000-000000003812';
    const locations: readonly HrWorkLocationView[] = [
      {
        id: BRANCH_ID,
        legalEntityId: LE_ID,
        code: 'Q1',
        name: 'Chi nhanh Q1',
        address: null,
        managerUserId: MGR_A,
        managerName: 'Manager A',
        archivedAt: null,
        createdAt: '2026-12-18T00:00:00.000Z',
        updatedAt: '2026-12-18T00:00:00.000Z',
      },
      {
        id: BRANCH_Q7,
        legalEntityId: LE_ID,
        code: 'Q7',
        name: 'Chi nhanh Q7',
        address: null,
        managerUserId: MGR_B,
        managerName: 'Manager B',
        archivedAt: null,
        createdAt: '2026-12-18T00:00:00.000Z',
        updatedAt: '2026-12-18T00:00:00.000Z',
      },
    ];

    expect(filterManagedWorkLocations(locations, null)).toEqual([]);
    const managedByB = filterManagedWorkLocations(locations, MGR_B);
    expect(managedByB.map((loc) => loc.code)).toEqual(['Q7']);

    const branchMgrHtml = wrap(
      <HrKioskPanel legalEntityId={LE_ID} workLocations={managedByB} canManage={false} />,
    );
    expect(branchMgrHtml).toContain('Chi nhanh Q7 (Q7)');
    expect(branchMgrHtml).not.toContain('Chi nhanh Q1 (Q1)');
  });

  it('renders HR kiosk admin devices, employee PIN statuses, offline review queue, and all 4 kiosk anomaly flags', () => {
    const deviceList: HrKioskDeviceListResult = {
      legalEntityId: LE_ID,
      devices: [
        {
          id: DEV_ID,
          legalEntityId: LE_ID,
          workLocationId: BRANCH_ID,
          workLocationCode: 'Q1',
          workLocationName: 'Chi nhanh Q1',
          deviceName: 'Tablet Quay 1',
          status: 'active',
          pinEnabled: true,
          qrEnabled: true,
          lastSeenAt: '2026-12-19T01:00:00.000Z',
          revokedAt: null,
          createdAt: '2026-12-18T01:00:00.000Z',
          updatedAt: '2026-12-19T01:00:00.000Z',
        },
      ],
    };
    const pinList: HrKioskPinListResult = {
      legalEntityId: LE_ID,
      items: [
        {
          employeeId: EMP_ID,
          displayName: 'Nguyen Van A',
          homeLocationId: BRANCH_ID,
          homeLocationCode: 'Q1',
          homeLocationName: 'Chi nhanh Q1',
          hasPin: true,
          kioskCode: 'NV001',
          failedAttempts: 5,
          lockedUntil: '2026-12-19T02:00:00.000Z',
          isLocked: true,
          updatedAt: '2026-12-18T01:00:00.000Z',
        },
      ],
    };
    cache.current.setQueryData(
      ['hr', 'kiosk', 'device', 'list', { legalEntityId: LE_ID, includeRevoked: false }],
      deviceList,
    );
    cache.current.setQueryData(
      ['hr', 'kiosk', 'pin', 'list', { legalEntityId: LE_ID }],
      pinList,
    );

    const adminHtml = wrap(<HrKioskPanel legalEntityId={LE_ID} canManage={true} />);
    expect(adminHtml).toContain('Tablet Quay 1');
    expect(adminHtml).toContain(`data-testid="hr-kiosk-device-rotate-${DEV_ID}"`);
    expect(adminHtml).toContain(`data-testid="hr-kiosk-device-revoke-${DEV_ID}"`);
    expect(adminHtml).toContain('Nguyen Van A');
    expect(adminHtml).toContain('NV001');
    expect(adminHtml).toContain(`data-testid="hr-kiosk-pin-locked-${EMP_ID}"`);
    expect(adminHtml).toContain(`data-testid="hr-kiosk-pin-unlock-${EMP_ID}"`);

    const offlineList: HrKioskOfflinePunchListResult = {
      legalEntityId: LE_ID,
      pendingCount: 1,
      hasMore: false,
      items: [
        {
          id: PUNCH_ID,
          legalEntityId: LE_ID,
          kioskDeviceId: DEV_ID,
          deviceName: 'Tablet Quay 1',
          workLocationId: BRANCH_ID,
          workLocationCode: 'Q1',
          workLocationName: 'Chi nhanh Q1',
          employeeId: EMP_ID,
          employeeName: 'Nguyen Van A',
          kioskCode: 'NV001',
          clientPunchId: 'kiosk-offline-1',
          punchKind: 'check_in',
          workDate: '2026-12-19',
          deviceRecordedAt: '2026-12-19T01:00:00.000Z',
          serverReceivedAt: '2026-12-19T01:20:00.000Z',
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
    cache.current.setQueryData(
      ['hr', 'kiosk', 'offlinePunch', 'list', { legalEntityId: LE_ID, reviewStatus: 'pending', limit: 100 }],
      offlineList,
    );

    const anomalies: HrKioskAnomalyItem[] = [
      {
        kind: 'kiosk_burst_punch',
        severity: 'high',
        employeeId: EMP_ID,
        employeeName: 'Nguyen Van A',
        deviceId: DEV_ID,
        deviceName: 'Tablet Quay 1',
        workDate: '2026-12-19',
        count: 6,
        clockSkewSeconds: null,
        detail: '6 punches within 10 minutes',
      },
      {
        kind: 'kiosk_off_shift',
        severity: 'medium',
        employeeId: EMP_ID,
        employeeName: 'Nguyen Van A',
        deviceId: DEV_ID,
        deviceName: 'Tablet Quay 1',
        workDate: '2026-12-19',
        count: 1,
        clockSkewSeconds: null,
        detail: 'Punch outside scheduled shift',
      },
      {
        kind: 'kiosk_pin_failed_burst',
        severity: 'high',
        employeeId: EMP_ID,
        employeeName: 'Nguyen Van A',
        deviceId: null,
        deviceName: null,
        workDate: '2026-12-19',
        count: 5,
        clockSkewSeconds: null,
        detail: '5 failed PIN attempts',
      },
      {
        kind: 'kiosk_offline_skew',
        severity: 'medium',
        employeeId: EMP_ID,
        employeeName: 'Nguyen Van A',
        deviceId: DEV_ID,
        deviceName: 'Tablet Quay 1',
        workDate: '2026-12-19',
        count: 1,
        clockSkewSeconds: 1200,
        detail: 'Device clock skew 1200s',
      },
    ];

    const queueHtml = wrap(
      <HrKioskOfflineQueue legalEntityId={LE_ID} kioskAnomalies={anomalies} />,
    );
    expect(queueHtml).toContain(`data-testid="hr-kiosk-unverified-pin-${PUNCH_ID}"`);
    expect(queueHtml).toContain(`data-testid="hr-kiosk-clock-skew-${PUNCH_ID}"`);
    expect(queueHtml).toContain('data-testid="hr-kiosk-batch-approve-btn"');
    expect(queueHtml).toContain('data-testid="hr-kiosk-batch-reject-btn"');
    expect(queueHtml).toContain('data-testid="hr-kiosk-anomaly-kiosk_burst_punch"');
    expect(queueHtml).toContain('data-testid="hr-kiosk-anomaly-kiosk_off_shift"');
    expect(queueHtml).toContain('data-testid="hr-kiosk-anomaly-kiosk_pin_failed_burst"');
    expect(queueHtml).toContain('data-testid="hr-kiosk-anomaly-kiosk_offline_skew"');
    expect(queueHtml).not.toMatch(/Hỏi Ly|Ask Ly/i);
  });

  it('hides self-service kiosk PIN card when kioskEnabled is false and renders cleanly when enabled', () => {
    const disabled: HrSelfKioskPinStatusResult = {
      employeeId: EMP_ID,
      legalEntityId: LE_ID,
      kioskEnabled: false,
      hasPin: false,
      kioskCode: null,
      isLocked: false,
      lockedUntil: null,
      updatedAt: null,
    };
    cache.current.setQueryData(['hr', 'self', 'kiosk', 'pin', 'status', {}], disabled);
    expect(wrap(<HrSelfKioskPinCard enabled={true} />)).toBe('');

    const enabledLocked: HrSelfKioskPinStatusResult = {
      employeeId: EMP_ID,
      legalEntityId: LE_ID,
      kioskEnabled: true,
      hasPin: true,
      kioskCode: 'NV001',
      isLocked: true,
      lockedUntil: '2026-12-19T02:00:00.000Z',
      updatedAt: '2026-12-18T01:00:00.000Z',
    };
    cache.current.setQueryData(['hr', 'self', 'kiosk', 'pin', 'status', {}], enabledLocked);
    const html = wrap(<HrSelfKioskPinCard enabled={true} />);
    expect(html).toContain('data-testid="hr-my-kiosk-pin-card"');
    expect(html).toContain('NV001');
    expect(html).toContain('data-testid="hr-my-kiosk-pin-locked"');
  });

  it('routes Vy kiosk watches to /hr/attendance?tab=kiosk with expected task statuses', () => {
    const items: readonly HrActionFeedItem[] = [
      {
        id: 'kiosk-offline-pending',
        category: 'kiosk_offline_pending',
        bucket: 'attention',
        count: 3,
        dueDate: null,
        daysRemaining: null,
        severity: 'warn',
        href: '/hr/attendance',
        tabHint: 'kiosk_offline',
      },
      {
        id: 'kiosk-anomaly-review',
        category: 'kiosk_anomaly_review',
        bucket: 'attention',
        count: 2,
        dueDate: null,
        daysRemaining: null,
        severity: 'warn',
        href: '/hr/attendance',
        tabHint: 'kiosk_anomalies',
      },
    ];
    expect(hrWatchStatus(items[0]!)).toBe('needsInput');
    expect(hrWatchStatus(items[1]!)).toBe('readyForReview');
    expect(hrWatchHref(items[0]!)).toBe('/hr/attendance?tab=kiosk');
    expect(hrWatchHref(items[1]!)).toBe('/hr/attendance?tab=kiosk');

    const tasks = hrWatchesToTasks(items, {
      ownerName: 'Ly',
      title: (id) => id,
      count: (count) => `${count}`,
      due: (dueDate) => dueDate,
      noDue: 'No due date',
      sourceType: 'HR',
      openStep: 'Open HR',
    });
    expect(tasks.map((task) => ({ id: task.id, status: task.status, href: task.href }))).toEqual([
      { id: 'hr-watch:kiosk-offline-pending', status: 'needsInput', href: '/hr/attendance?tab=kiosk' },
      { id: 'hr-watch:kiosk-anomaly-review', status: 'readyForReview', href: '/hr/attendance?tab=kiosk' },
    ]);
  });
});
