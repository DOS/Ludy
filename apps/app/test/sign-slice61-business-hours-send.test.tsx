// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 61a (#8143):
// - Vietnam ICT (UTC+7) business-hours classification (workdays, lunch break, after-hours, weekend, fixed holidays)
// - Deterministic presets and custom ICT slot validation (past / >30 days / rollover dates)
// - Scoped localStorage persistence, reschedule, clear, and corrupt-entry cleanup
// - RFC 5545 .ics calendar reminder builder (CRLF, UTC DTSTART/DTEND, VALARM -PT5M, text escaping)
// - Zalo/Email business-hours send note builder
// - BusinessHoursSendPanel SSR rendering for draft vs non-draft states and VI/EN i18n parity
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  SIGN_SEND_PLAN_STORAGE_PREFIX,
  buildBusinessHoursPresets,
  buildBusinessHoursSendNote,
  buildSignSendPlanIcs,
  buildSignSendPlanStorageKey,
  classifyVietnamBusinessHours,
  clearSignSendPlan,
  describeSendPlanTiming,
  escapeIcsText,
  fromIctDateParts,
  loadSignSendPlan,
  rescheduleSignSendPlan,
  saveSignSendPlan,
  validateCustomIctSendSlot,
} from '../src/lib/sign-business-hours.ts';
import type { StorageLike } from '../src/lib/storage-migrate.ts';

vi.mock('../src/lib/api-base.ts', () => ({
  apiUrl: (path: string) => path,
  normalizeApiBase: (raw: string | undefined) => (raw ?? '').trim(),
  serverOrigin: () => 'http://localhost',
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: {},
    queryClient: new QC(),
    client: {},
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    takeOrgLeftNotice: () => null,
  };
});

const { BusinessHoursSendPanel } = await import('../src/components/sign/business-hours-send-panel.tsx');

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem(key: string) {
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
    removeItem(key: string) {
      data.delete(key);
    },
  };
}

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

function collectLeafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectLeafKeys(v as Record<string, unknown>, next));
    } else {
      keys.push(next);
    }
  }
  return keys.sort();
}

describe('eSign Slice 61a: Vietnam ICT business-hours engine (#8143)', () => {
  it('classifies morning, lunch break, afternoon, and after-hours on a Vietnam workday', () => {
    // 2026-12-14 is a Monday in ICT.
    const earlyMorning = fromIctDateParts(2026, 12, 14, 7, 45);
    const earlyEval = classifyVietnamBusinessHours(earlyMorning);
    expect(earlyEval.status).toBe('after_hours');
    expect(earlyEval.isBusinessHours).toBe(false);
    expect(earlyEval.nextOptimalAtMs).toBe(fromIctDateParts(2026, 12, 14, 8, 30));

    const morningOpen = fromIctDateParts(2026, 12, 14, 8, 30);
    expect(classifyVietnamBusinessHours(morningOpen).status).toBe('business_hours');
    expect(classifyVietnamBusinessHours(morningOpen).isBusinessHours).toBe(true);

    const lunchStart = fromIctDateParts(2026, 12, 14, 11, 30);
    const lunchEval = classifyVietnamBusinessHours(lunchStart);
    expect(lunchEval.status).toBe('lunch_break');
    expect(lunchEval.isBusinessHours).toBe(false);
    expect(lunchEval.nextOptimalAtMs).toBe(fromIctDateParts(2026, 12, 14, 13, 30));

    const afternoonOpen = fromIctDateParts(2026, 12, 14, 13, 30);
    expect(classifyVietnamBusinessHours(afternoonOpen).status).toBe('business_hours');

    const evening = fromIctDateParts(2026, 12, 14, 17, 30);
    const eveningEval = classifyVietnamBusinessHours(evening);
    expect(eveningEval.status).toBe('after_hours');
    expect(eveningEval.isBusinessHours).toBe(false);
    expect(eveningEval.nextOptimalAtMs).toBe(fromIctDateParts(2026, 12, 15, 8, 30));
  });

  it('classifies weekends and jumps to next Monday 08:30 ICT', () => {
    // 2026-12-12 is Saturday, 2026-12-13 is Sunday, 2026-12-14 is Monday.
    const sat = classifyVietnamBusinessHours(fromIctDateParts(2026, 12, 12, 10, 0));
    expect(sat.status).toBe('weekend');
    expect(sat.isBusinessHours).toBe(false);
    expect(sat.nextOptimalAtMs).toBe(fromIctDateParts(2026, 12, 14, 8, 30));

    const sun = classifyVietnamBusinessHours(fromIctDateParts(2026, 12, 13, 15, 0));
    expect(sun.status).toBe('weekend');
    expect(sun.nextOptimalAtMs).toBe(fromIctDateParts(2026, 12, 14, 8, 30));
  });

  it('classifies all four fixed Vietnam public holidays and skips consecutive holidays', () => {
    // 2026-01-01 (Thu) -> New Year -> next workday 2026-01-02 08:30 ICT
    const newYear = classifyVietnamBusinessHours(fromIctDateParts(2026, 1, 1, 10, 0));
    expect(newYear.status).toBe('holiday');
    expect(newYear.holidayCode).toBe('new_year');
    expect(newYear.nextOptimalAtMs).toBe(fromIctDateParts(2026, 1, 2, 8, 30));

    // 2026-04-30 (Thu) + 2026-05-01 (Fri) + weekend -> next workday 2026-05-04 (Mon) 08:30 ICT
    const reunification = classifyVietnamBusinessHours(fromIctDateParts(2026, 4, 30, 9, 0));
    expect(reunification.status).toBe('holiday');
    expect(reunification.holidayCode).toBe('reunification_day');
    expect(reunification.nextOptimalAtMs).toBe(fromIctDateParts(2026, 5, 4, 8, 30));

    const labor = classifyVietnamBusinessHours(fromIctDateParts(2026, 5, 1, 14, 0));
    expect(labor.status).toBe('holiday');
    expect(labor.holidayCode).toBe('labor_day');
    expect(labor.nextOptimalAtMs).toBe(fromIctDateParts(2026, 5, 4, 8, 30));

    // 2026-09-02 (Wed) -> National Day -> next workday 2026-09-03 (Thu) 08:30 ICT
    const national = classifyVietnamBusinessHours(fromIctDateParts(2026, 9, 2, 10, 30));
    expect(national.status).toBe('holiday');
    expect(national.holidayCode).toBe('national_day');
    expect(national.nextOptimalAtMs).toBe(fromIctDateParts(2026, 9, 3, 8, 30));
  });

  it('builds deterministic presets for morning, afternoon, and holiday contexts', () => {
    // Monday morning 09:15 ICT: includes next_optimal (13:30), today_1400, tomorrow_0900, next_monday_0900
    const mondayMorning = fromIctDateParts(2026, 12, 14, 9, 15);
    const morningPresets = buildBusinessHoursPresets(mondayMorning);
    expect(morningPresets.map((p) => p.id)).toEqual([
      'next_optimal',
      'today_1400',
      'tomorrow_0900',
      'next_monday_0900',
    ]);
    expect(morningPresets.find((p) => p.id === 'today_1400')?.plannedAtMs).toBe(
      fromIctDateParts(2026, 12, 14, 14, 0),
    );
    expect(morningPresets.find((p) => p.id === 'tomorrow_0900')?.plannedAtMs).toBe(
      fromIctDateParts(2026, 12, 15, 9, 0),
    );
    expect(morningPresets.find((p) => p.id === 'next_monday_0900')?.plannedAtMs).toBe(
      fromIctDateParts(2026, 12, 21, 9, 0),
    );

    // Monday 15:00 ICT: today_1400 is already past and omitted
    const mondayAfternoon = fromIctDateParts(2026, 12, 14, 15, 0);
    const afternoonPresets = buildBusinessHoursPresets(mondayAfternoon);
    expect(afternoonPresets.map((p) => p.id)).toEqual([
      'next_optimal',
      'tomorrow_0900',
      'next_monday_0900',
    ]);

    // Wednesday 2026-04-29 10:00 ICT: tomorrow_0900 skips 04-30, 05-01, Sat, Sun -> Mon 2026-05-04 09:00 ICT
    const beforeHoliday = fromIctDateParts(2026, 4, 29, 10, 0);
    const holidayPresets = buildBusinessHoursPresets(beforeHoliday);
    expect(holidayPresets.find((p) => p.id === 'tomorrow_0900')?.plannedAtMs).toBe(
      fromIctDateParts(2026, 5, 4, 9, 0),
    );
  });

  it('validates custom ICT date/time input and rejects past, invalid, and >30-day slots', () => {
    const now = fromIctDateParts(2026, 12, 14, 10, 0);

    expect(validateCustomIctSendSlot('2026-02-30', '09:00', now)).toEqual({
      ok: false,
      error: 'invalid_format',
    });
    expect(validateCustomIctSendSlot('2026-12-14', '09:59', now)).toEqual({
      ok: false,
      error: 'in_past',
    });
    expect(validateCustomIctSendSlot('2027-01-20', '09:00', now)).toEqual({
      ok: false,
      error: 'too_far',
    });

    const valid = validateCustomIctSendSlot('2026-12-15', '14:00', now);
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.plannedAtMs).toBe(fromIctDateParts(2026, 12, 15, 14, 0));
      expect(valid.evaluation.status).toBe('business_hours');
    }
  });
});

describe('eSign Slice 61a: scoped localStorage store, .ics builder, and notes (#8143)', () => {
  it('persists, reschedules, clears, and isolates plans by orgId:userId:envelopeId', () => {
    const storage = createMemoryStorage();
    const scopeA = { orgId: 'org-1', userId: 'user-1', envelopeId: 'env-1' };
    const scopeB = { orgId: 'org-1', userId: 'user-2', envelopeId: 'env-1' };
    const now = fromIctDateParts(2026, 12, 14, 10, 0);

    expect(buildSignSendPlanStorageKey(scopeA)).toBe(`${SIGN_SEND_PLAN_STORAGE_PREFIX}org-1:user-1:env-1`);
    expect(buildSignSendPlanStorageKey({ orgId: '', userId: 'u', envelopeId: 'e' })).toBeNull();

    const saved = saveSignSendPlan(
      scopeA,
      {
        plannedAtMs: fromIctDateParts(2026, 12, 15, 9, 0),
        channel: 'zalo',
        presetId: 'tomorrow_0900',
        note: 'Call before sending',
      },
      { storage, nowMs: now },
    );
    expect(saved).not.toBeNull();
    expect(loadSignSendPlan(scopeA, { storage })?.channel).toBe('zalo');
    expect(loadSignSendPlan(scopeB, { storage })).toBeNull();

    const updated = rescheduleSignSendPlan(
      scopeA,
      {
        plannedAtMs: fromIctDateParts(2026, 12, 16, 14, 0),
        channel: 'both',
        presetId: 'custom',
        note: 'Moved to Wednesday afternoon',
      },
      { storage, nowMs: now + 60_000 },
    );
    expect(updated?.plannedAtMs).toBe(fromIctDateParts(2026, 12, 16, 14, 0));
    expect(loadSignSendPlan(scopeA, { storage })?.presetId).toBe('custom');

    expect(clearSignSendPlan(scopeA, { storage })).toBe(true);
    expect(loadSignSendPlan(scopeA, { storage })).toBeNull();
  });

  it('cleans up corrupt storage entries and handles StorageLike without removeItem', () => {
    const storage = createMemoryStorage();
    const scope = { orgId: 'org-1', userId: 'user-1', envelopeId: 'env-corrupt' };
    const key = buildSignSendPlanStorageKey(scope)!;

    storage.setItem(key, '{not-valid-json');
    expect(loadSignSendPlan(scope, { storage })).toBeNull();
    expect(storage.data.has(key)).toBe(false);

    // StorageLike without optional removeItem must not throw
    const minimalStorage: StorageLike = {
      getItem: () => JSON.stringify({ version: 999 }),
      setItem: () => {},
    };
    expect(loadSignSendPlan(scope, { storage: minimalStorage })).toBeNull();
    expect(clearSignSendPlan(scope, { storage: minimalStorage })).toBe(true);
  });

  it('builds RFC 5545 .ics calendar reminder with CRLF, escaping, 15-min duration, and 5-min VALARM', () => {
    expect(escapeIcsText('A\\B;C,D\nLine2')).toBe('A\\\\B\\;C\\,D\\nLine2');

    const plannedAtMs = fromIctDateParts(2026, 12, 15, 9, 0); // 2026-12-15T02:00:00Z
    const ics = buildSignSendPlanIcs({
      envelopeId: 'env_123',
      envelopeTitle: 'HD dich vu; Ban A, Ban B\\2026',
      plannedAtMs,
      channel: 'both',
      locale: 'en',
      note: 'Confirm signer email,\nthen click Send',
      nowMs: fromIctDateParts(2026, 12, 14, 18, 0),
    });

    expect(ics.filename).toBe('ludy-sign-send-env_123-2026-12-15.ics');
    expect(ics.content.startsWith('BEGIN:VCALENDAR\r\n')).toBe(true);
    expect(ics.content.endsWith('END:VCALENDAR\r\n')).toBe(true);
    expect(ics.content).toContain('DTSTART:20261215T020000Z\r\n');
    expect(ics.content).toContain('DTEND:20261215T021500Z\r\n');
    expect(ics.content).toContain('BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT5M\r\n');
    expect(ics.content).toContain('SUMMARY:Send eSign envelope: HD dich vu\\; Ban A\\, Ban B\\\\2026\r\n');
    expect(ics.content).toContain('Confirm signer email\\,\\nthen click Send');
  });

  it('builds Zalo/Email send notes and countdown descriptions cleanly', () => {
    const plannedAtMs = fromIctDateParts(2026, 12, 15, 9, 0);
    const viNote = buildBusinessHoursSendNote({
      locale: 'vi',
      envelopeTitle: 'Hợp đồng dịch vụ',
      plannedAtMs,
      channel: 'zalo',
      signerNames: ['Nguyễn Văn A'],
    });
    expect(viNote).toContain('Nguyễn Văn A');
    expect(viNote).toContain('09:00 ICT, 15/12/2026');
    expect(viNote).toContain('Zalo');

    const enNote = buildBusinessHoursSendNote({
      locale: 'en',
      envelopeTitle: 'Service Agreement',
      plannedAtMs,
      channel: 'email',
    });
    expect(enNote).toContain('2026-12-15 09:00 ICT');
    expect(enNote).toContain('Email');

    expect(describeSendPlanTiming(plannedAtMs, plannedAtMs).status).toBe('due');
    const upcoming = describeSendPlanTiming(plannedAtMs, plannedAtMs - 95 * 60_000);
    expect(upcoming.status).toBe('upcoming');
    expect(upcoming.hours).toBe(1);
    expect(upcoming.minutes).toBe(35);
  });
});

describe('eSign Slice 61a: BusinessHoursSendPanel SSR rendering and i18n parity (#8143)', () => {
  it('renders nothing for non-draft envelopes', () => {
    const nonDraftStatuses = ['sent', 'in_progress', 'completed', 'voided', 'expired'] as const;
    for (const status of nonDraftStatuses) {
      const html = renderLocale(
        <BusinessHoursSendPanel
          envelopeId="env-1"
          envelopeTitle="Hop dong A"
          envelopeStatus={status}
          orgId="org-1"
          userId="user-1"
          nowMs={fromIctDateParts(2026, 12, 14, 20, 0)}
        />,
        'vi',
      );
      expect(html).toBe('');
    }
  });

  it('renders off-hours advisory, honest notice, presets, and 44px targets for draft envelopes', () => {
    const htmlVi = renderLocale(
      <BusinessHoursSendPanel
        envelopeId="env-draft"
        envelopeTitle="Hợp đồng dịch vụ"
        envelopeStatus="draft"
        orgId="org-1"
        userId="user-1"
        canSendNow={true}
        onSendNow={() => {}}
        nowMs={fromIctDateParts(2026, 12, 14, 12, 0)} // Lunch break ICT
        storage={createMemoryStorage()}
      />,
      'vi',
    );
    expect(htmlVi).toContain('data-testid="sign-business-hours-send-panel"');
    expect(htmlVi).toContain('data-testid="sign-business-hours-advisory"');
    expect(htmlVi).toContain('data-testid="sign-business-hours-honest-notice"');
    expect(htmlVi).toContain('13:30 ICT, 14/12/2026');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).toContain('data-testid="sign-business-hours-send-now-btn"');

    const htmlEn = renderLocale(
      <BusinessHoursSendPanel
        envelopeId="env-draft"
        envelopeTitle="Service Agreement"
        envelopeStatus="draft"
        orgId="org-1"
        userId="user-1"
        nowMs={fromIctDateParts(2026, 4, 30, 10, 0)} // Reunification Day holiday
        storage={createMemoryStorage()}
      />,
      'en',
    );
    expect(htmlEn).toContain('Reunification Day');
    expect(htmlEn).toContain('2026-05-04 08:30 ICT');
  });

  it('renders saved send plan summary, countdown badge, and .ics action when plan exists', () => {
    const storage = createMemoryStorage();
    const now = fromIctDateParts(2026, 12, 14, 18, 0);
    const plannedAtMs = fromIctDateParts(2026, 12, 15, 9, 0);
    saveSignSendPlan(
      { orgId: 'org-1', userId: 'user-1', envelopeId: 'env-planned' },
      { plannedAtMs, channel: 'both', presetId: 'tomorrow_0900', note: 'Send in morning' },
      { storage, nowMs: now },
    );

    const html = renderLocale(
      <BusinessHoursSendPanel
        envelopeId="env-planned"
        envelopeTitle="Hợp đồng dịch vụ"
        envelopeStatus="draft"
        orgId="org-1"
        userId="user-1"
        canSendNow={true}
        onSendNow={() => {}}
        nowMs={now}
        storage={storage}
      />,
      'vi',
    );
    expect(html).toContain('data-testid="sign-business-hours-planned-summary"');
    expect(html).toContain('data-testid="sign-business-hours-countdown-badge"');
    expect(html).toContain('data-testid="sign-business-hours-download-ics-btn"');
    expect(html).toContain('data-testid="sign-business-hours-reschedule-btn"');
    expect(html).toContain('data-testid="sign-business-hours-cancel-plan-btn"');
    expect(html).toContain('09:00 ICT, 15/12/2026');
  });

  it('maintains exact VI and EN i18n key parity for sign.businessHoursSend', () => {
    const viKeys = collectLeafKeys(viCatalog.sign.businessHoursSend as Record<string, unknown>);
    const enKeys = collectLeafKeys(en.sign.businessHoursSend as Record<string, unknown>);
    expect(viKeys).toEqual(enKeys);
    expect(viKeys.length).toBeGreaterThan(30);
  });
});
