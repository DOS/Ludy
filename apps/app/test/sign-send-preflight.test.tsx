// SPDX-License-Identifier: AGPL-3.0-only
// Unit, bilingual SSR, and mounted DOM tests for Wave 41A Pre-Send Preflight Checklist (#12290).
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignSendPreflightChecklist } from '../src/components/sign/SignSendPreflightChecklist.tsx';
import {
  buildSendPreflightChecks,
  formatPreflightExpiry,
  formatPreflightVndAmount,
  planSendPreflightJump,
  type SendPreflightJumpTarget,
} from '../src/features/sign/send-preflight.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const NOW_MS = Date.parse('2026-12-20T03:00:00.000Z');
const FUTURE_EXPIRY = '2026-12-30T10:00:00.000Z';
const PAST_EXPIRY = '2026-12-10T10:00:00.000Z';

function renderLocale(element: ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {element}
    </IntlProvider>,
  );
}

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

describe('buildSendPreflightChecks pure helper (#12290)', () => {
  it('passes cleanly when signers have fields, email delivery has valid emails, expiry is set, and deposit/reminders are configured', () => {
    const report = buildSendPreflightChecks({
      signers: [
        {
          id: 's1',
          name: 'Nguyen Van A',
          email: 'a@example.com',
          signerRole: 'signer',
          deliveryMode: 'email',
        },
        {
          id: 's2',
          name: 'Tran Thi B',
          email: 'b@example.com',
          signerRole: 'approver',
          deliveryMode: 'email',
        },
        {
          id: 's3',
          name: 'Ke toan CC',
          email: 'kt@example.com',
          signerRole: 'cc',
          deliveryMode: 'email',
        },
      ],
      fields: [
        { signerId: 's1', fieldType: 'signature' },
        { signerId: 's1', fieldType: 'date' },
      ],
      expiresAt: FUTURE_EXPIRY,
      deposit: {
        amountMode: 'fixed',
        amount: '5000000.00',
        dueDays: 3,
      },
      reminder: {
        autoRemindBeforeExpiry: true,
        autoRemindCadenceEnabled: true,
        reminderFirstDays: 2,
        reminderRepeatDays: 3,
        reminderMaxCount: 3,
      },
      nowMs: NOW_MS,
    });

    expect(report.hasBlockers).toBe(false);
    expect(report.canSend).toBe(true);
    expect(report.blockerCount).toBe(0);
    expect(report.warningCount).toBe(0);
    expect(report.checks.map((c) => c.code)).toEqual([
      'FIELDS_ASSIGNED',
      'DELIVERY_EMAIL_READY',
      'EXPIRY_SET',
      'DEPOSIT_CONFIGURED',
      'REMINDER_CONFIGURED',
    ]);
    expect(report.summary).toEqual({
      totalRecipients: 3,
      signerCount: 1,
      approverCount: 1,
      ccCount: 1,
      emailDeliveryCount: 3,
      linkDeliveryCount: 0,
      totalFields: 2,
      hasExpiry: true,
      hasDeposit: true,
      hasAutoReminder: true,
    });
  });

  it('flags hard blockers when email-mode signer misses email and signer-role recipient has 0 fields', () => {
    const report = buildSendPreflightChecks({
      signers: [
        {
          id: 's1',
          name: 'Le Minh C',
          email: '   ',
          signerRole: 'signer',
          deliveryMode: 'email',
        },
        {
          id: 's2',
          name: 'Pham D',
          email: 'bad-email',
          signerRole: 'approver',
          deliveryMode: 'email',
        },
      ],
      fields: [],
      expiresAt: FUTURE_EXPIRY,
      nowMs: NOW_MS,
    });

    expect(report.hasBlockers).toBe(true);
    expect(report.canSend).toBe(false);
    expect(report.blockerCount).toBe(3);
    expect(report.blockers.map((b) => ({ code: b.code, name: b.params?.name, jump: b.jumpTarget }))).toEqual([
      {
        code: 'SIGNER_MISSING_FIELD',
        name: 'Le Minh C',
        jump: { focusSection: 'fields', signerId: 's1' },
      },
      {
        code: 'EMAIL_MODE_MISSING_EMAIL',
        name: 'Le Minh C',
        jump: { focusSection: 'signers', signerId: 's1' },
      },
      {
        code: 'EMAIL_MODE_MISSING_EMAIL',
        name: 'Pham D',
        jump: { focusSection: 'signers', signerId: 's2' },
      },
    ]);
  });

  it('allows approver-only envelopes with zero fields and treats no-expiry and link-mode as soft warnings that never block sending', () => {
    const report = buildSendPreflightChecks({
      signers: [
        {
          id: 'a1',
          name: 'Giam doc',
          email: null,
          signerRole: 'approver',
          deliveryMode: 'link',
        },
      ],
      fields: [],
      expiresAt: null,
      nowMs: NOW_MS,
    });

    expect(report.hasBlockers).toBe(false);
    expect(report.canSend).toBe(true);
    expect(report.warningCount).toBe(2);
    expect(report.warnings.map((w) => w.code)).toEqual([
      'LINK_MODE_PRIVATE_SHARE',
      'NO_EXPIRY_SET',
    ]);
    expect(report.passed.map((p) => p.code)).toEqual(['FIELDS_ASSIGNED']);
  });

  it('flags NO_RECIPIENTS when there are no active signers or approvers, and EXPIRY_IN_PAST when expiry has passed', () => {
    const report = buildSendPreflightChecks({
      signers: [
        {
          id: 'cc1',
          name: 'Only CC',
          email: 'cc@example.com',
          signerRole: 'cc',
          deliveryMode: 'email',
        },
      ],
      fields: [],
      expiresAt: PAST_EXPIRY,
      nowMs: NOW_MS,
    });

    expect(report.hasBlockers).toBe(true);
    expect(report.canSend).toBe(false);
    expect(report.blockers.map((b) => b.code)).toEqual(['NO_RECIPIENTS', 'EXPIRY_IN_PAST']);
  });

  it('distinguishes EMAIL_OTP_MISSING_EMAIL for link-delivery recipients requiring email OTP and summarizes >3 link recipients with +N', () => {
    const report = buildSendPreflightChecks({
      signers: [
        { id: 's1', name: 'Ben A', email: null, signerRole: 'signer', deliveryMode: 'link', requireEmailOtp: true },
        { id: 's2', name: 'Ben B', email: null, signerRole: 'signer', deliveryMode: 'link' },
        { id: 's3', name: 'Ben C', email: null, signerRole: 'signer', deliveryMode: 'link' },
        { id: 's4', name: 'Ben D', email: null, signerRole: 'signer', deliveryMode: 'link' },
      ],
      fields: [
        { signerId: 's1', fieldType: 'signature' },
        { signerId: 's2', fieldType: 'signature' },
        { signerId: 's3', fieldType: 'signature' },
        { signerId: 's4', fieldType: 'signature' },
      ],
      expiresAt: FUTURE_EXPIRY,
      nowMs: NOW_MS,
    });

    expect(report.hasBlockers).toBe(true);
    expect(report.blockers.map((b) => b.code)).toEqual(['EMAIL_OTP_MISSING_EMAIL']);
    expect(report.warnings.map((w) => w.code)).toEqual(['LINK_MODE_PRIVATE_SHARE']);
    expect(report.warnings[0]?.params?.names).toBe('Ben A, Ben B, Ben C +1');

    const viHtml = renderLocale(<SignSendPreflightChecklist report={report} />, 'vi');
    expect(viHtml).toContain('xác thực mã OTP qua email');
    const enHtml = renderLocale(<SignSendPreflightChecklist report={report} />, 'en');
    expect(enHtml).toContain('requires email OTP verification');
  });

  it('plans Studio-aware jump transitions: closes Studio for meta/signers, stays in Studio for fields', () => {
    expect(planSendPreflightJump({ focusSection: 'meta' }, true)).toEqual({
      shouldCloseStudio: true,
      shouldFocusMainPage: true,
    });
    expect(planSendPreflightJump({ focusSection: 'signers', signerId: 's1' }, true)).toEqual({
      shouldCloseStudio: true,
      shouldFocusMainPage: true,
    });
    expect(planSendPreflightJump({ focusSection: 'fields', signerId: 's1' }, true)).toEqual({
      shouldCloseStudio: false,
      shouldFocusMainPage: false,
    });
    expect(planSendPreflightJump({ focusSection: 'fields', signerId: 's1' }, false)).toEqual({
      shouldCloseStudio: false,
      shouldFocusMainPage: true,
    });
  });

  it('formats decimal-string VND amounts without JS Number precision loss and formats ICT expiry timestamps', () => {
    expect(formatPreflightVndAmount('15000000.00')).toBe('15.000.000');
    expect(formatPreflightVndAmount('999999999999999999')).toBe('999.999.999.999.999.999');
    expect(formatPreflightVndAmount('  ')).toBeNull();
    expect(formatPreflightExpiry(FUTURE_EXPIRY, 'vi')).toContain('30/12/2026');
    expect(formatPreflightExpiry('not-a-date', 'en')).toBeNull();
  });
});

describe('SignSendPreflightChecklist bilingual SSR (#12290)', () => {
  it('renders VI and EN checklists with aria-live="polite", >= 44px tap targets, and soft warnings', () => {
    const report = buildSendPreflightChecks({
      signers: [
        {
          id: 's1',
          name: 'Nguyen A',
          email: null,
          signerRole: 'signer',
          deliveryMode: 'link',
        },
      ],
      fields: [{ signerId: 's1', fieldType: 'signature' }],
      expiresAt: null,
      deposit: {
        amountMode: 'formula',
        depositPercent: 30,
        formulaFieldKey: 'total_value',
        dueDays: 5,
      },
      nowMs: NOW_MS,
    });

    const viHtml = renderLocale(
      <SignSendPreflightChecklist report={report} onJumpToFix={() => {}} />,
      'vi',
    );
    expect(viHtml).toContain('Kiểm tra nhanh trước khi gửi');
    expect(viHtml).toContain('aria-live="polite"');
    expect(viHtml).toContain('2 lưu ý');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('Zalo');
    expect(viHtml).toContain('30%');

    const enHtml = renderLocale(
      <SignSendPreflightChecklist report={report} onJumpToFix={() => {}} />,
      'en',
    );
    expect(enHtml).toContain('Pre-send quick check');
    expect(enHtml).toContain('2 warnings');
    expect(enHtml).toContain('privately 1-to-1');
    expect(enHtml).toContain('30% of contract value');
  });
});

describe('SignSendPreflightChecklist mounted DOM interaction (#12290)', () => {
  let harness: ReturnType<typeof createScopedDomHarness> | null = null;

  afterEach(async () => {
    if (harness) {
      await harness.teardownScopedDom();
      harness = null;
    }
    vi.restoreAllMocks();
  });

  it('invokes onJumpToFix with the exact target when clicking 1-click fix buttons for blockers and warnings', async () => {
    harness = createScopedDomHarness();
    const body = harness.installScopedDom();

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    const jumped: SendPreflightJumpTarget[] = [];
    const report = buildSendPreflightChecks({
      signers: [
        {
          id: 's1',
          name: 'Tran Van C',
          email: '',
          signerRole: 'signer',
          deliveryMode: 'email',
        },
      ],
      fields: [],
      expiresAt: null,
      nowMs: NOW_MS,
    });

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <SignSendPreflightChecklist
            report={report}
            onJumpToFix={(target) => {
              jumped.push(target);
            }}
          />
        </IntlProvider>,
      );
    });

    const liveEl = byTestId(container, 'sign-send-preflight-live');
    expect(liveEl?.getAttribute('aria-live')).toBe('polite');
    expect(liveEl?.textContent).toContain('2 mục bắt buộc');

    const fixFieldBtn = byTestId(container, 'sign-send-preflight-jump-SIGNER_MISSING_FIELD');
    expect(fixFieldBtn).not.toBeNull();
    expect(fixFieldBtn?.getAttribute('class')).toContain('min-h-11');

    const fixEmailBtn = byTestId(container, 'sign-send-preflight-jump-EMAIL_MODE_MISSING_EMAIL');
    expect(fixEmailBtn).not.toBeNull();

    const reviewExpiryBtn = byTestId(container, 'sign-send-preflight-jump-NO_EXPIRY_SET');
    expect(reviewExpiryBtn).not.toBeNull();

    await act(async () => {
      fixFieldBtn?.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      fixEmailBtn?.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      reviewExpiryBtn?.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });

    expect(jumped).toEqual([
      { focusSection: 'fields', signerId: 's1' },
      { focusSection: 'signers', signerId: 's1' },
      { focusSection: 'meta' },
    ]);
  });
});
