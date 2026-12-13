// SPDX-License-Identifier: AGPL-3.0-only
// Stage 24 (S24-3, #8529): End-to-end Playwright suite for Payroll-to-GL Reconciliation,
// 05/KK-TNCN <-> 3335 PIT Tie-Out, inline Ly explainer (AI off), 1-Click Monthly Filing Pack (.xlsx),
// zero-PII audit verification, and Desktop (1280x800) & Mobile (375x812) WCAG 2.2 AA audit:
// 1. Setup org with HR & Finance enabled, switch default legal entity to TT99 (confirmed payroll posting map),
//    invite separate admin approver (four-eyes), add 2 employees (normal + formula-prefix canary), open & promote 2026-03 run.
// 2. Visit approved payroll run on /hr/payroll -> verify hr-payroll-gl-reconcile-card & link CTA -> open /hr/declarations?tab=gl&month=2026-03
//    focusing #hr-gl-reconcile -> verify unposted state before Finance posting.
// 3. Request payroll posting proposal from /hr/payroll Settlement -> approve in Finance Inbox as admin -> refresh GL Tie-Out ->
//    verify 0 accrual delta & 05/KK-TNCN <-> 3335 tie-out -> record payroll settlement payments (net_pay, insurance, union, tax) ->
//    verify 334, 3383, 3384, 3386, 3335 transition to matched with 0 unpaid remaining.
// 4. Click inline Ly variance explainer -> verify deterministic AI-off box renders inline with zero PII and zero dialogs.
// 5. Export 1-Click Monthly Filing Pack (.xlsx) -> parse downloaded workbook via ExcelJS -> verify 3 sheets
//    ('Doi chieu So cai', 'D02-LT', '05-KK-TNCN'), zero formulas, formula neutralization, sealed IDs, and zero-PII audit_event rows.
// 6. Desktop (1280x800) & Mobile (375x812) horizontal overflow, >= 44px touch targets & WCAG 2.2 AA AxeBuilder scan.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import ExcelJS from 'exceljs';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { exec, sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';
import { nextTotp } from '../lib/totp.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const TARGET_MONTH = '2026-03';
const TARGET_QUARTER = '2026-Q1';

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

test('Stage 24 GL Tie-Out, Inline Ly Explainer, 1-Click Filing Pack (.xlsx) + 375px WCAG 2.2 AA', async ({
  page,
  browser,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const ownerEmail = newEmail('hr-s24-owner');
  const adminEmail = newEmail('hr-s24-admin');

  const empSangName = 'Nguyễn Văn Sáng';
  const empSangCccd = '079091000888';
  const empSangMst = '8123456790';
  const empSangBhxh = '7305186299';
  const empSangBankAcc = '001100002222';

  const empFormulaName = '=SUM(A1:A2)';
  const empFormulaTitle = '=CMD|calc';

  const sensitivePii = [
    empSangName,
    empSangCccd,
    empSangMst,
    empSangBhxh,
    empSangBankAcc,
    empFormulaName,
    empFormulaTitle,
  ];
  const sealedIds = [empSangCccd, empSangMst, empSangBhxh, empSangBankAcc];

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Stage 24 Sổ cái');

  await page.goto(`/o/${slug}/settings/security`);
  await enrollTotp(page);
  await expect(page.getByText('Đang bật')).toBeVisible();

  const ownerToken = await requireAccessToken(page);

  let orgId = '';
  let ownerUserId = '';
  let defaultEntityId = '';
  let runId = '';
  let adminToken = '';

  const adminCtx = await browser.newContext({
    baseURL: new URL(page.url()).origin,
    viewport: { width: 1280, height: 800 },
  });
  const adminPage = await adminCtx.newPage();
  adminPage.on('pageerror', (err) => pageErrors.push(`adminPage: ${err.message}`));

  try {
    await test.step('0. Configure TT99 books, invite separate admin approver, seed 2 employees & approve 2026-03 run', async () => {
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
      const setRegimeRes = await postRpc(page.request, 'finance/booksRegime/set', ownerToken, slug, {
        legalEntityId: defaultEntityId,
        effectiveFrom: '2026-01-01',
        regime: 'tt99',
        taxAuthorityNotified: true,
        idempotencyKey: randomUUID(),
      });
      expect(setRegimeRes.status, `finance/booksRegime/set failed: ${setRegimeRes.text}`).toBe(200);

      // Invite & onboard a separate admin approver (respects four-eyes rule on payroll posting & payments).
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

      // Employee 1: Vietnamese diacritics + realistic sealed identifiers + PIT-bearing salary (28,000,000 VND).
      const addEmp1 = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
        displayName: empSangName,
        jobTitle: 'Kế toán tổng hợp',
        identityNumber: empSangCccd,
        taxCode: empSangMst,
        insuranceNumber: empSangBhxh,
        bankCode: 'VCB',
        accountNumber: empSangBankAcc,
        employment: {
          effectiveFrom: '2026-03-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '28000000',
          payFunction: 'admin',
        },
      });
      expect(addEmp1.status, `add emp1 failed: ${addEmp1.text}`).toBe(200);

      // Employee 2: Formula-injection canary name/title to verify ExcelJS neutralization in exported .xlsx.
      const addEmp2 = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
        displayName: empFormulaName,
        jobTitle: empFormulaTitle,
        employment: {
          effectiveFrom: '2026-03-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '15000000',
          payFunction: 'sales',
        },
      });
      expect(addEmp2.status, `add emp2 failed: ${addEmp2.text}`).toBe(200);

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

      // Shipped PAYROLL_RULES stay `commentary` until accountant sign-off (#2535), so promote the run to `approved`
      // with its real sheet fingerprint and totals so Finance payroll posting can rebuild and verify totals cleanly.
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
    });

    await test.step('1. Approved payroll sheet CTA navigates to /hr/declarations?tab=gl&month=2026-03 and shows unposted GL state', async () => {
      await page.goto(`/o/${slug}/hr/payroll`);
      const marRow = page.getByTestId('hr-run-row').filter({ hasText: TARGET_MONTH }).first();
      await expect(marRow).toBeVisible();
      await marRow.getByTestId('hr-run-view').click();

      const glCard = page.getByTestId('hr-payroll-gl-reconcile-card');
      await expect(glCard).toBeVisible();
      const glLink = page.getByTestId('hr-payroll-gl-reconcile-link');
      await expect(glLink).toHaveAttribute(
        'href',
        `/o/${slug}/hr/declarations?tab=gl&month=${TARGET_MONTH}`,
      );

      await glLink.click();
      await expect(page).toHaveURL(
        new RegExp(`/o/${slug}/hr/declarations\\?tab=gl&month=${TARGET_MONTH}$`),
      );

      const reconcilePanel = page.getByTestId('hr-gl-reconcile-panel');
      await expect(reconcilePanel).toBeVisible();
      await expect(reconcilePanel).toBeFocused();
      await expect(reconcilePanel.getByTestId('hr-gl-reconcile-month')).toHaveValue(TARGET_MONTH);

      await expect(reconcilePanel.getByTestId('hr-gl-reconcile-map-notice')).toContainText('Thông tư 99');
      await expect(reconcilePanel.getByTestId('hr-gl-reconcile-map-notice')).toContainText('Bảng TK đã xác nhận');
      await expect(reconcilePanel.getByTestId('hr-gl-reconcile-map-notice')).toContainText('1 bảng lương đã chốt');

      // Before Finance journal voucher posting, accrued liability rows show unposted ("Chưa ghi sổ").
      for (const code of ['334', '3383', '3384', '3386', '3335']) {
        await expect(reconcilePanel.getByTestId(`hr-gl-reconcile-row-${code}`)).toContainText('Chưa ghi sổ');
      }
      const pitTieOut = reconcilePanel.getByTestId('hr-gl-reconcile-pit-tieout');
      await expect(pitTieOut).toContainText(TARGET_QUARTER);
      await expect(pitTieOut).toContainText('Chưa ghi sổ');

      // Check HrFilingPackCard readiness before GL posting: approved month ready, PIT tie-out mismatched/unposted.
      const packCard = page.getByTestId('hr-filing-pack-card');
      await expect(packCard).toBeVisible();
      await packCard.getByTestId('hr-filing-pack-month').fill(TARGET_MONTH);
      await expect(packCard.getByTestId('hr-filing-pack-d02-badge')).toContainText('2 NLĐ');
      await expect(packCard.getByTestId('hr-filing-pack-kk-badge')).toContainText(TARGET_QUARTER);
      await expect(packCard.getByTestId('hr-filing-pack-kk-badge')).toContainText('1 tháng đã duyệt');
      await expect(packCard.getByTestId('hr-filing-pack-pit-tieout')).toContainText(
        'Lệch thuế TNCN 05/KK-TNCN và TK 3335',
      );
    });

    await test.step('2. Request & approve Finance payroll posting + settlement payments -> GL Tie-Out & 05/KK-TNCN match', async () => {
      // Request payroll accrual posting from /hr/payroll Settlement card.
      await page.goto(`/o/${slug}/hr/payroll`);
      await page.getByTestId('hr-run-row').filter({ hasText: TARGET_MONTH }).first().getByTestId('hr-run-view').click();

      const settleCard = page.getByTestId('hr-settlement');
      await expect(settleCard).toBeVisible();
      await settleCard.getByTestId('hr-settle-post').click();

      const pendingLink = settleCard.getByTestId('hr-settle-posting-state');
      await expect(pendingLink).toContainText('Đang chờ duyệt trong Chứng từ chờ duyệt');
      const proposalHref = (await pendingLink.getAttribute('href')) ?? '';
      const proposalId = proposalHref.split('/').pop() ?? '';
      expect(proposalId).toMatch(/^[0-9a-f-]{36}$/i);

      // Approve the payroll posting proposal in Finance Inbox as separate admin user.
      await adminPage.goto(`/o/${slug}/inbox/${proposalId}`);
      const approveBtn = adminPage.getByRole('button', { name: 'Duyệt và ghi sổ phiếu kế toán' });
      await expect(approveBtn).toBeEnabled();
      await approveBtn.click();
      await expect(adminPage).toHaveURL(new RegExp(`/o/${slug}/inbox$`));
      await expect(adminPage.getByRole('status').filter({ hasText: 'Đã duyệt và ghi sổ' })).toBeVisible();

      // Return to /hr/declarations?tab=gl&month=2026-03 and click Refresh.
      await page.goto(`/o/${slug}/hr/declarations?tab=gl&month=${TARGET_MONTH}`);
      const reconcilePanel = page.getByTestId('hr-gl-reconcile-panel');
      await expect(reconcilePanel).toBeVisible();
      await reconcilePanel.getByTestId('hr-gl-reconcile-refresh-btn').click();

      // Accrual delta is now 0 VND and 05/KK-TNCN <-> 3335 ties out cleanly ("Đã khớp").
      await expect(reconcilePanel.getByTestId('hr-gl-reconcile-kpi-delta')).toContainText(/0\s*₫/);
      await expect(reconcilePanel.getByTestId('hr-gl-reconcile-pit-tieout')).toContainText('Đã khớp');
      for (const code of ['334', '3383', '3384', '3386', '3335']) {
        await expect(reconcilePanel.getByTestId(`hr-gl-reconcile-row-${code}`)).toContainText('Đã ghi sổ, còn phải chi');
      }

      // Record & approve settlement payments (net_pay, insurance, union, tax) via TT99 bank account 112 so all accounts settle to "Đã khớp".
      for (const kind of ['net_pay', 'insurance', 'union', 'tax'] as const) {
        const reqPay = await postRpc(page.request, 'inbox/request', ownerToken, slug, {
          command: 'finance.payroll_payment.record',
          idempotencyKey: randomUUID(),
          input: {
            runId,
            kind,
            type: 'bank_debit',
            date: '2026-03-31',
            cashAccount: '112',
          },
        });
        expect(reqPay.status, `inbox/request payment ${kind} failed: ${reqPay.text}`).toBe(200);
        const payProposalId = (reqPay.json as { json: { proposalId: string } }).json.proposalId;

        const detailRes = await postRpc(adminPage.request, 'inbox/get', adminToken, slug, { id: payProposalId });
        expect(detailRes.status, `inbox/get payment ${kind} failed: ${detailRes.text}`).toBe(200);
        const revision = (detailRes.json as { json: { revision: number } }).json.revision;

        const approvePay = await postRpc(adminPage.request, 'inbox/approve', adminToken, slug, {
          id: payProposalId,
          revision,
          idempotencyKey: randomUUID(),
        });
        expect(approvePay.status, `inbox/approve payment ${kind} failed: ${approvePay.text}`).toBe(200);
      }

      await reconcilePanel.getByTestId('hr-gl-reconcile-refresh-btn').click();
      await expect(reconcilePanel.getByTestId('hr-gl-reconcile-kpi-unpaid')).toContainText(/0\s*₫/);
      for (const code of ['334', '3383', '3384', '3386', '3335']) {
        await expect(reconcilePanel.getByTestId(`hr-gl-reconcile-row-${code}`)).toContainText('Đã khớp');
      }
      await expect(reconcilePanel.getByTestId('hr-gl-reconcile-pit-tieout')).toContainText('Đã khớp');
    });

    await test.step('3. Inline Ly variance explainer renders deterministically (AI off) with zero PII and no dialog', async () => {
      const reconcilePanel = page.getByTestId('hr-gl-reconcile-panel');
      await reconcilePanel.getByTestId('hr-gl-reconcile-explain-btn').click();

      const explainBox = reconcilePanel.getByTestId('hr-gl-reconcile-explain-box');
      await expect(explainBox).toBeVisible();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(explainBox).toContainText('Chế độ xác định (AI tắt)');
      await expect(explainBox).toContainText(TARGET_MONTH);

      const explainText = (await explainBox.textContent()) ?? '';
      assertZeroForbiddenTerms(explainText, sensitivePii, 'Ly inline explain box');
    });

    await test.step('4. 1-Click Monthly Filing Pack (.xlsx) export, ExcelJS workbook checks & zero-PII audit verification', async () => {
      const packCard = page.getByTestId('hr-filing-pack-card');
      await packCard.getByTestId('hr-filing-pack-month').fill(TARGET_MONTH);

      await expect(packCard.getByTestId('hr-filing-pack-pit-tieout')).toContainText(
        'Khớp thuế TNCN 05/KK-TNCN và TK 3335',
      );
      await expect(packCard).toContainText('Khớp');

      const downloadPromise = page.waitForEvent('download');
      await packCard.getByTestId('hr-filing-pack-download-btn').click();
      const download = await downloadPromise;
      expect(download.suggestedFilename()).toBe(`ludy-ho-so-khai-thang-${TARGET_MONTH}.xlsx`);
      await expect(packCard).toContainText(`ludy-ho-so-khai-thang-${TARGET_MONTH}.xlsx`);

      const downloadedPath = await download.path();
      if (!downloadedPath) throw new Error('Expected downloaded .xlsx file path');
      const fileBytes = await readFile(downloadedPath);
      const downloadedSha256 = createHash('sha256').update(fileBytes).digest('hex');

      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(fileBytes as unknown as Parameters<ExcelJS.Xlsx['load']>[0]);
      expect(workbook.worksheets.map((ws) => ws.name)).toEqual([
        'Doi chieu So cai',
        'D02-LT',
        '05-KK-TNCN',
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
      const glSheetText = (sheetTexts['Doi chieu So cai'] ?? []).join(' | ');
      for (const expected of ['334', '3383', '3384', '3386', '3382', '3335', '141', '05/KK-TNCN', 'Khớp']) {
        expect(glSheetText).toContain(expected);
      }

      // Formula-injection neutralization & sealed-ID protection across D02-LT & 05-KK-TNCN.
      expect(allCellStrings).toContain(`'${empFormulaName}`);
      expect(allCellStrings).toContain(`'${empFormulaTitle}`);
      expect(allCellStrings).toContain(empSangName);
      const allTextJoined = allCellStrings.join('\n');
      expect(allTextJoined).toContain('niêm phong');
      assertZeroForbiddenTerms(allTextJoined, sealedIds, 'exported filing pack workbook');

      // Zero-PII verification in ludy_kernel.audit_event for both filing_pack.export and gl_reconcile.ai_audit.
      const exportAuditRows = sql<{ detail: Record<string, unknown>; raw: string }>(
        `SELECT detail, audit_event::text AS raw
           FROM ludy_kernel.audit_event
          WHERE org_id = :'orgId'::uuid
            AND command = 'hr.payroll.filing_pack.export'
            AND outcome = 'ok'
          ORDER BY id DESC
          LIMIT 5`,
        { orgId },
      );
      expect(exportAuditRows.length).toBeGreaterThanOrEqual(1);
      expect(exportAuditRows[0]?.detail).toMatchObject({
        month: TARGET_MONTH,
        quarter: TARGET_QUARTER,
        legalEntityId: defaultEntityId,
        employeeCount: 2,
        sha256: downloadedSha256,
      });
      expect(Number(exportAuditRows[0]?.detail.d02Rows ?? 0)).toBeGreaterThanOrEqual(2);
      expect(Number(exportAuditRows[0]?.detail.kkRows ?? 0)).toBeGreaterThanOrEqual(2);
      assertZeroForbiddenTerms(
        JSON.stringify(exportAuditRows),
        sensitivePii,
        'audit_event hr.payroll.filing_pack.export',
      );

      const aiAuditRows = sql<{ detail: Record<string, unknown>; raw: string }>(
        `SELECT detail, audit_event::text AS raw
           FROM ludy_kernel.audit_event
          WHERE org_id = :'orgId'::uuid
            AND command = 'hr.payroll.gl_reconcile.ai_audit'
            AND outcome = 'ok'
          ORDER BY id DESC
          LIMIT 5`,
        { orgId },
      );
      expect(aiAuditRows.length).toBeGreaterThanOrEqual(1);
      expect(aiAuditRows[0]?.detail).toMatchObject({
        month: TARGET_MONTH,
        legalEntityId: defaultEntityId,
        regime: 'tt99',
        outcome: 'off',
        language: 'vi',
      });
      assertZeroForbiddenTerms(
        JSON.stringify(aiAuditRows),
        sensitivePii,
        'audit_event hr.payroll.gl_reconcile.ai_audit',
      );
    });

    await test.step('5. Desktop (1280x800) & Mobile (375x812) horizontal overflow, >= 44px touch targets & WCAG 2.2 AA scan', async () => {
      // Desktop 1280x800 audit on /hr/declarations (both S24 panels active with data + Ly box open).
      await page.setViewportSize({ width: 1280, height: 800 });
      expect(
        await scanPanelA11y(page, 'hr-filing-pack-card', 'desktop 1280px HrFilingPackCard'),
      ).toEqual([]);
      expect(
        await scanPanelA11y(page, 'hr-gl-reconcile-panel', 'desktop 1280px HrPayrollGlReconcilePanel'),
      ).toEqual([]);

      // Mobile 375x812 audit.
      await page.setViewportSize({ width: 375, height: 812 });

      await assertMinTouchHeight(page.getByTestId('hr-filing-pack-month'), 'Filing pack month input');
      await assertMinTouchHeight(page.getByTestId('hr-filing-pack-download-btn'), 'Filing pack download button');
      await assertMinTouchHeight(page.getByTestId('hr-gl-reconcile-open-ledger'), 'GL reconcile open ledger link');
      await assertMinTouchHeight(page.getByTestId('hr-gl-reconcile-month'), 'GL reconcile month input');
      await assertMinTouchHeight(page.getByTestId('hr-gl-reconcile-entity'), 'GL reconcile entity select');
      await assertMinTouchHeight(page.getByTestId('hr-gl-reconcile-refresh-btn'), 'GL reconcile refresh button');
      await assertMinTouchHeight(page.getByTestId('hr-gl-reconcile-explain-btn'), 'GL reconcile explain button');

      expect(
        await scanPanelA11y(page, 'hr-filing-pack-card', 'mobile 375px HrFilingPackCard'),
      ).toEqual([]);
      expect(
        await scanPanelA11y(page, 'hr-gl-reconcile-panel', 'mobile 375px HrPayrollGlReconcilePanel'),
      ).toEqual([]);
    });

    expect(pageErrors).toEqual([]);
  } finally {
    await adminCtx.close();
  }
});
