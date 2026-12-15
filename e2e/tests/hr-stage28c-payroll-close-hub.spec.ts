// SPDX-License-Identifier: AGPL-3.0-only
// Stage 28C (S28C-3, #9007): End-to-end Playwright suite for Unified /hr/payroll Monthly Payroll Close Hub
// (S28C-1 #9005, S28C-2 #9006): 6-gate close progression, presence-only bank readiness (zero raw sealed PII),
// zero-PII Ly pre-disbursement audit + audit_event persistence, reload persistence, month switcher & 1-click
// Hub navigation, non-manager 403 RBAC isolation, and Desktop (1440x900) & Mobile (375x812) WCAG 2.2 AA audit.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { Decimal } from 'decimal.js';
import { exec, sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';
import { nextTotp } from '../lib/totp.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

const RAW_CCCD_A = '079000000011';
const RAW_BANK_A = '123456789012';
const RAW_BHXH_A = '7900000001';
const RAW_CCCD_B = '079000000022';

interface RunSheetFigures {
  gross: string;
  employeeInsurance: string;
  employerInsurance: string;
  unionFee: string;
  taxableIncome: string;
  pit: string;
  net: string;
  employerCost: string;
}

interface RunSheetLine {
  id: string;
  employeeId: string;
  status: string;
  figures: RunSheetFigures | null;
}

interface RunSheetPayload {
  fingerprint: string;
  totals: RunSheetFigures;
  lines: RunSheetLine[];
}

function vietnamTodayIso(): string {
  return new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
}

function previousMonthOf(ym: string): string {
  const [yStr, mStr] = ym.split('-');
  let year = Number(yStr);
  let month = Number(mStr) - 1;
  if (month < 1) {
    month = 12;
    year -= 1;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
}

function resolveTargetMonths(): { targetMonth: string; emptyMonth: string; priorYear: number } {
  const currentMonth = vietnamTodayIso().slice(0, 7);
  // Keep 2026-09 / 2026-08 whenever both remain inside buildCloseHubMonthOptions' 12-month window.
  const targetMonth =
    currentMonth >= '2026-09' && currentMonth <= '2027-07'
      ? '2026-09'
      : currentMonth >= '2026-07'
        ? currentMonth
        : '2026-09';
  const emptyMonth = previousMonthOf(targetMonth);
  const priorYear = Number(targetMonth.slice(0, 4)) - 1;
  return { targetMonth, emptyMonth, priorYear };
}

function formatVnd(value: string): string {
  const normalized = new Decimal(value).toFixed();
  return new Intl.NumberFormat('vi-VN', {
    style: 'currency',
    currency: 'VND',
    minimumFractionDigits: 0,
    maximumFractionDigits: 4,
  })
    .format(normalized as `${number}`)
    .replace(/\u00A0/g, ' ');
}

function errorCodeOf(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  if (typeof record.code === 'string') return record.code;
  if (record.json && typeof record.json === 'object') {
    const nested = (record.json as Record<string, unknown>).code;
    if (typeof nested === 'string') return nested;
  }
  return null;
}

async function enrollTotp(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Bật xác thực hai lớp' }).click();
  const secret = (await page.getByLabel('Khóa thiết lập').textContent())?.trim() ?? '';
  if (!secret) throw new Error('Expected non-empty TOTP setup key');
  const { code } = await nextTotp(secret);
  await page.getByLabel('Mã xác thực').fill(code);
  await page.getByRole('button', { name: 'Xác nhận', exact: true }).click();
}

async function requireAccessToken(page: Page): Promise<string> {
  const session = await storedSession(page);
  if (!session?.access_token) throw new Error('Expected active browser session with access_token');
  return session.access_token;
}

async function postRpc(
  request: APIRequestContext,
  path: string,
  token: string,
  slug: string | null,
  input: unknown,
): Promise<{ status: number; text: string; json: unknown }> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  };
  if (slug) headers['x-ludy-org'] = slug;
  const response = await request.post(`/api/rpc/${path}`, {
    headers,
    data: { json: input },
  });
  const text = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status(), text, json };
}

function promoteRunApproved(
  orgId: string,
  runId: string,
  approvedBy: string,
  sheet: RunSheetPayload,
): void {
  const approvalJson = JSON.stringify({
    fingerprint: sheet.fingerprint,
    totals: sheet.totals,
    rules: [],
    flaggedLines: 0,
    flagsAccepted: true,
    lines: sheet.lines.length,
  });
  exec(
    `UPDATE ludy_hr.payroll_run
        SET status = 'approved',
            approved_by = :'approvedBy'::uuid,
            approved_at = now(),
            approval = :'approvalJson'::jsonb
      WHERE org_id = :'orgId'::uuid
        AND id = :'runId'::uuid`,
    { orgId, runId, approvedBy, approvalJson },
  );
}

async function assertAllHubControlsMinTouchTarget(
  hub: Locator,
  label: string,
  minSize = 44,
): Promise<void> {
  const controls = hub.locator('button:visible, select:visible, a:visible');
  const count = await controls.count();
  expect(count, `${label} should render interactive Hub controls`).toBeGreaterThanOrEqual(8);
  for (let i = 0; i < count; i += 1) {
    const control = controls.nth(i);
    const testId = (await control.getAttribute('data-testid')) ?? `control-${i}`;
    await expect(control, `${label} ${testId} should be visible`).toBeVisible();
    const box = await control.boundingBox();
    expect(box?.height ?? 0, `${label} ${testId} height >= ${minSize}px`).toBeGreaterThanOrEqual(
      minSize,
    );
    expect(box?.width ?? 0, `${label} ${testId} width >= ${minSize}px`).toBeGreaterThanOrEqual(
      minSize,
    );
  }
}

async function scanContainerA11y(page: Page, testId: string, label: string): Promise<string[]> {
  const problems: string[] = [];
  const widths = await page.evaluate((id) => {
    const el = document.querySelector(`[data-testid="${id}"]`);
    return {
      docScroll: document.documentElement.scrollWidth,
      docClient: document.documentElement.clientWidth,
      elScroll: el ? el.scrollWidth : 0,
      elClient: el ? el.clientWidth : 0,
    };
  }, testId);
  if (widths.docScroll > widths.docClient + 1) {
    problems.push(
      `${label}: document overflows sideways (${widths.docScroll}px in ${widths.docClient}px)`,
    );
  }
  if (widths.elClient > 0 && widths.elScroll > widths.elClient + 1) {
    problems.push(
      `${label}: panel overflows sideways (${widths.elScroll}px in ${widths.elClient}px)`,
    );
  }
  await page.evaluate(async (id) => {
    const el = document.querySelector(`[data-testid="${id}"]`);
    if (!el) return;
    const anims = el.getAnimations({ subtree: true });
    await Promise.allSettled(anims.map((a) => a.finished));
  }, testId);
  const scan = await new AxeBuilder({ page })
    .include(`[data-testid="${testId}"]`)
    .withTags(WCAG_TAGS)
    .analyze();
  for (const v of scan.violations.filter((x) => x.impact === 'serious' || x.impact === 'critical')) {
    problems.push(
      `${label}: ${v.impact} ${v.id} on ${v.nodes.map((n) => n.target.join(' ')).slice(0, 3).join(', ')}`,
    );
  }
  return problems;
}

function assertZeroForbiddenTerms(
  serialized: string,
  forbiddenTerms: readonly string[],
  label: string,
): void {
  const normalized = serialized.replace(/\u00A0/g, ' ').toLowerCase();
  for (const term of forbiddenTerms) {
    const normalizedTerm = term.replace(/\u00A0/g, ' ').toLowerCase();
    expect(normalized, `${label} must not leak "${term}"`).not.toContain(normalizedTerm);
  }
}

test('Stage 28C Unified /hr/payroll Monthly Payroll Close Hub, Ly Audit, RBAC Isolation & Desktop/375px WCAG 2.2 AA', async ({
  page,
  browser,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(`ownerPage: ${err.message}`));

  const { targetMonth, emptyMonth, priorYear } = resolveTargetMonths();
  const ownerEmail = newEmail('hr-s28c-owner');
  const memberEmail = newEmail('hr-s28c-member');
  const empAName = 'Nguyễn Văn An S28C';
  const empBName = 'Trần Thị Bình S28C';
  const orgName = 'Công ty TNHH Minh Khai S28C';

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, orgName);
  const origin = new URL(page.url()).origin;

  // Enroll TOTP on owner so R3 org/invite step-up succeeds on the live Docker stack
  await page.goto(`/${slug}/settings/security`);
  await enrollTotp(page);
  await expect(page.getByText('Đang bật')).toBeVisible();
  const ownerToken = await requireAccessToken(page);

  let orgId = '';
  let ownerUserId = '';
  let memberUserId = '';
  let memberToken = '';
  let empAId = '';
  let empBId = '';
  let runId = '';
  let targetSheet: RunSheetPayload = {
    fingerprint: '',
    totals: {
      gross: '0',
      employeeInsurance: '0',
      employerInsurance: '0',
      unionFee: '0',
      taxableIncome: '0',
      pit: '0',
      net: '0',
      employerCost: '0',
    },
    lines: [],
  };

  const memberCtx = await browser.newContext({
    baseURL: origin,
    viewport: { width: 1440, height: 900 },
  });
  const memberPage = await memberCtx.newPage();
  memberPage.on('pageerror', (err) => pageErrors.push(`memberPage: ${err.message}`));

  try {
    await test.step('0. Seed isolated org with owner + member, 2 active employees (sealed vs missing bank), draft run & pending leave', async () => {
      const tenantRows = sql<{ org_id: string }>(
        `SELECT org_id FROM ludy_kernel.tenant WHERE slug = :'slug'`,
        { slug },
      );
      orgId = tenantRows[0]?.org_id ?? '';
      expect(orgId).not.toBe('');

      const orgRes = await postRpc(page.request, 'org/get', ownerToken, slug, {});
      expect(orgRes.status, `org/get failed: ${orgRes.text}`).toBe(200);
      const initialMembers = (
        orgRes.json as { json: { members: Array<{ userId: string; email: string }> } }
      ).json.members;
      ownerUserId =
        initialMembers.find((m) => m.email === ownerEmail)?.userId ??
        initialMembers[0]?.userId ??
        '';
      expect(ownerUserId).not.toBe('');

      // Invite and onboard non-manager member account
      const inviteRes = await postRpc(page.request, 'org/invite', ownerToken, slug, {
        email: memberEmail,
        role: 'member',
      });
      expect(inviteRes.status, `org/invite member failed: ${inviteRes.text}`).toBe(200);
      const inviteToken =
        (inviteRes.json as { json: { acceptPath: string } }).json.acceptPath.split('#')[1] ?? '';
      expect(inviteToken).not.toBe('');

      await signInNewUser(memberPage, memberEmail);
      memberToken = await requireAccessToken(memberPage);
      const acceptRes = await postRpc(memberPage.request, 'invites/accept', memberToken, null, {
        token: inviteToken,
      });
      expect(acceptRes.status, `invites/accept member failed: ${acceptRes.text}`).toBe(200);

      const orgAfterInvite = await postRpc(page.request, 'org/get', ownerToken, slug, {});
      expect(orgAfterInvite.status).toBe(200);
      const membersAfter = (
        orgAfterInvite.json as { json: { members: Array<{ userId: string; email: string }> } }
      ).json.members;
      memberUserId = membersAfter.find((m) => m.email === memberEmail)?.userId ?? '';
      expect(memberUserId).not.toBe('');

      // Employee A: WITH sealed CCCD, BHXH number, and bank account
      const addEmpA = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
        displayName: empAName,
        jobTitle: 'Kế toán trưởng S28C',
        identityNumber: RAW_CCCD_A,
        insuranceNumber: RAW_BHXH_A,
        bankCode: 'VCB',
        accountNumber: RAW_BANK_A,
        employment: {
          effectiveFrom: `${priorYear}-01-01`,
          contractType: 'indefinite',
          region: 'I',
          baseWage: '22000000',
          payFunction: 'admin',
        },
      });
      expect(addEmpA.status, `add empA failed: ${addEmpA.text}`).toBe(200);
      empAId = (addEmpA.json as { json: { employeeId: string } }).json.employeeId;
      expect(empAId).not.toBe('');

      // Employee B: WITHOUT bank account or BHXH number (`bank_account_sealed IS NULL`)
      const addEmpB = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
        displayName: empBName,
        jobTitle: 'Chuyên viên Kinh doanh S28C',
        identityNumber: RAW_CCCD_B,
        employment: {
          effectiveFrom: `${priorYear}-01-01`,
          contractType: 'indefinite',
          region: 'I',
          baseWage: '14000000',
          payFunction: 'sales',
        },
      });
      expect(addEmpB.status, `add empB failed: ${addEmpB.text}`).toBe(200);
      empBId = (addEmpB.json as { json: { employeeId: string } }).json.employeeId;
      expect(empBId).not.toBe('');

      const linkMember = await postRpc(
        page.request,
        'hr/payroll/employees/linkMember',
        ownerToken,
        slug,
        {
          employeeId: empBId,
          userId: memberUserId,
        },
      );
      expect(linkMember.status, `linkMember failed: ${linkMember.text}`).toBe(200);

      // Open draft payroll run for targetMonth (>= 2026-07)
      const openRun = await postRpc(page.request, 'hr/payroll/runs/open', ownerToken, slug, {
        month: targetMonth,
      });
      expect(openRun.status, `open ${targetMonth} run failed: ${openRun.text}`).toBe(200);
      runId = (openRun.json as { json: { runId: string } }).json.runId;
      expect(runId).not.toBe('');

      const sheetRes = await postRpc(page.request, 'hr/payroll/runs/sheet', ownerToken, slug, {
        runId,
      });
      expect(sheetRes.status, `sheet ${targetMonth} failed: ${sheetRes.text}`).toBe(200);
      targetSheet = (sheetRes.json as { json: RunSheetPayload }).json;
      expect(targetSheet.lines).toHaveLength(2);
      for (const line of targetSheet.lines) {
        expect(line.status).toBe('calculated');
        expect(line.figures).not.toBeNull();
      }

      // Seed 1 pending leave request overlapping targetMonth so preclose_inputs shows real pending count
      const leaveRes = await postRpc(memberPage.request, 'hr/self/leave/submit', memberToken, slug, {
        startOn: `${targetMonth}-10`,
        endOn: `${targetMonth}-10`,
        kind: 'annual_leave',
        days: '1',
        reason: 'Xin nghỉ phép kiểm tra cổng chốt lương S28C',
      });
      expect(leaveRes.status, `hr/self/leave/submit failed: ${leaveRes.text}`).toBe(200);
    });

    const expectedGross = targetSheet.totals.gross;
    const expectedNet = targetSheet.totals.net;
    const expectedEmpIns = targetSheet.totals.employeeInsurance;
    const expectedPit = targetSheet.totals.pit;
    const expectedEmployerCost = targetSheet.totals.employerCost;

    const zeroPiiForbiddenTerms = [
      RAW_CCCD_A,
      RAW_BANK_A,
      RAW_BHXH_A,
      RAW_CCCD_B,
      empAName,
      empBName,
      empAId,
      empBId,
      runId,
    ];

    const lyZeroAmountForbiddenTerms = [
      ...zeroPiiForbiddenTerms,
      orgName,
      'Minh Khai',
      '22.000.000',
      '22000000',
      '14.000.000',
      '14000000',
      '36.000.000',
      '36000000',
      new Decimal(expectedGross).toFixed(0),
      formatVnd(expectedGross).replace(/ ₫$/, ''),
      new Decimal(expectedNet).toFixed(0),
      formatVnd(expectedNet).replace(/ ₫$/, ''),
      new Decimal(expectedEmployerCost).toFixed(0),
      formatVnd(expectedEmployerCost).replace(/ ₫$/, ''),
      new Decimal(expectedEmpIns).toFixed(0),
      formatVnd(expectedEmpIns).replace(/ ₫$/, ''),
      new Decimal(expectedPit).toFixed(0),
      formatVnd(expectedPit).replace(/ ₫$/, ''),
    ];

    await test.step('1. Manager on /hr/payroll (1440x900): 6-gate statuses, progressbar, KPI figures & presence-only bank readiness', async () => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`/${slug}/hr/payroll`);

      const hub = page.getByTestId('hr-payroll-close-hub-panel');
      await expect(hub).toBeVisible();
      await expect(hub).toContainText('Trung tâm chốt lương tháng');

      await hub.getByTestId('hr-payroll-close-hub-month').selectOption(targetMonth);
      await expect(hub.getByTestId('hr-payroll-close-hub-kpi-gross')).toContainText(
        formatVnd(expectedGross),
      );

      // Overall verdict, progressbar, and blocking/warning counters
      await expect(hub.getByTestId('hr-payroll-close-hub-status')).toHaveText('Đang bị chặn');
      await expect(hub).toContainText('0/6 cổng đạt (0%)');
      await expect(hub).toContainText('2 mục chặn');
      await expect(hub).toContainText('3 lưu ý');

      const progressBar = hub.getByTestId('hr-payroll-close-hub-progressbar');
      await expect(progressBar).toHaveAttribute('role', 'progressbar');
      await expect(progressBar).toHaveAttribute('aria-valuenow', '0');
      await expect(progressBar).toHaveAttribute('aria-valuemin', '0');
      await expect(progressBar).toHaveAttribute('aria-valuemax', '100');

      // 4 exact decimal KPI cards
      await expect(hub.getByTestId('hr-payroll-close-hub-kpi-gross')).toContainText(
        '2 nhân sự (Nháp)',
      );
      const netKpi = hub.getByTestId('hr-payroll-close-hub-kpi-net');
      await expect(netKpi).toContainText(formatVnd(expectedNet));
      await expect(netKpi).toContainText(formatVnd(expectedEmpIns));
      await expect(netKpi).toContainText(formatVnd(expectedPit));
      await expect(hub.getByTestId('hr-payroll-close-hub-kpi-employer-cost')).toContainText(
        formatVnd(expectedEmployerCost),
      );
      const deltasKpi = hub.getByTestId('hr-payroll-close-hub-kpi-deltas');
      await expect(deltasKpi).toContainText(`GL: ${formatVnd('0')}`);
      await expect(deltasKpi).toContainText(`C12: ${formatVnd('0')}`);

      // All 6 close gates in hr-payroll-close-hub-steps
      const steps = hub.getByTestId('hr-payroll-close-hub-steps');
      await expect(steps.getByTestId('hr-payroll-close-hub-step-status-run_approval')).toHaveText(
        'Bị chặn',
      );
      await expect(steps.getByTestId('hr-payroll-close-hub-step-run_approval')).toContainText(
        'Trạng thái: Nháp',
      );
      await expect(steps.getByTestId('hr-payroll-close-hub-step-run_approval')).toContainText(
        'Nhân sự: 2',
      );

      await expect(
        steps.getByTestId('hr-payroll-close-hub-step-status-preclose_inputs'),
      ).toHaveText('Bị chặn');
      await expect(steps.getByTestId('hr-payroll-close-hub-step-preclose_inputs')).toContainText(
        'Đơn nghỉ chờ: 1',
      );
      await expect(steps.getByTestId('hr-payroll-close-hub-step-preclose_inputs')).toContainText(
        'Bảng công: Chưa mở kỳ công',
      );

      await expect(steps.getByTestId('hr-payroll-close-hub-step-status-gl_reconcile')).toHaveText(
        'Chờ',
      );
      await expect(steps.getByTestId('hr-payroll-close-hub-step-gl_reconcile')).toContainText(
        'GL: Chờ duyệt lương',
      );

      await expect(steps.getByTestId('hr-payroll-close-hub-step-status-bhxh_c12')).toHaveText(
        'Chờ',
      );
      await expect(steps.getByTestId('hr-payroll-close-hub-step-bhxh_c12')).toContainText(
        'Thiếu mã BHXH: 1',
      );

      await expect(
        steps.getByTestId('hr-payroll-close-hub-step-status-disbursement_bank'),
      ).toHaveText('Lưu ý');
      await expect(
        steps.getByTestId('hr-payroll-close-hub-step-disbursement_bank'),
      ).toContainText('Đủ TK ngân hàng: 1/2');
      await expect(
        steps.getByTestId('hr-payroll-close-hub-step-disbursement_bank'),
      ).toContainText('Thiếu TK ngân hàng: 1');

      await expect(
        steps.getByTestId('hr-payroll-close-hub-step-status-payslip_delivery'),
      ).toHaveText('Chờ');
      await expect(
        steps.getByTestId('hr-payroll-close-hub-step-payslip_delivery'),
      ).toContainText('Đã phát hành: 0');

      const hubText = (await hub.textContent()) ?? '';
      assertZeroForbiddenTerms(hubText, zeroPiiForbiddenTerms, 'Close Hub DOM (draft)');
    });

    await test.step('2. Ly pre-disbursement audit renders cleanly with zero-PII audit_event persisted', async () => {
      const hub = page.getByTestId('hr-payroll-close-hub-panel');

      await expect(hub.getByTestId('hr-payroll-close-hub-privacy-badge')).toContainText(
        '0 tên, 0 số TK, 0 lương cá nhân',
      );
      await expect(hub.getByTestId('hr-payroll-close-hub-human-notice')).toContainText(
        'Con người duyệt kỳ lương và lệnh chi',
      );

      await hub.getByTestId('hr-payroll-close-hub-ly-audit').click();
      await expect(hub.getByTestId('hr-payroll-close-hub-ly-error')).toHaveCount(0);

      const lyResult = hub.getByTestId('hr-payroll-close-hub-ly-result');
      await expect(lyResult).toBeVisible();
      await expect(lyResult.getByTestId('hr-payroll-close-hub-ly-mode')).toHaveText(
        /^(AI đang tắt \(bản chuẩn xác\)|Cộng sự AI Ly|Hết hạn mức AI \(bản chuẩn xác\)|Bản chuẩn xác dự phòng)$/,
      );
      await expect(lyResult).toContainText(targetMonth);

      const lyText = (await lyResult.textContent()) ?? '';
      expect(lyText).not.toMatch(/[\u2013\u2014]/);
      assertZeroForbiddenTerms(lyText, lyZeroAmountForbiddenTerms, 'Ly pre-disbursement audit DOM');

      const auditRows = sql<{ detail: Record<string, unknown> }>(
        `SELECT detail
           FROM ludy_kernel.audit_event
          WHERE org_id = :'orgId'::uuid
            AND command = 'hr.payroll.close_hub.ai_audit'
            AND outcome = 'ok'
          ORDER BY id DESC
          LIMIT 5`,
        { orgId },
      );
      expect(auditRows.length).toBeGreaterThanOrEqual(1);
      expect(auditRows[0]?.detail).toMatchObject({
        month: targetMonth,
        overallStatus: 'blocked',
      });
      assertZeroForbiddenTerms(
        JSON.stringify(auditRows),
        lyZeroAmountForbiddenTerms,
        'audit_event hr.payroll.close_hub.ai_audit',
      );
    });

    await test.step('3. Approve payroll run & publish payslips -> reload persistence updates Close Hub gates & readinessPct', async () => {
      promoteRunApproved(orgId, runId, ownerUserId, targetSheet);

      const publishRes = await postRpc(
        page.request,
        'hr/payroll/payslips/publish',
        ownerToken,
        slug,
        { runId },
      );
      expect(publishRes.status, `hr/payroll/payslips/publish failed: ${publishRes.text}`).toBe(200);

      await page.reload();

      const hub = page.getByTestId('hr-payroll-close-hub-panel');
      await expect(hub).toBeVisible();
      await hub.getByTestId('hr-payroll-close-hub-month').selectOption(targetMonth);

      await expect(hub.getByTestId('hr-payroll-close-hub-step-status-run_approval')).toHaveText(
        'Đạt',
      );
      await expect(hub.getByTestId('hr-payroll-close-hub-step-run_approval')).toContainText(
        'Trạng thái: Đã duyệt',
      );
      await expect(hub.getByTestId('hr-payroll-close-hub-step-status-payslip_delivery')).toHaveText(
        'Đạt',
      );
      await expect(hub.getByTestId('hr-payroll-close-hub-step-payslip_delivery')).toContainText(
        'Đã phát hành: 2',
      );

      // With approved run, missing bank account escalates disbursement_bank gate to blocked (1/2 ready, 1 missing)
      await expect(
        hub.getByTestId('hr-payroll-close-hub-step-status-disbursement_bank'),
      ).toHaveText('Bị chặn');
      await expect(hub.getByTestId('hr-payroll-close-hub-step-disbursement_bank')).toContainText(
        'Đủ TK ngân hàng: 1/2',
      );
      await expect(hub.getByTestId('hr-payroll-close-hub-step-disbursement_bank')).toContainText(
        'Thiếu TK ngân hàng: 1',
      );

      await expect(hub.getByTestId('hr-payroll-close-hub-step-status-gl_reconcile')).toHaveText(
        'Bị chặn',
      );
      await expect(hub.getByTestId('hr-payroll-close-hub-step-gl_reconcile')).toContainText(
        'GL: Chưa ghi sổ',
      );
      await expect(hub.getByTestId('hr-payroll-close-hub-step-status-bhxh_c12')).toHaveText(
        'Lưu ý',
      );
      await expect(hub.getByTestId('hr-payroll-close-hub-step-bhxh_c12')).toContainText(
        'BHXH: Chưa nạp C12',
      );

      // 2 of 6 gates done -> readinessPct rises persistently from 0% to 33%
      await expect(hub).toContainText('2/6 cổng đạt (33%)');
      await expect(hub.getByTestId('hr-payroll-close-hub-progressbar')).toHaveAttribute(
        'aria-valuenow',
        '33',
      );

      const hubText = (await hub.textContent()) ?? '';
      assertZeroForbiddenTerms(hubText, zeroPiiForbiddenTerms, 'Close Hub DOM (approved)');
    });

    await test.step('4. Month switcher missing-run state & 1-click Hub navigation across local anchors and cross-route links', async () => {
      const hub = page.getByTestId('hr-payroll-close-hub-panel');
      const monthSelect = hub.getByTestId('hr-payroll-close-hub-month');

      // Switch to emptyMonth -> clean missing-run state
      await monthSelect.selectOption(emptyMonth);
      await expect(hub.getByTestId('hr-payroll-close-hub-step-run_approval')).toContainText(
        'Trạng thái: Chưa tạo kỳ',
      );
      await expect(hub.getByTestId('hr-payroll-close-hub-progressbar')).toHaveAttribute(
        'aria-valuenow',
        '0',
      );
      await expect(hub.getByTestId('hr-payroll-close-hub-kpi-gross')).toContainText(
        formatVnd('0'),
      );
      await expect(hub.getByTestId('hr-payroll-close-hub-kpi-gross')).toContainText(
        '0 nhân sự (Chưa tạo kỳ)',
      );
      await expect(hub.getByTestId('hr-payroll-close-hub-step-action-run_approval')).toHaveText(
        'Mở kỳ lương',
      );
      await expect(hub.getByTestId('hr-payroll-close-hub-ly-result')).toHaveCount(0);

      // Switch back to targetMonth -> restores approved 33% state
      await monthSelect.selectOption(targetMonth);
      await expect(hub.getByTestId('hr-payroll-close-hub-step-status-run_approval')).toHaveText(
        'Đạt',
      );
      await expect(hub.getByTestId('hr-payroll-close-hub-progressbar')).toHaveAttribute(
        'aria-valuenow',
        '33',
      );
      await expect(hub.getByTestId('hr-payroll-close-hub-step-action-run_approval')).toHaveText(
        'Mở bảng lương',
      );

      // Cross-route step links carry valid route + section anchor hrefs
      await expect(
        hub.getByTestId('hr-payroll-close-hub-step-action-preclose_inputs'),
      ).toHaveAttribute('href', `/${slug}/hr/attendance#hr-attendance-tabpanel-approvals`);
      await expect(hub.getByTestId('hr-payroll-close-hub-step-action-bhxh_c12')).toHaveAttribute(
        'href',
        `/${slug}/hr/declarations#hr-declarations-bhxh`,
      );

      // Local 1-click jumps open the payroll sheet and focus target sections cleanly
      await hub.getByTestId('hr-payroll-close-hub-step-action-run_approval').click();
      await expect(page.getByTestId('hr-sheet-title')).toContainText(targetMonth);
      await expect(page.locator('#hr-payroll-sheet')).toBeFocused();

      await hub.getByTestId('hr-payroll-close-hub-step-action-gl_reconcile').click();
      await expect(page.locator('#hr-payroll-gl-reconcile')).toBeVisible();
      await expect(page.locator('#hr-payroll-gl-reconcile')).toBeFocused();

      await hub.getByTestId('hr-payroll-close-hub-step-action-disbursement_bank').click();
      await expect(page.locator('#hr-payroll-disbursement')).toBeVisible();
      await expect(page.locator('#hr-payroll-disbursement')).toBeFocused();

      await hub.getByTestId('hr-payroll-close-hub-step-action-payslip_delivery').click();
      await expect(page.locator('#hr-payroll-payslips')).toBeVisible();
      await expect(page.locator('#hr-payroll-payslips')).toBeFocused();

      // Cross-route navigation to /hr/declarations#hr-declarations-bhxh
      await hub.getByTestId('hr-payroll-close-hub-step-action-bhxh_c12').click();
      await expect(page).toHaveURL(new RegExp(`/${slug}/hr/declarations#hr-declarations-bhxh$`));
      await expect(page.locator('#hr-declarations-bhxh')).toBeVisible();

      // Return to /hr/payroll and verify cross-route navigation to /hr/attendance#hr-attendance-tabpanel-approvals
      await page.goto(`/${slug}/hr/payroll`);
      const returnedHub = page.getByTestId('hr-payroll-close-hub-panel');
      await expect(returnedHub).toBeVisible();
      await returnedHub.getByTestId('hr-payroll-close-hub-month').selectOption(targetMonth);
      await expect(
        returnedHub.getByTestId('hr-payroll-close-hub-step-action-preclose_inputs'),
      ).toHaveAttribute('href', `/${slug}/hr/attendance#hr-attendance-tabpanel-approvals`);
      await returnedHub.getByTestId('hr-payroll-close-hub-step-action-preclose_inputs').click();
      await expect(page).toHaveURL(
        new RegExp(`/${slug}/hr/attendance#hr-attendance-tabpanel-approvals$`),
      );
      await expect(page.locator('#hr-attendance-tabpanel-approvals')).toBeVisible();
    });

    await test.step('5. Non-manager (member) RBAC 403 isolation on Close Hub RPCs and /hr/payroll route', async () => {
      const readRes = await postRpc(
        memberPage.request,
        'hr/payroll/closeHub/read',
        memberToken,
        slug,
        { month: targetMonth },
      );
      expect(readRes.status).toBe(403);
      expect(errorCodeOf(readRes.json)).toBe('FORBIDDEN');
      assertZeroForbiddenTerms(
        readRes.text,
        [...zeroPiiForbiddenTerms, expectedGross, expectedNet],
        'member closeHub/read 403 response',
      );

      const aiStatusRes = await postRpc(
        memberPage.request,
        'hr/payroll/closeHub/aiStatus',
        memberToken,
        slug,
        {},
      );
      expect(aiStatusRes.status).toBe(403);
      expect(errorCodeOf(aiStatusRes.json)).toBe('FORBIDDEN');

      const auditRes = await postRpc(
        memberPage.request,
        'hr/payroll/closeHub/audit',
        memberToken,
        slug,
        { month: targetMonth, lang: 'vi', withAi: false },
      );
      expect(auditRes.status).toBe(403);
      expect(errorCodeOf(auditRes.json)).toBe('FORBIDDEN');
      assertZeroForbiddenTerms(
        auditRes.text,
        [...zeroPiiForbiddenTerms, expectedGross, expectedNet],
        'member closeHub/audit 403 response',
      );

      await memberPage.goto(`/${slug}/hr/payroll`);
      await expect(memberPage.getByRole('alert').first()).toBeVisible();
      await expect(memberPage.getByTestId('hr-payroll-close-hub-kpis')).toHaveCount(0);
      await expect(memberPage.getByTestId('hr-payroll-close-hub-steps')).toHaveCount(0);
      const memberMainText = (await memberPage.locator('main').textContent()) ?? '';
      assertZeroForbiddenTerms(
        memberMainText,
        [...zeroPiiForbiddenTerms, formatVnd(expectedGross), formatVnd(expectedNet)],
        'member /hr/payroll main view',
      );
    });

    await test.step('6. WCAG 2.2 AA AxeBuilder audit on Desktop (1440x900) & Mobile (375x812) + >= 44x44px touch targets', async () => {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`/${slug}/hr/payroll`);

      const hub = page.getByTestId('hr-payroll-close-hub-panel');
      await expect(hub).toBeVisible();
      await hub.getByTestId('hr-payroll-close-hub-month').selectOption(targetMonth);
      await expect(hub.getByTestId('hr-payroll-close-hub-step-status-run_approval')).toHaveText(
        'Đạt',
      );

      // Expand Ly pre-disbursement audit box so full interactive Hub surface is audited
      await hub.getByTestId('hr-payroll-close-hub-ly-audit').click();
      await expect(hub.getByTestId('hr-payroll-close-hub-ly-result')).toBeVisible();

      expect(
        await scanContainerA11y(
          page,
          'hr-payroll-close-hub-panel',
          'desktop 1440px Monthly Payroll Close Hub',
        ),
      ).toEqual([]);

      // Mobile 375x812: zero horizontal overflow, >= 44x44px touch targets on all Hub controls, and WCAG 2.2 AA
      await page.setViewportSize({ width: 375, height: 812 });
      await expect(hub.getByTestId('hr-payroll-close-hub-ly-result')).toBeVisible();
      await assertAllHubControlsMinTouchTarget(hub, 'mobile 375px Monthly Payroll Close Hub');
      expect(
        await scanContainerA11y(
          page,
          'hr-payroll-close-hub-panel',
          'mobile 375px Monthly Payroll Close Hub',
        ),
      ).toEqual([]);
    });
  } finally {
    await memberCtx.close();
  }

  expect(pageErrors).toEqual([]);
});
