// SPDX-License-Identifier: AGPL-3.0-only
// Stage 25 (S25-3, #8577): End-to-end Playwright suite for Annual PIT-to-GL 3335 Reconciliation (05-1 + 05-2),
// inline Ly annual settlement explainer (AI off), 1-Click 05/QTT-TNCN Finalization Pack (.xlsx),
// atomic Batch 03/TNCN certificate issuance, zero-PII audit verification,
// and Desktop (1280x800) & Mobile (375x812) WCAG 2.2 AA accessibility verification.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import ExcelJS from 'exceljs';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { exec, sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';
import { nextTotp } from '../lib/totp.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const TARGET_YEAR = 2026;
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

async function approveProposalViaRpc(
  request: APIRequestContext,
  token: string,
  slug: string,
  proposalId: string,
  label: string,
): Promise<void> {
  const detailRes = await postRpc(request, 'inbox/get', token, slug, { id: proposalId });
  expect(detailRes.status, `inbox/get ${label} failed: ${detailRes.text}`).toBe(200);
  const revision = (detailRes.json as { json: { revision: number } }).json.revision;

  const approveRes = await postRpc(request, 'inbox/approve', token, slug, {
    id: proposalId,
    revision,
    idempotencyKey: randomUUID(),
  });
  expect(approveRes.status, `inbox/approve ${label} failed: ${approveRes.text}`).toBe(200);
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
    view: document.documentElement.clientWidth,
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

test('Stage 25 Annual PIT Reconcile, Inline Ly Audit, 1-Click 05/QTT-TNCN Pack, Batch 03/TNCN & 375px WCAG 2.2 AA', async ({
  page,
  browser,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const ownerEmail = newEmail('hr-s25-owner');
  const adminEmail = newEmail('hr-s25-admin');

  const empAuthName = 'Nguyễn Văn An S25';
  const empAuthCccd = '079090999888';
  const empAuthMst = '8899001122';
  const empAuthBhxh = '7305186299';
  const empAuthBankAcc = '001100002222';

  const empFormulaName = '=SUM(A1:A2)';
  const empFormulaTitle = '=CMD|calc';

  const ctvName = '=CMD|calc CTV S25';
  const ctvCccd = '079091777666';
  const ctvMst = '8877665544';
  const ctvBankAcc = '007100888999';

  const sensitivePii = [
    empAuthName,
    empAuthCccd,
    empAuthMst,
    empAuthBhxh,
    empAuthBankAcc,
    empFormulaName,
    empFormulaTitle,
    ctvName,
    ctvCccd,
    ctvMst,
    ctvBankAcc,
  ];
  const sealedIds = [
    empAuthCccd,
    empAuthMst,
    empAuthBhxh,
    empAuthBankAcc,
    ctvCccd,
    ctvMst,
    ctvBankAcc,
  ];

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Stage 25 Quyết toán');

  await page.goto(`/o/${slug}/settings/security`);
  await enrollTotp(page);
  await expect(page.getByText('Đang bật')).toBeVisible();

  const ownerToken = await requireAccessToken(page);

  let orgId = '';
  let ownerUserId = '';
  let defaultEntityId = '';
  let empAuthId = '';
  let empFormulaId = '';
  let runId = '';
  let adminToken = '';
  let issuedCertRef = '';

  const adminCtx = await browser.newContext({
    baseURL: new URL(page.url()).origin,
    viewport: { width: 1280, height: 800 },
  });
  const adminPage = await adminCtx.newPage();
  adminPage.on('pageerror', (err) => pageErrors.push(`adminPage: ${err.message}`));

  try {
    await test.step('0. Seed TT99 books, four-eyes admin, 2 employees, 10% contractor payout, 2026-08 run & 08/UQ checklist', async () => {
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

      // Switch books to Circular 99 (TT99) from 2026-01-01 so PAYROLL_POSTING_MAPS.tt99 (confirmed) enables real Finance posting.
      const setRegimeRes = await postRpc(page.request, 'booksRegime/set', ownerToken, slug, {
        legalEntityId: defaultEntityId,
        effectiveFrom: '2026-01-01',
        regime: 'tt99',
        taxAuthorityNotified: true,
        idempotencyKey: randomUUID(),
      });
      expect(setRegimeRes.status, `booksRegime/set failed: ${setRegimeRes.text}`).toBe(200);

      // Invite & onboard a separate admin approver (respects four-eyes rule on Finance posting & payments).
      const inviteRes = await postRpc(page.request, 'org/invite', ownerToken, slug, {
        email: adminEmail,
        role: 'admin',
      });
      expect(inviteRes.status, `org/invite failed: ${inviteRes.text}`).toBe(200);
      const inviteToken = (inviteRes.json as { json: { acceptPath: string } }).json.acceptPath.split('#')[1] ?? '';
      expect(inviteToken).not.toBe('');

      await signInNewUser(adminPage, adminEmail);
      const preAcceptToken = await requireAccessToken(adminPage);
      const acceptRes = await postRpc(adminPage.request, 'invites/accept', preAcceptToken, null, {
        token: inviteToken,
      });
      expect(acceptRes.status, `invites/accept failed: ${acceptRes.text}`).toBe(200);

      await adminPage.goto(`/o/${slug}/settings/security`);
      await enrollTotp(adminPage);
      await expect(adminPage.getByText('Đang bật')).toBeVisible();
      adminToken = await requireAccessToken(adminPage);

      // Employee 1: continuous full-year employee with sealed CCCD/MST & PIT-bearing salary (eligible & authorized 08/UQ).
      const addEmp1 = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
        displayName: empAuthName,
        jobTitle: 'Kế toán trưởng',
        identityNumber: empAuthCccd,
        taxCode: empAuthMst,
        insuranceNumber: empAuthBhxh,
        bankCode: 'VCB',
        accountNumber: empAuthBankAcc,
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '30000000',
          payFunction: 'admin',
        },
      });
      expect(addEmp1.status, `add emp1 failed: ${addEmp1.text}`).toBe(200);
      empAuthId = (addEmp1.json as { json: { employeeId: string } }).json.employeeId;
      expect(empAuthId).not.toBe('');

      // Employee 2: mid-year fixed-term employee with formula-injection canary name/title (self-finalizing -> needs 03/TNCN).
      const addEmp2 = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
        displayName: empFormulaName,
        jobTitle: empFormulaTitle,
        employment: {
          effectiveFrom: '2026-03-01',
          contractType: 'fixed_term',
          termMonths: 12,
          region: 'I',
          baseWage: '25000000',
          payFunction: 'sales',
        },
      });
      expect(addEmp2.status, `add emp2 failed: ${addEmp2.text}`).toBe(200);
      empFormulaId = (addEmp2.json as { json: { employeeId: string } }).json.employeeId;
      expect(empFormulaId).not.toBe('');

      // External resident contractor with sealed nationalId/taxCode & approved 10% PIT payout in 2026-08 (05-2/BK-QTT-TNCN).
      const addCtv = await postRpc(page.request, 'hr/contractors/create', ownerToken, slug, {
        displayName: ctvName,
        residencyStatus: 'resident',
        nationalId: ctvCccd,
        taxCode: ctvMst,
        bankCode: 'VCB',
        bankAccount: ctvBankAcc,
      });
      expect(addCtv.status, `hr/contractors/create failed: ${addCtv.text}`).toBe(200);
      const contractorId = (addCtv.json as { json: { contractorId: string } }).json.contractorId;
      expect(contractorId).not.toBe('');

      const addPayout = await postRpc(page.request, 'hr/contractors/payoutCreate', ownerToken, slug, {
        contractorId,
        payoutDate: '2026-08-18',
        description: 'Tư vấn kiểm toán nội bộ S25',
        costFunction: 'admin',
        grossAmount: '5000000',
      });
      expect(addPayout.status, `hr/contractors/payoutCreate failed: ${addPayout.text}`).toBe(200);
      const payoutData = (addPayout.json as { json: { payoutId: string; pitAmount: string } }).json;
      expect(payoutData.pitAmount).toBe('500000');

      const approvePayout = await postRpc(page.request, 'hr/contractors/payoutApprove', ownerToken, slug, {
        payoutId: payoutData.payoutId,
      });
      expect(approvePayout.status, `hr/contractors/payoutApprove failed: ${approvePayout.text}`).toBe(200);

      // Open 2026-08 payroll run and promote to approved with its real sheet fingerprint and totals.
      const openRun = await postRpc(page.request, 'hr/payroll/runs/open', ownerToken, slug, {
        month: TARGET_MONTH,
      });
      expect(openRun.status, `hr/payroll/runs/open failed: ${openRun.text}`).toBe(200);
      runId = (openRun.json as { json: { runId: string } }).json.runId;
      expect(runId).not.toBe('');

      const sheetRes = await postRpc(page.request, 'hr/payroll/runs/sheet', ownerToken, slug, { runId });
      expect(sheetRes.status, `hr/payroll/runs/sheet failed: ${sheetRes.text}`).toBe(200);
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
        { orgId, runId, approvedBy: ownerUserId, approvalJson },
      );

      // Sync PIT finalization checklist and mark empAuthId eligible + authorized; empFormulaId stays needing 03/TNCN.
      const syncRes = await postRpc(page.request, 'hr/declarations/pitFinalization/sync', ownerToken, slug, {
        taxYear: TARGET_YEAR,
      });
      expect(syncRes.status, `pitFinalization/sync failed: ${syncRes.text}`).toBe(200);

      const listRes = await postRpc(page.request, 'hr/declarations/pitFinalization/list', ownerToken, slug, {
        taxYear: TARGET_YEAR,
      });
      expect(listRes.status, `pitFinalization/list failed: ${listRes.text}`).toBe(200);
      const items = (listRes.json as { json: { items: Array<{ id: string; employeeId: string }> } }).json.items;
      const authItem = items.find((item) => item.employeeId === empAuthId);
      expect(authItem).toBeDefined();

      const updateRes = await postRpc(page.request, 'hr/declarations/pitFinalization/update', ownerToken, slug, {
        itemId: authItem!.id,
        eligibilityStatus: 'eligible',
        authorizationStatus: 'authorized',
      });
      expect(updateRes.status, `pitFinalization/update failed: ${updateRes.text}`).toBe(200);
    });

    await test.step('1. /hr/declarations initially shows unposted annual PIT (05-1 + 05-2 + missing 03/TNCN)', async () => {
      await page.goto(`/o/${slug}/hr/declarations`);

      const reconcilePanel = page.getByTestId('hr-pit-annual-reconcile-panel');
      await expect(reconcilePanel).toBeVisible();
      await reconcilePanel.getByTestId('hr-pit-annual-year').fill(String(TARGET_YEAR));

      await expect(reconcilePanel.getByTestId('hr-pit-annual-status-badge')).toHaveText('Chưa ghi sổ');
      await expect(reconcilePanel.getByTestId('hr-pit-annual-missing-03-badge')).toContainText('Thiếu 03/TNCN: 1');
      await expect(reconcilePanel.getByTestId('hr-pit-annual-summary-banner')).toContainText('05-1 nhân viên');
      await expect(reconcilePanel.getByTestId('hr-pit-annual-summary-banner')).toContainText('05-2 CTV');
      await expect(reconcilePanel.getByTestId('hr-pit-annual-kpi-gl-credit')).toHaveText(
        /Sổ cái TK 3335 ghi Có năm\s*0\s*₫/,
      );

      const augRow = reconcilePanel.getByTestId(`hr-pit-annual-row-${TARGET_MONTH}`);
      await expect(augRow).toContainText('Chưa ghi sổ');
      await expect(augRow).toContainText(/500\.000\s*₫/);

      const packCard = page.getByTestId('hr-pit-annual-pack-card');
      await expect(packCard).toBeVisible();
      await packCard.getByTestId('hr-pit-annual-year').selectOption(String(TARGET_YEAR));

      await expect(packCard.getByTestId('hr-pit-annual-051-badge')).toContainText('1 người');
      await expect(packCard.getByTestId('hr-pit-annual-051-badge')).toContainText('1 tháng lương');
      await expect(packCard.getByTestId('hr-pit-annual-052-badge')).toContainText('1 người');
      await expect(packCard.getByTestId('hr-pit-annual-052-badge')).toContainText('1 lượt CTV');
      await expect(packCard.getByTestId('hr-pit-annual-missing-03-badge')).toContainText('Cần cấp 03/TNCN: 1');
      await expect(packCard.getByTestId('hr-pit-annual-tieout')).toContainText('Lệch thuế TNCN năm và TK 3335');
    });

    await test.step('2. Post payroll & contractor PIT to GL 3335 (partial_payment) then remit PIT (matched)', async () => {
      // Request & approve payroll accrual posting (2026-08).
      const reqPayPost = await postRpc(page.request, 'inbox/request', ownerToken, slug, {
        command: 'finance.payroll_posting.record',
        idempotencyKey: randomUUID(),
        input: { runId },
      });
      expect(reqPayPost.status, `inbox/request payroll_posting failed: ${reqPayPost.text}`).toBe(200);
      await approveProposalViaRpc(
        adminPage.request,
        adminToken,
        slug,
        (reqPayPost.json as { json: { proposalId: string } }).json.proposalId,
        'payroll posting',
      );

      // Submit & approve contractor payout posting (2026-08).
      const reqCtvPost = await postRpc(page.request, 'hr/contractors/postingSubmit', ownerToken, slug, {
        payoutMonth: TARGET_MONTH,
        payableAccount: '1121',
        postingDate: '2026-08-31',
      });
      expect(reqCtvPost.status, `hr/contractors/postingSubmit failed: ${reqCtvPost.text}`).toBe(200);
      await approveProposalViaRpc(
        adminPage.request,
        adminToken,
        slug,
        (reqCtvPost.json as { json: { proposalId: string } }).json.proposalId,
        'contractor posting',
      );

      const reconcilePanel = page.getByTestId('hr-pit-annual-reconcile-panel');
      await reconcilePanel.getByTestId('hr-pit-annual-refresh-btn').click();

      await expect(reconcilePanel.getByTestId('hr-pit-annual-status-badge')).toHaveText('Đã ghi sổ, còn phải nộp');
      await expect(reconcilePanel.getByTestId('hr-pit-annual-kpi-delta')).toHaveText(
        /Chênh lệch ghi Có năm\s*0\s*₫/,
      );
      await expect(reconcilePanel.getByTestId(`hr-pit-annual-row-${TARGET_MONTH}`)).toContainText(
        'Đã ghi sổ, còn phải nộp',
      );

      // Remit employee PIT via finance.payroll_payment.record (kind: 'tax', TT99 cashAccount: '112').
      const reqTaxPay = await postRpc(page.request, 'inbox/request', ownerToken, slug, {
        command: 'finance.payroll_payment.record',
        idempotencyKey: randomUUID(),
        input: {
          runId,
          kind: 'tax',
          type: 'bank_debit',
          date: '2026-08-31',
          cashAccount: '112',
        },
      });
      expect(reqTaxPay.status, `inbox/request payroll_payment tax failed: ${reqTaxPay.text}`).toBe(200);
      await approveProposalViaRpc(
        adminPage.request,
        adminToken,
        slug,
        (reqTaxPay.json as { json: { proposalId: string } }).json.proposalId,
        'payroll tax payment',
      );

      // Remit contractor 500,000 VND PIT via finance.journal_voucher.record (Dr 3335 / Cr 112 under TT99).
      const reqCtvPay = await postRpc(page.request, 'inbox/request', ownerToken, slug, {
        command: 'finance.journal_voucher.record',
        idempotencyKey: randomUUID(),
        input: {
          date: '2026-08-31',
          description: 'Nộp thuế TNCN CTV tháng 08/2026',
          lines: [
            { account: '3335', debit: '500000', credit: '0' },
            { account: '112', debit: '0', credit: '500000' },
          ],
        },
      });
      expect(reqCtvPay.status, `inbox/request contractor tax voucher failed: ${reqCtvPay.text}`).toBe(200);
      await approveProposalViaRpc(
        adminPage.request,
        adminToken,
        slug,
        (reqCtvPay.json as { json: { proposalId: string } }).json.proposalId,
        'contractor tax voucher',
      );

      // Verify year switch + refresh reloads GL 3335 matched state cleanly.
      const yearInput = reconcilePanel.getByTestId('hr-pit-annual-year');
      await yearInput.fill('2025');
      await expect(reconcilePanel).toContainText('Chưa có phát sinh thuế TNCN hoặc TK 3335 trong năm này');
      await yearInput.fill(String(TARGET_YEAR));
      await reconcilePanel.getByTestId('hr-pit-annual-refresh-btn').click();

      await expect(reconcilePanel.getByTestId('hr-pit-annual-status-badge')).toHaveText('Đã khớp & nộp đủ');
      await expect(reconcilePanel.getByTestId('hr-pit-annual-kpi-delta')).toHaveText(
        /Chênh lệch ghi Có năm\s*0\s*₫/,
      );
      await expect(reconcilePanel.getByTestId('hr-pit-annual-kpi-unpaid')).toHaveText(
        /Thuế TNCN còn phải nộp\s*0\s*₫/,
      );
      await expect(reconcilePanel.getByTestId(`hr-pit-annual-row-${TARGET_MONTH}`)).toContainText(
        'Đã khớp & nộp đủ',
      );

      // Reload page so HrPitAnnualPackCard fetches fresh GL 3335 tie-out.
      await page.reload();
      const packCard = page.getByTestId('hr-pit-annual-pack-card');
      await packCard.getByTestId('hr-pit-annual-year').selectOption(String(TARGET_YEAR));
      await expect(packCard.getByTestId('hr-pit-annual-tieout')).toContainText('Khớp thuế TNCN năm và TK 3335');
    });

    await test.step('3. Trigger Ly explain in deterministic AI-off mode & verify zero-PII audit_event', async () => {
      const reconcilePanel = page.getByTestId('hr-pit-annual-reconcile-panel');
      await reconcilePanel.getByTestId('hr-pit-annual-year').fill(String(TARGET_YEAR));
      await reconcilePanel.getByTestId('hr-pit-annual-explain-btn').click();

      const explainBox = reconcilePanel.getByTestId('hr-pit-annual-explain-box');
      await expect(explainBox).toBeVisible();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(explainBox).toContainText('Chế độ xác định (AI tắt)');
      await expect(explainBox).toContainText(String(TARGET_YEAR));

      const explainText = (await explainBox.textContent()) ?? '';
      assertZeroForbiddenTerms(explainText, sensitivePii, 'Ly annual PIT explain box');

      const aiAuditRows = sql<{ detail: Record<string, unknown>; raw: string }>(
        `SELECT detail, audit_event::text AS raw
           FROM ludy_kernel.audit_event
          WHERE org_id = :'orgId'::uuid
            AND command = 'hr.payroll.pit_annual.ai_audit'
            AND outcome = 'ok'
          ORDER BY id DESC
          LIMIT 5`,
        { orgId },
      );
      expect(aiAuditRows.length).toBeGreaterThanOrEqual(1);
      expect(aiAuditRows[0]?.detail).toMatchObject({
        taxYear: TARGET_YEAR,
        legalEntityId: defaultEntityId,
        outcome: 'off',
        language: 'vi',
        mismatchMonths: 0,
        unpostedMonths: 0,
        missing03Tncn: 1,
        pendingAuth: 0,
      });
      assertZeroForbiddenTerms(
        JSON.stringify(aiAuditRows),
        sensitivePii,
        'audit_event hr.payroll.pit_annual.ai_audit',
      );
    });

    await test.step('4. Batch-issue 03/TNCN in HrPitAnnualPackCard & verify summary/checklist refresh', async () => {
      const packCard = page.getByTestId('hr-pit-annual-pack-card');
      const batchBtn = packCard.getByTestId('hr-pit-annual-batch-03-btn');
      await expect(batchBtn).toBeEnabled();
      await batchBtn.click();

      const actionNotice = packCard.getByTestId('hr-pit-annual-action-notice');
      await expect(actionNotice).toBeVisible();
      await expect(actionNotice).toContainText('Đã cấp 1 chứng từ 03/TNCN');
      await expect(packCard.getByTestId('hr-pit-annual-missing-03-badge')).toContainText('Cần cấp 03/TNCN: 0');
      await expect(batchBtn).toBeDisabled();
      await expect(batchBtn).toContainText('Cấp hàng loạt 03/TNCN (0)');

      const reconcilePanel = page.getByTestId('hr-pit-annual-reconcile-panel');
      await reconcilePanel.getByTestId('hr-pit-annual-refresh-btn').click();
      await expect(reconcilePanel.getByTestId('hr-pit-annual-missing-03-badge')).toHaveCount(0);

      // Read the generated certificate03Ref so step 5 can prove raw refs never leak into the .xlsx or audit logs.
      const listRes = await postRpc(page.request, 'hr/declarations/pitFinalization/list', ownerToken, slug, {
        taxYear: TARGET_YEAR,
      });
      expect(listRes.status, `post-batch pitFinalization/list failed: ${listRes.text}`).toBe(200);
      const items = (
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
      const formulaItem = items.find((i) => i.employeeId === empFormulaId);
      expect(formulaItem?.certificate03Issued).toBe(true);
      issuedCertRef = formulaItem?.certificate03Ref ?? '';
      expect(issuedCertRef).toMatch(/^03TNCN-2026-\d{4}$/);
    });

    await test.step('5. 1-Click 05/QTT-TNCN .xlsx download, ExcelJS 4-sheet & neutralization checks, and zero-PII audit logs', async () => {
      const packCard = page.getByTestId('hr-pit-annual-pack-card');
      const downloadPromise = page.waitForEvent('download');
      await packCard.getByTestId('hr-pit-annual-download-btn').click();
      const download = await downloadPromise;
      expect(download.suggestedFilename()).toBe(`ludy-quyet-toan-thue-tncn-${TARGET_YEAR}.xlsx`);
      await expect(packCard.getByTestId('hr-pit-annual-action-notice')).toContainText(
        `ludy-quyet-toan-thue-tncn-${TARGET_YEAR}.xlsx`,
      );

      const downloadedPath = await download.path();
      if (!downloadedPath) throw new Error('Expected downloaded .xlsx file path');
      const fileBytes = await readFile(downloadedPath);
      const downloadedSha256 = createHash('sha256').update(fileBytes).digest('hex');

      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(fileBytes as unknown as Parameters<ExcelJS.Xlsx['load']>[0]);
      expect(workbook.worksheets.map((ws) => ws.name)).toEqual([
        'Doi chieu 3335 nam',
        '05-1-BK-QTT-TNCN',
        '05-2-BK-QTT-TNCN',
        '08-UQ & 03-TNCN',
      ]);

      let formulaCells = 0;
      const allCellStrings: string[] = [];
      const sheetTexts: Record<string, string[]> = {};
      for (const ws of workbook.worksheets) {
        const texts: string[] = [];
        ws.eachRow((row) => {
          row.eachCell((cell) => {
            if (cell.formula || cell.type === ExcelJS.ValueType.Formula) formulaCells += 1;
            if (typeof cell.value === 'string') allCellStrings.push(cell.value);
            if (cell.value !== null && cell.value !== undefined) texts.push(String(cell.value));
          });
        });
        sheetTexts[ws.name] = texts;
      }

      expect(formulaCells).toBe(0);
      const coverText = (sheetTexts['Doi chieu 3335 nam'] ?? []).join(' | ');
      for (const expected of ['3335', '05-1/BK-QTT-TNCN', '05-2/BK-QTT-TNCN', 'Khớp']) {
        expect(coverText).toContain(expected);
      }

      // Formula-injection neutralization across sheets.
      expect(allCellStrings).toContain(`'${empFormulaName}`);
      expect(allCellStrings).toContain(`'${ctvName}`);
      expect(allCellStrings).toContain(empAuthName);

      // Sealed CCCD/MST/BHXH/bank accounts & raw certificate_03_ref must remain absent from the exported workbook.
      const allTextJoined = allCellStrings.join('\n');
      expect(allTextJoined).toContain('niêm phong');
      assertZeroForbiddenTerms(
        allTextJoined,
        [...sealedIds, issuedCertRef],
        'exported annual PIT pack workbook',
      );

      // Zero-PII audit_event verification for hr.payroll.pit_annual.export.
      const exportAuditRows = sql<{ detail: Record<string, unknown>; raw: string }>(
        `SELECT detail, audit_event::text AS raw
           FROM ludy_kernel.audit_event
          WHERE org_id = :'orgId'::uuid
            AND command = 'hr.payroll.pit_annual.export'
            AND outcome = 'ok'
          ORDER BY id DESC
          LIMIT 5`,
        { orgId },
      );
      expect(exportAuditRows.length).toBeGreaterThanOrEqual(1);
      expect(exportAuditRows[0]?.detail).toMatchObject({
        taxYear: TARGET_YEAR,
        legalEntityId: defaultEntityId,
        row051Count: 1,
        row052Count: 1,
        checklistCount: 2,
        sha256: downloadedSha256,
      });
      assertZeroForbiddenTerms(
        JSON.stringify(exportAuditRows),
        [...sensitivePii, issuedCertRef],
        'audit_event hr.payroll.pit_annual.export',
      );

      // Zero-PII audit_event verification for hr.payroll.pit_finalization.batch_issue_03.
      const batchAuditRows = sql<{ detail: Record<string, unknown>; raw: string }>(
        `SELECT detail, audit_event::text AS raw
           FROM ludy_kernel.audit_event
          WHERE org_id = :'orgId'::uuid
            AND command = 'hr.payroll.pit_finalization.batch_issue_03'
            AND outcome = 'ok'
          ORDER BY id DESC
          LIMIT 5`,
        { orgId },
      );
      expect(batchAuditRows.length).toBeGreaterThanOrEqual(1);
      expect(batchAuditRows[0]?.detail).toMatchObject({
        taxYear: TARGET_YEAR,
        legalEntityId: defaultEntityId,
        issuedCount: 1,
        skippedCount: 1,
      });
      assertZeroForbiddenTerms(
        JSON.stringify(batchAuditRows),
        [...sensitivePii, issuedCertRef],
        'audit_event hr.payroll.pit_finalization.batch_issue_03',
      );
    });

    await test.step('6. Desktop (1280x800) & Mobile (375x812) horizontal overflow, >= 44px touch targets & WCAG 2.2 AA scan', async () => {
      // Desktop 1280x800 audit on both Stage 25 cards (with live data & Ly box open).
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.getByTestId('hr-pit-annual-reconcile-panel').getByTestId('hr-pit-annual-explain-btn').click();
      await expect(page.getByTestId('hr-pit-annual-explain-box')).toBeVisible();

      expect(
        await scanPanelA11y(page, 'hr-pit-annual-reconcile-panel', 'desktop 1280px HrPitAnnualReconcilePanel'),
      ).toEqual([]);
      expect(
        await scanPanelA11y(page, 'hr-pit-annual-pack-card', 'desktop 1280px HrPitAnnualPackCard'),
      ).toEqual([]);

      // Mobile 375x812 audit.
      await page.setViewportSize({ width: 375, height: 812 });

      const reconcilePanel = page.getByTestId('hr-pit-annual-reconcile-panel');
      await assertMinTouchHeight(reconcilePanel.getByTestId('hr-pit-annual-open-ledger'), 'PIT annual open ledger link');
      await assertMinTouchHeight(reconcilePanel.getByTestId('hr-pit-annual-year'), 'PIT annual reconcile year input');
      await assertMinTouchHeight(reconcilePanel.getByTestId('hr-pit-annual-entity'), 'PIT annual reconcile entity select');
      await assertMinTouchHeight(reconcilePanel.getByTestId('hr-pit-annual-refresh-btn'), 'PIT annual refresh button');
      await assertMinTouchHeight(reconcilePanel.getByTestId('hr-pit-annual-explain-btn'), 'PIT annual explain button');

      const packCard = page.getByTestId('hr-pit-annual-pack-card');
      await assertMinTouchHeight(packCard.getByTestId('hr-pit-annual-year'), 'PIT annual pack year select');
      await assertMinTouchHeight(packCard.getByTestId('hr-pit-annual-download-btn'), 'PIT annual pack download button');
      await assertMinTouchHeight(packCard.getByTestId('hr-pit-annual-batch-03-btn'), 'PIT annual pack batch 03 button');

      expect(
        await scanPanelA11y(page, 'hr-pit-annual-reconcile-panel', 'mobile 375px HrPitAnnualReconcilePanel'),
      ).toEqual([]);
      expect(
        await scanPanelA11y(page, 'hr-pit-annual-pack-card', 'mobile 375px HrPitAnnualPackCard'),
      ).toEqual([]);
    });

    expect(pageErrors).toEqual([]);
  } finally {
    await adminCtx.close();
  }
});
