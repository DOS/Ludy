// SPDX-License-Identifier: AGPL-3.0-only
// Pilot/GA Readiness Audit E2E suite (#7051) for /hr/recruiting (Stage 12C, Stage 14B, channel ROI)
// and /hr/payroll (Stage 14C department cost + formula-safe xlsx, Stage 11E VietQR gate + non-admin 403 RBAC),
// plus 375px mobile overflow verification with AI off.
import { expect, test, type APIRequestContext, type Download, type Page } from '@playwright/test';
import ExcelJS from 'exceljs';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';
import { nextTotp } from '../lib/totp.ts';

function vietnamMonthParts(): { currentMonth: string; prevMonth: string } {
  const today = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10);
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const prevYear = month === 1 ? year - 1 : year;
  const prevM = month === 1 ? 12 : month - 1;
  return {
    currentMonth: today.slice(0, 7),
    prevMonth: `${prevYear}-${String(prevM).padStart(2, '0')}`,
  };
}

async function enrollTotp(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Bật xác thực hai lớp' }).click();
  const secret = (await page.getByLabel('Khóa thiết lập').textContent())?.trim() ?? '';
  if (!secret) throw new Error('Expected non-empty TOTP setup key');
  const { code } = await nextTotp(secret);
  await page.getByLabel('Mã xác thực').fill(code);
  await page.getByRole('button', { name: 'Xác nhận', exact: true }).click();
  return secret;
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
  slug: string,
  input: unknown,
): Promise<{ status: number; text: string; json: unknown }> {
  const response = await request.post(`/api/rpc/${path}`, {
    headers: {
      authorization: `Bearer ${token}`,
      'x-ludy-org': slug,
      'content-type': 'application/json',
    },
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

async function inspectExportedXlsx(download: Download): Promise<{ formulaCells: number; text: string }> {
  const filePath = await download.path();
  if (!filePath) throw new Error('Expected downloaded file path on disk');
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  let formulaCells = 0;
  const parts: string[] = [];
  for (const sheet of workbook.worksheets) {
    sheet.eachRow((row) => {
      row.eachCell((cell) => {
        if (cell.formula || cell.type === ExcelJS.ValueType.Formula) formulaCells += 1;
        if (cell.value !== null && cell.value !== undefined) parts.push(String(cell.value));
      });
    });
  }
  return { formulaCells, text: parts.join('\n') };
}

test('Stage 14 recruiting & payroll audit (S12-3, S14-2, S14-3, S11-5, RBAC 403, 375px mobile) runs with AI off', async ({
  page,
  browser,
}) => {
  const { currentMonth, prevMonth } = vietnamMonthParts();
  const deptName = 'Phòng Kinh doanh S14';
  const deptCode = 'KD-S14';
  const employeeName = 'Trần Văn Lương S14';
  const employeeWage = '18000000';
  const openingTitle = 'Chuyên viên Kinh doanh B2B';
  const candidateName = 'Lê Hoàng Tuyển Dụng';
  const candidateEmail = 'hoang.le.s14@example.com';
  const candidatePhone = '0900000007';

  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto('/');
  await signInNewUser(page, newEmail('hr-s14-audit-owner'));
  const slug = await createOrg(page, 'Công ty Kiểm Định Nhân Sự 14');

  let runId = '';
  let candidateId = '';

  await test.step('seed department, employee, draft payroll run, opening, and candidate via API', async () => {
    await page.goto(`/o/${slug}/settings/security`);
    await enrollTotp(page);
    await expect(page.getByText('Đang bật')).toBeVisible();

    const ownerToken = await requireAccessToken(page);

    const deptRes = await postRpc(page.request, 'hr/departments/add', ownerToken, slug, {
      name: deptName,
      code: deptCode,
      payFunction: 'sales',
    });
    expect(deptRes.status, `hr/departments/add failed: ${deptRes.text}`).toBe(200);
    const departmentId = (deptRes.json as { json?: { departmentId?: string } })?.json?.departmentId ?? '';
    expect(departmentId).not.toBe('');

    const empRes = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
      displayName: employeeName,
      departmentId,
      jobTitle: openingTitle,
      bankCode: 'VCB',
      accountNumber: '001100001234',
      employment: {
        effectiveFrom: `${currentMonth}-01`,
        contractType: 'indefinite',
        region: 'I',
        payFunction: 'sales',
        baseWage: employeeWage,
      },
    });
    expect(empRes.status, `hr/payroll/employees/add failed: ${empRes.text}`).toBe(200);

    const runRes = await postRpc(page.request, 'hr/payroll/runs/open', ownerToken, slug, {
      month: currentMonth,
    });
    expect(runRes.status, `hr/payroll/runs/open failed: ${runRes.text}`).toBe(200);
    runId = (runRes.json as { json?: { runId?: string } })?.json?.runId ?? '';
    expect(runId).not.toBe('');

    const openingRes = await postRpc(page.request, 'hr/recruiting/openings/add', ownerToken, slug, {
      departmentId,
      title: openingTitle,
      departmentName: deptName,
      contractType: 'indefinite',
      region: 'I',
      payFunction: 'sales',
      budgetMinWage: '15000000',
      budgetMaxWage: '22000000',
      requiredSkills: ['B2B Sales', 'CRM', 'Excel'],
    });
    expect(openingRes.status, `hr/recruiting/openings/add failed: ${openingRes.text}`).toBe(200);
    const openingId = (openingRes.json as { json?: { openingId?: string } })?.json?.openingId ?? '';
    expect(openingId).not.toBe('');

    const candRes = await postRpc(page.request, 'hr/recruiting/candidates/add', ownerToken, slug, {
      openingId,
      source: 'job_board',
      sourceChannel: 'topcv',
      displayName: candidateName,
      email: candidateEmail,
      phone: candidatePhone,
      yearsExperience: 3,
      matchedSkills: ['B2B Sales', 'CRM'],
      expectedWage: '18500000',
      notes: 'Ứng viên có kinh nghiệm B2B SaaS và sử dụng CRM thành thạo.',
    });
    expect(candRes.status, `hr/recruiting/candidates/add failed: ${candRes.text}`).toBe(200);
    candidateId = (candRes.json as { json?: { candidateId?: string } })?.json?.candidateId ?? '';
    expect(candidateId).not.toBe('');
  });

  await test.step('Step 1 (/hr/recruiting): channel ROI, source filter, S12-3 email drawer, and S14-2 JD-CV screening with AI off', async () => {
    await page.goto(`/o/${slug}/hr/recruiting`);
    await expect(page.getByRole('heading', { name: 'Tuyển dụng', exact: true })).toBeVisible();

    const channelRoi = page.getByTestId('hr-analytics-channel-roi');
    await expect(channelRoi).toBeVisible();
    const topcvRow = channelRoi.getByTestId('hr-analytics-channel-row').filter({ hasText: 'TopCV' });
    await expect(topcvRow).toBeVisible();
    await expect(topcvRow).toContainText('1');

    const candRow = page.getByTestId('hr-candidate-row').filter({ hasText: candidateName });
    await expect(candRow).toBeVisible();
    await expect(candRow).toContainText('TopCV');

    const channelFilter = page.getByTestId('hr-filter-source-channel');
    await channelFilter.selectOption('linkedin');
    await expect(candRow).toHaveCount(0);
    await channelFilter.selectOption('topcv');
    await expect(candRow).toBeVisible();
    await channelFilter.selectOption('');

    await candRow.getByTestId('hr-candidate-open').click();
    const detail = page.getByTestId('hr-candidate-detail');
    await expect(detail).toBeVisible();

    // S12-3: 1-click candidate email drawer & deterministic template preview with AI off.
    const emailPanel = detail.getByTestId('hr-candidate-email-panel');
    await emailPanel.getByTestId('hr-candidate-email-toggle').click();
    const drawer = emailPanel.getByTestId('hr-candidate-email-drawer');
    await expect(drawer).toBeVisible();

    const preview = drawer.getByTestId('hr-candidate-email-preview');
    await expect(preview).toContainText(candidateName);
    await expect(preview).toContainText(openingTitle);
    await expect(preview).toContainText(candidateEmail);

    await drawer.getByTestId('hr-candidate-email-ly-draft').click();
    await expect(drawer.getByTestId('hr-candidate-email-ai-badge')).toContainText('Dùng mẫu chuẩn (AI đang tắt)');
    await expect(drawer.getByTestId('hr-candidate-email-subject')).not.toHaveValue('');
    await expect(drawer.getByTestId('hr-candidate-email-body')).not.toHaveValue('');
    await expect(drawer.getByRole('alert')).toHaveCount(0);

    await drawer.getByTestId('hr-candidate-email-template').selectOption('rejection_thankyou');
    await expect(preview).toContainText('Cảm ơn bạn đã ứng tuyển');
    await emailPanel.getByTestId('hr-candidate-email-toggle').click();
    await expect(drawer).toHaveCount(0);

    // S14-2: CandidateScreenPanel deterministic JD-CV criteria score + human notice with AI off.
    const screenPanel = detail.getByTestId('hr-candidate-screen-panel');
    await expect(screenPanel).toBeVisible();
    await screenPanel.getByTestId('hr-candidate-screen-include-notes').check();
    await screenPanel.getByTestId('hr-candidate-screen-run').click();

    const screenResult = screenPanel.getByTestId('hr-candidate-screen-result');
    await expect(screenResult).toBeVisible();
    await expect(screenResult.getByTestId('hr-candidate-screen-human-notice')).toContainText('Luật AI 134/2025/QH15');
    await expect(screenResult.getByTestId('hr-candidate-screen-score')).toHaveText(/^\d+(\.\d+)?%$/);
    await expect(screenResult.getByTestId('hr-candidate-screen-criteria')).toBeVisible();
    await expect(screenResult.getByTestId('hr-candidate-screen-matched').first()).toBeVisible();
    await expect(screenResult.getByTestId('hr-candidate-screen-missing').first()).toBeVisible();
    await expect(screenResult.getByTestId('hr-candidate-screen-ai-status')).toContainText(
      'AI đang tắt; hiển thị kết quả đối chiếu tiêu chí xác định.',
    );
  });

  await test.step('Step 2 (/hr/payroll): S14-3 department cost panel + xlsx export and S11-5 VietQR draft gate', async () => {
    await page.goto(`/o/${slug}/hr/payroll`);
    await page.getByTestId('hr-payroll-analytics-disclosure').locator('button[data-slot="disclosure-card-trigger"]').click();
    const costPanel = page.getByTestId('hr-department-cost-panel');
    await expect(costPanel).toBeVisible();

    // Month range validation (fromMonth > toMonth) disables export and renders error alert.
    await costPanel.getByTestId('hr-dept-cost-from').fill(currentMonth);
    await costPanel.getByTestId('hr-dept-cost-to').fill(prevMonth);
    await expect(costPanel.getByTestId('hr-dept-cost-range-error')).toContainText(
      'Tháng kết thúc phải lớn hơn hoặc bằng tháng bắt đầu.',
    );
    await expect(costPanel.getByTestId('hr-dept-cost-export-btn')).toBeDisabled();

    // Restore valid month range and enable includeDraftRuns so seeded draft run rolls up.
    await costPanel.getByTestId('hr-dept-cost-to').fill(currentMonth);
    await expect(costPanel.getByTestId('hr-dept-cost-range-error')).toHaveCount(0);

    await costPanel.getByTestId('hr-dept-cost-include-drafts').check();
    await expect(costPanel.getByTestId('hr-dept-cost-warnings')).toBeVisible();

    const deptTable = costPanel.getByTestId('hr-dept-cost-table');
    await expect(deptTable).toBeVisible();
    const deptRow = deptTable.getByTestId('hr-dept-cost-row').filter({ hasText: deptName });
    await expect(deptRow).toBeVisible();
    await expect(deptRow).toContainText(deptCode);

    const fnTable = costPanel.getByTestId('hr-dept-cost-fn-table');
    await expect(fnTable).toBeVisible();
    await expect(fnTable.getByTestId('hr-dept-cost-fn-row').filter({ hasText: 'Bán hàng' })).toBeVisible();

    const [xlsxDownload] = await Promise.all([
      page.waitForEvent('download'),
      costPanel.getByTestId('hr-dept-cost-export-btn').click(),
    ]);
    expect(xlsxDownload.suggestedFilename()).toBe(`chi-phi-nhan-su-phong-ban-${currentMonth}.xlsx`);
    const inspected = await inspectExportedXlsx(xlsxDownload);
    expect(inspected.formulaCells).toBe(0);
    expect(inspected.text).toContain(deptName);

    // S11-5: Open draft payroll run and verify VietQR + bank file + settlement stay hidden until approved (#2535).
    const runRow = page.getByTestId('hr-run-row').filter({ hasText: currentMonth }).first();
    await expect(runRow).toBeVisible();
    await runRow.getByTestId('hr-run-view').click();
    await expect(page.getByTestId('hr-sheet-title')).toContainText(currentMonth);

    await expect(page.getByTestId('hr-settlement')).toHaveCount(0);
    await expect(page.getByTestId('hr-bank-file')).toHaveCount(0);
    await expect(page.getByTestId('hr-payroll-vietqr-panel')).toHaveCount(0);

    // Verify backend VietQR gate refuses draft run with 409 HR_RUN_NOT_APPROVED when MFA is fresh.
    const ownerToken = await requireAccessToken(page);
    const vietqrDraftRes = await postRpc(page.request, 'hr/payroll/vietqrList', ownerToken, slug, { runId });
    expect(vietqrDraftRes.status, `Expected 409 on draft VietQR query, got ${vietqrDraftRes.text}`).toBe(409);
    expect(errorCodeOf(vietqrDraftRes.json)).toBe('HR_RUN_NOT_APPROVED');
  });

  await test.step('Step 3: 375x812 mobile viewport layout check has no horizontal overflow', async () => {
    await page.setViewportSize({ width: 375, height: 812 });

    await page.goto(`/o/${slug}/hr/recruiting`);
    await expect(page.getByRole('heading', { name: 'Tuyển dụng', exact: true })).toBeVisible();
    await expect(page.getByTestId('hr-analytics-channel-roi')).toBeVisible();
    await expect(page.getByTestId('hr-candidate-row').filter({ hasText: candidateName })).toBeVisible();
    const recruitingOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(recruitingOverflow.scrollWidth).toBeLessThanOrEqual(recruitingOverflow.innerWidth + 1);

    await page.goto(`/o/${slug}/hr/payroll`);
    await expect(page.getByRole('heading', { name: 'Bảng lương', exact: true })).toBeVisible();
    await page.getByTestId('hr-payroll-analytics-disclosure').locator('button[data-slot="disclosure-card-trigger"]').click();
    await expect(page.getByTestId('hr-department-cost-panel')).toBeVisible();
    await expect(page.getByTestId('hr-dept-cost-kpis')).toBeVisible();
    const payrollOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(payrollOverflow.scrollWidth).toBeLessThanOrEqual(payrollOverflow.innerWidth + 1);

    await page.setViewportSize({ width: 1280, height: 800 });
  });

  await test.step('Step 4: non-admin member receives 403 FORBIDDEN on VietQR, department cost, and screening RPCs', async () => {
    const memberEmail = newEmail('hr-s14-member');
    await page.goto(`/o/${slug}/settings/members`);
    await page.getByRole('button', { name: 'Mời thành viên' }).click();
    await page.getByPlaceholder(/^email@/).fill(memberEmail);
    await page.getByLabel('Vai trò', { exact: true }).selectOption('member');
    await page.getByRole('button', { name: 'Mời', exact: true }).click();
    const created = page.getByRole('status').filter({ hasText: `Đã tạo lời mời cho ${memberEmail}` });
    const inviteLink = (await created.getByText(/\/-\/invite#/).textContent())?.trim() ?? '';
    expect(inviteLink).toMatch(/\/-\/invite#/);

    const memberContext = await browser.newContext({ baseURL: new URL(page.url()).origin });
    try {
      const memberPage = await memberContext.newPage();
      await signInNewUser(memberPage, memberEmail);
      await memberPage.goto(inviteLink);
      await memberPage.getByRole('button', { name: 'Chấp nhận lời mời' }).click();
      await expect(memberPage).toHaveURL(new RegExp(`/o/${slug}/overview$`));

      await memberPage.goto(`/o/${slug}/settings/security`);
      await enrollTotp(memberPage);
      await expect(memberPage.getByText('Đang bật')).toBeVisible();

      const memberToken = await requireAccessToken(memberPage);
      const sensitiveStrings = [deptName, employeeName, employeeWage, candidateName, candidateEmail, candidatePhone];

      const forbiddenChecks: Array<[string, unknown]> = [
        ['hr/payroll/vietqrList', { runId }],
        [
          'hr/payroll/departmentCostSummary',
          { fromMonth: currentMonth, toMonth: currentMonth, includeDraftRuns: true, lang: 'vi' },
        ],
        [
          'hr/payroll/departmentCostExport',
          { fromMonth: currentMonth, toMonth: currentMonth, includeDraftRuns: true, lang: 'vi' },
        ],
        ['hr/recruiting/screenDraft', { candidateId, lang: 'vi', includeNotes: true }],
        [
          'hr/recruiting/email/draft',
          { candidateId, templateKind: 'interview_invite', includeBookingLink: false, lang: 'vi', withAi: true },
        ],
      ];

      for (const [rpcPath, input] of forbiddenChecks) {
        const res = await postRpc(memberPage.request, rpcPath, memberToken, slug, input);
        expect(res.status, `${rpcPath} should return 403 (got ${res.status}: ${res.text})`).toBe(403);
        expect(errorCodeOf(res.json), `${rpcPath} error code`).toBe('FORBIDDEN');
        for (const secretText of sensitiveStrings) {
          expect(res.text).not.toContain(secretText);
        }
      }
    } finally {
      await memberContext.close();
    }
  });

  expect(pageErrors).toEqual([]);
});
