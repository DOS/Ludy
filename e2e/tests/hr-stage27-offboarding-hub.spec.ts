// SPDX-License-Identifier: AGPL-3.0-only
// Stage 27 (S27-3, #8652): End-to-end Playwright suite for 1-Click Offboarding Settlement Hub (S27-1, #8650),
// inline Ly blocker explainer (AI off), Atomic Settle-and-Close & 4-Sheet Offboarding Pack .xlsx (S27-2, #8651),
// zero-PII audit_event verification, and Desktop (1280x800) & Mobile (375x812) WCAG 2.2 AA accessibility verification.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import ExcelJS from 'exceljs';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { exec, sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';
import { nextTotp } from '../lib/totp.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const PREV_MONTH = '2026-07';
const TARGET_MONTH = '2026-08';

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

async function approveRunInDb(
  request: APIRequestContext,
  token: string,
  slug: string,
  orgId: string,
  approvedBy: string,
  month: string,
  existingRunId?: string,
): Promise<string> {
  let runId = existingRunId ?? '';
  if (!runId) {
    const openRun = await postRpc(request, 'hr/payroll/runs/open', token, slug, { month });
    expect(openRun.status, `hr/payroll/runs/open (${month}) failed: ${openRun.text}`).toBe(200);
    runId = (openRun.json as { json: { runId: string } }).json.runId;
    expect(runId).not.toBe('');
  }

  const sheetRes = await postRpc(request, 'hr/payroll/runs/sheet', token, slug, { runId });
  expect(sheetRes.status, `hr/payroll/runs/sheet (${month}) failed: ${sheetRes.text}`).toBe(200);
  const sheet = (
    sheetRes.json as {
      json: {
        fingerprint: string;
        totals: Record<string, string>;
        lines: unknown[];
      };
    }
  ).json;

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

  return runId;
}

async function assertMinTouchHeight(locator: Locator, label: string, minHeight = 44): Promise<void> {
  await expect(locator, `${label} should be visible`).toBeVisible();
  const box = await locator.boundingBox();
  expect(box?.height ?? 0, `${label} touch target height >= ${minHeight}px`).toBeGreaterThanOrEqual(minHeight);
}

async function scanPanelA11y(page: Page, testId: string, label: string): Promise<string[]> {
  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    view: window.innerWidth,
  }));
  if (widths.page > widths.view + 1) {
    problems.push(`${label}: scrolls sideways (${widths.page}px in ${widths.view}px)`);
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

function assertZeroForbiddenTerms(serialized: string, forbiddenTerms: readonly string[], label: string): void {
  const lower = serialized.toLowerCase();
  for (const term of forbiddenTerms) {
    expect(lower, `${label} must not leak "${term}"`).not.toContain(term.toLowerCase());
  }
}

test('Stage 27 Offboarding Settlement Hub, Inline Ly Check, Atomic Settle & Close, 4-Sheet .xlsx & 375px WCAG 2.2 AA', async ({
  page,
  browser,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const ownerEmail = newEmail('hr-s27-owner');
  const memberEmail = newEmail('hr-s27-member');

  // Employee 1: formula-injection canary name/title + synthetic checksum-invalid MST/BHXH + clean offboarding.
  const emp1Name = '=SUM(A1:A2)';
  const emp1Title = '=CMD|calc';
  const emp1Cccd = '079090999888';
  const emp1Mst = '8123456790';
  const emp1Bhxh = '8899001122';
  const emp1BankAcc = '001100002222';

  // Employee 2: active offboarding with unreturned asset, pending tasks, open salary advance, missing MST & BHXH.
  const emp2Name = 'Nguyễn Còn Vướng Mắc S27';
  const emp2Title = 'Chuyên viên kinh doanh S27';
  const overrideNote = 'Da ky bien ban bu tru tai san va tam ung vao ky luong cuoi S27';

  const sensitivePii = [
    emp1Name,
    emp1Title,
    emp1Cccd,
    emp1Mst,
    emp1Bhxh,
    emp1BankAcc,
    emp2Name,
    emp2Title,
    overrideNote,
  ];
  const sealedIds = [emp1Cccd, emp1Mst, emp1Bhxh, emp1BankAcc];

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Stage 27 Nghỉ việc');

  await page.goto(`/o/${slug}/settings/security`);
  await enrollTotp(page);
  await expect(page.getByText('Đang bật')).toBeVisible();

  const ownerToken = await requireAccessToken(page);

  let orgId = '';
  let ownerUserId = '';
  let defaultEntityId = '';
  let memberUserId = '';
  let memberToken = '';
  let emp1Id = '';
  let emp2Id = '';
  const issuedCertRefs: string[] = [];

  const memberCtx = await browser.newContext({
    baseURL: new URL(page.url()).origin,
    viewport: { width: 1280, height: 800 },
  });
  const memberPage = await memberCtx.newPage();
  memberPage.on('pageerror', (err) => pageErrors.push(`memberPage: ${err.message}`));

  try {
    await test.step('0. Seed departing employees, linked member advance, asset handover, offboarding tasks & 2026-07/2026-08 payroll runs', async () => {
      const orgRes = await postRpc(page.request, 'org/get', ownerToken, slug, {});
      expect(orgRes.status, `org/get failed: ${orgRes.text}`).toBe(200);
      const members = (orgRes.json as { json: { members: Array<{ userId: string; email: string }> } }).json.members;
      ownerUserId = members.find((m) => m.email === ownerEmail)?.userId ?? members[0]?.userId ?? '';
      expect(ownerUserId).not.toBe('');

      const tenantRows = sql<{ org_id: string }>(
        `SELECT org_id FROM ludy_kernel.tenant WHERE slug = :'slug'`,
        { slug },
      );
      orgId = tenantRows[0]?.org_id ?? '';
      expect(orgId).not.toBe('');

      const entitiesRes = await postRpc(page.request, 'legalEntities/list', ownerToken, slug, {});
      expect(entitiesRes.status, `legalEntities/list failed: ${entitiesRes.text}`).toBe(200);
      const entities = (entitiesRes.json as { json: Array<{ id: string; isDefault: boolean }> }).json;
      defaultEntityId = entities.find((e) => e.isDefault)?.id ?? entities[0]?.id ?? '';
      expect(defaultEntityId).not.toBe('');

      // Invite & onboard a linked member so emp2 can submit a real self-service salary advance via RPC.
      const inviteRes = await postRpc(page.request, 'org/invite', ownerToken, slug, {
        email: memberEmail,
        role: 'member',
      });
      expect(inviteRes.status, `org/invite failed: ${inviteRes.text}`).toBe(200);
      const inviteToken = (inviteRes.json as { json: { acceptPath: string } }).json.acceptPath.split('#')[1] ?? '';
      expect(inviteToken).not.toBe('');

      await signInNewUser(memberPage, memberEmail);
      const preAcceptToken = await requireAccessToken(memberPage);
      const acceptRes = await postRpc(memberPage.request, 'invites/accept', preAcceptToken, null, {
        token: inviteToken,
      });
      expect(acceptRes.status, `invites/accept failed: ${acceptRes.text}`).toBe(200);
      memberToken = await requireAccessToken(memberPage);

      const postOrgRes = await postRpc(page.request, 'org/get', ownerToken, slug, {});
      expect(postOrgRes.status, `org/get after invite failed: ${postOrgRes.text}`).toBe(200);
      const postMembers = (postOrgRes.json as { json: { members: Array<{ userId: string; email: string }> } }).json
        .members;
      memberUserId = postMembers.find((m) => m.email === memberEmail)?.userId ?? '';
      expect(memberUserId).not.toBe('');

      // Employee 1: hired 2025-01-01 with sealed IDs, formula-injection canary name/title.
      const addEmp1 = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
        displayName: emp1Name,
        jobTitle: emp1Title,
        identityNumber: emp1Cccd,
        taxCode: emp1Mst,
        insuranceNumber: emp1Bhxh,
        bankCode: 'VCB',
        accountNumber: emp1BankAcc,
        employment: {
          effectiveFrom: '2025-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '22000000',
          payFunction: 'admin',
        },
      });
      expect(addEmp1.status, `add emp1 failed: ${addEmp1.text}`).toBe(200);
      emp1Id = (addEmp1.json as { json: { employeeId: string } }).json.employeeId;
      expect(emp1Id).not.toBe('');

      // Employee 2: hired 2026-01-01 without MST/BHXH/CCCD.
      const addEmp2 = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
        displayName: emp2Name,
        jobTitle: emp2Title,
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'fixed_term',
          termMonths: 12,
          region: 'I',
          baseWage: '16000000',
          payFunction: 'sales',
        },
      });
      expect(addEmp2.status, `add emp2 failed: ${addEmp2.text}`).toBe(200);
      emp2Id = (addEmp2.json as { json: { employeeId: string } }).json.employeeId;
      expect(emp2Id).not.toBe('');

      const linkRes = await postRpc(page.request, 'hr/payroll/employees/linkMember', ownerToken, slug, {
        employeeId: emp2Id,
        userId: memberUserId,
      });
      expect(linkRes.status, `hr/payroll/employees/linkMember failed: ${linkRes.text}`).toBe(200);

      // Approve 2026-07 payroll run so D02-LT decrease rows have prior-month insured wage history.
      await approveRunInDb(page.request, ownerToken, slug, orgId, ownerUserId, PREV_MONTH);

      // Mark emp1 ended on 2026-08-25 and complete all offboarding tasks.
      const endEmp1 = await postRpc(page.request, 'hr/payroll/employees/end', ownerToken, slug, {
        employeeId: emp1Id,
        endedOn: '2026-08-25',
      });
      expect(endEmp1.status, `hr/payroll/employees/end failed: ${endEmp1.text}`).toBe(200);

      const boot1 = await postRpc(page.request, 'hr/offboarding/bootstrap', ownerToken, slug, {
        employeeId: emp1Id,
        endedOn: '2026-08-25',
      });
      expect(boot1.status, `hr/offboarding/bootstrap emp1 failed: ${boot1.text}`).toBe(200);

      const checklist1 = await postRpc(page.request, 'hr/offboarding/checklist', ownerToken, slug, {
        employeeId: emp1Id,
        endedOn: '2026-08-25',
      });
      expect(checklist1.status, `hr/offboarding/checklist emp1 failed: ${checklist1.text}`).toBe(200);
      const tasks1 = (checklist1.json as { json: { tasks: Array<{ id: string }> } }).json.tasks;
      for (const task of tasks1) {
        const upd = await postRpc(page.request, 'hr/offboarding/updateTask', ownerToken, slug, {
          taskId: task.id,
          status: 'completed',
        });
        expect(upd.status, `hr/offboarding/updateTask emp1 failed: ${upd.text}`).toBe(200);
      }

      // Open 2026-08 draft payroll run, sync emp1 final settlement, submit emp2 self-service salary advance
      // while 2026-08 is still draft (assertDraftOrNoPayrollRun), then approve 2026-08 run.
      const openAug = await postRpc(page.request, 'hr/payroll/runs/open', ownerToken, slug, {
        month: TARGET_MONTH,
      });
      expect(openAug.status, `hr/payroll/runs/open (${TARGET_MONTH}) failed: ${openAug.text}`).toBe(200);
      const augRunId = (openAug.json as { json: { runId: string } }).json.runId;
      expect(augRunId).not.toBe('');

      const syncEmp1 = await postRpc(page.request, 'hr/offboarding/syncFinalSettlement', ownerToken, slug, {
        employeeId: emp1Id,
        payrollRunId: augRunId,
        endedOn: '2026-08-25',
        includeUnusedLeave: true,
        includeSeverance: true,
      });
      expect(syncEmp1.status, `hr/offboarding/syncFinalSettlement emp1 failed: ${syncEmp1.text}`).toBe(200);

      const submitAdvance = await postRpc(memberPage.request, 'hr/self/salaryAdvance/submit', memberToken, slug, {
        month: TARGET_MONTH,
        amount: '2000000',
        reason: 'Tam ung S27',
      });
      expect(submitAdvance.status, `hr/self/salaryAdvance/submit failed: ${submitAdvance.text}`).toBe(200);

      await approveRunInDb(page.request, ownerToken, slug, orgId, ownerUserId, TARGET_MONTH, augRunId);

      // Seed remaining blockers on emp2: unreturned asset and pending offboarding tasks.
      const assignAsset = await postRpc(page.request, 'hr/assets/assign', ownerToken, slug, {
        employeeId: emp2Id,
        assetCode: 'LAP-S27',
        assetName: 'Laptop Dell S27',
        handedOverOn: '2026-01-10',
      });
      expect(assignAsset.status, `hr/assets/assign failed: ${assignAsset.text}`).toBe(200);

      const boot2 = await postRpc(page.request, 'hr/offboarding/bootstrap', ownerToken, slug, {
        employeeId: emp2Id,
        endedOn: '2026-08-28',
      });
      expect(boot2.status, `hr/offboarding/bootstrap emp2 failed: ${boot2.text}`).toBe(200);
    });

    await test.step('1. /hr/employees S27-1 Settlement Hub renders breakdown, blockers, 03/TNCN & D02-LT counts, and zero-PII inline Ly check', async () => {
      await page.goto(`/o/${slug}/hr/employees`);

      const hubPanel = page.getByTestId('hr-offboarding-hub-panel');
      await expect(hubPanel).toBeVisible();

      const hubMonth = hubPanel.getByTestId('hr-offboarding-hub-month');
      await hubMonth.fill(TARGET_MONTH);
      await hubPanel.getByTestId('hr-offboarding-hub-refresh-btn').click();

      await expect(hubPanel.getByTestId('hr-offboarding-hub-cert03-badge')).toHaveText(
        '03/TNCN: đã cấp: 0, sẵn sàng: 1, thiếu MST: 1',
      );
      await expect(hubPanel.getByTestId('hr-offboarding-hub-d02-badge')).toHaveText(
        'D02-LT: sẵn sàng: 1, thiếu BHXH: 1, đã báo giảm: 0',
      );
      await expect(hubPanel.getByTestId('hr-offboarding-hub-kpi-count')).toContainText('2');
      await expect(hubPanel.getByTestId('hr-offboarding-hub-kpi-blocked')).toContainText('1');
      await expect(hubPanel.getByTestId('hr-offboarding-hub-kpi-compliance')).toContainText('2');

      const row1 = hubPanel.getByTestId(`hr-offboarding-hub-row-${emp1Id}`);
      await expect(row1).toContainText(emp1Name);
      await expect(row1).toContainText('Đã nghỉ việc');
      await expect(row1).toContainText('03/TNCN: Đủ điều kiện');
      await expect(row1).toContainText('D02-LT: Sẵn sàng');
      await expect(row1).toContainText('Sẵn sàng quyết toán');
      await expect(row1.locator('[data-label="Phép dư dự tính"]')).toContainText(/\d+\s*ngày/);
      await expect(row1.locator('[data-label="Thực nhận dự kiến"]')).toContainText(/\d{1,3}(\.\d{3})*\s*₫/);

      const row2 = hubPanel.getByTestId(`hr-offboarding-hub-row-${emp2Id}`);
      await expect(row2).toContainText(emp2Name);
      await expect(row2).toContainText('Đang bàn giao');
      await expect(row2).toContainText('03/TNCN: Thiếu MST');
      await expect(row2).toContainText('D02-LT: Thiếu BHXH');
      for (const blockerLabel of [
        'Tài sản chưa trả',
        'Đầu mục chưa xong',
        'Còn tạm ứng mở',
        'Thiếu MST/CCCD',
        'Thiếu số BHXH',
      ]) {
        await expect(row2).toContainText(blockerLabel);
      }
      await expect(row2.locator('[data-label="Phép dư dự tính"]')).toContainText(/\d+\s*ngày/);
      await expect(row2.locator('[data-label="Tạm ứng chưa trừ"]')).toContainText(/2\.000\.000\s*₫/);

      // Trigger inline Ly blocker check (AI off deterministic fallback) and verify zero PII / raw UUIDs.
      await hubPanel.getByTestId('hr-offboarding-hub-explain-btn').click();
      const explainBox = hubPanel.getByTestId('hr-offboarding-hub-explain-box');
      await expect(explainBox).toBeVisible();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(explainBox).toContainText('Chế độ tự động (tắt AI)');
      await expect(explainBox).toContainText(TARGET_MONTH);
      await expect(explainBox).toContainText(
        'Gợi ý từ đồng nghiệp AI Ly chỉ đọc số liệu tổng hợp ẩn danh; con người kiểm tra và phê duyệt mọi khoản chi hoặc chứng từ.',
      );

      const explainText = (await explainBox.textContent()) ?? '';
      assertZeroForbiddenTerms(
        explainText,
        [...sensitivePii, emp1Id, emp2Id, orgId, defaultEntityId],
        'Ly offboarding blocker explain box',
      );

      const hubAuditRows = sql<{ detail: Record<string, unknown>; raw: string }>(
        `SELECT detail, audit_event::text AS raw
           FROM ludy_kernel.audit_event
          WHERE org_id = :'orgId'::uuid
            AND command = 'hr.offboarding.settlement_hub'
            AND outcome = 'ok'
          ORDER BY id DESC
          LIMIT 5`,
        { orgId },
      );
      expect(hubAuditRows.length).toBeGreaterThanOrEqual(1);
      expect(hubAuditRows[0]?.detail).toMatchObject({
        scope: 'hr.offboarding_settlement_hub',
        period_month: 'm_2026_08',
      });
      assertZeroForbiddenTerms(JSON.stringify(hubAuditRows), sensitivePii, 'audit_event hr.offboarding.settlement_hub');

      const aiAuditRows = sql<{ detail: Record<string, unknown>; raw: string }>(
        `SELECT detail, audit_event::text AS raw
           FROM ludy_kernel.audit_event
          WHERE org_id = :'orgId'::uuid
            AND command = 'hr.offboarding.ai_audit'
            AND outcome = 'ok'
          ORDER BY id DESC
          LIMIT 5`,
        { orgId },
      );
      expect(aiAuditRows.length).toBeGreaterThanOrEqual(1);
      expect(aiAuditRows[0]?.detail).toMatchObject({
        month: TARGET_MONTH,
        legalEntityId: defaultEntityId,
        outcome: 'off',
        language: 'vi',
        employeeCount: 2,
        blockedCount: 1,
        cert03MissingTaxCodeCount: 1,
        d02NeedsInsuranceNoCount: 1,
      });
      assertZeroForbiddenTerms(JSON.stringify(aiAuditRows), sensitivePii, 'audit_event hr.offboarding.ai_audit');
    });

    await test.step('2. S27-2 HrOffboardingPackCard enforces 409 blocker conflict without override, then completes settle_and_close with override note', async () => {
      const packCard = page.getByTestId('hr-offboarding-pack-card');
      await expect(packCard).toBeVisible();
      await packCard.getByTestId('hr-offboarding-pack-month').fill(TARGET_MONTH);

      await expect(packCard.getByTestId('hr-offboarding-pack-departing-badge')).toHaveText('Nghỉ việc / bàn giao: 2');
      await expect(packCard.getByTestId('hr-offboarding-pack-settled-badge')).toHaveText('Đã chốt: 1');
      await expect(packCard.getByTestId('hr-offboarding-pack-blocked-badge')).toHaveText('Còn vướng mắc: 1');
      await expect(packCard.getByTestId('hr-offboarding-pack-d02-badge')).toHaveText('Báo giảm D02-LT: 1');
      await expect(packCard.getByTestId('hr-offboarding-pack-cert03-badge')).toHaveText('Đã cấp 03/TNCN: 0');
      await expect(packCard.getByTestId('hr-offboarding-pack-notice')).toContainText(
        'Ludy không tự nộp D02-LT hay thay cơ quan thuế',
      );

      const emp1Checkbox = packCard.getByRole('checkbox', { name: `Chọn nhân sự ${emp1Name}` });
      const emp2Checkbox = packCard.getByRole('checkbox', { name: `Chọn nhân sự ${emp2Name}` });
      await expect(emp1Checkbox).toBeChecked();
      await expect(emp2Checkbox).toBeChecked();

      // Attempt settle_and_close on blocked emp2 without overrideNote -> 409 HR_UNRETURNED_ASSETS.
      await emp1Checkbox.uncheck();
      await packCard.getByTestId('hr-offboarding-pack-settle-open-btn').click();
      await expect(packCard.getByTestId('hr-offboarding-pack-confirm-box')).toBeVisible();
      await packCard.getByTestId('hr-offboarding-pack-settle-confirm-btn').click();

      const errorBox = packCard.getByTestId('hr-offboarding-pack-error');
      await expect(errorBox).toBeVisible();
      await expect(errorBox).toContainText(/Nhân viên còn \d+ tài sản chưa thu hồi/);

      // Supply explicit human override note and select both emp1 and emp2 to settle atomically.
      await emp1Checkbox.check();
      await expect(packCard.getByTestId('hr-offboarding-pack-issue-cert')).toBeChecked();
      await packCard.getByTestId('hr-offboarding-pack-override-note').fill(overrideNote);
      await packCard.getByTestId('hr-offboarding-pack-settle-confirm-btn').click();

      const actionNotice = packCard.getByTestId('hr-offboarding-pack-action-notice');
      await expect(actionNotice).toBeVisible();
      await expect(actionNotice).toContainText(
        'Đã chốt và đóng hồ sơ cho 2 nhân sự, cấp 2 chứng từ 03/TNCN và tạo 2 dòng báo giảm D02-LT.',
      );
      await expect(packCard.getByTestId('hr-offboarding-pack-d02-badge')).toHaveText('Báo giảm D02-LT: 2');
      await expect(packCard.getByTestId('hr-offboarding-pack-cert03-badge')).toHaveText('Đã cấp 03/TNCN: 2');

      // Settlement Hub refreshes automatically via query invalidation with updated 03/TNCN counts.
      const hubPanel = page.getByTestId('hr-offboarding-hub-panel');
      await expect(hubPanel.getByTestId('hr-offboarding-hub-cert03-badge')).toHaveText(
        '03/TNCN: đã cấp: 2, sẵn sàng: 0, thiếu MST: 0',
      );

      // Capture generated sequential 03/TNCN refs so Step 3 proves raw refs never leak into .xlsx or audit logs.
      const listRes = await postRpc(page.request, 'hr/declarations/pitFinalization/list', ownerToken, slug, {
        taxYear: 2026,
      });
      expect(listRes.status, `pitFinalization/list failed: ${listRes.text}`).toBe(200);
      const pitItems = (
        listRes.json as {
          json: {
            items: Array<{
              employeeId: string;
              certificate03Issued: boolean;
              certificate03Ref: string | null;
            }>;
          };
        }
      ).json.items;
      for (const targetId of [emp1Id, emp2Id]) {
        const found = pitItems.find((i) => i.employeeId === targetId);
        expect(found?.certificate03Issued).toBe(true);
        expect(found?.certificate03Ref ?? '').toMatch(/^03TNCN-2026-\d{4}$/);
        if (found?.certificate03Ref) issuedCertRefs.push(found.certificate03Ref);
      }
      expect(new Set(issuedCertRefs).size).toBe(2);
    });

    await test.step('3. 1-Click 4-sheet Offboarding Pack .xlsx download, ExcelJS assertions, formula neutralization & zero-PII audit logs', async () => {
      const packCard = page.getByTestId('hr-offboarding-pack-card');
      const downloadPromise = page.waitForEvent('download');
      await packCard.getByTestId('hr-offboarding-pack-download-btn').click();
      const download = await downloadPromise;
      expect(download.suggestedFilename()).toBe(`ludy-ho-so-nghi-viec-${TARGET_MONTH}.xlsx`);
      await expect(packCard.getByTestId('hr-offboarding-pack-action-notice')).toContainText(
        `ludy-ho-so-nghi-viec-${TARGET_MONTH}.xlsx`,
      );

      const downloadedPath = await download.path();
      if (!downloadedPath) throw new Error('Expected downloaded .xlsx file path');
      const fileBytes = await readFile(downloadedPath);
      const downloadedSha256 = createHash('sha256').update(fileBytes).digest('hex');

      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(fileBytes as unknown as Parameters<ExcelJS.Xlsx['load']>[0]);
      expect(workbook.worksheets.map((ws) => ws.name)).toEqual([
        'Tong hop nghi viec',
        'Quyet toan luong-phep-ung',
        'Bao giam D02-LT',
        '03-TNCN & Tai san',
      ]);

      let formulaCells = 0;
      const allCellStrings: string[] = [];
      const sheetValues: Record<string, Array<string | number>> = {};
      for (const ws of workbook.worksheets) {
        const values: Array<string | number> = [];
        ws.eachRow((row) => {
          row.eachCell((cell) => {
            if (cell.formula || cell.type === ExcelJS.ValueType.Formula) formulaCells += 1;
            if (typeof cell.value === 'string') allCellStrings.push(cell.value);
            if (typeof cell.value === 'string' || typeof cell.value === 'number') {
              values.push(cell.value);
            } else if (cell.value !== null && cell.value !== undefined) {
              values.push(String(cell.value));
            }
          });
        });
        sheetValues[ws.name] = values;
      }

      expect(formulaCells).toBe(0);

      // Sheet 1: Tong hop nghi viec
      const summaryValues = sheetValues['Tong hop nghi viec'] ?? [];
      expect(summaryValues.join(' | ')).toContain(TARGET_MONTH);
      expect(summaryValues.join(' | ')).toContain('niêm phong');
      expect(summaryValues).toContain(2);

      // Sheet 2: Quyet toan luong-phep-ung
      const settlementValues = sheetValues['Quyet toan luong-phep-ung'] ?? [];
      expect(settlementValues).toContain(`'${emp1Name}`);
      expect(settlementValues).toContain(emp2Name);
      expect(settlementValues).toContain(22000000);
      expect(settlementValues).toContain(2000000);

      // Sheet 3: Bao giam D02-LT
      const d02Values = sheetValues['Bao giam D02-LT'] ?? [];
      expect(d02Values).toContain('Giảm lao động');
      expect(d02Values).toContain(`'${emp1Name}`);
      expect(d02Values).toContain(`'${emp1Title}`);
      expect(d02Values).toContain(emp2Name);

      // Sheet 4: 03-TNCN & Tai san
      const certAssetValues = sheetValues['03-TNCN & Tai san'] ?? [];
      expect(certAssetValues).toContain(`'${emp1Name}`);
      expect(certAssetValues).toContain(emp2Name);
      expect(certAssetValues).toContain('Đã cấp 03/TNCN');
      expect(certAssetValues).toContain('1 (LAP-S27 - Laptop Dell S27)');
      expect(certAssetValues).toContain(2000000);

      // Sealed IDs, raw 03/TNCN refs, and override notes must never appear anywhere in the workbook.
      assertZeroForbiddenTerms(
        allCellStrings.join('\n'),
        [...sealedIds, ...issuedCertRefs, overrideNote],
        'exported offboarding pack workbook',
      );

      // Zero-PII audit_event verification for hr.offboarding.settle_and_close & hr.payroll.offboarding_pack.export.
      const exportAuditRows = sql<{ detail: Record<string, unknown>; raw: string }>(
        `SELECT detail, audit_event::text AS raw
           FROM ludy_kernel.audit_event
          WHERE org_id = :'orgId'::uuid
            AND command = 'hr.payroll.offboarding_pack.export'
            AND outcome = 'ok'
          ORDER BY id DESC
          LIMIT 5`,
        { orgId },
      );
      expect(exportAuditRows.length).toBeGreaterThanOrEqual(1);
      expect(exportAuditRows[0]?.detail).toMatchObject({
        month: TARGET_MONTH,
        legalEntityId: defaultEntityId,
        departingCount: 2,
        d02DecreaseCount: 2,
        certificate03IssuedCount: 2,
        sha256: downloadedSha256,
      });
      assertZeroForbiddenTerms(
        JSON.stringify(exportAuditRows),
        [...sensitivePii, ...issuedCertRefs],
        'audit_event hr.payroll.offboarding_pack.export',
      );

      const settleAuditRows = sql<{ detail: Record<string, unknown>; raw: string }>(
        `SELECT detail, audit_event::text AS raw
           FROM ludy_kernel.audit_event
          WHERE org_id = :'orgId'::uuid
            AND command = 'hr.offboarding.settle_and_close'
            AND outcome = 'ok'
          ORDER BY id DESC
          LIMIT 5`,
        { orgId },
      );
      expect(settleAuditRows.length).toBeGreaterThanOrEqual(1);
      expect(settleAuditRows[0]?.detail).toMatchObject({
        month: TARGET_MONTH,
        legalEntityId: defaultEntityId,
        settledCount: 2,
        certificatesIssuedCount: 2,
        d02DecreaseCount: 2,
        overrideProvided: true,
      });
      assertZeroForbiddenTerms(
        JSON.stringify(settleAuditRows),
        [...sensitivePii, ...issuedCertRefs],
        'audit_event hr.offboarding.settle_and_close',
      );
    });

    await test.step('4. Desktop (1280x800) & Mobile (375x812) horizontal overflow, >= 44px touch targets & WCAG 2.2 AA scan', async () => {
      // Desktop 1280x800 audit on both Stage 27 cards with live data & inline Ly box open.
      await page.setViewportSize({ width: 1280, height: 800 });
      await expect(page.getByTestId('hr-offboarding-hub-explain-box')).toBeVisible();

      expect(
        await scanPanelA11y(page, 'hr-offboarding-hub-panel', 'desktop 1280px HrOffboardingHubPanel'),
      ).toEqual([]);
      expect(
        await scanPanelA11y(page, 'hr-offboarding-pack-card', 'desktop 1280px HrOffboardingPackCard'),
      ).toEqual([]);

      // Mobile 375x812 audit.
      await page.setViewportSize({ width: 375, height: 812 });

      const hubPanel = page.getByTestId('hr-offboarding-hub-panel');
      await assertMinTouchHeight(
        hubPanel.getByTestId('hr-offboarding-hub-declarations-link'),
        'Offboarding hub declarations link',
      );
      await assertMinTouchHeight(hubPanel.getByTestId('hr-offboarding-hub-month'), 'Offboarding hub month input');
      await assertMinTouchHeight(
        hubPanel.getByTestId('hr-offboarding-hub-refresh-btn'),
        'Offboarding hub refresh button',
      );
      await assertMinTouchHeight(
        hubPanel.getByTestId('hr-offboarding-hub-explain-btn'),
        'Offboarding hub explain button',
      );
      await assertMinTouchHeight(
        hubPanel.getByTestId(`hr-offboarding-hub-remind-${emp2Id}`),
        'Offboarding hub remind button',
      );
      await assertMinTouchHeight(
        hubPanel.getByTestId(`hr-offboarding-hub-inspect-${emp2Id}`),
        'Offboarding hub inspect button',
      );

      const packCard = page.getByTestId('hr-offboarding-pack-card');
      await assertMinTouchHeight(packCard.getByTestId('hr-offboarding-pack-month'), 'Offboarding pack month input');
      await assertMinTouchHeight(
        packCard.getByTestId('hr-offboarding-pack-download-btn'),
        'Offboarding pack download button',
      );
      await assertMinTouchHeight(
        packCard.getByTestId('hr-offboarding-pack-settle-open-btn'),
        'Offboarding pack settle open button',
      );

      expect(
        await scanPanelA11y(page, 'hr-offboarding-hub-panel', 'mobile 375px HrOffboardingHubPanel'),
      ).toEqual([]);
      expect(
        await scanPanelA11y(page, 'hr-offboarding-pack-card', 'mobile 375px HrOffboardingPackCard'),
      ).toEqual([]);

      // Also verify confirm box controls & WCAG scan at 375x812 when open.
      await packCard.getByTestId('hr-offboarding-pack-settle-open-btn').click();
      await expect(packCard.getByTestId('hr-offboarding-pack-confirm-box')).toBeVisible();
      await assertMinTouchHeight(
        packCard.getByTestId('hr-offboarding-pack-settle-confirm-btn'),
        'Offboarding pack settle confirm button',
      );
      await assertMinTouchHeight(
        packCard.getByTestId('hr-offboarding-pack-settle-cancel-btn'),
        'Offboarding pack settle cancel button',
      );
      expect(
        await scanPanelA11y(page, 'hr-offboarding-pack-card', 'mobile 375px HrOffboardingPackCard (confirm open)'),
      ).toEqual([]);
    });

    expect(pageErrors).toEqual([]);
  } finally {
    await memberCtx.close();
  }
});
