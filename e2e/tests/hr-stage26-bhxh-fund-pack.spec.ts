// SPDX-License-Identifier: AGPL-3.0-only
// Stage 26 (S26-3, #8610): End-to-end Playwright suite for BHXH C12-TS Fund-by-Fund Reconciliation
// (3383/3384/3385-3386/3382), D02-LT & TK1-TS readiness, inline Ly variance explainer (AI off),
// 1-Click BHXH Dossier Pack (.xlsx), zero-PII audit_event verification,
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
const PREV_MONTH = '2026-02';
const TARGET_MONTH = '2026-03';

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

async function approveRunInDb(
  request: APIRequestContext,
  token: string,
  slug: string,
  orgId: string,
  approvedBy: string,
  month: string,
): Promise<{
  runId: string;
  lines: Array<{
    employeeId: string;
    figures: { employeeInsurance: string; employerInsurance: string } | null;
  }>;
}> {
  const openRun = await postRpc(request, 'hr/payroll/runs/open', token, slug, { month });
  expect(openRun.status, `hr/payroll/runs/open (${month}) failed: ${openRun.text}`).toBe(200);
  const runId = (openRun.json as { json: { runId: string } }).json.runId;
  expect(runId).not.toBe('');

  const sheetRes = await postRpc(request, 'hr/payroll/runs/sheet', token, slug, { runId });
  expect(sheetRes.status, `hr/payroll/runs/sheet (${month}) failed: ${sheetRes.text}`).toBe(200);
  const sheet = (
    sheetRes.json as {
      json: {
        fingerprint: string;
        totals: Record<string, string>;
        lines: Array<{
          employeeId: string;
          figures: { employeeInsurance: string; employerInsurance: string } | null;
        }>;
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

  return { runId, lines: sheet.lines };
}

function addIntegerVnd(raw: string, delta: number): string {
  const normalized = raw.trim().replace(/\.0+$/, '');
  return (BigInt(normalized) + BigInt(delta)).toString();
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

test('Stage 26 BHXH C12-TS Fund Reconcile, Inline Ly Audit, 1-Click Dossier Pack (.xlsx) & 375px WCAG 2.2 AA', async ({
  page,
  browser,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const ownerEmail = newEmail('hr-s26-owner');
  const adminEmail = newEmail('hr-s26-admin');

  const emp1Name = 'Nguyễn Văn Minh S26';
  const emp1Cccd = '079090999888';
  // Checksum-invalid synthetic BHXH number to satisfy canary validation without real PII.
  const emp1Bhxh = '8899001122';
  const emp1Mst = '8123456790';
  const emp1BankAcc = '001100002222';

  const emp2Name = '=SUM(A1:A2)';
  const emp2Title = '=CMD|calc';
  const emp2CsvAliasName = 'Nhân viên Công thức S26';
  const c12UploadFilename = 'c12-bhxh-2026-03.csv';

  const sensitivePii = [
    emp1Name,
    emp1Cccd,
    emp1Bhxh,
    emp1Mst,
    emp1BankAcc,
    emp2Name,
    emp2Title,
    emp2CsvAliasName,
    c12UploadFilename,
  ];
  const sealedIds = [emp1Cccd, emp1Bhxh, emp1Mst, emp1BankAcc];

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Stage 26 Quỹ BHXH');

  await page.goto(`/o/${slug}/settings/security`);
  await enrollTotp(page);
  await expect(page.getByText('Đang bật')).toBeVisible();

  const ownerToken = await requireAccessToken(page);

  let orgId = '';
  let ownerUserId = '';
  let defaultEntityId = '';
  let emp1Id = '';
  let emp2Id = '';
  let marRunId = '';
  let marLines: Array<{
    employeeId: string;
    figures: { employeeInsurance: string; employerInsurance: string } | null;
  }> = [];
  let c12ReconcileId = '';
  let adminToken = '';

  const adminCtx = await browser.newContext({
    baseURL: new URL(page.url()).origin,
    viewport: { width: 1280, height: 800 },
  });
  const adminPage = await adminCtx.newPage();
  adminPage.on('pageerror', (err) => pageErrors.push(`adminPage: ${err.message}`));

  try {
    await test.step('0. Seed TT99 books, four-eyes admin, 2 employees, 2026-02 & 2026-03 approved runs', async () => {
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

      // Switch books to Circular 99 (TT99) from 2026-01-01 so PAYROLL_POSTING_MAPS.tt99 (3383/3384/3386/3382) applies.
      const setRegimeRes = await postRpc(page.request, 'booksRegime/set', ownerToken, slug, {
        legalEntityId: defaultEntityId,
        effectiveFrom: '2026-01-01',
        regime: 'tt99',
        taxAuthorityNotified: true,
        idempotencyKey: randomUUID(),
      });
      expect(setRegimeRes.status, `booksRegime/set failed: ${setRegimeRes.text}`).toBe(200);

      // Invite & onboard a separate admin approver (four-eyes rule on Finance posting & payments).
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

      // Employee 1: continuous since 2026-02 with sealed CCCD, BHXH, MST & bank account canary strings.
      const addEmp1 = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
        displayName: emp1Name,
        jobTitle: 'Kế toán trưởng',
        identityNumber: emp1Cccd,
        insuranceNumber: emp1Bhxh,
        taxCode: emp1Mst,
        bankCode: 'VCB',
        accountNumber: emp1BankAcc,
        employment: {
          effectiveFrom: '2026-02-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '20000000',
          payFunction: 'admin',
        },
      });
      expect(addEmp1.status, `add emp1 failed: ${addEmp1.text}`).toBe(200);
      emp1Id = (addEmp1.json as { json: { employeeId: string } }).json.employeeId;
      expect(emp1Id).not.toBe('');

      // Approve 2026-02 payroll run (unposted to GL so 2026-03 GL openingCredit remains 0).
      await approveRunInDb(page.request, ownerToken, slug, orgId, ownerUserId, PREV_MONTH);

      // Employee 2: new hire in 2026-03 WITHOUT insuranceNumber & with formula-injection canary name/title.
      const addEmp2 = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
        displayName: emp2Name,
        jobTitle: emp2Title,
        employment: {
          effectiveFrom: '2026-03-01',
          contractType: 'fixed_term',
          termMonths: 12,
          region: 'I',
          baseWage: '15000000',
          payFunction: 'sales',
        },
      });
      expect(addEmp2.status, `add emp2 failed: ${addEmp2.text}`).toBe(200);
      emp2Id = (addEmp2.json as { json: { employeeId: string } }).json.employeeId;
      expect(emp2Id).not.toBe('');

      // Open & approve 2026-03 payroll run.
      const mar = await approveRunInDb(page.request, ownerToken, slug, orgId, ownerUserId, TARGET_MONTH);
      marRunId = mar.runId;
      marLines = mar.lines;
    });

    await test.step('1. /hr/declarations shows unposted TT99 3383/3384/3386/3382, D02-LT increase (1) & TK1-TS missing (1)', async () => {
      await page.goto(`/o/${slug}/hr/declarations`);

      const reconcilePanel = page.getByTestId('hr-bhxh-fund-reconcile-panel');
      await expect(reconcilePanel).toBeVisible();
      await reconcilePanel.getByTestId('hr-bhxh-fund-reconcile-month').fill(TARGET_MONTH);

      await expect(reconcilePanel.getByTestId('hr-bhxh-fund-reconcile-regime-badge')).toContainText('TT99');
      await expect(reconcilePanel.getByTestId('hr-bhxh-fund-reconcile-c12-badge')).toHaveText('Chưa tải C12');
      await expect(reconcilePanel.getByTestId('hr-bhxh-fund-reconcile-d02-badge')).toHaveText(
        'D02-LT · Tăng: 1 · Điều chỉnh: 0 · Giảm: 0',
      );
      await expect(reconcilePanel.getByTestId('hr-bhxh-fund-reconcile-tk1ts-badge')).toHaveText(
        'TK1-TS thiếu mã số BHXH: 1',
      );
      await expect(reconcilePanel.getByTestId('hr-bhxh-fund-reconcile-kpi-d02')).toContainText('1');

      for (const code of ['3383', '3384', '3386', '3382']) {
        await expect(reconcilePanel.getByTestId(`hr-bhxh-fund-reconcile-row-${code}`)).toContainText('Chưa ghi sổ');
      }

      const packCard = page.getByTestId('hr-bhxh-pack-card');
      await expect(packCard).toBeVisible();
      await packCard.getByTestId('hr-bhxh-pack-month').fill(TARGET_MONTH);

      await expect(packCard.getByTestId('hr-bhxh-pack-d02-badge')).toHaveText('D02-LT: 2 NLĐ · 1 biến động');
      await expect(packCard.getByTestId('hr-bhxh-pack-tk1ts-badge')).toHaveText(
        'TK1-TS: 1 có số BHXH · 1 thiếu số',
      );
      await expect(packCard.getByTestId('hr-bhxh-pack-gl-badge')).toHaveText('Lệch quỹ 338x với Sổ cái');
      await expect(packCard.getByTestId('hr-bhxh-pack-c12-badge')).toHaveText('Chưa có đối chiếu C12');
      for (const code of ['3383', '3384', '3386', '3382']) {
        await expect(packCard).toContainText(code);
      }
    });

    await test.step('2. Post 2026-03 payroll to GL + remit insurance & union -> all 4 funds matched (0 unpaid) & pack tie-out badge', async () => {
      const reqPosting = await postRpc(page.request, 'inbox/request', ownerToken, slug, {
        command: 'finance.payroll_posting.record',
        idempotencyKey: randomUUID(),
        input: { runId: marRunId },
      });
      expect(reqPosting.status, `inbox/request payroll_posting failed: ${reqPosting.text}`).toBe(200);
      await approveProposalViaRpc(
        adminPage.request,
        adminToken,
        slug,
        (reqPosting.json as { json: { proposalId: string } }).json.proposalId,
        'payroll posting',
      );

      for (const kind of ['insurance', 'union'] as const) {
        const reqPay = await postRpc(page.request, 'inbox/request', ownerToken, slug, {
          command: 'finance.payroll_payment.record',
          idempotencyKey: randomUUID(),
          input: {
            runId: marRunId,
            kind,
            type: 'bank_debit',
            date: '2026-03-31',
            cashAccount: '112',
          },
        });
        expect(reqPay.status, `inbox/request payroll_payment ${kind} failed: ${reqPay.text}`).toBe(200);
        await approveProposalViaRpc(
          adminPage.request,
          adminToken,
          slug,
          (reqPay.json as { json: { proposalId: string } }).json.proposalId,
          `payroll payment ${kind}`,
        );
      }

      // Verify month switch + refresh reloads GL matched state cleanly across all 4 funds.
      const reconcilePanel = page.getByTestId('hr-bhxh-fund-reconcile-panel');
      const monthInput = reconcilePanel.getByTestId('hr-bhxh-fund-reconcile-month');
      await monthInput.fill('2026-01');
      await expect(reconcilePanel).toContainText('Chưa có phát sinh bảo hiểm hoặc số dư TK 338x trong tháng này');
      await monthInput.fill(TARGET_MONTH);
      await reconcilePanel.getByTestId('hr-bhxh-fund-reconcile-refresh-btn').click();

      for (const code of ['3383', '3384', '3386', '3382']) {
        const row = reconcilePanel.getByTestId(`hr-bhxh-fund-reconcile-row-${code}`);
        await expect(row).toContainText('Đã khớp & nộp đủ');
        await expect(row.locator('[data-label="Chênh lệch Có"]')).toHaveText(/0\s*₫/);
        await expect(row.locator('[data-label="Còn phải nộp"]')).toHaveText(/0\s*₫/);
      }

      // Reload page so HrBhxhFundPackCard fetches fresh GL 338x tie-out.
      await page.reload();
      await page.getByTestId('hr-bhxh-fund-reconcile-panel').getByTestId('hr-bhxh-fund-reconcile-month').fill(TARGET_MONTH);
      for (const code of ['3383', '3384', '3386', '3382']) {
        await expect(
          page.getByTestId('hr-bhxh-fund-reconcile-panel').getByTestId(`hr-bhxh-fund-reconcile-row-${code}`),
        ).toContainText('Đã khớp & nộp đủ');
      }

      const packCard = page.getByTestId('hr-bhxh-pack-card');
      await packCard.getByTestId('hr-bhxh-pack-month').fill(TARGET_MONTH);
      await expect(packCard.getByTestId('hr-bhxh-pack-gl-badge')).toHaveText('Khớp quỹ 338x với Sổ cái');
    });

    await test.step('3. Save & confirm C12 CSV with 100,000 VND discrepancy -> c12 variance surfaces on both panels', async () => {
      const emp1Line = marLines.find((l) => l.employeeId === emp1Id);
      const emp2Line = marLines.find((l) => l.employeeId === emp2Id);
      expect(emp1Line?.figures).toBeTruthy();
      expect(emp2Line?.figures).toBeTruthy();

      const emp1EmpIns = addIntegerVnd(emp1Line!.figures!.employeeInsurance, 0);
      const emp1ErIns = addIntegerVnd(emp1Line!.figures!.employerInsurance, 0);
      const emp2EmpIns = addIntegerVnd(emp2Line!.figures!.employeeInsurance, 0);
      const emp2ErPlus100k = addIntegerVnd(emp2Line!.figures!.employerInsurance, 100_000);

      // Use non-formula CSV name for Employee 2 (c12.save refuses formula prefixes in CSV);
      // DB employee display_name remains '=SUM(A1:A2)' so Sheet 2/3/4 test formula neutralization.
      const c12Csv = [
        'Mã NV,Họ và tên,Mức đóng BHXH,NLĐ đóng,Đơn vị đóng',
        `${emp1Id},${emp1Name},20000000,${emp1EmpIns},${emp1ErIns}`,
        `${emp2Id},${emp2CsvAliasName},15000000,${emp2EmpIns},${emp2ErPlus100k}`,
      ].join('\n');

      const saveC12 = await postRpc(page.request, 'hr/payroll/c12/save', ownerToken, slug, {
        periodMonth: TARGET_MONTH,
        fileType: 'csv',
        fileName: c12UploadFilename,
        csvText: c12Csv,
      });
      expect(saveC12.status, `hr/payroll/c12/save failed: ${saveC12.text}`).toBe(200);
      c12ReconcileId = (saveC12.json as { json: { reconcile: { id: string } } }).json.reconcile.id;
      expect(c12ReconcileId).not.toBe('');

      const confirmC12 = await postRpc(page.request, 'hr/payroll/c12/confirm', ownerToken, slug, {
        reconcileId: c12ReconcileId,
      });
      expect(confirmC12.status, `hr/payroll/c12/confirm failed: ${confirmC12.text}`).toBe(200);

      await page.reload();
      const reconcilePanel = page.getByTestId('hr-bhxh-fund-reconcile-panel');
      await reconcilePanel.getByTestId('hr-bhxh-fund-reconcile-month').fill(TARGET_MONTH);

      await expect(reconcilePanel.getByTestId('hr-bhxh-fund-reconcile-c12-badge')).toHaveText('Đã có thông báo C12');
      await expect(reconcilePanel.getByTestId('hr-bhxh-fund-reconcile-kpi-c12-diff')).toContainText(
        /\+100\.000\s*₫/,
      );
      await expect(reconcilePanel.getByTestId('hr-bhxh-fund-reconcile-readiness-grid')).toContainText(
        'Lệch mức đóng: 1',
      );

      const packCard = page.getByTestId('hr-bhxh-pack-card');
      await packCard.getByTestId('hr-bhxh-pack-month').fill(TARGET_MONTH);
      await expect(packCard.getByTestId('hr-bhxh-pack-c12-badge')).toHaveText('C12 lệch 1 dòng');
      await expect(packCard.getByTestId('hr-bhxh-pack-gl-badge')).toHaveText('Khớp quỹ 338x với Sổ cái');
    });

    await test.step('4. Inline Ly AI-off explainer & zero-PII audit_event verification (read + ai_audit)', async () => {
      const reconcilePanel = page.getByTestId('hr-bhxh-fund-reconcile-panel');
      await reconcilePanel.getByTestId('hr-bhxh-fund-reconcile-explain-btn').click();

      const explainBox = reconcilePanel.getByTestId('hr-bhxh-fund-reconcile-explain-box');
      await expect(explainBox).toBeVisible();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(explainBox).toContainText('Chế độ xác định (AI tắt)');
      await expect(explainBox).toContainText(TARGET_MONTH);

      const explainText = (await explainBox.textContent()) ?? '';
      assertZeroForbiddenTerms(explainText, sensitivePii, 'Ly BHXH fund reconcile explain box');

      const readAuditRows = sql<{ detail: Record<string, unknown>; raw: string }>(
        `SELECT detail, audit_event::text AS raw
           FROM ludy_kernel.audit_event
          WHERE org_id = :'orgId'::uuid
            AND command = 'hr.payroll.bhxh_reconcile.read'
            AND outcome = 'ok'
          ORDER BY id DESC
          LIMIT 5`,
        { orgId },
      );
      expect(readAuditRows.length).toBeGreaterThanOrEqual(1);
      expect(readAuditRows[0]?.detail).toMatchObject({
        scope: 'hr.payroll_bhxh_reconcile',
        period_month: 'm_2026_03',
      });
      assertZeroForbiddenTerms(
        JSON.stringify(readAuditRows),
        sensitivePii,
        'audit_event hr.payroll.bhxh_reconcile.read',
      );

      const aiAuditRows = sql<{ detail: Record<string, unknown>; raw: string }>(
        `SELECT detail, audit_event::text AS raw
           FROM ludy_kernel.audit_event
          WHERE org_id = :'orgId'::uuid
            AND command = 'hr.payroll.bhxh_reconcile.ai_audit'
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
        mismatchCount: 0,
        unpostedCount: 0,
        c12Imported: true,
        missingInsuranceCount: 1,
      });
      assertZeroForbiddenTerms(
        JSON.stringify(aiAuditRows),
        sensitivePii,
        'audit_event hr.payroll.bhxh_reconcile.ai_audit',
      );
    });

    await test.step('5. 1-Click BHXH Dossier Pack .xlsx download, ExcelJS 4-sheet & neutralization checks, and zero-PII audit_event', async () => {
      const packCard = page.getByTestId('hr-bhxh-pack-card');
      const downloadPromise = page.waitForEvent('download');
      await packCard.getByTestId('hr-bhxh-pack-download-btn').click();
      const download = await downloadPromise;
      expect(download.suggestedFilename()).toBe(`ludy-ho-so-bhxh-${TARGET_MONTH}.xlsx`);
      await expect(packCard.getByTestId('hr-bhxh-pack-action-notice')).toContainText(
        `ludy-ho-so-bhxh-${TARGET_MONTH}.xlsx`,
      );

      const downloadedPath = await download.path();
      if (!downloadedPath) throw new Error('Expected downloaded .xlsx file path');
      const fileBytes = await readFile(downloadedPath);
      const downloadedSha256 = createHash('sha256').update(fileBytes).digest('hex');

      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(fileBytes as unknown as Parameters<ExcelJS.Xlsx['load']>[0]);
      expect(workbook.worksheets.map((ws) => ws.name)).toEqual([
        'Doi chieu 338x-C12',
        'D02-LT',
        'TK1-TS San sang',
        'Chenh lech C12',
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

      const coverText = (sheetTexts['Doi chieu 338x-C12'] ?? []).join(' | ');
      for (const expected of ['3383', '3384', '3386', '3382', 'Khớp', 'C12 đã xác nhận']) {
        expect(coverText).toContain(expected);
      }

      // Formula-injection neutralization verified on Sheet 2 (D02-LT), Sheet 3 (TK1-TS San sang) & Sheet 4 (Chenh lech C12).
      const d02Strings = sheetTexts['D02-LT'] ?? [];
      const tk1tsStrings = sheetTexts['TK1-TS San sang'] ?? [];
      const c12Strings = sheetTexts['Chenh lech C12'] ?? [];
      expect(d02Strings).toContain(`'${emp2Name}`);
      expect(d02Strings).toContain(`'${emp2Title}`);
      expect(tk1tsStrings).toContain(`'${emp2Name}`);
      expect(tk1tsStrings).toContain('Co so BHXH');
      expect(tk1tsStrings).toContain('Chua co so BHXH');
      expect(c12Strings).toContain(`'${emp2Name}`);
      expect(c12Strings).toContain(c12ReconcileId);
      expect(allCellStrings).toContain(emp1Name);

      // Sealed CCCD/BHXH/MST/bank accounts & raw C12 upload filename must stay absent from workbook.
      const allTextJoined = allCellStrings.join('\n');
      expect(allTextJoined).toContain('niêm phong');
      assertZeroForbiddenTerms(
        allTextJoined,
        [...sealedIds, c12UploadFilename],
        'exported BHXH dossier pack workbook',
      );

      const exportAuditRows = sql<{ detail: Record<string, unknown>; raw: string }>(
        `SELECT detail, audit_event::text AS raw
           FROM ludy_kernel.audit_event
          WHERE org_id = :'orgId'::uuid
            AND command = 'hr.payroll.bhxh_pack.export'
            AND outcome = 'ok'
          ORDER BY id DESC
          LIMIT 5`,
        { orgId },
      );
      expect(exportAuditRows.length).toBeGreaterThanOrEqual(1);
      expect(exportAuditRows[0]?.detail).toMatchObject({
        month: TARGET_MONTH,
        legalEntityId: defaultEntityId,
        regime: 'tt99',
        d02Count: 1,
        tk1tsCount: 2,
        c12DiffCount: 1,
        sha256: downloadedSha256,
      });
      assertZeroForbiddenTerms(
        JSON.stringify(exportAuditRows),
        [...sensitivePii, c12UploadFilename],
        'audit_event hr.payroll.bhxh_pack.export',
      );
    });

    await test.step('6. Desktop (1280x800) & Mobile (375x812) horizontal overflow, >= 44px touch targets & WCAG 2.2 AA scan', async () => {
      // Desktop 1280x800 audit on both Stage 26 cards (with live data & Ly explain box open).
      await page.setViewportSize({ width: 1280, height: 800 });
      await expect(page.getByTestId('hr-bhxh-fund-reconcile-explain-box')).toBeVisible();

      expect(
        await scanPanelA11y(page, 'hr-bhxh-fund-reconcile-panel', 'desktop 1280px HrBhxhFundReconcilePanel'),
      ).toEqual([]);
      expect(
        await scanPanelA11y(page, 'hr-bhxh-pack-card', 'desktop 1280px HrBhxhFundPackCard'),
      ).toEqual([]);

      // Mobile 375x812 audit.
      await page.setViewportSize({ width: 375, height: 812 });

      const reconcilePanel = page.getByTestId('hr-bhxh-fund-reconcile-panel');
      await assertMinTouchHeight(
        reconcilePanel.getByTestId('hr-bhxh-fund-reconcile-open-ledger'),
        'BHXH reconcile open ledger link',
      );
      await assertMinTouchHeight(
        reconcilePanel.getByTestId('hr-bhxh-fund-reconcile-month'),
        'BHXH reconcile month input',
      );
      await assertMinTouchHeight(
        reconcilePanel.getByTestId('hr-bhxh-fund-reconcile-entity'),
        'BHXH reconcile entity select',
      );
      await assertMinTouchHeight(
        reconcilePanel.getByTestId('hr-bhxh-fund-reconcile-refresh-btn'),
        'BHXH reconcile refresh button',
      );
      await assertMinTouchHeight(
        reconcilePanel.getByTestId('hr-bhxh-fund-reconcile-explain-btn'),
        'BHXH reconcile explain button',
      );

      const packCard = page.getByTestId('hr-bhxh-pack-card');
      await assertMinTouchHeight(packCard.getByTestId('hr-bhxh-pack-month'), 'BHXH pack month input');
      await assertMinTouchHeight(packCard.getByTestId('hr-bhxh-pack-download-btn'), 'BHXH pack download button');

      expect(
        await scanPanelA11y(page, 'hr-bhxh-fund-reconcile-panel', 'mobile 375px HrBhxhFundReconcilePanel'),
      ).toEqual([]);
      expect(
        await scanPanelA11y(page, 'hr-bhxh-pack-card', 'mobile 375px HrBhxhFundPackCard'),
      ).toEqual([]);
    });

    expect(pageErrors).toEqual([]);
  } finally {
    await adminCtx.close();
  }
});
