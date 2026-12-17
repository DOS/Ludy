// SPDX-License-Identifier: AGPL-3.0-only
// Stage 34 (S34-4, #9516): End-to-end Playwright, reduced-motion, RBAC, coworker boundary,
// and WCAG 2.2 AA verification for:
// - /hr/employees Linear-style Employee Peek Drawer (#9514): row click, Enter, J/K stepping,
//   5 focused quick tabs, Escape / Dong close with post-Escape unlock, and deep links.
// - Global Cmd+K HR Quick Actions & salary-safe Employee Quick Search (#9515): owner/admin,
//   member, and viewer RBAC boundaries with zero salary or sealed PII leakage.
// - /hr/my #9015 polish: tax-year selector focus/interactivity during loading and section jump
//   scroll + focus under both normal motion and prefers-reduced-motion: reduce.
import AxeBuilder from '@axe-core/playwright';
import {
  expect,
  test,
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  type Route,
} from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { waitForMotionSettled } from '../lib/motion-settled.ts';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';
import { nextTotp } from '../lib/totp.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

const ORG_NAME = 'Công ty Stage 34 Hồ Sơ Nhanh';
const DEPT_TECH_NAME = 'Phòng Kỹ thuật S34';
const DEPT_HR_NAME = 'Phòng Nhân sự S34';

const EMP_AN_NAME = 'Nguyễn Văn An';
const EMP_AN_TITLE = 'Kỹ sư Phần mềm S34';
const EMP_BINH_NAME = 'Trần Thị Bình';
const EMP_BINH_TITLE = 'Chuyên viên Nhân sự S34';
const EMP_CUONG_NAME = 'Lê Hoàng Cường';
const EMP_CUONG_TITLE = 'Trưởng nhóm Kỹ thuật S34';
const EMP_ENDED_NAME = 'Phạm Văn Đã Nghỉ';

const RAW_CCCD_AN = '079000000001';
const RAW_BANK_AN = '0071000000001';
const RAW_TAX_AN = '8000000001';
const RAW_BHXH_AN = '7900000001';
const CERT_REF_AN = '03TNCN-S34-0001';

const TOUCH_CONTROL_SELECTOR =
  'button:visible:not([role="checkbox"]), select:visible, a:visible, [role="tab"]:visible, [role="radio"]:visible, input:visible:not([type="checkbox"]):not([aria-hidden="true"]):not(.sr-only)';

const FORBIDDEN_COWORKER_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'Hỏi Ly', pattern: /Hỏi\s+Ly/i },
  { label: 'Ask Ly', pattern: /Ask\s+Ly/i },
  { label: 'assistant', pattern: /\bassistant\b/i },
  { label: 'trợ lý', pattern: /trợ\s+lý/i },
  { label: 'chatbot', pattern: /\bchatbot\b/i },
];

interface RunSheetPayload {
  fingerprint: string;
  totals: Record<string, string>;
  lines: Array<{
    id: string;
    employeeId: string;
    status: string;
    inputs: Record<string, unknown>;
    figures: Record<string, string> | null;
  }>;
}

function vietnamTodayIso(): string {
  return new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
}

function addDaysIso(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y ?? 2026, (m ?? 1) - 1, (d ?? 1) + days)).toISOString().slice(0, 10);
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

async function inviteAndCreateContext(opts: {
  browser: Browser;
  origin: string;
  ownerRequest: APIRequestContext;
  ownerToken: string;
  slug: string;
  email: string;
  role: 'member' | 'viewer';
  pageErrors: string[];
  consoleErrors: string[];
  label: string;
}): Promise<{ ctx: BrowserContext; page: Page; token: string }> {
  const inviteRes = await postRpc(opts.ownerRequest, 'org/invite', opts.ownerToken, opts.slug, {
    email: opts.email,
    role: opts.role,
  });
  expect(inviteRes.status, `org/invite ${opts.label} failed: ${inviteRes.text}`).toBe(200);
  const acceptPath = (inviteRes.json as { json: { acceptPath: string } }).json.acceptPath;
  const inviteToken = acceptPath.split('#')[1] ?? '';
  expect(inviteToken).not.toBe('');

  const ctx = await opts.browser.newContext({
    baseURL: opts.origin,
    viewport: { width: 1440, height: 900 },
  });
  const userPage = await ctx.newPage();
  userPage.on('response', (res) => {
    if (res.status() < 400) return;
    // RecordingChip probes meetings/recordingNow on every OrgLayout route and stops on 403 for viewers (unrelated to HR).
    if (
      opts.role === 'viewer' &&
      res.status() === 403 &&
      res.url().includes('/api/rpc/meetings/recordingNow')
    ) {
      return;
    }
    opts.consoleErrors.push(`${opts.label}Page: HTTP ${res.status()} on ${res.url()}`);
  });
  userPage.on('pageerror', (err) => opts.pageErrors.push(`${opts.label}Page: ${err.message}`));
  userPage.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    // Non-meetings 403 responses are already caught with exact URLs by the response listener above.
    if (opts.role === 'viewer' && /status of 403 \(Forbidden\)/.test(text)) return;
    opts.consoleErrors.push(`${opts.label}Page: ${text}`);
  });
  await signInNewUser(userPage, opts.email);
  const token = await requireAccessToken(userPage);
  const acceptRes = await postRpc(userPage.request, 'invites/accept', token, null, {
    token: inviteToken,
  });
  expect(acceptRes.status, `invites/accept ${opts.label} failed: ${acceptRes.text}`).toBe(200);
  return { ctx, page: userPage, token };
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
  let held = false;
  const inflight: Array<Promise<void>> = [];
  const handler = async (route: Route) => {
    if (held) {
      await route.continue().catch(() => undefined);
      return;
    }
    held = true;
    markSeen();
    const task = (async () => {
      await gate;
      await route.continue().catch(() => undefined);
    })();
    inflight.push(task);
    await task;
  };
  await page.route(`**${rpcPath}**`, handler);
  return {
    release,
    seen,
    dispose: async () => {
      release();
      await Promise.allSettled(inflight);
      await page.unroute(`**${rpcPath}**`, handler);
    },
  };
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

async function assertCoworkerBoundaries(page: Page, routeLabel: string): Promise<void> {
  const visibleText = await page.locator('body').innerText();
  for (const check of FORBIDDEN_COWORKER_PATTERNS) {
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

async function waitForRouteHydrated(page: Page, path: string): Promise<void> {
  const meDone = page.waitForResponse(
    (res) => res.url().includes('/api/rpc/me/get') && res.status() === 200,
    { timeout: 15_000 },
  ).catch(() => undefined);
  await page.goto(path);
  await meDone;
  await expect(page.getByRole('navigation').first()).toBeVisible();
}

async function verifyHrMySectionJumps(memberPage: Page, modeLabel: string): Promise<void> {
  const hub = memberPage.getByTestId('hr-self-service-hub-panel');
  await expectSettledVisible(hub, `${modeLabel} /hr/my Self-Service Hub`);

  await hub.getByTestId('hr-self-hub-jump-pit').click();
  await expect(memberPage.getByTestId('hr-my-tab-pay')).toHaveAttribute('aria-selected', 'true');
  await expect(memberPage.getByTestId('hr-my-pit-authorization-card')).toBeVisible();
  await expect(
    memberPage.locator('#hr-my-pit'),
    `${modeLabel} jump to #hr-my-pit must focus section`,
  ).toBeFocused();

  await memberPage.getByTestId('hr-my-tab-overview').click();
  await expectSettledVisible(hub, `${modeLabel} return to overview before documents jump`);
  await hub.getByTestId('hr-self-hub-jump-documents').click();
  await expect(memberPage.getByTestId('hr-my-tab-profile')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(memberPage.getByTestId('hr-my-documents')).toBeVisible();
  await expect(
    memberPage.locator('#hr-my-documents'),
    `${modeLabel} jump to #hr-my-documents must focus section`,
  ).toBeFocused();

  await memberPage.getByTestId('hr-my-tab-overview').click();
  await expectSettledVisible(hub, `${modeLabel} return to overview before payslips jump`);
  await hub.getByTestId('hr-self-hub-jump-payslips').click();
  await expect(memberPage.getByTestId('hr-my-tab-pay')).toHaveAttribute('aria-selected', 'true');
  await expect(memberPage.getByTestId('hr-my-payslips')).toBeVisible();
  await expect(
    memberPage.locator('#hr-my-payslips'),
    `${modeLabel} jump to #hr-my-payslips must focus section`,
  ).toBeFocused();

  await memberPage.getByTestId('hr-my-tab-overview').click();
  await expectSettledVisible(hub, `${modeLabel} return to overview after jumps`);
}

test('Stage 34 (S34-4, #9516): Employee Peek Drawer, Cmd+K HR actions & salary-safe search, /hr/my #9015 polish, reduced motion & WCAG 2.2 AA', async ({
  page,
  browser,
}) => {
  test.setTimeout(300_000);

  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(`ownerPage: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(`ownerPage: ${msg.text()}`);
  });

  const todayVn = vietnamTodayIso();
  const currentYear = Number(todayVn.slice(0, 4));
  const priorYear = currentYear - 1;
  const prevMonth = `${currentYear}-01`;
  const currMonth = `${currentYear}-02`;

  const ownerEmail = newEmail('hr-s34-owner');
  const memberEmail = newEmail('hr-s34-member');
  const viewerEmail = newEmail('hr-s34-viewer');

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, ORG_NAME, 'team');
  const origin = new URL(page.url()).origin;

  await page.goto(`/${slug}/settings/security`);
  await enrollTotp(page);
  await expect(page.getByText('Đang bật')).toBeVisible();
  const ownerToken = await requireAccessToken(page);

  let orgId = '';
  let ownerUserId = '';
  let techDeptId = '';
  let empAnId = '';
  let empBinhId = '';

  const contexts: BrowserContext[] = [];
  let memberPage!: Page;
  let viewerPage!: Page;

  try {
    await test.step('0. Seed isolated org with departments, active & ended employees, member/viewer roles, approved payroll runs & PIT sync', async () => {
      orgId =
        sql<{ org_id: string }>(`SELECT org_id FROM ludy_kernel.tenant WHERE slug = :'slug'`, {
          slug,
        })[0]?.org_id ?? '';
      expect(orgId).not.toBe('');

      const member = await inviteAndCreateContext({
        browser,
        origin,
        ownerRequest: page.request,
        ownerToken,
        slug,
        email: memberEmail,
        role: 'member',
        pageErrors,
        consoleErrors,
        label: 'member',
      });
      contexts.push(member.ctx);
      memberPage = member.page;

      const viewer = await inviteAndCreateContext({
        browser,
        origin,
        ownerRequest: page.request,
        ownerToken,
        slug,
        email: viewerEmail,
        role: 'viewer',
        pageErrors,
        consoleErrors,
        label: 'viewer',
      });
      contexts.push(viewer.ctx);
      viewerPage = viewer.page;

      const orgRes = await postRpc(page.request, 'org/get', ownerToken, slug, {});
      expect(orgRes.status, `org/get failed: ${orgRes.text}`).toBe(200);
      const members = (
        orgRes.json as { json: { members: Array<{ userId: string; email: string }> } }
      ).json.members;
      ownerUserId = members.find((m) => m.email === ownerEmail)?.userId ?? '';
      const memberUserId = members.find((m) => m.email === memberEmail)?.userId ?? '';
      expect(ownerUserId).not.toBe('');
      expect(memberUserId).not.toBe('');

      const techDeptRes = await postRpc(page.request, 'hr/departments/add', ownerToken, slug, {
        name: DEPT_TECH_NAME,
        code: 'KT34',
        payFunction: 'production',
      });
      expect(techDeptRes.status, `departments/add tech failed: ${techDeptRes.text}`).toBe(200);
      techDeptId = (techDeptRes.json as { json: { departmentId: string } }).json.departmentId;

      const hrDeptRes = await postRpc(page.request, 'hr/departments/add', ownerToken, slug, {
        name: DEPT_HR_NAME,
        code: 'NS34',
        payFunction: 'admin',
      });
      expect(hrDeptRes.status, `departments/add hr failed: ${hrDeptRes.text}`).toBe(200);
      const hrDeptId = (hrDeptRes.json as { json: { departmentId: string } }).json.departmentId;

      const addAn = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
        displayName: EMP_AN_NAME,
        departmentId: techDeptId,
        jobTitle: EMP_AN_TITLE,
        identityNumber: RAW_CCCD_AN,
        bankCode: 'VCB',
        accountNumber: RAW_BANK_AN,
        taxCode: RAW_TAX_AN,
        insuranceNumber: RAW_BHXH_AN,
        employment: {
          effectiveFrom: `${priorYear}-01-01`,
          contractType: 'indefinite',
          region: 'I',
          baseWage: '23500000',
          payFunction: 'production',
        },
      });
      expect(addAn.status, `add empAn failed: ${addAn.text}`).toBe(200);
      empAnId = (addAn.json as { json: { employeeId: string } }).json.employeeId;

      const linkAn = await postRpc(
        page.request,
        'hr/payroll/employees/linkMember',
        ownerToken,
        slug,
        { employeeId: empAnId, userId: memberUserId },
      );
      expect(linkAn.status, `linkMember empAn failed: ${linkAn.text}`).toBe(200);

      const addBinh = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
        displayName: EMP_BINH_NAME,
        departmentId: hrDeptId,
        jobTitle: EMP_BINH_TITLE,
        employment: {
          effectiveFrom: addDaysIso(todayVn, -44),
          contractType: 'fixed_term',
          contractForm: 'electronic',
          termMonths: 12,
          fixedTermSequence: 1,
          probationRoleTier: 'college_or_above',
          probationEndOn: addDaysIso(todayVn, 5),
          probationWage: '16000000',
          region: 'I',
          baseWage: '18500000',
          payFunction: 'admin',
        },
      });
      expect(addBinh.status, `add empBinh failed: ${addBinh.text}`).toBe(200);
      empBinhId = (addBinh.json as { json: { employeeId: string } }).json.employeeId;

      const addCuong = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
        displayName: EMP_CUONG_NAME,
        departmentId: techDeptId,
        jobTitle: EMP_CUONG_TITLE,
        employment: {
          effectiveFrom: `${priorYear}-06-01`,
          contractType: 'indefinite',
          region: 'I',
          baseWage: '29000000',
          payFunction: 'production',
        },
      });
      expect(addCuong.status, `add empCuong failed: ${addCuong.text}`).toBe(200);

      const addEnded = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
        displayName: EMP_ENDED_NAME,
        departmentId: hrDeptId,
        jobTitle: 'Nhân sự đã nghỉ S34',
        employment: {
          effectiveFrom: `${priorYear}-02-01`,
          contractType: 'indefinite',
          region: 'I',
          baseWage: '15000000',
          payFunction: 'admin',
        },
      });
      expect(addEnded.status, `add empEnded failed: ${addEnded.text}`).toBe(200);
      const empEndedId = (addEnded.json as { json: { employeeId: string } }).json.employeeId;

      const endRes = await postRpc(page.request, 'hr/payroll/employees/end', ownerToken, slug, {
        employeeId: empEndedId,
        endedOn: addDaysIso(todayVn, -10),
      });
      expect(endRes.status, `employees/end failed: ${endRes.text}`).toBe(200);

      // Seed 2 approved payroll runs + PIT finalization for Nguyen Van An so /hr/my Self-Service Hub has live MoM variance + YTD data.
      const openPrev = await postRpc(page.request, 'hr/payroll/runs/open', ownerToken, slug, {
        month: prevMonth,
      });
      expect(openPrev.status, `open ${prevMonth} run failed: ${openPrev.text}`).toBe(200);
      const prevRunId = (openPrev.json as { json: { runId: string } }).json.runId;
      const prevSheetRes = await postRpc(page.request, 'hr/payroll/runs/sheet', ownerToken, slug, {
        runId: prevRunId,
      });
      expect(prevSheetRes.status, `sheet ${prevMonth} failed: ${prevSheetRes.text}`).toBe(200);
      promoteRunApproved(
        orgId,
        prevRunId,
        ownerUserId,
        (prevSheetRes.json as { json: RunSheetPayload }).json,
      );

      const openCurr = await postRpc(page.request, 'hr/payroll/runs/open', ownerToken, slug, {
        month: currMonth,
      });
      expect(openCurr.status, `open ${currMonth} run failed: ${openCurr.text}`).toBe(200);
      const currRunId = (openCurr.json as { json: { runId: string } }).json.runId;
      const currSheetBeforeRes = await postRpc(
        page.request,
        'hr/payroll/runs/sheet',
        ownerToken,
        slug,
        { runId: currRunId },
      );
      expect(currSheetBeforeRes.status).toBe(200);
      const currSheetBefore = (currSheetBeforeRes.json as { json: RunSheetPayload }).json;
      const anLine = currSheetBefore.lines.find((l) => l.employeeId === empAnId);
      expect(anLine).toBeDefined();

      const setInputsAn = await postRpc(
        page.request,
        'hr/payroll/lines/setInputs',
        ownerToken,
        slug,
        {
          lineId: anLine!.id,
          inputs: {
            ...anLine!.inputs,
            bonus: '3000000',
          },
        },
      );
      expect(setInputsAn.status, `setInputs empAn failed: ${setInputsAn.text}`).toBe(200);

      const currSheetAfterRes = await postRpc(
        page.request,
        'hr/payroll/runs/sheet',
        ownerToken,
        slug,
        { runId: currRunId },
      );
      expect(currSheetAfterRes.status).toBe(200);
      promoteRunApproved(
        orgId,
        currRunId,
        ownerUserId,
        (currSheetAfterRes.json as { json: RunSheetPayload }).json,
      );

      const syncPit = await postRpc(
        page.request,
        'hr/declarations/pitFinalization/sync',
        ownerToken,
        slug,
        { taxYear: currentYear },
      );
      expect(syncPit.status, `pitFinalization/sync failed: ${syncPit.text}`).toBe(200);

      const listPit = await postRpc(
        page.request,
        'hr/declarations/pitFinalization/list',
        ownerToken,
        slug,
        { taxYear: currentYear },
      );
      expect(listPit.status).toBe(200);
      const pitItems = (
        listPit.json as { json: { items: Array<{ id: string; employeeId: string }> } }
      ).json.items;
      const pitItemAn = pitItems.find((i) => i.employeeId === empAnId);
      expect(pitItemAn).toBeDefined();
      const updatePitAn = await postRpc(
        page.request,
        'hr/declarations/pitFinalization/update',
        ownerToken,
        slug,
        {
          itemId: pitItemAn!.id,
          eligibilityStatus: 'eligible',
          authorizationStatus: 'pending_employee',
          certificate03Issued: true,
          certificate03Ref: CERT_REF_AN,
        },
      );
      expect(updatePitAn.status, `pitFinalization/update failed: ${updatePitAn.text}`).toBe(200);
    });

    await test.step('1. /hr/employees Employee Peek Drawer (#9514): row click, 5 quick tabs, J/K stepping, Escape unlock, Enter + Dong close, and deep links', async () => {
      await page.goto(`/${slug}/hr/employees`);
      await expect(page.getByTestId('hr-employees-tabs')).toBeVisible();
      const rows = page.getByTestId('hr-employee-row');
      await expect(rows).toHaveCount(3);
      await expect(page.getByTestId('hr-employees-peek-hint')).toBeVisible();

      const orderedIds: string[] = [];
      const orderedNames: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const row = rows.nth(i);
        const id = (await row.getAttribute('data-peek-row')) ?? '';
        const nameText = ((await row.locator('td').first().textContent()) ?? '').trim();
        expect(id).not.toBe('');
        orderedIds.push(id);
        const matchedName = [EMP_AN_NAME, EMP_BINH_NAME, EMP_CUONG_NAME].find((n) =>
          nameText.includes(n),
        );
        expect(matchedName, `Row ${i} should match one of seeded active employees`).toBeTruthy();
        orderedNames.push(matchedName!);
      }

      // 1a. Row click opens right-side Peek Drawer with default "Tong quan" tab.
      await rows.nth(0).locator('td').first().click();
      const detail = page.locator('[data-slot="sheet-content"][data-testid="hr-employee-detail"]');
      await expectSettledVisible(detail, 'Employee Peek Drawer (row click)');
      await expect(detail).toContainText(orderedNames[0]!);
      await expect(detail).toContainText('1 / 3');
      await expect(detail.getByTestId('hr-employee-peek-tab-all')).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await expect(detail.getByTestId('hr-employee-job-title')).toBeVisible();
      await expect(detail.getByTestId('hr-terms-row').first()).toBeVisible();
      await expect(detail.getByTestId('hr-leave-toggle')).toBeVisible();

      // 1b. Switch through all 5 focused quick tabs cleanly.
      await detail.getByTestId('hr-employee-peek-tab-profile').click();
      await expect(detail.getByTestId('hr-employee-peek-tab-profile')).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await expect(detail.getByTestId('hr-employee-job-title')).toBeVisible();
      await expect(detail.getByTestId('hr-employee-edit')).toBeVisible();
      await expect(detail.getByTestId('hr-probation-panel')).toBeVisible();
      await expect(detail.getByTestId('hr-offboarding-panel')).toBeVisible();

      await detail.getByTestId('hr-employee-peek-tab-contracts').click();
      await expect(detail.getByTestId('hr-employee-peek-tab-contracts')).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await expect(detail.getByTestId('hr-terms-row').first()).toBeVisible();
      await expect(detail.getByTestId('hr-addendum-panel')).toBeVisible();
      await expect(detail.getByTestId('hr-probation-panel')).toBeVisible();

      await detail.getByTestId('hr-employee-peek-tab-compensation').click();
      await expect(detail.getByTestId('hr-employee-peek-tab-compensation')).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await expect(detail.getByTestId('hr-terms-row').first()).toBeVisible();
      await expect(detail.getByTestId('hr-employee-authorized')).toBeVisible();
      await expect(detail.getByTestId('hr-terms-add')).toBeVisible();

      await detail.getByTestId('hr-employee-peek-tab-assets').click();
      await expect(detail.getByTestId('hr-employee-peek-tab-assets')).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await expect(detail.getByTestId('hr-assets-panel')).toBeVisible();

      await detail.getByTestId('hr-employee-peek-tab-leave').click();
      await expect(detail.getByTestId('hr-employee-peek-tab-leave')).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await expect(detail.getByTestId('hr-leave-panel')).toBeVisible();
      await expect(detail.getByTestId('hr-severance-panel')).toBeVisible();

      await detail.getByTestId('hr-employee-peek-tab-all').click();
      await expect(detail.getByTestId('hr-employee-peek-tab-all')).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await assertCoworkerBoundaries(page, '/hr/employees Peek Drawer');

      // 1c. J / K stepping between rows while Peek Drawer is open (focus stays on tab trigger, not a text field),
      // plus WCAG 2.1.4 text-input guard proving typing J/K inside an input never steps employees.
      const depNameInput = detail.locator('#hr-dep-name');
      await depNameInput.focus();
      await expect(depNameInput).toBeFocused();
      await page.keyboard.type('jk');
      await expect(depNameInput).toHaveValue('jk');
      await expect(detail).toContainText(orderedNames[0]!);
      await expect(detail).toContainText('1 / 3');
      await depNameInput.fill('');

      await detail.getByTestId('hr-employee-peek-tab-all').focus();
      await page.keyboard.press('j');
      await expect(detail).toContainText(orderedNames[1]!);
      await expect(detail).toContainText('2 / 3');
      await expect(page.locator(`[data-peek-row="${orderedIds[1]!}"]`)).toHaveAttribute(
        'data-selected',
        'true',
      );

      await page.keyboard.press('j');
      await expect(detail).toContainText(orderedNames[2]!);
      await expect(detail).toContainText('3 / 3');
      await expect(page.locator(`[data-peek-row="${orderedIds[2]!}"]`)).toHaveAttribute(
        'data-selected',
        'true',
      );

      await page.keyboard.press('k');
      await expect(detail).toContainText(orderedNames[1]!);
      await expect(detail).toContainText('2 / 3');
      await expect(page.locator(`[data-peek-row="${orderedIds[1]!}"]`)).toHaveAttribute(
        'data-selected',
        'true',
      );

      // 1d. Escape closes Peek Drawer completely and leaves directory tabs & filters unlocked.
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('hr-employee-detail')).toHaveCount(0);

      const deptFilter = page.getByTestId('hr-employee-dept-filter');
      await deptFilter.selectOption(techDeptId);
      await expect(page.getByTestId('hr-employee-row')).toHaveCount(2);
      await deptFilter.selectOption('');
      await expect(page.getByTestId('hr-employee-row')).toHaveCount(3);

      await page.getByTestId('hr-employees-tab-settings').click();
      await expect(page.getByTestId('hr-employees-tab-settings')).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await page.getByTestId('hr-employees-tab-directory').click();
      await expect(page.getByTestId('hr-employees-tab-directory')).toHaveAttribute(
        'aria-selected',
        'true',
      );

      // 1e. Enter on focused row opens Peek Drawer, and 'Dong' close button closes it cleanly.
      const firstRow = page.locator(`[data-peek-row="${orderedIds[0]!}"]`);
      await firstRow.focus();
      await expect(firstRow).toBeFocused();
      await page.keyboard.press('Enter');
      await expectSettledVisible(detail, 'Employee Peek Drawer (Enter on focused row)');
      await expect(detail).toContainText(orderedNames[0]!);
      await expect(detail.getByTestId('hr-employee-job-title')).toBeVisible();
      await detail.getByRole('button', { name: 'Đóng', exact: true }).click();
      await expect(page.getByTestId('hr-employee-detail')).toHaveCount(0);

      // 1f. Deep links ?employeeId=<id>&tab=contracts|probation|offboarding open matching sub-panels while keeping profile/terms accessible.
      const deepLinks: ReadonlyArray<{ tab: string; panelTestId: string }> = [
        { tab: 'contracts', panelTestId: 'hr-addendum-panel' },
        { tab: 'probation', panelTestId: 'hr-probation-panel' },
        { tab: 'offboarding', panelTestId: 'hr-offboarding-panel' },
      ];
      for (const dl of deepLinks) {
        await page.goto(`/${slug}/hr/employees?employeeId=${empBinhId}&tab=${dl.tab}`);
        await expectSettledVisible(detail, `Peek Drawer deep link tab=${dl.tab}`);
        await expect(detail).toContainText(EMP_BINH_NAME);
        await expect(detail.getByTestId(dl.panelTestId)).toBeVisible();
        await expect(detail.getByTestId('hr-employee-job-title')).toContainText(EMP_BINH_TITLE);
        await expect(detail.getByTestId('hr-terms-row').first()).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('hr-employee-detail')).toHaveCount(0);
        expect(new URL(page.url()).searchParams.has('employeeId')).toBe(false);
        expect(new URL(page.url()).searchParams.has('tab')).toBe(false);
      }
    });

    await test.step('2. Global Cmd+K HR Quick Actions & salary-safe Employee Quick Search (#9515) across owner, member & viewer', async () => {
      // 2a. Owner: "Them nhan vien moi" -> /hr/employees?action=new -> opens Add Employee <Sheet>.
      await waitForRouteHydrated(page, `/${slug}/overview`);
      await page.keyboard.press('Control+k');
      const ownerPalette = page.getByRole('dialog', { name: 'Bảng lệnh' });
      await expectSettledVisible(ownerPalette, 'Owner Cmd+K palette');
      const ownerCombo = ownerPalette.getByRole('combobox');
      await expect(ownerCombo).toBeFocused();

      await ownerCombo.fill('them nhan vien');
      const newEmpOption = ownerPalette.getByRole('option', { name: /Thêm nhân viên mới/ });
      await expect(newEmpOption).toBeVisible();
      await newEmpOption.click();
      await expect(ownerPalette).toBeHidden();

      const addSheet = page.locator('[data-slot="sheet-content"][data-testid="hr-employee-form"]');
      await expectSettledVisible(addSheet, 'Add Employee Sheet from Cmd+K');
      await expect(page).toHaveURL(new RegExp(`/${slug}/hr/employees`));
      await expect(page.locator('#hr-add-name')).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(addSheet).toBeHidden();

      // 2b. Owner: unaccented Vietnamese search ("nguyen an") hits hr.team.directory (never payroll list), zero salary/sealed PII, selecting opens Peek Drawer.
      await waitForRouteHydrated(page, `/${slug}/overview`);
      let ownerDirectoryCalls = 0;
      let ownerPayrollListCallsDuringPalette = 0;
      const trackOwnerRequests = (req: { url: () => string }) => {
        const url = req.url();
        if (url.includes('/api/rpc/hr/team/directory')) ownerDirectoryCalls += 1;
        if (url.includes('/api/rpc/hr/payroll/employees/list')) {
          ownerPayrollListCallsDuringPalette += 1;
        }
      };
      page.on('request', trackOwnerRequests);
      try {
        await page.keyboard.press('Control+k');
        await expectSettledVisible(ownerPalette, 'Owner Cmd+K palette for employee search');
        await ownerCombo.fill('nguyen an');

        const employeesGroup = ownerPalette.getByRole('group', { name: 'Nhân viên' });
        const anOption = employeesGroup.getByRole('option', { name: new RegExp(EMP_AN_NAME) });
        await expect(anOption).toBeVisible({ timeout: 10_000 });
        await expect(anOption).toContainText(EMP_AN_TITLE);
        await expect(anOption).toContainText(DEPT_TECH_NAME);
        expect(ownerDirectoryCalls).toBeGreaterThanOrEqual(1);
        expect(ownerPayrollListCallsDuringPalette).toBe(0);

        const paletteText = (await ownerPalette.textContent()) ?? '';
        assertZeroForbiddenTerms(
          paletteText,
          [
            '23.500.000',
            '23500000',
            '18.500.000',
            '18500000',
            '29.000.000',
            '29000000',
            RAW_CCCD_AN,
            RAW_BANK_AN,
            RAW_TAX_AN,
            RAW_BHXH_AN,
          ],
          'Owner Cmd+K employee search palette',
        );
        await assertCoworkerBoundaries(page, 'Owner Cmd+K palette');

        // Ended employee must not appear in active Cmd+K employee quick search (await actual hr/team/directory response).
        const endedSearchDone = page.waitForResponse(
          (res) => res.url().includes('/api/rpc/hr/team/directory') && res.status() === 200,
          { timeout: 10_000 },
        );
        await ownerCombo.fill('pham van');
        await endedSearchDone;
        await expect(ownerPalette.getByRole('status')).toHaveCount(0, { timeout: 10_000 });
        await expect(ownerPalette.getByRole('group', { name: 'Nhân viên' })).toHaveCount(0);
        await expect(ownerPalette).not.toContainText(EMP_ENDED_NAME);

        // Select active employee to open their Employee Peek Drawer on /hr/employees.
        await ownerCombo.fill('nguyen an');
        await expect(anOption).toBeVisible({ timeout: 10_000 });
        await anOption.click();
      } finally {
        page.off('request', trackOwnerRequests);
      }

      const detail = page.locator('[data-slot="sheet-content"][data-testid="hr-employee-detail"]');
      await expectSettledVisible(detail, 'Peek Drawer opened from Cmd+K search');
      await expect(page).toHaveURL(new RegExp(`/${slug}/hr/employees`));
      await expect(detail).toContainText(EMP_AN_NAME);
      await expect(detail.getByTestId('hr-employee-job-title')).toContainText(EMP_AN_TITLE);
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('hr-employee-detail')).toHaveCount(0);

      // 2c. Member: only member-safe /hr/my actions appear, zero hr.team.directory calls or manager routes/employees.
      let memberDirectoryCalls = 0;
      const trackMemberRequests = (req: { url: () => string }) => {
        if (req.url().includes('/api/rpc/hr/team/directory')) memberDirectoryCalls += 1;
      };
      memberPage.on('request', trackMemberRequests);
      try {
        await waitForRouteHydrated(memberPage, `/${slug}/overview`);
        await memberPage.keyboard.press('Control+k');
        const memberPalette = memberPage.getByRole('dialog', { name: 'Bảng lệnh' });
        await expectSettledVisible(memberPalette, 'Member Cmd+K palette');
        const memberCombo = memberPalette.getByRole('combobox');

        await memberCombo.fill('cham cong');
        await expect(
          memberPalette.getByRole('option', { name: /Chấm công và xin nghỉ phép/ }),
        ).toBeVisible();
        await expect(
          memberPalette.getByRole('option', { name: /Chấm công và phân ca/ }),
        ).toHaveCount(0);

        await memberCombo.fill('them nhan vien');
        await expect(
          memberPalette.getByRole('option', { name: /Thêm nhân viên mới/ }),
        ).toHaveCount(0);

        await memberCombo.fill('bang luong');
        await expect(
          memberPalette.getByRole('option', { name: /Mở bảng lương tháng/ }),
        ).toHaveCount(0);

        const memberPaletteSearchDone = memberPage.waitForResponse(
          (res) =>
            (res.url().includes('/api/rpc/search/query') ||
              res.url().includes('/api/rpc/notes/search') ||
              res.url().includes('/api/rpc/projects/comms/search')) &&
            res.status() === 200,
          { timeout: 10_000 },
        );
        await memberCombo.fill('nguyen an');
        await memberPaletteSearchDone;
        await expect(memberPalette.getByRole('status')).toHaveCount(0, { timeout: 10_000 });
        await expect(memberPalette.getByRole('group', { name: 'Nhân viên' })).toHaveCount(0);
        await expect(memberPalette).not.toContainText(EMP_AN_NAME);
        await expect(memberPalette).not.toContainText(EMP_BINH_NAME);
        await expect(memberPalette).not.toContainText('Chưa tìm được trong dữ liệu của tổ chức');
        expect(memberDirectoryCalls).toBe(0);

        await memberCombo.fill('phieu luong');
        const myPayOption = memberPalette.getByRole('option', {
          name: /Xem phiếu lương của tôi/,
        });
        await expect(myPayOption).toBeVisible();
        await myPayOption.click();
        await expect(memberPalette).toBeHidden();
        await expect(memberPage).toHaveURL(new RegExp(`/${slug}/hr/my`));
        await expect(memberPage.getByTestId('hr-my-tab-pay')).toHaveAttribute(
          'aria-selected',
          'true',
        );
        expect(memberDirectoryCalls).toBe(0);
      } finally {
        memberPage.off('request', trackMemberRequests);
      }

      // 2d. Viewer: zero HR actions and zero employees appear.
      let viewerDirectoryCalls = 0;
      const trackViewerRequests = (req: { url: () => string }) => {
        if (req.url().includes('/api/rpc/hr/team/directory')) viewerDirectoryCalls += 1;
      };
      viewerPage.on('request', trackViewerRequests);
      try {
        // Use /notifications (all-roles route) so viewer tests global OrgLayout Cmd+K without triggering unrelated overview numbering.gaps 403.
        await waitForRouteHydrated(viewerPage, `/${slug}/notifications`);
        await viewerPage.keyboard.press('Control+k');
        const viewerPalette = viewerPage.getByRole('dialog', { name: 'Bảng lệnh' });
        await expectSettledVisible(viewerPalette, 'Viewer Cmd+K palette');
        const viewerCombo = viewerPalette.getByRole('combobox');

        for (const query of [
          'them nhan vien',
          'bang luong',
          'cham cong',
          'phieu luong',
          'cong nhan vien',
        ]) {
          await viewerCombo.fill(query);
          await expect(viewerPalette.getByRole('status')).toHaveCount(0, { timeout: 10_000 });
          const text = (await viewerPalette.textContent()) ?? '';
          assertZeroForbiddenTerms(
            text,
            [
              'Thêm nhân viên mới',
              'Mở bảng lương tháng',
              'Chấm công và phân ca',
              'Chấm công và xin nghỉ phép',
              'Xem phiếu lương của tôi',
              'Mở Cổng nhân viên',
            ],
            `Viewer Cmd+K query="${query}"`,
          );
        }

        const viewerPaletteSearchDone = viewerPage.waitForResponse(
          (res) =>
            (res.url().includes('/api/rpc/search/query') ||
              res.url().includes('/api/rpc/notes/search') ||
              res.url().includes('/api/rpc/projects/comms/search')) &&
            res.status() === 200,
          { timeout: 10_000 },
        );
        await viewerCombo.fill('nguyen an');
        await viewerPaletteSearchDone;
        await expect(viewerPalette.getByRole('status')).toHaveCount(0, { timeout: 10_000 });
        await expect(viewerPalette.getByRole('group', { name: 'Nhân viên' })).toHaveCount(0);
        await expect(viewerPalette).not.toContainText(EMP_AN_NAME);
        await expect(viewerPalette).not.toContainText(EMP_BINH_NAME);
        expect(viewerDirectoryCalls).toBe(0);

        await viewerPage.keyboard.press('Escape');
        await expect(viewerPalette).toBeHidden();
      } finally {
        viewerPage.off('request', trackViewerRequests);
      }
    });

    await test.step('3. /hr/my #9015 polish: tax-year selector stays mounted & focused while loading, AI-off Ly boundary, and section jumps under normal & reduced motion', async () => {
      await memberPage.goto(`/${slug}/hr/my`);
      const hub = memberPage.getByTestId('hr-self-service-hub-panel');
      await expectSettledVisible(hub, '/hr/my Self-Service Hub');
      const pit = hub.getByTestId('hr-self-hub-pit');
      await expect(pit).toContainText('2 tháng lương đã duyệt');
      await expect(pit.getByTestId('hr-self-hub-cert03-status')).toHaveText(
        `03/TNCN đã cấp (${CERT_REF_AN})`,
      );

      // Hold hr/self/hub/read while changing tax year to prove hr-self-hub-tax-year remains mounted, enabled & focused during loading.
      const yearSelect = hub.getByTestId('hr-self-hub-tax-year');
      const holdHub = await holdRpc(memberPage, '/api/rpc/hr/self/hub/read');
      try {
        await yearSelect.focus();
        await expect(yearSelect).toBeFocused();
        await yearSelect.selectOption(String(priorYear));
        await holdHub.seen;

        await expect(hub.getByTestId('hr-self-hub-skeleton')).toBeVisible();
        await expect(yearSelect).toBeVisible();
        await expect(yearSelect).toBeEnabled();
        await expect(yearSelect).toHaveValue(String(priorYear));
        await expect(yearSelect).toBeFocused();
        holdHub.release();
      } finally {
        await holdHub.dispose();
      }

      await expect(pit).toContainText('0 tháng lương đã duyệt');
      await expect(pit.getByTestId('hr-self-hub-cert03-status')).toHaveText(
        '03/TNCN chưa phát hành',
      );

      await yearSelect.selectOption(String(currentYear));
      await expect(pit).toContainText('2 tháng lương đã duyệt');
      await expect(pit.getByTestId('hr-self-hub-cert03-status')).toHaveText(
        `03/TNCN đã cấp (${CERT_REF_AN})`,
      );

      // Deterministic AI-off Ly variance explainer check + coworker boundaries on /hr/my.
      const variance = hub.getByTestId('hr-self-hub-variance');
      await variance.getByTestId('hr-self-hub-ly-explain').click();
      await expect(variance.getByTestId('hr-self-hub-ly-result')).toBeVisible();
      await expect(variance.getByTestId('hr-self-hub-ly-error')).toHaveCount(0);
      await assertCoworkerBoundaries(memberPage, '/hr/my with Ly explainer');

      // Section jumps under normal motion, then under prefers-reduced-motion: reduce.
      await verifyHrMySectionJumps(memberPage, 'normal motion');

      await memberPage.emulateMedia({ reducedMotion: 'reduce' });
      try {
        expect(
          await memberPage.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches),
        ).toBe(true);
        await verifyHrMySectionJumps(memberPage, 'reduced motion');
      } finally {
        await memberPage.emulateMedia({ reducedMotion: 'no-preference' });
      }
    });

    await test.step('4. Reduced motion on /hr/employees Peek Drawer and global Cmd+K palette', async () => {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      try {
        expect(
          await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches),
        ).toBe(true);

        await page.goto(`/${slug}/hr/employees`);
        await expect(page.getByTestId('hr-employee-row')).toHaveCount(3);
        await page.getByTestId('hr-employee-row').first().locator('td').first().click();

        const detail = page.locator('[data-slot="sheet-content"][data-testid="hr-employee-detail"]');
        await expectSettledVisible(detail, 'reduced motion Employee Peek Drawer');
        await detail.getByTestId('hr-employee-peek-tab-contracts').click();
        await expect(detail.getByTestId('hr-addendum-panel')).toBeVisible();
        await assertCoworkerBoundaries(page, 'reduced motion /hr/employees Peek Drawer');
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('hr-employee-detail')).toHaveCount(0);

        await page.keyboard.press('Control+k');
        const palette = page.getByRole('dialog', { name: 'Bảng lệnh' });
        await expectSettledVisible(palette, 'reduced motion Cmd+K palette');
        await palette.getByRole('combobox').fill('nguyen an');
        await expect(
          palette.getByRole('group', { name: 'Nhân viên' }).getByRole('option', {
            name: new RegExp(EMP_AN_NAME),
          }),
        ).toBeVisible({ timeout: 10_000 });
        await page.keyboard.press('Escape');
        await expect(palette).toBeHidden();
      } finally {
        await page.emulateMedia({ reducedMotion: 'no-preference' });
      }
    });

    await test.step('5. Desktop (1440x900) & Mobile (375x812) full-page Axe WCAG 2.2 AA, zero horizontal overflow & >= 44x44px mobile touch targets', async () => {
      // Desktop 1440x900
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`/${slug}/hr/employees`);
      await expect(page.getByTestId('hr-employee-row')).toHaveCount(3);
      expect(await scanFullPageA11y(page, 'desktop 1440px /hr/employees')).toEqual([]);

      await page.getByTestId('hr-employee-row').first().locator('td').first().click();
      const detail = page.locator('[data-slot="sheet-content"][data-testid="hr-employee-detail"]');
      await expectSettledVisible(detail, 'desktop 1440px Employee Peek Drawer');
      await expect(detail.getByTestId('hr-employee-job-title')).toBeVisible();
      expect(await scanFullPageA11y(page, 'desktop 1440px /hr/employees Peek Drawer')).toEqual([]);
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('hr-employee-detail')).toHaveCount(0);

      await page.keyboard.press('Control+k');
      const palette = page.getByRole('dialog', { name: 'Bảng lệnh' });
      await expectSettledVisible(palette, 'desktop 1440px Cmd+K palette');
      await palette.getByRole('combobox').fill('nguyen an');
      await expect(
        palette.getByRole('group', { name: 'Nhân viên' }).getByRole('option', {
          name: new RegExp(EMP_AN_NAME),
        }),
      ).toBeVisible({ timeout: 10_000 });
      expect(await scanFullPageA11y(page, 'desktop 1440px Cmd+K palette')).toEqual([]);
      await page.keyboard.press('Escape');
      await expect(palette).toBeHidden();

      await memberPage.setViewportSize({ width: 1440, height: 900 });
      await memberPage.goto(`/${slug}/hr/my`);
      await expectSettledVisible(
        memberPage.getByTestId('hr-self-service-hub-panel'),
        'desktop 1440px /hr/my Self-Service Hub',
      );
      expect(await scanFullPageA11y(memberPage, 'desktop 1440px /hr/my')).toEqual([]);

      // Mobile 375x812
      await page.setViewportSize({ width: 375, height: 812 });
      await page.goto(`/${slug}/hr/employees`);
      await expect(page.getByTestId('hr-employees-tabs')).toBeVisible();
      await expect(page.getByTestId('hr-employee-row')).toHaveCount(3);
      await assertZeroDocumentOverflow(page, 'mobile 375px /hr/employees');
      await assertMinTouchTargets(
        page.getByTestId('hr-employees-tabs').getByRole('tab'),
        'mobile 375px /hr/employees tabs',
        4,
      );
      await assertMinTouchTargets(
        page.locator('[data-testid="hr-employee-new"], [data-testid="hr-employee-bulk"]'),
        'mobile 375px /hr/employees header actions',
        2,
      );
      await assertMinTouchTargets(
        page.getByTestId('hr-employees-table-card').locator(TOUCH_CONTROL_SELECTOR),
        'mobile 375px /hr/employees directory table card',
        3,
      );
      expect(await scanFullPageA11y(page, 'mobile 375px /hr/employees')).toEqual([]);

      // Mobile Employee Peek Drawer: zero overflow (document + sheet-body), >= 44x44px touch targets, Axe 0 serious/critical
      await page.getByTestId('hr-employee-row').first().getByTestId('hr-employee-open').click();
      await expectSettledVisible(detail, 'mobile 375px Employee Peek Drawer');
      await expect(detail.getByTestId('hr-employee-job-title')).toBeVisible();
      await assertZeroDocumentOverflow(page, 'mobile 375px Employee Peek Drawer');
      const peekBodyOverflow = await detail
        .locator('[data-slot="sheet-body"]')
        .evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
      expect(
        peekBodyOverflow.scroll,
        `mobile 375px Employee Peek Drawer body must not overflow sideways (${peekBodyOverflow.scroll}px in ${peekBodyOverflow.client}px)`,
      ).toBeLessThanOrEqual(peekBodyOverflow.client + 1);
      await assertMinTouchTargets(
        detail.locator(TOUCH_CONTROL_SELECTOR),
        'mobile 375px Employee Peek Drawer controls',
        10,
      );
      expect(await scanFullPageA11y(page, 'mobile 375px /hr/employees Peek Drawer')).toEqual([]);
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('hr-employee-detail')).toHaveCount(0);

      // Mobile Cmd+K palette: zero overflow, >= 44x44px touch targets, Axe 0 serious/critical
      await page.keyboard.press('Control+k');
      await expectSettledVisible(palette, 'mobile 375px Cmd+K palette');
      await palette.getByRole('combobox').fill('nguyen an');
      const mobileAnOption = palette.getByRole('group', { name: 'Nhân viên' }).getByRole('option', {
        name: new RegExp(EMP_AN_NAME),
      });
      await expect(mobileAnOption).toBeVisible({ timeout: 10_000 });
      await expect(palette.getByRole('status')).toHaveCount(0, { timeout: 10_000 });
      await assertZeroDocumentOverflow(page, 'mobile 375px Cmd+K palette');
      await assertMinTouchTargets(
        palette.locator('[role="combobox"], [role="option"]:visible'),
        'mobile 375px Cmd+K palette controls',
        2,
      );
      expect(await scanFullPageA11y(page, 'mobile 375px Cmd+K palette')).toEqual([]);
      await page.keyboard.press('Escape');
      await expect(palette).toBeHidden();

      // Mobile /hr/my: zero overflow, >= 44x44px touch targets, Axe 0 serious/critical
      await memberPage.setViewportSize({ width: 375, height: 812 });
      await memberPage.goto(`/${slug}/hr/my`);
      const mobileHub = memberPage.getByTestId('hr-self-service-hub-panel');
      await expectSettledVisible(mobileHub, 'mobile 375px /hr/my Self-Service Hub');
      await assertZeroDocumentOverflow(memberPage, 'mobile 375px /hr/my');
      await assertMinTouchTargets(
        memberPage.getByTestId('hr-my-tabs').getByRole('tab'),
        'mobile 375px /hr/my tabs',
        4,
      );
      await assertMinTouchTargets(
        mobileHub.locator(TOUCH_CONTROL_SELECTOR),
        'mobile 375px /hr/my Self-Service Hub controls',
        6,
      );
      expect(await scanFullPageA11y(memberPage, 'mobile 375px /hr/my')).toEqual([]);

      await page.setViewportSize({ width: 1440, height: 900 });
      await memberPage.setViewportSize({ width: 1440, height: 900 });
    });
  } finally {
    for (const ctx of contexts) {
      await ctx.close();
    }
  }

  expect(pageErrors, `Page errors:\n${pageErrors.join('\n')}`).toEqual([]);
  expect(consoleErrors, `Console errors:\n${consoleErrors.join('\n')}`).toEqual([]);
});
