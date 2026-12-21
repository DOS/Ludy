// SPDX-License-Identifier: AGPL-3.0-only
// Stage 38B Slice 5 (S38B-5, #10098): Mobile cross-channel security & compliance suite covering:
//   - Zero plaintext PIN persistence or device storage calls across all Stage 38B mobile files
//   - Zero FaceID/biometric references across Stage 38B mobile code and i18n copy
//   - Zero "Hoi Ly" / "Ask Ly" coworker chat drawers (#1210) and strictly salary-free offline approval
//   - Zero new dependencies in apps/mobile/package.json and zero @ludy/kernel-contract / @ludy/l10n-vn imports
//   - Vy Ops Pulse & native push deep-link routing for kiosk-offline-pending, kiosk-anomaly-review, kiosk_pin
//   - Strict vi/en i18n parity, full Vietnamese diacritics, and zero Unicode em/en dashes
import type { LudyClient } from '@ludy/client';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import { parseNativePushRoute } from '../src/push/deep-link.ts';
import { resolveHrDeepLinkTarget } from '../src/screens/hr/attendance-ext-model.ts';
import { HR_KIOSK_MESSAGES } from '../src/screens/hr/i18n-kiosk.ts';
import { HR_OPS_PULSE_MESSAGES } from '../src/screens/hr/i18n-ops-pulse.ts';
import { submitHrSelfKioskPinSet } from '../src/screens/hr/kiosk-actions.ts';
import { buildSelfKioskPinSetInput } from '../src/screens/hr/kiosk-model.ts';
import {
  actionFeedBriefMessageKey,
  actionFeedItemTitleKey,
  resolveActionFeedNavigation,
} from '../src/screens/hr/ops-pulse-model.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const MOBILE_SRC = join(MOBILE_ROOT, 'src');

const STAGE_38B_MOBILE_FILES = [
  'src/platform/qr-scanner.ts',
  'src/screens/hr/i18n-kiosk.ts',
  'src/screens/hr/kiosk-model.ts',
  'src/screens/hr/kiosk-actions.ts',
  'src/screens/hr/HrSelfKioskPinCard.tsx',
  'src/screens/hr/HrKioskOfflineQueueSection.tsx',
] as const;

const PINNED_MOBILE_DEPENDENCIES = [
  '@ludy/client',
  '@tanstack/react-query',
  'expo',
  'expo-audio',
  'expo-crypto',
  'expo-file-system',
  'expo-local-authentication',
  'expo-secure-store',
  'expo-web-browser',
  'react',
  'react-native',
] as const;

const PINNED_MOBILE_DEV_DEPENDENCIES = ['@types/react'] as const;

const VI_DIACRITIC_RE = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;
const ASCII_STRIPPED_VI_RE =
  /\b(cham cong|ngoai tuyen|chi nhanh|bang cong|ky luong|nhan vien|quan ly|tu choi|canh bao|bat thuong|khong hop le|het han|tam khoa|xac thuc|thiet bi)\b/i;

function stripJsComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/gm, '$1');
}

function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      files.push(...collectSourceFiles(full));
    } else if (full.endsWith('.ts') || full.endsWith('.tsx')) {
      files.push(full);
    }
  }
  return files;
}

function extractPlaceholders(text: string): string[] {
  return [...new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!))].sort();
}

describe('HR Stage 38B S38B-5 Mobile cross-channel security & compliance verification (#10098)', () => {
  it('proves zero plaintext PIN persistence or device storage calls and memory-only buffer wipe', async () => {
    const forbiddenStorageRe =
      /\b(AsyncStorage|SecureStore|expo-secure-store|expo-file-system|FileSystem|localStorage|sessionStorage|indexedDB|MMKV|expo-sqlite|SQLite)\b|console\.(log|info|warn|error|debug)/i;

    for (const rel of STAGE_38B_MOBILE_FILES) {
      const raw = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      const code = stripJsComments(raw);
      expect(code, `${rel} must never call device storage or console logging`).not.toMatch(forbiddenStorageRe);
    }

    // Verify HrSelfKioskPinCard.tsx wipes in-memory PIN buffers on backgrounding, tab switch, and unmount
    const pinCardSrc = readFileSync(join(MOBILE_ROOT, 'src/screens/hr/HrSelfKioskPinCard.tsx'), 'utf8');
    expect(pinCardSrc).toContain('wipePinBuffers');
    expect(pinCardSrc).toContain("AppState.addEventListener('change'");
    expect(pinCardSrc).toContain("setPinInput('')");
    expect(pinCardSrc).toContain("setConfirmPinInput('')");

    // Validation failures never echo raw plaintext PIN back in error outputs
    const invalidBuilt = buildSelfKioskPinSetInput({ pin: '123456', confirmPin: '654321' });
    expect(invalidBuilt).toEqual({ ok: false, reason: 'pin-mismatch' });
    expect(JSON.stringify(invalidBuilt)).not.toContain('123456');
    expect(JSON.stringify(invalidBuilt)).not.toContain('654321');

    // RPC error handling never leaks submitted PIN into returned outcome when backend rejects
    const mockClient = {
      hr: {
        self: {
          kiosk: {
            pin: {
              set: vi.fn(async () => {
                throw Object.assign(new Error('PIN save failed'), { code: 'HR_KIOSK_PIN_SAVE_FAILED', status: 400 });
              }),
            },
          },
        },
      },
    } as unknown as LudyClient;
    const outcome = await submitHrSelfKioskPinSet(
      { client: mockClient, isOffline: false },
      { pin: '482910', confirmPin: '482910', kioskCode: 'NV001' },
    );
    expect(outcome.ok).toBe(false);
    expect(JSON.stringify(outcome)).not.toContain('482910');
  });

  it('proves zero FaceID/biometric references, zero "Hoi Ly" / coworker chat drawers (#1210), and salary-free offline review', () => {
    const forbiddenBiometricRe =
      /FaceID|Face ID|TouchID|Touch ID|LocalAuthentication|expo-local-authentication|biometric|sinh trắc|nhận diện khuôn mặt/i;
    const forbiddenCoworkerChatRe =
      /Hỏi Ly|Ask Ly|trợ lý Ly|assistant Ly|Cộng sự nhân sự Ly|chatbot|coworker-chat-drawer|coworkerChatSwitcher/i;
    const forbiddenSalaryRe =
      /\b(baseWage|base_wage|hourlyRate|hourly_rate|laborCost|estimatedTotalLaborCostVnd|netSalary|grossSalary)\b/i;

    for (const rel of STAGE_38B_MOBILE_FILES) {
      const raw = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      const code = stripJsComments(raw);
      expect(code, `${rel} forbidden FaceID/biometric reference`).not.toMatch(forbiddenBiometricRe);
      expect(code, `${rel} forbidden coworker chat framing (#1210)`).not.toMatch(forbiddenCoworkerChatRe);
      expect(code, `${rel} must remain strictly salary-free`).not.toMatch(forbiddenSalaryRe);
      expect(raw, `${rel} must not contain Unicode em/en dashes`).not.toMatch(/[\u2014\u2013]/);
    }
  });

  it('proves zero new dependencies in apps/mobile/package.json and zero server-package imports in apps/mobile/src/', () => {
    const pkg = JSON.parse(readFileSync(join(MOBILE_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies ?? {}).sort()).toEqual([...PINNED_MOBILE_DEPENDENCIES].sort());
    expect(Object.keys(pkg.devDependencies ?? {}).sort()).toEqual([...PINNED_MOBILE_DEV_DEPENDENCIES].sort());

    const forbiddenPackageImportRe = /from\s+['"]@ludy\/(kernel-contract|l10n-vn)['"]/;
    for (const file of collectSourceFiles(MOBILE_SRC)) {
      const src = readFileSync(file, 'utf8');
      expect(src, `${file} must not import @ludy/kernel-contract or @ludy/l10n-vn`).not.toMatch(
        forbiddenPackageImportRe,
      );
    }
  });

  it('routes Vy Ops Pulse kiosk items and native push deep links safely with cross-org & viewer fail-closed', () => {
    // 1. Vy Ops Pulse action-feed routing & message keys
    expect(actionFeedItemTitleKey('kiosk-offline-pending')).toBe('hr.ops.feed.items.kiosk-offline-pending');
    expect(actionFeedItemTitleKey('kiosk-anomaly-review')).toBe('hr.ops.feed.items.kiosk-anomaly-review');
    expect(actionFeedBriefMessageKey('kioskOfflinePending')).toBe('hr.ops.feed.brief.kioskOfflinePending');
    expect(actionFeedBriefMessageKey('kioskAnomalyReview')).toBe('hr.ops.feed.brief.kioskAnomalyReview');

    expect(
      resolveActionFeedNavigation(
        { id: 'kiosk-offline-pending', category: 'kiosk_offline_pending', href: '/hr/attendance' },
        { canOpenTeam: true },
      ),
    ).toEqual({
      kind: 'in-app-section',
      section: 'kiosk-offline',
      buttonLabelKey: 'hr.kiosk.ops.openOfflineQueue',
    });

    expect(
      resolveActionFeedNavigation(
        { id: 'kiosk-anomaly-review', category: 'kiosk_anomaly_review', href: '/hr/attendance' },
        { canOpenTeam: true },
      ),
    ).toEqual({
      kind: 'in-app-section',
      section: 'kiosk-offline',
      filterHighSkew: true,
      buttonLabelKey: 'hr.kiosk.ops.reviewAnomalies',
    });

    // 2. Native push deep-link parsing for kiosk_offline, kiosk_anomalies, and kiosk_pin
    const offlineRoute = parseNativePushRoute({ path: '/hoa-mai/hr/attendance?tab=kiosk_offline' });
    expect(offlineRoute).toEqual({
      kind: 'hr',
      orgSlug: 'hoa-mai',
      tab: 'team',
      focusKioskOffline: true,
    });

    const anomalyRoute = parseNativePushRoute({ path: '/hoa-mai/hr/attendance?tab=kiosk_anomalies' });
    expect(anomalyRoute).toEqual({
      kind: 'hr',
      orgSlug: 'hoa-mai',
      tab: 'team',
      focusKioskOffline: true,
      focusKioskHighSkew: true,
    });

    const pinRoute = parseNativePushRoute({ path: '/hoa-mai/hr/my?tab=kiosk_pin' });
    expect(pinRoute).toEqual({
      kind: 'hr',
      orgSlug: 'hoa-mai',
      tab: 'attendance',
      attendanceSection: 'checkin',
      focusKioskPin: true,
    });

    // Path traversal & scheme injection rejected
    expect(parseNativePushRoute({ path: '/hoa-mai/hr/../kiosk?tab=kiosk_offline' })).toBeNull();
    expect(parseNativePushRoute({ path: 'https://evil.example/hoa-mai/hr/attendance?tab=kiosk_offline' })).toBeNull();

    // 3. Tenant & capability resolution (cross-org & viewer fail closed)
    if (offlineRoute?.kind !== 'hr' || anomalyRoute?.kind !== 'hr' || pinRoute?.kind !== 'hr') {
      throw new Error('Expected parsed HR deep-link routes');
    }
    expect(
      resolveHrDeepLinkTarget({
        route: offlineRoute,
        activeOrgSlug: 'hoa-mai',
        canOpenAttendance: true,
        canOpenTeam: true,
      }),
    ).toEqual({
      tab: 'team',
      attendanceSection: null,
      timesheetPeriodId: null,
      focusKioskOffline: true,
    });

    expect(
      resolveHrDeepLinkTarget({
        route: anomalyRoute,
        activeOrgSlug: 'hoa-mai',
        canOpenAttendance: true,
        canOpenTeam: true,
      }),
    ).toEqual({
      tab: 'team',
      attendanceSection: null,
      timesheetPeriodId: null,
      focusKioskOffline: true,
      focusKioskHighSkew: true,
    });

    expect(
      resolveHrDeepLinkTarget({
        route: pinRoute,
        activeOrgSlug: 'hoa-mai',
        canOpenAttendance: true,
        canOpenTeam: false,
      }),
    ).toEqual({
      tab: 'attendance',
      attendanceSection: 'checkin',
      timesheetPeriodId: null,
      focusKioskPin: true,
    });

    // Cross-org mismatch returns null
    expect(
      resolveHrDeepLinkTarget({
        route: offlineRoute,
        activeOrgSlug: 'other-org',
        canOpenAttendance: true,
        canOpenTeam: true,
      }),
    ).toBeNull();

    // Viewer (neither attendance nor team capability) returns null
    expect(
      resolveHrDeepLinkTarget({
        route: offlineRoute,
        activeOrgSlug: 'hoa-mai',
        canOpenAttendance: false,
        canOpenTeam: false,
      }),
    ).toBeNull();
  });

  it('enforces strict vi/en i18n parity, full Vietnamese diacritics, and zero Unicode em/en dashes', () => {
    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');

    const kioskViKeys = Object.keys(HR_KIOSK_MESSAGES.vi).sort();
    const kioskEnKeys = Object.keys(HR_KIOSK_MESSAGES.en).sort();
    expect(kioskViKeys).toEqual(kioskEnKeys);
    expect(kioskViKeys.length).toBeGreaterThan(0);

    const opsKioskKeys = [
      'hr.ops.feed.items.kiosk-offline-pending',
      'hr.ops.feed.items.kiosk-anomaly-review',
      'hr.ops.feed.brief.kioskOfflinePending',
      'hr.ops.feed.brief.kioskAnomalyReview',
    ] as const;

    const entries: Array<{ key: string; viVal: string; enVal: string }> = [
      ...kioskViKeys.map((key) => ({
        key,
        viVal: HR_KIOSK_MESSAGES.vi[key as keyof typeof HR_KIOSK_MESSAGES.vi],
        enVal: HR_KIOSK_MESSAGES.en[key as keyof typeof HR_KIOSK_MESSAGES.en],
      })),
      ...opsKioskKeys.map((key) => ({
        key,
        viVal: HR_OPS_PULSE_MESSAGES.vi[key],
        enVal: HR_OPS_PULSE_MESSAGES.en[key],
      })),
    ];

    let withDiacritics = 0;
    for (const { key, viVal, enVal } of entries) {
      expect(viVal.trim().length, `${key} vi non-empty`).toBeGreaterThan(0);
      expect(enVal.trim().length, `${key} en non-empty`).toBeGreaterThan(0);
      expect(extractPlaceholders(viVal), `${key} placeholder parity`).toEqual(extractPlaceholders(enVal));
      expect(viVal, `${key} vi no em/en dash`).not.toMatch(/[\u2014\u2013]/);
      expect(enVal, `${key} en no em/en dash`).not.toMatch(/[\u2014\u2013]/);
      expect(viVal, `${key} vi full diacritics (no stripped ASCII Vietnamese)`).not.toMatch(ASCII_STRIPPED_VI_RE);
      expect(viVal, `${key} vi no FaceID/biometric`).not.toMatch(/FaceID|Face ID|TouchID|biometric|sinh trắc/i);
      expect(enVal, `${key} en no FaceID/biometric`).not.toMatch(/FaceID|Face ID|TouchID|biometric/i);
      expect(viVal, `${key} vi no Hoi Ly/chatbot (#1210)`).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|chatbot/i);
      expect(enVal, `${key} en no Ask Ly/chatbot (#1210)`).not.toMatch(/Hỏi Ly|Ask Ly|assistant Ly|chatbot/i);

      if (VI_DIACRITIC_RE.test(viVal)) {
        withDiacritics += 1;
      }
    }

    // Translator wiring sanity check on both locales
    expect(tVi('hr.kiosk.ops.openOfflineQueue')).toBe(HR_KIOSK_MESSAGES.vi['hr.kiosk.ops.openOfflineQueue']);
    expect(tEn('hr.kiosk.ops.openOfflineQueue')).toBe(HR_KIOSK_MESSAGES.en['hr.kiosk.ops.openOfflineQueue']);

    // Almost every Vietnamese string carries diacritics (allowing pure placeholder formats like "{device} · {branch}")
    expect(withDiacritics / entries.length).toBeGreaterThanOrEqual(0.95);
  });
});
