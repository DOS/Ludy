// SPDX-License-Identifier: AGPL-3.0-only
// Stage 32 (S32-3, #9452): End-to-end Playwright, reduced-motion, optimistic UI + rollback,
// keyboard horizontal DataTable scroll, AI-off & Ly coworker boundary, and WCAG 2.2 AA
// verification for /hr/recruiting (S32-1 #9450), /hr/declarations (S32-2 #9451),
// and /hr/bank-templates (S32-2 #9451).
import AxeBuilder from '@axe-core/playwright';
import {
  expect,
  test,
  type APIRequestContext,
  type Locator,
  type Page,
  type Route,
} from '@playwright/test';
import { sql } from '../lib/db.ts';
import { waitForMotionSettled } from '../lib/motion-settled.ts';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';
import { nextTotp } from '../lib/totp.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

const ORG_NAME = 'Công ty Giai Đoạn 32 Tuân Thủ';
const DEPT_NAME = 'Phòng Nhân Sự Tuân Thủ S32';
const PREBOARDING_PDPL_NOTICE_VERSION = '2026-pdpl-v1';

const TOUCH_CONTROL_SELECTOR =
  'button:visible:not([role="checkbox"]), select:visible, a:visible, [role="tab"]:visible, [role="radio"]:visible, input:visible:not([type="checkbox"]):not([aria-hidden="true"]):not(.sr-only)';

const FORBIDDEN_ASSISTANT_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'Hỏi Ly', pattern: /Hỏi\s+Ly/i },
  { label: 'chatbot', pattern: /\bchatbot\b/i },
  { label: 'assistant', pattern: /\bassistant\b/i },
  { label: 'trợ lý', pattern: /trợ\s+lý/i },
];

function vietnamMonthNow(): string {
  return new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 7);
}

function vietnamFutureDay(daysAhead: number): string {
  return new Date(Date.now() + (7 * 3600 + daysAhead * 86_400) * 1000).toISOString().slice(0, 10);
}

async function enrollTotp(page: Page): Promise<{ secret: string; step: number }> {
  await page.getByRole('button', { name: 'Bật xác thực hai lớp' }).click();
  const secret = (await page.getByLabel('Khóa thiết lập').textContent())?.trim() ?? '';
  if (!secret) throw new Error('Expected non-empty TOTP setup key');
  const { code, step } = await nextTotp(secret);
  await page.getByLabel('Mã xác thực').fill(code);
  await page.getByRole('button', { name: 'Xác nhận', exact: true }).click();
  return { secret, step };
}

async function openDeclarationView(
  page: Page,
  totpSecret: string,
  totpState: { lastStep: number },
): Promise<void> {
  await page.getByTestId('hr-decl-kind').selectOption('labor_register');
  await page.getByTestId('hr-decl-view').click();
  const sheet = page.getByTestId('hr-declaration-sheet').first();
  const codeInput = page.getByLabel('Mã xác thực');
  const outcome = await Promise.race([
    sheet.waitFor({ state: 'visible', timeout: 15_000 }).then(() => 'sheet' as const),
    codeInput.waitFor({ state: 'visible', timeout: 15_000 }).then(() => 'stepup' as const),
  ]);
  if (outcome === 'stepup') {
    const { code, step } = await nextTotp(totpSecret, totpState.lastStep);
    totpState.lastStep = step;
    await codeInput.fill(code);
    await page.getByRole('button', { name: 'Xác nhận', exact: true }).click();
  }
  await expect(page.getByTestId('hr-declaration')).toBeVisible();
  await expect(sheet).toBeVisible();
}

async function dismissAllToasts(page: Page): Promise<void> {
  const liveToasts = page.locator('[data-toast]');
  for (let i = 0; i < 6 && (await liveToasts.count()) > 0; i += 1) {
    await liveToasts
      .first()
      .getByRole('button', { name: 'Đóng' })
      .click({ timeout: 2_000 })
      .catch(() => undefined);
  }
  await expect(liveToasts).toHaveCount(0);
  await expect(page.locator('[data-toast-closing]')).toHaveCount(0);
}

async function expectSingleToastAndDismiss(page: Page, text: string): Promise<void> {
  const matching = page.locator('[data-toast]').filter({ hasText: text });
  await expect(matching).toBeVisible();
  await dismissAllToasts(page);
}

async function waitForPageCanvasSettled(page: Page): Promise<void> {
  await expect(
    page.locator('[data-slot="page-canvas"] [aria-busy="true"]:not([data-slot="button"])'),
  ).toHaveCount(0);
  await waitForMotionSettled(page);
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

async function effectiveOpacity(locator: Locator): Promise<number> {
  return locator.evaluate((el) => {
    let opacity = 1;
    for (let node: Element | null = el; node; node = node.parentElement) {
      opacity *= Number.parseFloat(getComputedStyle(node).opacity || '1');
    }
    return opacity;
  });
}

async function expectSettledVisible(locator: Locator, label: string): Promise<void> {
  await expect(locator, `${label} should be visible`).toBeVisible();
  await locator.evaluate(async (el) => {
    const finite = el
      .getAnimations({ subtree: true })
      .filter(
        (a) =>
          a.effect?.getTiming().iterations !== Infinity &&
          (!a.timeline || a.timeline instanceof DocumentTimeline),
      );
    await Promise.race([
      Promise.allSettled(finite.map((a) => a.finished)),
      new Promise((resolve) => setTimeout(resolve, 3_000)),
    ]);
  });
  await expect
    .poll(() => effectiveOpacity(locator), {
      message: `${label} must settle at full opacity (> 0.99)`,
      timeout: 5_000,
    })
    .toBeGreaterThan(0.99);
}

async function holdRpc(
  page: Page,
  rpcPath: string,
): Promise<{
  release: () => void;
  seen: Promise<void>;
  dispose: () => Promise<void>;
}> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markSeen!: () => void;
  const seen = new Promise<void>((resolve) => {
    markSeen = resolve;
  });
  const continuations: Array<Promise<void>> = [];
  const handler = async (route: Route) => {
    markSeen();
    await gate;
    const p = route.continue().catch(() => undefined);
    continuations.push(p);
    await p;
  };
  await page.route(`**${rpcPath}**`, handler);
  return {
    release,
    seen,
    dispose: async () => {
      release();
      await Promise.allSettled(continuations);
      await page.unroute(`**${rpcPath}**`, handler);
    },
  };
}

async function failRpcOnce(
  page: Page,
  rpcPath: string,
  errorMessageText: string,
  onSimulatedErrorWindow: (active: boolean) => void,
): Promise<{
  release: () => void;
  seen: Promise<void>;
  dispose: () => Promise<void>;
}> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markSeen!: () => void;
  const seen = new Promise<void>((resolve) => {
    markSeen = resolve;
  });
  let handled = false;
  const handler = async (route: Route) => {
    if (handled) {
      await route.continue().catch(() => undefined);
      return;
    }
    handled = true;
    markSeen();
    await gate;
    onSimulatedErrorWindow(true);
    await route
      .fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'INTERNAL_ERROR', message: errorMessageText }),
      })
      .catch(() => undefined);
  };
  await page.route(`**${rpcPath}**`, handler);
  return {
    release,
    seen,
    dispose: async () => {
      release();
      await page.unroute(`**${rpcPath}**`, handler);
      onSimulatedErrorWindow(false);
    },
  };
}

async function assertCoworkerBoundaries(page: Page, routeLabel: string): Promise<void> {
  const visibleText = await page.locator('body').innerText();
  for (const check of FORBIDDEN_ASSISTANT_PATTERNS) {
    expect(
      visibleText,
      `${routeLabel} must preserve Ly coworker boundaries and avoid "${check.label}"`,
    ).not.toMatch(check.pattern);
  }
}

async function assertZeroDocumentOverflow(page: Page, label: string): Promise<void> {
  const widths = await page.evaluate(() => ({
    docScroll: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    widths.docScroll,
    `${label}: document must not overflow sideways (${widths.docScroll}px in ${widths.innerWidth}px)`,
  ).toBeLessThanOrEqual(widths.innerWidth + 1);
}

async function assertControlBoxAtLeast44(control: Locator, label: string): Promise<void> {
  await expect(control, `${label} must be visible`).toBeVisible();
  const box = await control.boundingBox();
  expect(box?.height ?? 0, `${label} height >= 44px`).toBeGreaterThanOrEqual(44);
  expect(box?.width ?? 0, `${label} width >= 44px`).toBeGreaterThanOrEqual(44);
}

async function assertMinTouchTargets(
  controls: Locator,
  label: string,
  minCount: number,
): Promise<void> {
  const count = await controls.count();
  expect(count, `${label} should render at least ${minCount} controls`).toBeGreaterThanOrEqual(
    minCount,
  );
  for (let i = 0; i < count; i += 1) {
    const control = controls.nth(i);
    const name =
      (await control.getAttribute('data-testid')) ??
      (await control.getAttribute('aria-label')) ??
      ((await control.textContent())?.trim().slice(0, 40) || `control-${i}`);
    const box = await control.boundingBox();
    expect(box?.height ?? 0, `${label} "${name}" height >= 44px`).toBeGreaterThanOrEqual(44);
    expect(box?.width ?? 0, `${label} "${name}" width >= 44px`).toBeGreaterThanOrEqual(44);
  }
}

async function assertTableArrowRightScroll(
  page: Page,
  container: Locator,
  label: string,
): Promise<void> {
  await container.scrollIntoViewIfNeeded();
  await expect(container, `${label}: scrollable table container must exist`).toBeVisible();
  await expect(container, `${label}: container must carry tabIndex=0`).toHaveAttribute(
    'tabindex',
    '0',
  );
  const initialLeft = await container.evaluate((el) => el.scrollLeft);
  await container.focus();
  await expect(container, `${label}: container must receive keyboard focus`).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect
    .poll(() => container.evaluate((el) => el.scrollLeft), {
      message: `${label}: ArrowRight must scroll wide <DataTable> horizontally`,
    })
    .toBeGreaterThan(initialLeft);
}

async function scanFullPageA11y(page: Page, label: string): Promise<string[]> {
  await waitForMotionSettled(page);
  const problems: string[] = [];
  const widths = await page.evaluate(() => ({
    docScroll: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  if (widths.docScroll > widths.innerWidth + 1) {
    problems.push(
      `${label}: document overflows sideways (${widths.docScroll}px in ${widths.innerWidth}px)`,
    );
  }
  const scan = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  for (const v of scan.violations.filter(
    (x) => x.impact === 'serious' || x.impact === 'critical',
  )) {
    problems.push(
      `${label}: ${v.impact} ${v.id} on ${v.nodes
        .map((n) => n.target.join(' '))
        .slice(0, 3)
        .join(', ')}`,
    );
  }
  return problems;
}

async function exerciseStage32MotionPrimitives(
  page: Page,
  slug: string,
  modeLabel: string,
): Promise<void> {
  // 1. /hr/recruiting: SegmentedControl + OpeningForm reveal/close
  await page.goto(`/${slug}/hr/recruiting`);
  const followUpPanel = page.getByTestId('hr-recruiting-followup-panel');
  await expectSettledVisible(followUpPanel, `${modeLabel} /hr/recruiting followUpPanel`);

  const filterUpcoming = followUpPanel.getByTestId('hr-recruiting-followup-filter-interview_upcoming');
  const filterAll = followUpPanel.getByTestId('hr-recruiting-followup-filter-all');
  await filterUpcoming.click();
  await expect(filterUpcoming).toHaveAttribute('aria-checked', 'true');
  await filterAll.click();
  await expect(filterAll).toHaveAttribute('aria-checked', 'true');
  await expectSettledVisible(followUpPanel, `${modeLabel} /hr/recruiting after filter transition`);

  await page.getByTestId('hr-opening-new').click();
  const openingForm = page.getByTestId('hr-opening-form');
  await expectSettledVisible(openingForm, `${modeLabel} OpeningForm`);
  await openingForm.getByRole('button', { name: 'Đóng', exact: true }).click();
  await expect(openingForm).toBeHidden();

  // 2. /hr/declarations: Stepper, FilingPackCard, C12 panel, PIT finalization panel
  await page.goto(`/${slug}/hr/declarations`);
  await expectSettledVisible(
    page.getByTestId('hr-declarations-stepper'),
    `${modeLabel} /hr/declarations stepper`,
  );
  await expectSettledVisible(
    page.getByTestId('hr-bhxh-c12-panel'),
    `${modeLabel} /hr/declarations C12 panel`,
  );
  await expectSettledVisible(
    page.getByTestId('hr-pit-finalization-panel'),
    `${modeLabel} /hr/declarations PIT panel`,
  );

  // 3. /hr/bank-templates: preset editor open & cancel settle
  await page.goto(`/${slug}/hr/bank-templates`);
  await page.getByTestId('hr-bank-preset-new-VCB').click();
  const bankForm = page.getByTestId('hr-bank-template-form');
  await expectSettledVisible(bankForm, `${modeLabel} Bank Template editor`);
  await bankForm.getByRole('button', { name: 'Hủy', exact: true }).click();
  await expect(bankForm).toBeHidden();
}

test('Stage 32 (#9452): /hr/recruiting, /hr/declarations and /hr/bank-templates craft, optimistic rollback, DataTable ArrowRight scroll, AI-off & WCAG 2.2 AA', async ({
  page,
}) => {
  test.setTimeout(300_000);

  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  let allowSimulatedHttp500 = false;
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (allowSimulatedHttp500 && /status of 500|Failed to load resource/i.test(text)) {
      return;
    }
    consoleErrors.push(text);
  });

  const currentMonth = vietnamMonthNow();
  const currentYear = Number(currentMonth.slice(0, 4));
  const ownerEmail = newEmail('hr-stage32-owner');

  let slug = '';
  let orgId = '';
  let totpSecret = '';
  const totpState = { lastStep: -1 };
  let ownerToken = '';
  let openingPublicId = '';
  let openingToggleId = '';
  let candStageId = '';
  let candFollowUpId = '';
  let submittedInviteId = '';
  let c12RecordId = '';

  const candStageName = 'Lê Thị Minh Ứng Viên';
  const candFollowUpName = 'Phạm Quốc Bình Ứng Viên';
  const empFullYearName = 'Nguyễn Thị Toàn Niên';
  const empSecondName = 'Trần Văn Chứng Từ';
  const preboardSubmittedName = 'Hoàng Thị Tiếp Nhận';
  const openingPublicTitle = 'Kế toán trưởng S32';
  const openingToggleTitle = 'Chuyên viên Nhân sự S32';

  await test.step('0. Seed isolated team org, TOTP, employees, payroll run, PIT sync, openings, candidates & pre-boarding invites', async () => {
    await page.goto('/');
    await signInNewUser(page, ownerEmail);
    slug = await createOrg(page, ORG_NAME, 'team');

    await page.goto(`/${slug}/settings/security`);
    const enrolled = await enrollTotp(page);
    totpSecret = enrolled.secret;
    totpState.lastStep = enrolled.step;
    await expect(page.getByText('Đang bật')).toBeVisible();

    ownerToken = await requireAccessToken(page);

    const tenantRows = sql<{ org_id: string }>(
      `SELECT org_id FROM ludy_kernel.tenant WHERE slug = :'slug'`,
      { slug },
    );
    orgId = tenantRows[0]?.org_id ?? '';
    expect(orgId).not.toBe('');

    const deptRes = await postRpc(page.request, 'hr/departments/add', ownerToken, slug, {
      name: DEPT_NAME,
      code: 'S32',
      payFunction: 'admin',
    });
    expect(deptRes.status, `hr/departments/add failed: ${deptRes.text}`).toBe(200);
    const deptId = (deptRes.json as { json: { departmentId: string } }).json.departmentId;

    const addEmp1 = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
      displayName: empFullYearName,
      departmentId: deptId,
      jobTitle: 'Kế toán viên',
      identityNumber: '079091000001',
      birthDate: '1991-04-12',
      address: '10 Nguyễn Huệ, TP HCM',
      taxCode: '8123456789',
      insuranceNumber: '7900112233',
      bankCode: 'VCB',
      accountNumber: '0071001112233',
      employment: {
        effectiveFrom: `${currentYear - 1}-01-01`,
        contractType: 'indefinite',
        region: 'I',
        baseWage: '20000000',
        payFunction: 'admin',
      },
    });
    expect(addEmp1.status, `addEmp1 failed: ${addEmp1.text}`).toBe(200);

    const addEmp2 = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
      displayName: empSecondName,
      departmentId: deptId,
      jobTitle: 'Chuyên viên Nhân sự',
      identityNumber: '079093000002',
      birthDate: '1993-08-20',
      address: '20 Lê Lợi, TP HCM',
      taxCode: '8234567890',
      insuranceNumber: '7900445566',
      bankCode: 'TCB',
      accountNumber: '190300445566',
      employment: {
        effectiveFrom: `${currentYear}-01-01`,
        contractType: 'indefinite',
        region: 'I',
        baseWage: '15000000',
        payFunction: 'admin',
      },
    });
    expect(addEmp2.status, `addEmp2 failed: ${addEmp2.text}`).toBe(200);

    const openRunRes = await postRpc(page.request, 'hr/payroll/runs/open', ownerToken, slug, {
      month: currentMonth,
    });
    expect(openRunRes.status, `hr/payroll/runs/open failed: ${openRunRes.text}`).toBe(200);

    const pitSyncRes = await postRpc(
      page.request,
      'hr/declarations/pitFinalization/sync',
      ownerToken,
      slug,
      { taxYear: currentYear },
    );
    expect(pitSyncRes.status, `pitFinalization/sync failed: ${pitSyncRes.text}`).toBe(200);

    const opening1Res = await postRpc(page.request, 'hr/recruiting/openings/add', ownerToken, slug, {
      departmentId: deptId,
      title: openingPublicTitle,
      contractType: 'indefinite',
      region: 'I',
      payFunction: 'admin',
      budgetMinWage: '22000000',
      budgetMaxWage: '30000000',
      requiredSkills: ['Kế toán', 'Thuế TNCN'],
      publicEnabled: true,
      workLocation: 'Quận 1, TP. Hồ Chí Minh',
      publicDescription: 'Phụ trách kế toán tổng hợp và báo cáo thuế.',
    });
    expect(opening1Res.status, `opening1 failed: ${opening1Res.text}`).toBe(200);
    openingPublicId = (opening1Res.json as { json: { openingId: string } }).json.openingId;

    const opening2Res = await postRpc(page.request, 'hr/recruiting/openings/add', ownerToken, slug, {
      departmentId: deptId,
      title: openingToggleTitle,
      contractType: 'fixed_term',
      region: 'I',
      payFunction: 'admin',
      budgetMinWage: '15000000',
      budgetMaxWage: '20000000',
      requiredSkills: ['C&B'],
      publicEnabled: false,
    });
    expect(opening2Res.status, `opening2 failed: ${opening2Res.text}`).toBe(200);
    openingToggleId = (opening2Res.json as { json: { openingId: string } }).json.openingId;

    const cand1Res = await postRpc(page.request, 'hr/recruiting/candidates/add', ownerToken, slug, {
      openingId: openingPublicId,
      source: 'direct',
      sourceChannel: 'careers_site',
      displayName: candStageName,
      email: 'minh.s32@example.invalid',
      phone: '0900000011',
      yearsExperience: 4,
      matchedSkills: ['Kế toán'],
      expectedWage: '25000000',
    });
    expect(cand1Res.status, `cand1 failed: ${cand1Res.text}`).toBe(200);
    candStageId = (cand1Res.json as { json: { candidateId: string } }).json.candidateId;

    const cand2Res = await postRpc(page.request, 'hr/recruiting/candidates/add', ownerToken, slug, {
      openingId: openingPublicId,
      source: 'job_board',
      sourceChannel: 'topcv',
      displayName: candFollowUpName,
      email: 'binh.s32@example.invalid',
      phone: '0900000022',
      yearsExperience: 3,
      matchedSkills: ['Thuế TNCN'],
      expectedWage: '23000000',
    });
    expect(cand2Res.status, `cand2 failed: ${cand2Res.text}`).toBe(200);
    candFollowUpId = (cand2Res.json as { json: { candidateId: string } }).json.candidateId;

    const slotStart = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const slotEnd = new Date(Date.now() + 3 * 3_600_000).toISOString();
    const schedRes = await postRpc(
      page.request,
      'hr/recruiting/candidates/scheduleInterview',
      ownerToken,
      slug,
      {
        candidateId: candFollowUpId,
        startsAt: slotStart,
        endsAt: slotEnd,
      },
    );
    expect(schedRes.status, `scheduleInterview failed: ${schedRes.text}`).toBe(200);

    const inv1Res = await postRpc(page.request, 'hr/preboarding/create', ownerToken, slug, {
      displayName: preboardSubmittedName,
      email: 'tiepnhan.s32@example.invalid',
      expectedStartDate: vietnamFutureDay(3),
      welcomeNote: 'Chào mừng gia nhập đội ngũ Stage 32',
    });
    expect(inv1Res.status, `preboarding/create 1 failed: ${inv1Res.text}`).toBe(200);
    const inv1 = (inv1Res.json as { json: { inviteId: string; token: string } }).json;
    submittedInviteId = inv1.inviteId;

    const submitRes = await page.request.post('/api/hr/preboarding/submit', {
      data: {
        token: inv1.token,
        pdplConsentAccepted: true,
        pdplNoticeVersion: PREBOARDING_PDPL_NOTICE_VERSION,
        displayName: preboardSubmittedName,
        email: 'tiepnhan.s32@example.invalid',
        phone: '0900000033',
        birthDate: '1996-05-10',
        nationalId: '079096000003',
        address: '99 Hai Bà Trưng, Quận 1, TP HCM',
        taxCode: '8456789012',
        insuranceNumber: '7909603210',
        bankCode: 'VCB',
        bankAccount: '0071001234567',
      },
    });
    expect(submitRes.status(), `public preboarding submit failed: ${await submitRes.text()}`).toBe(
      200,
    );

    const inv2Res = await postRpc(page.request, 'hr/preboarding/create', ownerToken, slug, {
      displayName: 'Võ Minh Chờ Nộp',
      email: 'chonop.s32@example.invalid',
      expectedStartDate: vietnamFutureDay(5),
    });
    expect(inv2Res.status, `preboarding/create 2 failed: ${inv2Res.text}`).toBe(200);
  });

  await test.step('1. /hr/recruiting: optimistic updates, error rollback, toast(), reload & SQL persistence, SegmentedControl, AI-off & Ly boundaries', async () => {
    await page.goto(`/${slug}/hr/recruiting`);
    await expect(page.getByRole('heading', { name: 'Tuyển dụng', exact: true })).toBeVisible();
    await expect(page.getByTestId('hr-public-careers-bar')).toBeVisible();
    await expect(page.getByTestId('hr-public-careers-link')).toBeVisible();
    await expect(page.getByTestId('hr-public-careers-copy')).toBeVisible();

    // SegmentedControl filter switching on HrRecruitingFollowUpPanel
    const followUpPanel = page.getByTestId('hr-recruiting-followup-panel');
    await expectSettledVisible(followUpPanel, 'Follow-up queue panel');
    await expect(followUpPanel.getByTestId('hr-recruiting-followup-row')).toHaveCount(1);
    const filterUpcoming = followUpPanel.getByTestId('hr-recruiting-followup-filter-interview_upcoming');
    const filterOfferReady = followUpPanel.getByTestId('hr-recruiting-followup-filter-offer_ready_to_hire');
    const filterAll = followUpPanel.getByTestId('hr-recruiting-followup-filter-all');
    await filterUpcoming.click();
    await expect(filterUpcoming).toHaveAttribute('aria-checked', 'true');
    await expect(followUpPanel.getByTestId('hr-recruiting-followup-row')).toHaveCount(1);
    await filterOfferReady.click();
    await expect(filterOfferReady).toHaveAttribute('aria-checked', 'true');
    await expect(followUpPanel.getByTestId('hr-recruiting-followup-row')).toHaveCount(0);
    await filterAll.click();
    await expect(filterAll).toHaveAttribute('aria-checked', 'true');

    // Opening toggle: 500 error rollback -> delayed optimistic close -> reload & SQL persistence -> reopen
    const toggleRow = page.getByTestId('hr-opening-row').filter({ hasText: openingToggleTitle });
    await expect(toggleRow).toBeVisible();

    const failClose = await failRpcOnce(
      page,
      '/api/rpc/hr/recruiting/openings/close',
      'Simulated S32 opening close failure',
      (active) => {
        allowSimulatedHttp500 = active;
      },
    );
    try {
      await toggleRow.getByRole('button', { name: 'Đóng vị trí', exact: true }).click();
      await failClose.seen;
      // With showClosed unchecked, closing optimistically removes the row from visibleOpenings in flight.
      await expect(
        page.getByTestId('hr-opening-row').filter({ hasText: openingToggleTitle }),
      ).toHaveCount(0);
      failClose.release();
      await expectSingleToastAndDismiss(
        page,
        'Chưa thể lưu thay đổi, đã khôi phục trạng thái cũ:',
      );
      await expect(toggleRow).toBeVisible();
    } finally {
      await failClose.dispose();
    }

    const holdClose = await holdRpc(page, '/api/rpc/hr/recruiting/openings/close');
    try {
      await toggleRow.getByRole('button', { name: 'Đóng vị trí', exact: true }).click();
      await holdClose.seen;
      await expect(
        page.getByTestId('hr-opening-row').filter({ hasText: openingToggleTitle }),
      ).toHaveCount(0);
      holdClose.release();
    } finally {
      await holdClose.dispose();
    }
    await expectSingleToastAndDismiss(page, 'Đã đóng vị trí tuyển dụng.');

    await page.reload();
    await page.getByRole('checkbox', { name: 'Hiện vị trí đã đóng' }).click();
    const closedRow = page.getByTestId('hr-opening-row').filter({ hasText: openingToggleTitle });
    await expect(closedRow).toBeVisible();
    await expect(closedRow).toContainText('Đã đóng');
    const openingDbClosed = sql<{ status: string }>(
      `SELECT status FROM ludy_hr.job_opening WHERE org_id = :'orgId'::uuid AND id = :'id'::uuid`,
      { orgId, id: openingToggleId },
    );
    expect(openingDbClosed[0]?.status).toBe('closed');
    await closedRow.getByRole('button', { name: 'Mở lại', exact: true }).click();
    await expectSingleToastAndDismiss(page, 'Đã mở lại vị trí tuyển dụng.');

    // CandidateDetailPanel: AI-off checks, moveStage error rollback + delayed optimistic transition + SQL check
    const candRow = page.getByTestId('hr-candidate-row').filter({ hasText: candStageName });
    await candRow.getByTestId('hr-candidate-open').click();
    const detail = page.getByTestId('hr-candidate-detail');
    await expectSettledVisible(detail, 'Candidate detail panel');

    await detail.getByTestId('hr-recruiting-ly-brief').click();
    await expect(detail.getByTestId('hr-recruiting-ly-result')).toContainText('Chưa bật AI');

    await detail.getByTestId('hr-candidate-screen-run').click();
    await expect(detail.getByTestId('hr-candidate-screen-ai-status')).toContainText('AI đang tắt');

    const failMove = await failRpcOnce(
      page,
      '/api/rpc/hr/recruiting/candidates/moveStage',
      'Simulated S32 move failure',
      (active) => {
        allowSimulatedHttp500 = active;
      },
    );
    try {
      await detail.getByTestId('hr-stage-screening').click();
      await failMove.seen;
      await expect(detail.locator('[data-slot="badge"]').first()).toHaveText('Sàng lọc');
      failMove.release();
      await expect(
        page
          .locator('[data-toast]')
          .filter({ hasText: 'Chưa thể lưu thay đổi, đã khôi phục trạng thái cũ:' }),
      ).toBeVisible();
      await expect(detail.locator('[data-slot="badge"]').first()).toHaveText('Mới nộp');
    } finally {
      await failMove.dispose();
    }

    const holdMove = await holdRpc(page, '/api/rpc/hr/recruiting/candidates/moveStage');
    try {
      await detail.getByTestId('hr-stage-screening').click();
      await holdMove.seen;
      await expect(detail.locator('[data-slot="badge"]').first()).toHaveText('Sàng lọc');
      await expect(candRow).toContainText('Sàng lọc');
      holdMove.release();
    } finally {
      await holdMove.dispose();
    }
    await expect(
      page.locator('[data-toast]').filter({ hasText: 'Đã chuyển giai đoạn ứng viên.' }),
    ).toBeVisible();
    await detail.locator('[data-slot="sheet-close"]').click();
    await expect(detail).toHaveCount(0);
    await expect(page.locator('[data-slot="sheet-overlay"]')).toHaveCount(0);
    await dismissAllToasts(page);

    await page.reload();
    await expect(
      page.getByTestId('hr-candidate-row').filter({ hasText: candStageName }),
    ).toContainText('Sàng lọc');
    const candDb = sql<{ stage: string }>(
      `SELECT stage FROM ludy_hr.candidate WHERE org_id = :'orgId'::uuid AND id = :'id'::uuid`,
      { orgId, id: candStageId },
    );
    expect(candDb[0]?.stage).toBe('screening');

    // Pre-boarding panel: AI-off fallback, reject 500 rollback, optimistic approve -> reload & SQL
    const preboardPanel = page.getByTestId('hr-preboarding-panel');
    await preboardPanel.getByTestId('hr-preboarding-ai-btn').click();
    await expect(preboardPanel.getByTestId('hr-preboarding-ai-status')).toContainText(
      'AI đang tắt (bản chuẩn xác)',
    );
    await expectSingleToastAndDismiss(page, 'Đã hoàn tất tóm tắt sẵn sàng tiếp nhận.');
    await assertCoworkerBoundaries(page, '/hr/recruiting');

    await preboardPanel.getByTestId('hr-preboarding-status-filter').selectOption('submitted');
    const submittedItem = preboardPanel.getByTestId(`hr-preboarding-item-${submittedInviteId}`);
    await expect(submittedItem).toBeVisible();

    const failReject = await failRpcOnce(
      page,
      '/api/rpc/hr/preboarding/reject',
      'Simulated S32 preboard reject error',
      (active) => {
        allowSimulatedHttp500 = active;
      },
    );
    try {
      await submittedItem.getByRole('button', { name: 'Từ chối hồ sơ', exact: true }).click();
      await failReject.seen;
      await expect(preboardPanel.getByTestId(`hr-preboarding-item-${submittedInviteId}`)).toHaveCount(
        0,
      );
      failReject.release();
      await expectSingleToastAndDismiss(
        page,
        'Chưa thể lưu thay đổi, đã khôi phục trạng thái cũ:',
      );
      await expect(submittedItem).toBeVisible();
    } finally {
      await failReject.dispose();
    }

    const holdApprove = await holdRpc(page, '/api/rpc/hr/preboarding/approve');
    try {
      await preboardPanel.getByTestId(`hr-preboarding-approve-${submittedInviteId}`).click();
      await holdApprove.seen;
      await expect(preboardPanel.getByTestId(`hr-preboarding-item-${submittedInviteId}`)).toHaveCount(
        0,
      );
      holdApprove.release();
    } finally {
      await holdApprove.dispose();
    }
    await expectSingleToastAndDismiss(page, 'Đã duyệt hồ sơ tiếp nhận sang nhân viên.');

    await page.reload();
    await preboardPanel.getByTestId('hr-preboarding-status-filter').selectOption('');
    await expect(preboardPanel.getByTestId(`hr-preboarding-item-${submittedInviteId}`)).toContainText(
      'Đã duyệt thành nhân viên',
    );
    const inviteDb = sql<{ status: string }>(
      `SELECT status FROM ludy_hr.preboarding_invite WHERE org_id = :'orgId'::uuid AND id = :'id'::uuid`,
      { orgId, id: submittedInviteId },
    );
    expect(inviteDb[0]?.status).toBe('approved');
  });

  await test.step('2. /hr/declarations: C12 & PIT optimistic rollback/confirm, toast(), SQL persistence, AI-off, eSign envelope link & SheetTable', async () => {
    await page.goto(`/${slug}/hr/declarations`);
    await expect(page.getByRole('heading', { name: 'Bảng kê khai báo', exact: true })).toBeVisible();

    // Open labor_register SheetTable so DataTable scrollFade stickyFirstCol is verified with live rows
    await openDeclarationView(page, totpSecret, totpState);

    // BHXH C12 panel: CSV preview, AI-off Ly summary, save, confirm 500 rollback & delayed confirm
    const c12Panel = page.getByTestId('hr-bhxh-c12-panel');
    await c12Panel.getByTestId('hr-c12-month').fill(currentMonth);
    const csvBytes = Buffer.from(
      [
        'Họ và tên,Tiền lương đóng BHXH,NLĐ đóng,Đơn vị đóng',
        `${empFullYearName},20000000,2100000,4300000`,
        'Nhân Sự Ngoài S32,12000000,1260000,2580000',
      ].join('\n'),
      'utf8',
    );
    await c12Panel.getByTestId('hr-c12-file').setInputFiles({
      name: 'c12-s32.csv',
      mimeType: 'text/csv',
      buffer: csvBytes,
    });
    await expect(c12Panel.getByTestId('hr-c12-result')).toBeVisible();

    await c12Panel.getByTestId('hr-c12-ask-ly').click();
    await expect(c12Panel.getByTestId('hr-c12-ly-summary')).toContainText('AI đang tắt');

    await c12Panel.getByTestId('hr-c12-save-btn').click();
    await expectSingleToastAndDismiss(page, 'Đã lưu bản đối chiếu C12.');
    const confirmHistoryBtn = c12Panel
      .getByTestId('hr-c12-history')
      .locator('[data-testid^="hr-c12-confirm-"]')
      .first();
    await expect(confirmHistoryBtn).toBeVisible();
    c12RecordId = ((await confirmHistoryBtn.getAttribute('data-testid')) ?? '').replace(
      'hr-c12-confirm-',
      '',
    );
    expect(c12RecordId).toMatch(/^[0-9a-f-]{36}$/i);

    const c12Row = c12Panel.getByTestId(`hr-c12-record-${c12RecordId}`);
    const failC12Confirm = await failRpcOnce(
      page,
      '/api/rpc/hr/payroll/c12/confirm',
      'Simulated S32 C12 confirm failure',
      (active) => {
        allowSimulatedHttp500 = active;
      },
    );
    try {
      await c12Row.getByTestId(`hr-c12-confirm-${c12RecordId}`).click();
      await failC12Confirm.seen;
      await expect(c12Row).toContainText('Đã xác nhận');
      failC12Confirm.release();
      await expectSingleToastAndDismiss(page, 'Không thể cập nhật đối chiếu C12, đã hoàn tác:');
      await expect(c12Row).toContainText('Đã xem trước');
    } finally {
      await failC12Confirm.dispose();
    }

    const holdC12Confirm = await holdRpc(page, '/api/rpc/hr/payroll/c12/confirm');
    try {
      await c12Row.getByTestId(`hr-c12-confirm-${c12RecordId}`).click();
      await holdC12Confirm.seen;
      await expect(c12Row).toContainText('Đã xác nhận');
      await expect(c12Row.getByTestId(`hr-c12-confirm-${c12RecordId}`)).toHaveCount(0);
      holdC12Confirm.release();
    } finally {
      await holdC12Confirm.dispose();
    }
    await expectSingleToastAndDismiss(page, 'Đã xác nhận đối chiếu C12.');

    const c12Db = sql<{ status: string }>(
      `SELECT status FROM ludy_hr.bhxh_c12_reconcile WHERE org_id = :'orgId'::uuid AND id = :'id'::uuid`,
      { orgId, id: c12RecordId },
    );
    expect(c12Db[0]?.status).toBe('confirmed');

    // PIT finalization panel: eSign handoff (hr-pit-open-envelope), AI-off summary, error rollback & optimistic update
    const pitPanel = page.getByTestId('hr-pit-finalization-panel');
    const pitRows = pitPanel.getByTestId('hr-pit-finalization-row');
    await expect(pitRows).toHaveCount(2);

    const emp1PitRow = pitRows.filter({ hasText: empFullYearName });
    const emp2PitRow = pitRows.filter({ hasText: empSecondName });

    await emp1PitRow.getByTestId('hr-pit-send-sign').click();
    await expectSingleToastAndDismiss(page, 'Đã gửi hồ sơ 08/UQ-QTT-TNCN sang Ludy Ký kết.');
    await expect(emp1PitRow.getByTestId('hr-pit-open-envelope')).toBeVisible();

    await pitPanel.getByTestId('hr-pit-ly-summary-btn').click();
    await expectSingleToastAndDismiss(page, 'Đã tạo tóm tắt sẵn sàng quyết toán năm.');
    await expect(pitPanel.getByTestId('hr-pit-ly-summary-card')).toContainText(
      'AI đang tắt (bản chuẩn xác)',
    );
    await assertCoworkerBoundaries(page, '/hr/declarations');

    const failPitUpdate = await failRpcOnce(
      page,
      '/api/rpc/hr/declarations/pitFinalization/update',
      'Simulated S32 PIT update failure',
      (active) => {
        allowSimulatedHttp500 = active;
      },
    );
    try {
      await emp2PitRow.getByTestId('hr-pit-confirm-authorized').click();
      await failPitUpdate.seen;
      await expect(emp2PitRow.getByTestId('hr-pit-row-auth-status')).toHaveText(
        /Đã ủy quyền \(08\/UQ\)/,
      );
      failPitUpdate.release();
      await expectSingleToastAndDismiss(page, 'Không thể lưu thay đổi, đã hoàn tác:');
      await expect(emp2PitRow.getByTestId('hr-pit-row-auth-status')).toHaveText(/Chưa yêu cầu/);
    } finally {
      await failPitUpdate.dispose();
    }

    const holdPitUpdate = await holdRpc(page, '/api/rpc/hr/declarations/pitFinalization/update');
    try {
      await emp2PitRow.getByTestId('hr-pit-confirm-authorized').click();
      await holdPitUpdate.seen;
      await expect(emp2PitRow.getByTestId('hr-pit-row-auth-status')).toHaveText(
        /Đã ủy quyền \(08\/UQ\)/,
      );
      holdPitUpdate.release();
    } finally {
      await holdPitUpdate.dispose();
    }
    await expectSingleToastAndDismiss(page, 'Đã xác nhận ủy quyền quyết toán 08/UQ.');

    await page.reload();
    await expect(c12Panel.getByTestId(`hr-c12-record-${c12RecordId}`)).toContainText('Đã xác nhận');
    await expect(
      pitPanel.getByTestId('hr-pit-finalization-row').filter({ hasText: empFullYearName }).getByTestId('hr-pit-open-envelope'),
    ).toBeVisible();
    await expect(
      pitPanel.getByTestId('hr-pit-finalization-row').filter({ hasText: empSecondName }).getByTestId('hr-pit-row-auth-status'),
    ).toHaveText(/Đã ủy quyền \(08\/UQ\)/);

    const pitDb = sql<{ authorization_status: string }>(
      `SELECT pfi.authorization_status
         FROM ludy_hr.pit_finalization_item pfi
         JOIN ludy_hr.payroll_employee pe
           ON pe.org_id = pfi.org_id AND pe.id = pfi.employee_id
        WHERE pfi.org_id = :'orgId'::uuid
          AND pfi.tax_year = :'year'::integer
          AND pe.display_name = :'empName'`,
      { orgId, year: String(currentYear), empName: empSecondName },
    );
    expect(pitDb[0]?.authorization_status).toBe('authorized');
  });

  await test.step('3. /hr/bank-templates: preset, Up/Down reorder, optimistic save & delete, error rollback, toast() & SQL persistence', async () => {
    await page.goto(`/${slug}/hr/bank-templates`);
    await expect(page.getByRole('heading', { name: 'Mẫu file lương', exact: true })).toBeVisible();
    await assertCoworkerBoundaries(page, '/hr/bank-templates');

    await page.getByTestId('hr-bank-preset-new-VCB').click();
    const form = page.getByTestId('hr-bank-template-form');
    await expect(form).toBeVisible();
    await form.getByRole('button', { name: 'Đưa cột Nội dung chuyển khoản lên' }).click();
    await form.getByTestId('hr-bank-name').fill('VCB S32');
    await form.getByTestId('hr-bank-content').fill('Luong S32 {month}');

    const failBankCreate = await failRpcOnce(
      page,
      '/api/rpc/hr/payroll/bankTemplates/create',
      'Simulated S32 bank template create error',
      (active) => {
        allowSimulatedHttp500 = active;
      },
    );
    try {
      await form.getByTestId('hr-bank-save').click();
      await failBankCreate.seen;
      await expect(page.getByTestId('hr-bank-row').filter({ hasText: 'VCB S32' })).toBeVisible();
      failBankCreate.release();
      await expectSingleToastAndDismiss(page, 'Không thể lưu mẫu file lương, đã hoàn tác:');
      await expect(page.getByTestId('hr-bank-row').filter({ hasText: 'VCB S32' })).toHaveCount(0);
      await expect(form).toBeVisible();
    } finally {
      await failBankCreate.dispose();
    }

    const holdBankCreate = await holdRpc(page, '/api/rpc/hr/payroll/bankTemplates/create');
    try {
      await form.getByTestId('hr-bank-save').click();
      await holdBankCreate.seen;
      await expect(page.getByTestId('hr-bank-row').filter({ hasText: 'VCB S32' })).toBeVisible();
      holdBankCreate.release();
    } finally {
      await holdBankCreate.dispose();
    }
    await expectSingleToastAndDismiss(page, 'Đã tạo mẫu file lương.');
    await expect(form).toBeHidden();

    // Create a second template so we can verify optimistic remove + error rollback while keeping VCB S32
    await page.getByTestId('hr-bank-preset-new-TCB').click();
    await form.getByTestId('hr-bank-name').fill('TCB S32');
    await form.getByTestId('hr-bank-save').click();
    await expectSingleToastAndDismiss(page, 'Đã tạo mẫu file lương.');
    const tcbRow = page.getByTestId('hr-bank-row').filter({ hasText: 'TCB S32' });
    await expect(tcbRow).toBeVisible();

    const failBankDelete = await failRpcOnce(
      page,
      '/api/rpc/hr/payroll/bankTemplates/delete',
      'Simulated S32 bank template delete error',
      (active) => {
        allowSimulatedHttp500 = active;
      },
    );
    try {
      await tcbRow.getByTestId('hr-bank-delete').click();
      await tcbRow.getByTestId('hr-bank-delete-confirm').click();
      await failBankDelete.seen;
      await expect(page.getByTestId('hr-bank-row').filter({ hasText: 'TCB S32' })).toHaveCount(0);
      failBankDelete.release();
      await expectSingleToastAndDismiss(page, 'Không thể lưu mẫu file lương, đã hoàn tác:');
      await expect(page.getByTestId('hr-bank-row').filter({ hasText: 'TCB S32' })).toBeVisible();
    } finally {
      await failBankDelete.dispose();
    }

    const holdBankDelete = await holdRpc(page, '/api/rpc/hr/payroll/bankTemplates/delete');
    try {
      await tcbRow.getByTestId('hr-bank-delete').click();
      await tcbRow.getByTestId('hr-bank-delete-confirm').click();
      await holdBankDelete.seen;
      await expect(page.getByTestId('hr-bank-row').filter({ hasText: 'TCB S32' })).toHaveCount(0);
      holdBankDelete.release();
    } finally {
      await holdBankDelete.dispose();
    }
    await expectSingleToastAndDismiss(page, 'Đã xóa mẫu file lương.');

    await page.reload();
    await expect(page.getByTestId('hr-bank-row').filter({ hasText: 'VCB S32' })).toBeVisible();
    await expect(page.getByTestId('hr-bank-row').filter({ hasText: 'TCB S32' })).toHaveCount(0);
    const tplDb = sql<{ name: string }>(
      `SELECT name FROM ludy_hr.payroll_bank_template WHERE org_id = :'orgId'::uuid ORDER BY name`,
      { orgId },
    );
    expect(tplDb.map((r) => r.name)).toEqual(['VCB S32']);
  });

  await test.step('4. Motion primitives settle cleanly under normal motion and prefers-reduced-motion: reduce across all 3 screens', async () => {
    await exerciseStage32MotionPrimitives(page, slug, 'normal motion');

    await page.emulateMedia({ reducedMotion: 'reduce' });
    try {
      expect(
        await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches),
      ).toBe(true);
      await exerciseStage32MotionPrimitives(page, slug, 'reduced motion');
    } finally {
      await page.emulateMedia({ reducedMotion: 'no-preference' });
    }
  });

  await test.step('5. Desktop (1440x900) & Mobile (375x812) full-page Axe WCAG 2.2 AA, zero horizontal overflow, ArrowRight DataTable scroll, and >= 44x44px touch targets', async () => {
    // Desktop 1440x900 full-page Axe scans
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.goto(`/${slug}/hr/recruiting`);
    await expect(page.getByTestId('hr-public-careers-bar')).toBeVisible();
    await page.getByTestId('hr-candidate-row').first().getByTestId('hr-candidate-open').click();
    await expectSettledVisible(page.getByTestId('hr-candidate-detail'), 'desktop CandidateDetail');
    await waitForPageCanvasSettled(page);
    expect(await scanFullPageA11y(page, 'desktop 1440px /hr/recruiting')).toEqual([]);

    await page.goto(`/${slug}/hr/declarations`);
    await openDeclarationView(page, totpSecret, totpState);
    await page.getByTestId(`hr-c12-open-${c12RecordId}`).click();
    await expect(page.getByTestId('hr-c12-result')).toBeVisible();
    await expect(page.getByTestId('hr-pit-open-envelope')).toBeVisible();
    await waitForPageCanvasSettled(page);
    expect(await scanFullPageA11y(page, 'desktop 1440px /hr/declarations')).toEqual([]);

    await page.goto(`/${slug}/hr/bank-templates`);
    await expect(page.getByTestId('hr-bank-row').filter({ hasText: 'VCB S32' })).toBeVisible();
    await waitForPageCanvasSettled(page);
    expect(await scanFullPageA11y(page, 'desktop 1440px /hr/bank-templates list')).toEqual([]);
    await page.getByTestId('hr-bank-preset-new-TCB').click();
    await expectSettledVisible(page.getByTestId('hr-bank-template-form'), 'desktop Bank editor');
    expect(await scanFullPageA11y(page, 'desktop 1440px /hr/bank-templates editor')).toEqual([]);

    // Mobile 375x812: full-page Axe, 0 overflow, ArrowRight DataTable scroll, and >= 44x44px touch targets
    await page.setViewportSize({ width: 375, height: 812 });

    // 5a. Mobile /hr/recruiting
    await page.goto(`/${slug}/hr/recruiting`);
    await expectSettledVisible(page.getByTestId('hr-public-careers-bar'), 'mobile PublicCareersLinkBar');
    await expect(page.getByTestId('hr-analytics-total')).toBeVisible();
    await expect(page.locator('[data-testid^="hr-preboarding-item-"]').first()).toBeVisible();
    await expect(page.getByTestId('hr-recruiting-followup-row').first()).toBeVisible();
    await expect(page.getByTestId('hr-opening-row').first()).toBeVisible();
    await expect(page.getByTestId('hr-candidate-row').first()).toBeVisible();
    await waitForPageCanvasSettled(page);
    await assertZeroDocumentOverflow(page, 'mobile 375px /hr/recruiting');
    await assertControlBoxAtLeast44(
      page.getByTestId('hr-public-careers-link'),
      'mobile 375px PublicCareersLinkBar anchor',
    );
    await assertControlBoxAtLeast44(
      page.getByTestId('hr-public-careers-copy'),
      'mobile 375px PublicCareersLinkBar copy button',
    );
    await assertMinTouchTargets(
      page.locator('[data-slot="page-canvas"]').locator(TOUCH_CONTROL_SELECTOR),
      'mobile 375px /hr/recruiting page controls',
      10,
    );
    const recruitingAnalyticsScrollable = page
      .getByTestId('hr-recruiting-analytics')
      .locator('[data-slot="table-container"][tabindex="0"]')
      .first();
    await assertTableArrowRightScroll(
      page,
      recruitingAnalyticsScrollable,
      'mobile 375px /hr/recruiting analytics DataTable',
    );
    expect(await scanFullPageA11y(page, 'mobile 375px /hr/recruiting')).toEqual([]);

    // Also verify CandidateDetailPanel on mobile 375x812 (zero overflow, >= 44x44px touch targets, Axe)
    await page.getByTestId('hr-candidate-row').first().getByTestId('hr-candidate-open').click();
    const mobileCandDetail = page.getByTestId('hr-candidate-detail');
    await expectSettledVisible(mobileCandDetail, 'mobile CandidateDetail');
    await waitForPageCanvasSettled(page);
    await assertZeroDocumentOverflow(page, 'mobile 375px /hr/recruiting detail');
    await assertMinTouchTargets(
      mobileCandDetail.locator(TOUCH_CONTROL_SELECTOR),
      'mobile 375px /hr/recruiting detail controls',
      8,
    );
    expect(await scanFullPageA11y(page, 'mobile 375px /hr/recruiting detail')).toEqual([]);
    await mobileCandDetail.getByRole('button', { name: 'Đóng', exact: true }).click();
    await expect(mobileCandDetail).toBeHidden();

    // 5b. Mobile /hr/declarations
    await page.goto(`/${slug}/hr/declarations`);
    await openDeclarationView(page, totpSecret, totpState);
    await page.getByTestId(`hr-c12-open-${c12RecordId}`).click();
    await expect(page.getByTestId('hr-c12-result')).toBeVisible();
    await expect(page.getByTestId('hr-pit-open-envelope')).toBeVisible();
    await waitForPageCanvasSettled(page);
    await assertZeroDocumentOverflow(page, 'mobile 375px /hr/declarations');
    await assertControlBoxAtLeast44(
      page.getByTestId('hr-pit-open-envelope'),
      'mobile 375px hr-pit-open-envelope link',
    );
    await assertMinTouchTargets(
      page.locator('[data-slot="page-canvas"]').locator(TOUCH_CONTROL_SELECTOR),
      'mobile 375px /hr/declarations page controls',
      10,
    );
    const c12Scrollable = page
      .getByTestId('hr-c12-result')
      .locator('[data-slot="table-container"][tabindex="0"]')
      .first();
    await assertTableArrowRightScroll(
      page,
      c12Scrollable,
      'mobile 375px /hr/declarations C12 result DataTable',
    );
    const sheetTableScrollable = page
      .getByTestId('hr-declaration-sheet')
      .locator('[data-slot="table-container"][tabindex="0"]')
      .first();
    await assertTableArrowRightScroll(
      page,
      sheetTableScrollable,
      'mobile 375px /hr/declarations labor_register SheetTable',
    );
    expect(await scanFullPageA11y(page, 'mobile 375px /hr/declarations')).toEqual([]);

    // 5c. Mobile /hr/bank-templates (saved list + editor Up/Down reorder buttons)
    await page.goto(`/${slug}/hr/bank-templates`);
    await expect(page.getByTestId('hr-bank-row').filter({ hasText: 'VCB S32' })).toBeVisible();
    await waitForPageCanvasSettled(page);
    await assertZeroDocumentOverflow(page, 'mobile 375px /hr/bank-templates list');
    await assertMinTouchTargets(
      page.locator('[data-slot="page-canvas"]').locator(TOUCH_CONTROL_SELECTOR),
      'mobile 375px /hr/bank-templates list controls',
      6,
    );
    expect(await scanFullPageA11y(page, 'mobile 375px /hr/bank-templates list')).toEqual([]);

    await page.getByTestId('hr-bank-preset-new-TCB').click();
    const mobileEditor = page.getByTestId('hr-bank-template-form');
    await expectSettledVisible(mobileEditor, 'mobile Bank Template editor');
    await waitForPageCanvasSettled(page);
    await assertMinTouchTargets(
      mobileEditor.locator('button[aria-label^="Đưa cột "]'),
      'mobile 375px hr-bank-templates Up/Down column buttons',
      12,
    );
    await assertMinTouchTargets(
      page.locator('[data-slot="page-canvas"]').locator(TOUCH_CONTROL_SELECTOR),
      'mobile 375px /hr/bank-templates editor controls',
      16,
    );
    await assertZeroDocumentOverflow(page, 'mobile 375px /hr/bank-templates editor');
    expect(await scanFullPageA11y(page, 'mobile 375px /hr/bank-templates editor')).toEqual([]);

    await page.setViewportSize({ width: 1440, height: 900 });
  });

  expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
});
