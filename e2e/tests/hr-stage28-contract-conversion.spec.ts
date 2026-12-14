// SPDX-License-Identifier: AGPL-3.0-only
// Stage 28A (S28-3, #8750): End-to-end Playwright suite for Probation Extension & Contract Conversion 1-Click Hub
// (S28-1 #8748, S28-2 #8749): BLLD 2019 Art. 20/25 buckets, focus deep-links, over-cap probation rejection,
// compliant GH-TV-... extension, 1-click CN-HD-... & HDLD-... conversions across reload, zero-PII Ly audit,
// and Desktop (1440x900) & Mobile (375x812) WCAG 2.2 AA accessibility verification.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';
import { nextTotp } from '../lib/totp.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

function vietnamTodayIso(): string {
  return new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
}

function addDaysIso(isoDate: string, deltaDays: number): string {
  const parts = isoDate.split('-').map(Number);
  const year = parts[0] ?? 2026;
  const month = parts[1] ?? 1;
  const day = parts[2] ?? 1;
  const dt = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function formatVnDate(isoDate: string): string {
  const [y, m, d] = isoDate.split('-');
  return `${d}/${m}/${y}`;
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

async function assertMinTouchTarget(locator: Locator, label: string, minSize = 44): Promise<void> {
  await expect(locator, `${label} should be visible`).toBeVisible();
  const box = await locator.boundingBox();
  expect(box?.height ?? 0, `${label} touch target height >= ${minSize}px`).toBeGreaterThanOrEqual(minSize);
  expect(box?.width ?? 0, `${label} touch target width >= ${minSize}px`).toBeGreaterThanOrEqual(minSize);
}

async function scanContainerA11y(page: Page, testId: string, label: string): Promise<string[]> {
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

test('Stage 28A Probation Extension & Contract Conversion Hub, Ly Art. 20/25 Audit, Reload Persistence & Desktop/375px WCAG 2.2 AA', async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const today = vietnamTodayIso();
  const ownerEmail = newEmail('hr-s28-owner');

  const empProbName = 'Trần Thị Thử Việc S28';
  const empExpiringName = 'Đỗ Văn Sắp Hết S28';
  const empFinalName = 'Phạm Thị Lần Hai S28';
  const empPast30Name = 'Nguyễn Văn Quá Hạn S28';
  const extNote = 'Gia han thu viec hop le trong tran 60 ngay S28';

  const sensitiveTerms = [empProbName, empExpiringName, empFinalName, empPast30Name, extNote];

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Stage 28 Chuyển Đổi HĐ');

  await page.goto(`/${slug}/settings/security`);
  await enrollTotp(page);
  await expect(page.getByText('Đang bật')).toBeVisible();

  const ownerToken = await requireAccessToken(page);

  let orgId = '';
  let defaultEntityId = '';
  let empProbId = '';
  let empExpiringId = '';
  let empFinalId = '';
  let empPast30Id = '';

  const probStart = addDaysIso(today, -44);
  const probEnd = addDaysIso(today, 5);
  const probOverCapDate = addDaysIso(today, 16);
  const probCompliantDate = addDaysIso(today, 12);

  await test.step('0. Seed legal entity verification and 4 BLLD 2019 Art. 20/25 employee cohorts', async () => {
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

    // (a) Active probation ending in 5 days (college_or_above 60d cap: 50d used, 10d remaining).
    const addProb = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
      displayName: empProbName,
      jobTitle: 'Chuyên viên Nhân sự S28',
      employment: {
        effectiveFrom: probStart,
        contractType: 'fixed_term',
        contractEndOn: addDaysIso(today, 320),
        fixedTermSequence: 1,
        probationRoleTier: 'college_or_above',
        probationEndOn: probEnd,
        probationWage: '16000000',
        region: 'I',
        baseWage: '18000000',
        payFunction: 'admin',
      },
    });
    expect(addProb.status, `add empProb failed: ${addProb.text}`).toBe(200);
    empProbId = (addProb.json as { json: { employeeId: string } }).json.employeeId;
    expect(empProbId).not.toBe('');

    // (b) 1st fixed-term expiring in 14 days (<= 30 days).
    const addExpiring = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
      displayName: empExpiringName,
      jobTitle: 'Kế toán viên S28',
      employment: {
        effectiveFrom: addDaysIso(today, -350),
        contractType: 'fixed_term',
        contractEndOn: addDaysIso(today, 14),
        fixedTermSequence: 1,
        region: 'I',
        baseWage: '18000000',
        payFunction: 'admin',
      },
    });
    expect(addExpiring.status, `add empExpiring failed: ${addExpiring.text}`).toBe(200);
    empExpiringId = (addExpiring.json as { json: { employeeId: string } }).json.employeeId;
    expect(empExpiringId).not.toBe('');

    // (c) 2nd consecutive fixed-term expiring in 10 days (mandatory indefinite under Art. 20(2)(a)).
    const addFinal = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
      displayName: empFinalName,
      jobTitle: 'Kỹ sư Phần mềm S28',
      employment: {
        effectiveFrom: addDaysIso(today, -720),
        contractType: 'fixed_term',
        contractEndOn: addDaysIso(today, -361),
        fixedTermSequence: 1,
        region: 'I',
        baseWage: '18000000',
        payFunction: 'admin',
      },
    });
    expect(addFinal.status, `add empFinal failed: ${addFinal.text}`).toBe(200);
    empFinalId = (addFinal.json as { json: { employeeId: string } }).json.employeeId;
    expect(empFinalId).not.toBe('');

    const renewFinal = await postRpc(page.request, 'hr/contract/renew', ownerToken, slug, {
      employeeId: empFinalId,
      mode: 'contract_renewal',
      effectiveFrom: addDaysIso(today, -360),
      contractType: 'fixed_term',
      contractForm: 'electronic',
      contractEndOn: addDaysIso(today, 10),
      fixedTermSequence: 2,
      region: 'I',
      payFunction: 'admin',
      payBasis: 'monthly',
      baseWage: '19000000',
      taxResident: true,
    });
    expect(renewFinal.status, `renew empFinal failed: ${renewFinal.text}`).toBe(200);

    // (d) Fixed-term expired 36 days ago (> 30d Art. 20(2)(b) automatic indefinite trigger).
    const addPast30 = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
      displayName: empPast30Name,
      jobTitle: 'Chuyên viên Vận hành S28',
      employment: {
        effectiveFrom: addDaysIso(today, -400),
        contractType: 'fixed_term',
        contractEndOn: addDaysIso(today, -36),
        fixedTermSequence: 1,
        region: 'I',
        baseWage: '18000000',
        payFunction: 'admin',
      },
    });
    expect(addPast30.status, `add empPast30 failed: ${addPast30.text}`).toBe(200);
    empPast30Id = (addPast30.json as { json: { employeeId: string } }).json.employeeId;
    expect(empPast30Id).not.toBe('');
  });

  await test.step('1. Deep-link /o/<slug>/hr/employees?focus=probation & ?focus=expiring, KPI strip & BLLD 2019 badges', async () => {
    await page.goto(`/o/${slug}/hr/employees?focus=probation`);
    await expect(page).toHaveURL(new RegExp(`/${slug}/hr/employees\\?focus=probation$`));

    const hub = page.getByTestId('hr-contract-conversion-hub-panel');
    await expect(hub).toBeVisible();
    await expect(hub.getByTestId('hr-contract-conversion-filter-probation')).toHaveAttribute('aria-selected', 'true');
    await expect(hub.getByTestId(`hr-contract-conversion-row-${empProbId}`)).toBeVisible();
    await expect(hub.getByTestId(`hr-contract-conversion-row-${empPast30Id}`)).toHaveCount(0);

    await page.goto(`/${slug}/hr/employees?focus=expiring`);
    await expect(hub.getByTestId('hr-contract-conversion-filter-expiring')).toHaveAttribute('aria-selected', 'true');
    await expect(hub.getByTestId(`hr-contract-conversion-row-${empExpiringId}`)).toBeVisible();
    await expect(hub.getByTestId(`hr-contract-conversion-row-${empFinalId}`)).toBeVisible();
    await expect(hub.getByTestId(`hr-contract-conversion-row-${empProbId}`)).toHaveCount(0);

    await hub.getByTestId('hr-contract-conversion-filter-all').click();
    await expect(hub.getByTestId('hr-contract-conversion-filter-all')).toHaveAttribute('aria-selected', 'true');

    await expect(hub.getByTestId('hr-contract-conversion-kpi-past30').locator('span.font-semibold')).toHaveText('1');
    await expect(
      hub.getByTestId('hr-contract-conversion-kpi-must-indefinite').locator('span.font-semibold'),
    ).toHaveText('1');
    await expect(hub.getByTestId('hr-contract-conversion-kpi-probation').locator('span.font-semibold')).toHaveText('1');
    await expect(hub.getByTestId('hr-contract-conversion-kpi-expiring').locator('span.font-semibold')).toHaveText('1');

    await expect(hub.getByTestId('hr-contract-conversion-filter-all')).toHaveText('Tất cả (4)');
    await expect(hub.getByTestId('hr-contract-conversion-filter-probation')).toHaveText('Thử việc (1)');
    await expect(hub.getByTestId('hr-contract-conversion-filter-art20_overdue')).toHaveText('Quá hạn Điều 20 (1)');
    await expect(hub.getByTestId('hr-contract-conversion-filter-must_indefinite')).toHaveText('Bắt buộc KTH (2)');
    await expect(hub.getByTestId('hr-contract-conversion-filter-expiring')).toHaveText('Sắp hết hạn (2)');

    const rowPast30 = hub.getByTestId(`hr-contract-conversion-row-${empPast30Id}`);
    await expect(rowPast30).toContainText(empPast30Name);
    await expect(rowPast30.getByTestId('hr-contract-conversion-bucket-fixed_term_past_30d_auto_indefinite')).toBeVisible();
    await expect(rowPast30.getByTestId('hr-contract-conversion-art20-badge')).toHaveText('BLLĐ Điều 20');
    await expect(rowPast30).toContainText('Mặc nhiên KTH (quá 30 ngày)');

    const rowFinal = hub.getByTestId(`hr-contract-conversion-row-${empFinalId}`);
    await expect(rowFinal).toContainText(empFinalName);
    await expect(rowFinal.getByTestId('hr-contract-conversion-bucket-final_fixed_term_must_indefinite')).toBeVisible();
    await expect(rowFinal.getByTestId('hr-contract-conversion-art20-badge')).toHaveText('BLLĐ Điều 20');
    await expect(rowFinal).toContainText('Lần 2/2 XĐTH');
    await expect(rowFinal).toContainText('Bắt buộc KTH');

    const rowProb = hub.getByTestId(`hr-contract-conversion-row-${empProbId}`);
    await expect(rowProb).toContainText(empProbName);
    await expect(rowProb.getByTestId('hr-contract-conversion-bucket-probation_ending')).toBeVisible();
    await expect(rowProb.getByTestId('hr-contract-conversion-art25-badge')).toHaveText('BLLĐ Điều 25');
    await expect(rowProb).toContainText('Còn tối đa 10 ngày (trần 60 ngày)');

    const rowExpiring = hub.getByTestId(`hr-contract-conversion-row-${empExpiringId}`);
    await expect(rowExpiring).toContainText(empExpiringName);
    await expect(rowExpiring.getByTestId('hr-contract-conversion-bucket-fixed_term_expiring')).toBeVisible();
    await expect(rowExpiring.getByTestId('hr-contract-conversion-art20-badge')).toHaveText('BLLĐ Điều 20');
    await expect(rowExpiring).toContainText('Lần 1/2 XĐTH');
  });

  await test.step('2. Trigger Ly BLLD 2019 overdue audit deterministic fallback with zero PII/UUID leaks', async () => {
    const hub = page.getByTestId('hr-contract-conversion-hub-panel');
    await hub.getByTestId('hr-contract-conversion-audit-btn').click();

    const aiBox = hub.getByTestId('hr-contract-conversion-hub-ai-box');
    await expect(aiBox).toBeVisible();
    await expect(aiBox).toContainText('Chế độ tự động (tắt AI)');
    await expect(aiBox).toContainText(today);
    await expect(aiBox).toContainText('4 hồ sơ');
    await expect(aiBox).toContainText('Điều 20');
    await expect(aiBox).toContainText('Điều 25');
    await expect(aiBox).toContainText('chỉ đọc số liệu tổng hợp ẩn danh (không PII)');

    const aiText = (await aiBox.textContent()) ?? '';
    assertZeroForbiddenTerms(
      aiText,
      [...sensitiveTerms, empProbId, empExpiringId, empFinalId, empPast30Id, orgId, defaultEntityId],
      'Ly contract conversion audit box',
    );

    const auditRows = sql<{ detail: Record<string, unknown>; raw: string }>(
      `SELECT detail, audit_event::text AS raw
         FROM ludy_kernel.audit_event
        WHERE org_id = :'orgId'::uuid
          AND command = 'hr.contract.conversion_ai_audit'
          AND outcome = 'ok'
        ORDER BY id DESC
        LIMIT 5`,
      { orgId },
    );
    expect(auditRows.length).toBeGreaterThanOrEqual(1);
    expect(auditRows[0]?.detail).toMatchObject({
      asOf: today,
      outcome: 'off',
      language: 'vi',
      totalActionable: 4,
      fixedTermPast30dAutoIndefiniteCount: 1,
      finalFixedTermMustIndefiniteCount: 1,
      probationEndingCount: 1,
      fixedTermExpiringCount: 1,
      hasOverdueViolations: true,
    });
    assertZeroForbiddenTerms(
      JSON.stringify(auditRows),
      [...sensitiveTerms, empProbId, empExpiringId, empFinalId, empPast30Id],
      'audit_event hr.contract.conversion_ai_audit',
    );
  });

  await test.step('3. Desktop (1440x900) & Mobile (375x812) WCAG 2.2 AA AxeBuilder scans, Escape dialog & >= 44x44px touch targets', async () => {
    // Desktop 1440x900 with Hub + Ly audit box open, then with confirmation Sheet open.
    await page.setViewportSize({ width: 1440, height: 900 });
    expect(await scanContainerA11y(page, 'hr-contract-conversion-hub-panel', 'desktop 1440px Hub')).toEqual([]);

    const hub = page.getByTestId('hr-contract-conversion-hub-panel');
    await hub.getByTestId(`hr-contract-conversion-extend-probation-${empProbId}`).click();
    const sheet = page.getByTestId('hr-contract-conversion-sheet');
    await expect(sheet).toBeVisible();
    await expect(sheet.getByRole('heading', { name: 'Gia hạn thử việc (Điều 25 BLLĐ 2019)' })).toBeVisible();

    expect(
      await scanContainerA11y(page, 'hr-contract-conversion-sheet', 'desktop 1440px Conversion Sheet'),
    ).toEqual([]);

    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);

    // Mobile 375x812: zero horizontal overflow, >= 44x44px targets, and WCAG 2.2 AA on Hub + open Sheet.
    await page.setViewportSize({ width: 375, height: 812 });
    await assertMinTouchTarget(hub.getByTestId('hr-contract-conversion-refresh-btn'), 'Hub refresh button');
    await assertMinTouchTarget(hub.getByTestId('hr-contract-conversion-audit-btn'), 'Hub Ly audit button');
    await assertMinTouchTarget(hub.getByTestId('hr-contract-conversion-search'), 'Hub search input');
    for (const group of ['all', 'probation', 'art20_overdue', 'must_indefinite', 'expiring'] as const) {
      await assertMinTouchTarget(hub.getByTestId(`hr-contract-conversion-filter-${group}`), `Hub filter ${group}`);
    }
    await assertMinTouchTarget(
      hub.locator(`label:has([data-testid="hr-contract-conversion-select-${empPast30Id}"])`),
      'Hub row checkbox target',
    );
    await assertMinTouchTarget(
      hub.getByTestId(`hr-contract-conversion-convert-probation-${empProbId}`),
      'Hub convert probation button',
    );
    await assertMinTouchTarget(
      hub.getByTestId(`hr-contract-conversion-extend-probation-${empProbId}`),
      'Hub extend probation button',
    );
    await assertMinTouchTarget(
      hub.getByTestId(`hr-contract-conversion-convert-indefinite-${empFinalId}`),
      'Hub convert 2/2 indefinite button',
    );
    await assertMinTouchTarget(
      hub.getByTestId(`hr-contract-conversion-convert-indefinite-${empPast30Id}`),
      'Hub convert >30d indefinite button',
    );

    expect(await scanContainerA11y(page, 'hr-contract-conversion-hub-panel', 'mobile 375px Hub')).toEqual([]);

    await hub.getByTestId(`hr-contract-conversion-extend-probation-${empProbId}`).click();
    await expect(sheet).toBeVisible();
    await assertMinTouchTarget(sheet.getByTestId('hr-contract-conversion-sheet-cancel'), 'Sheet cancel button');
    await assertMinTouchTarget(sheet.getByTestId('hr-contract-conversion-sheet-confirm'), 'Sheet confirm button');
    await assertMinTouchTarget(sheet.locator('[data-slot="sheet-close"]'), 'Sheet close icon button');

    expect(
      await scanContainerA11y(page, 'hr-contract-conversion-sheet', 'mobile 375px Conversion Sheet'),
    ).toEqual([]);

    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);

    await page.setViewportSize({ width: 1440, height: 900 });
  });

  await test.step('4. Probation extension Art. 25 over-cap warning & rejection without mutation, then compliant GH-TV-... extension', async () => {
    const hub = page.getByTestId('hr-contract-conversion-hub-panel');
    await hub.getByTestId(`hr-contract-conversion-extend-probation-${empProbId}`).click();

    const sheet = page.getByTestId('hr-contract-conversion-sheet');
    await expect(sheet).toBeVisible();
    await expect(sheet.getByTestId('hr-contract-conversion-cap-warning')).toHaveCount(0);

    const extInput = sheet.getByTestId('hr-contract-conversion-sheet-extended-until');
    await extInput.fill(formatVnDate(probOverCapDate));
    await expect(sheet.getByTestId('hr-contract-conversion-cap-warning')).toBeVisible();
    await expect(sheet.getByTestId('hr-contract-conversion-cap-warning')).toContainText(
      'Ngày chọn vượt trần Điều 25 BLLĐ 2019',
    );

    await sheet.getByTestId('hr-contract-conversion-sheet-confirm').click();
    const sheetError = sheet.getByTestId('hr-contract-conversion-sheet-error');
    await expect(sheetError).toBeVisible();
    await expect(sheetError).toContainText(
      new RegExp(`Gia hạn thử việc đến ${probOverCapDate} vượt trần 60 ngày.*Art\\. 25\\(2\\).*${addDaysIso(today, 15)}`),
    );

    const reviewsBeforeValid = sql<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
         FROM ludy_hr.probation_review
        WHERE org_id = :'orgId'::uuid
          AND employee_id = :'empProbId'::uuid`,
      { orgId, empProbId },
    );
    expect(reviewsBeforeValid[0]?.cnt).toBe('0');

    // Switch to a compliant extension within the remaining 60-day cap (57/60 days).
    await extInput.fill(formatVnDate(probCompliantDate));
    await expect(sheet.getByTestId('hr-contract-conversion-cap-warning')).toHaveCount(0);
    await sheet.getByTestId('hr-contract-conversion-sheet-note').fill(extNote);
    await sheet.getByTestId('hr-contract-conversion-sheet-confirm').click();

    await expect(sheet).toHaveCount(0);
    const notice = hub.getByTestId('hr-contract-conversion-hub-notice');
    await expect(notice).toBeVisible();
    await expect(notice).toContainText(/Đã xử lý 1 hồ sơ và phát hành phụ lục: GH-TV-/);

    const rowProb = hub.getByTestId(`hr-contract-conversion-row-${empProbId}`);
    await expect(rowProb).toContainText('Đã phát hành: GH-TV-');
    await expect(rowProb).toContainText('Còn 12 ngày');
    await expect(rowProb).toContainText('Còn tối đa 3 ngày (trần 60 ngày)');
  });

  await test.step('5. 1-click conversions (probation -> official, 2/2 -> indefinite, >30d -> indefinite), reload persistence & zero-PII DB audit', async () => {
    const hub = page.getByTestId('hr-contract-conversion-hub-panel');
    const sheet = page.getByTestId('hr-contract-conversion-sheet');
    const notice = hub.getByTestId('hr-contract-conversion-hub-notice');

    // (a) Probation -> official contract (CN-HD-...)
    await hub.getByTestId(`hr-contract-conversion-convert-probation-${empProbId}`).click();
    await expect(sheet).toBeVisible();
    await expect(sheet.getByTestId('hr-contract-conversion-sheet-addendum-preview')).toContainText('CN-HD');
    await sheet.getByTestId('hr-contract-conversion-sheet-confirm').click();
    await expect(sheet).toHaveCount(0);
    await expect(notice).toContainText(/CN-HD-/);
    await expect(hub.getByTestId(`hr-contract-conversion-row-${empProbId}`)).toHaveCount(0);
    await expect(hub.getByTestId('hr-contract-conversion-filter-all')).toHaveText('Tất cả (3)');

    // (c) 2/2 consecutive fixed-term -> indefinite (HDLD-...)
    await hub.getByTestId(`hr-contract-conversion-convert-indefinite-${empFinalId}`).click();
    await expect(sheet).toBeVisible();
    await expect(sheet.getByTestId('hr-contract-conversion-sheet-contract-type')).toHaveValue('indefinite');
    await expect(sheet.getByTestId('hr-contract-conversion-sheet-addendum-preview')).toContainText('HDLD');
    await sheet.getByTestId('hr-contract-conversion-sheet-confirm').click();
    await expect(sheet).toHaveCount(0);
    await expect(notice).toContainText(/HDLD-/);
    await expect(hub.getByTestId(`hr-contract-conversion-row-${empFinalId}`)).toHaveCount(0);
    await expect(hub.getByTestId('hr-contract-conversion-filter-all')).toHaveText('Tất cả (2)');

    // (d) >30d overdue fixed-term -> indefinite (HDLD-...)
    await hub.getByTestId(`hr-contract-conversion-convert-indefinite-${empPast30Id}`).click();
    await expect(sheet).toBeVisible();
    await expect(sheet.getByTestId('hr-contract-conversion-sheet-contract-type')).toHaveValue('indefinite');
    await sheet.getByTestId('hr-contract-conversion-sheet-confirm').click();
    await expect(sheet).toHaveCount(0);
    await expect(notice).toContainText(/HDLD-/);
    await expect(hub.getByTestId(`hr-contract-conversion-row-${empPast30Id}`)).toHaveCount(0);
    await expect(hub.getByTestId('hr-contract-conversion-filter-all')).toHaveText('Tất cả (1)');

    // Reload page and confirm decremented queue & KPIs persist in DB.
    await page.reload();
    await expect(hub).toBeVisible();
    await expect(hub.getByTestId('hr-contract-conversion-filter-all')).toHaveText('Tất cả (1)');
    await expect(hub.getByTestId('hr-contract-conversion-kpi-past30').locator('span.font-semibold')).toHaveText('0');
    await expect(
      hub.getByTestId('hr-contract-conversion-kpi-must-indefinite').locator('span.font-semibold'),
    ).toHaveText('0');
    await expect(hub.getByTestId('hr-contract-conversion-kpi-probation').locator('span.font-semibold')).toHaveText('0');
    await expect(hub.getByTestId('hr-contract-conversion-kpi-expiring').locator('span.font-semibold')).toHaveText('1');
    await expect(hub.getByTestId(`hr-contract-conversion-row-${empExpiringId}`)).toBeVisible();
    await expect(hub.getByTestId(`hr-contract-conversion-row-${empProbId}`)).toHaveCount(0);
    await expect(hub.getByTestId(`hr-contract-conversion-row-${empFinalId}`)).toHaveCount(0);
    await expect(hub.getByTestId(`hr-contract-conversion-row-${empPast30Id}`)).toHaveCount(0);

    // Verify issued addendums in DB and zero-PII audit_event rows.
    const addendums = sql<{ employee_id: string; addendum_number: string; status: string }>(
      `SELECT employee_id, addendum_number, status
         FROM ludy_hr.contract_addendum
        WHERE org_id = :'orgId'::uuid
          AND status = 'issued'
        ORDER BY created_at ASC`,
      { orgId },
    );
    const issuedNumbers = addendums.map((a) => a.addendum_number);
    expect(issuedNumbers.some((n) => n.startsWith('GH-TV-'))).toBe(true);
    expect(issuedNumbers.some((n) => n.startsWith('CN-HD-'))).toBe(true);
    expect(issuedNumbers.filter((n) => n.startsWith('HDLD-')).length).toBe(2);

    const convertAudits = sql<{ detail: Record<string, unknown>; raw: string }>(
      `SELECT detail, audit_event::text AS raw
         FROM ludy_kernel.audit_event
        WHERE org_id = :'orgId'::uuid
          AND command = 'hr.contract.one_click_convert'
          AND outcome = 'ok'
        ORDER BY id DESC
        LIMIT 10`,
      { orgId },
    );
    expect(convertAudits.length).toBe(4);
    assertZeroForbiddenTerms(
      JSON.stringify(convertAudits),
      [...sensitiveTerms, ...issuedNumbers],
      'audit_event hr.contract.one_click_convert',
    );
  });

  expect(pageErrors).toEqual([]);
});
