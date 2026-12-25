// SPDX-License-Identifier: AGPL-3.0-only
// Stage 28B (S28B-3, #8931): End-to-end Playwright suite for Unified /hr/my Self-Service Hub
// (S28B-1 #8929, S28B-2 #8930): Action Readiness checklist, presence-only profile badges (zero raw sealed PII),
// MoM payslip variance + expandable breakdown + zero-PII Ly explainer, annual PIT & 03/TNCN summary + tax-year
// switcher, 1-click Hub section jumps + payslip confirmation reload persistence, cross-employee isolation,
// and Desktop (1440x900) & Mobile (375x812) WCAG 2.2 AA accessibility + >= 44x44px touch target audit.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { Decimal } from 'decimal.js';
import { exec, sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';
import { nextTotp } from '../lib/totp.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

const RAW_CCCD_A = '079000000001';
const RAW_BANK_A = '123456789012';
const RAW_CCCD_B = '079000000002';
const CERT_REF_A = '03TNCN-2026-0042';
const CERT_REF_B = '03TNCN-2026-9999';

interface RunSheetFigures {
  gross: string;
  employeeInsurance: string;
  taxableIncome: string;
  pit: string;
  net: string;
}

interface RunSheetLine {
  id: string;
  employeeId: string;
  status: string;
  inputs: Record<string, unknown>;
  figures: RunSheetFigures | null;
}

interface RunSheetPayload {
  fingerprint: string;
  totals: Record<string, string>;
  lines: RunSheetLine[];
}

function vietnamTodayIso(): string {
  return new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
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

function formatSignedVndDelta(value: string): string {
  const d = new Decimal(value);
  if (d.isZero()) return formatVnd('0');
  const absStr = d.abs().toFixed();
  return `${d.greaterThan(0) ? '+' : '-'}${formatVnd(absStr)}`;
}

function formatSignedPctDelta(delta: string, baseline: string): string {
  const base = new Decimal(baseline);
  const pct = new Decimal(delta).div(base.abs()).times(100).toDecimalPlaces(1);
  const nf = new Intl.NumberFormat('vi-VN', {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  if (pct.isZero()) return `${nf.format('0.0' as `${number}`)}%`;
  const absStr = pct.abs().toFixed(1);
  return `${pct.greaterThan(0) ? '+' : '-'}${nf.format(absStr as `${number}`)}%`;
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
    expect(box?.height ?? 0, `${label} ${testId} height >= ${minSize}px`).toBeGreaterThanOrEqual(minSize);
    expect(box?.width ?? 0, `${label} ${testId} width >= ${minSize}px`).toBeGreaterThanOrEqual(minSize);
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
    problems.push(`${label}: document overflows sideways (${widths.docScroll}px in ${widths.docClient}px)`);
  }
  if (widths.elClient > 0 && widths.elScroll > widths.elClient + 1) {
    problems.push(`${label}: panel overflows sideways (${widths.elScroll}px in ${widths.elClient}px)`);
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
  const normalized = serialized.replace(/\u00A0/g, ' ').toLowerCase();
  for (const term of forbiddenTerms) {
    const normalizedTerm = term.replace(/\u00A0/g, ' ').toLowerCase();
    expect(normalized, `${label} must not leak "${term}"`).not.toContain(normalizedTerm);
  }
}

test('Stage 28B Unified /hr/my Self-Service Hub, MoM Variance & Ly Explainer, 03/TNCN, Isolation & Desktop/375px WCAG 2.2 AA', async ({
  page,
  browser,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(`ownerPage: ${err.message}`));

  const currentYear = Number(vietnamTodayIso().slice(0, 4));
  const priorYear = currentYear - 1;
  const prevMonth = `${currentYear}-09`;
  const currMonth = `${currentYear}-10`;
  const draftMonth = `${currentYear}-11`;

  const ownerEmail = newEmail('hr-s28b-owner');
  const staffAEmail = newEmail('hr-s28b-staff-a');
  const staffBEmail = newEmail('hr-s28b-staff-b');
  const staffAName = 'Nguyễn Văn An S28B';
  const staffBName = 'Trần Thị Bình S28B';

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Stage 28B Tự Phục Vụ');
  const origin = new URL(page.url()).origin;

  // Enroll TOTP on owner so R3 org/invite step-up succeeds on the live Docker stack
  await page.goto(`/${slug}/settings/security`);
  await enrollTotp(page);
  await expect(page.getByText('Đang bật')).toBeVisible();
  const ownerToken = await requireAccessToken(page);

  let orgId = '';
  let ownerUserId = '';
  let staffAUserId = '';
  let staffBUserId = '';
  let empAId = '';
  let empBId = '';
  let staffAToken = '';

  let sepFiguresA: RunSheetFigures = { gross: '0', employeeInsurance: '0', taxableIncome: '0', pit: '0', net: '0' };
  let octFiguresA: RunSheetFigures = { gross: '0', employeeInsurance: '0', taxableIncome: '0', pit: '0', net: '0' };
  let sepFiguresB: RunSheetFigures = { gross: '0', employeeInsurance: '0', taxableIncome: '0', pit: '0', net: '0' };
  let octFiguresB: RunSheetFigures = { gross: '0', employeeInsurance: '0', taxableIncome: '0', pit: '0', net: '0' };

  const staffACtx = await browser.newContext({ baseURL: origin, viewport: { width: 1440, height: 900 } });
  const staffBCtx = await browser.newContext({ baseURL: origin, viewport: { width: 1440, height: 900 } });
  const staffAPage = await staffACtx.newPage();
  const staffBPage = await staffBCtx.newPage();
  staffAPage.on('pageerror', (err) => pageErrors.push(`staffAPage: ${err.message}`));
  staffBPage.on('pageerror', (err) => pageErrors.push(`staffBPage: ${err.message}`));

  try {
    await test.step('0. Seed isolated tenant with Staff A & Staff B, 2 approved runs + draft run, receipts, 03/TNCN & readiness gaps', async () => {
      const tenantRows = sql<{ org_id: string }>(
        `SELECT org_id FROM ludy_kernel.tenant WHERE slug = :'slug'`,
        { slug },
      );
      orgId = tenantRows[0]?.org_id ?? '';
      expect(orgId).not.toBe('');

      const orgRes = await postRpc(page.request, 'org/get', ownerToken, slug, {});
      expect(orgRes.status, `org/get failed: ${orgRes.text}`).toBe(200);
      const initialMembers = (orgRes.json as { json: { members: Array<{ userId: string; email: string }> } }).json
        .members;
      ownerUserId = initialMembers.find((m) => m.email === ownerEmail)?.userId ?? initialMembers[0]?.userId ?? '';
      expect(ownerUserId).not.toBe('');

      // Invite and onboard Staff A (plain member)
      const inviteARes = await postRpc(page.request, 'org/invite', ownerToken, slug, {
        email: staffAEmail,
        role: 'member',
      });
      expect(inviteARes.status, `org/invite staffA failed: ${inviteARes.text}`).toBe(200);
      const inviteTokenA = (inviteARes.json as { json: { acceptPath: string } }).json.acceptPath.split('#')[1] ?? '';
      expect(inviteTokenA).not.toBe('');

      await signInNewUser(staffAPage, staffAEmail);
      staffAToken = await requireAccessToken(staffAPage);
      const acceptARes = await postRpc(staffAPage.request, 'invites/accept', staffAToken, null, {
        token: inviteTokenA,
      });
      expect(acceptARes.status, `invites/accept staffA failed: ${acceptARes.text}`).toBe(200);

      // Invite and onboard Staff B (plain member)
      const inviteBRes = await postRpc(page.request, 'org/invite', ownerToken, slug, {
        email: staffBEmail,
        role: 'member',
      });
      expect(inviteBRes.status, `org/invite staffB failed: ${inviteBRes.text}`).toBe(200);
      const inviteTokenB = (inviteBRes.json as { json: { acceptPath: string } }).json.acceptPath.split('#')[1] ?? '';
      expect(inviteTokenB).not.toBe('');

      await signInNewUser(staffBPage, staffBEmail);
      const staffBToken = await requireAccessToken(staffBPage);
      const acceptBRes = await postRpc(staffBPage.request, 'invites/accept', staffBToken, null, {
        token: inviteTokenB,
      });
      expect(acceptBRes.status, `invites/accept staffB failed: ${acceptBRes.text}`).toBe(200);

      const orgAfterInvites = await postRpc(page.request, 'org/get', ownerToken, slug, {});
      expect(orgAfterInvites.status).toBe(200);
      const members = (orgAfterInvites.json as { json: { members: Array<{ userId: string; email: string }> } }).json
        .members;
      staffAUserId = members.find((m) => m.email === staffAEmail)?.userId ?? '';
      staffBUserId = members.find((m) => m.email === staffBEmail)?.userId ?? '';
      expect(staffAUserId).not.toBe('');
      expect(staffBUserId).not.toBe('');

      // Add Staff A with sealed CCCD + bank account ONLY (MST & BHXH left null so Hub verifies both on-file and missing badges).
      const addEmpA = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
        displayName: staffAName,
        jobTitle: 'Chuyên viên Tài chính S28B',
        identityNumber: RAW_CCCD_A,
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

      // Add Staff B with distinct salary and only sealed CCCD (no bank account, no MST, no BHXH).
      const addEmpB = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
        displayName: staffBName,
        jobTitle: 'Chuyên viên Kinh doanh S28B',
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

      const linkA = await postRpc(page.request, 'hr/payroll/employees/linkMember', ownerToken, slug, {
        employeeId: empAId,
        userId: staffAUserId,
      });
      expect(linkA.status, `linkMember staffA failed: ${linkA.text}`).toBe(200);

      const linkB = await postRpc(page.request, 'hr/payroll/employees/linkMember', ownerToken, slug, {
        employeeId: empBId,
        userId: staffBUserId,
      });
      expect(linkB.status, `linkMember staffB failed: ${linkB.text}`).toBe(200);

      // 1) Baseline approved payroll run (prevMonth, e.g. 2026-09)
      const openPrev = await postRpc(page.request, 'hr/payroll/runs/open', ownerToken, slug, {
        month: prevMonth,
      });
      expect(openPrev.status, `open ${prevMonth} run failed: ${openPrev.text}`).toBe(200);
      const prevRunId = (openPrev.json as { json: { runId: string } }).json.runId;

      const prevSheetRes = await postRpc(page.request, 'hr/payroll/runs/sheet', ownerToken, slug, {
        runId: prevRunId,
      });
      expect(prevSheetRes.status, `sheet ${prevMonth} failed: ${prevSheetRes.text}`).toBe(200);
      const prevSheet = (prevSheetRes.json as { json: RunSheetPayload }).json;
      const prevLineA = prevSheet.lines.find((l) => l.employeeId === empAId);
      const prevLineB = prevSheet.lines.find((l) => l.employeeId === empBId);
      expect(prevLineA?.figures).not.toBeNull();
      expect(prevLineB?.figures).not.toBeNull();
      sepFiguresA = prevLineA!.figures!;
      sepFiguresB = prevLineB!.figures!;
      promoteRunApproved(orgId, prevRunId, ownerUserId, prevSheet);

      // 2) Latest approved payroll run (currMonth, e.g. 2026-10) with distinct OT, bonus, meal allowance, advance & reimbursement for Staff A
      const openCurr = await postRpc(page.request, 'hr/payroll/runs/open', ownerToken, slug, {
        month: currMonth,
      });
      expect(openCurr.status, `open ${currMonth} run failed: ${openCurr.text}`).toBe(200);
      const currRunId = (openCurr.json as { json: { runId: string } }).json.runId;

      const currSheetBeforeRes = await postRpc(page.request, 'hr/payroll/runs/sheet', ownerToken, slug, {
        runId: currRunId,
      });
      expect(currSheetBeforeRes.status).toBe(200);
      const currSheetBefore = (currSheetBeforeRes.json as { json: RunSheetPayload }).json;
      const currLineABefore = currSheetBefore.lines.find((l) => l.employeeId === empAId);
      expect(currLineABefore).toBeDefined();

      const setInputsA = await postRpc(page.request, 'hr/payroll/lines/setInputs', ownerToken, slug, {
        lineId: currLineABefore!.id,
        inputs: {
          ...currLineABefore!.inputs,
          allowances: [
            { label: 'Phụ cấp ăn trưa', type: 'meal_cash', amount: '730000', namedInContract: false },
          ],
          overtime: [{ dayKind: 'normal_day', night: false, hours: '8' }],
          bonus: '4000000',
          advance: '500000',
          expenseReimbursement: '1000000',
        },
      });
      expect(setInputsA.status, `setInputs staffA failed: ${setInputsA.text}`).toBe(200);

      const currSheetAfterRes = await postRpc(page.request, 'hr/payroll/runs/sheet', ownerToken, slug, {
        runId: currRunId,
      });
      expect(currSheetAfterRes.status).toBe(200);
      const currSheetAfter = (currSheetAfterRes.json as { json: RunSheetPayload }).json;
      const currLineAAfter = currSheetAfter.lines.find((l) => l.employeeId === empAId);
      const currLineBAfter = currSheetAfter.lines.find((l) => l.employeeId === empBId);
      expect(currLineAAfter?.status).toBe('calculated');
      expect(currLineAAfter?.figures).not.toBeNull();
      expect(currLineBAfter?.figures).not.toBeNull();
      octFiguresA = currLineAAfter!.figures!;
      octFiguresB = currLineBAfter!.figures!;
      promoteRunApproved(orgId, currRunId, ownerUserId, currSheetAfter);

      // Publish payslip receipts for currMonth only -> 1 unconfirmed 'published' payslip receipt for Staff A
      const publishCurr = await postRpc(page.request, 'hr/payroll/payslips/publish', ownerToken, slug, {
        runId: currRunId,
      });
      expect(publishCurr.status, `publish ${currMonth} payslips failed: ${publishCurr.text}`).toBe(200);

      // 3) Open a draft run (draftMonth, e.g. 2026-11) to prove draft runs are excluded from Hub variance & YTD
      const openDraft = await postRpc(page.request, 'hr/payroll/runs/open', ownerToken, slug, {
        month: draftMonth,
      });
      expect(openDraft.status, `open draft ${draftMonth} run failed: ${openDraft.text}`).toBe(200);

      // 4) Sync PIT finalization and set distinct 03/TNCN refs and 08/UQ statuses for Staff A vs Staff B
      const syncPit = await postRpc(page.request, 'hr/declarations/pitFinalization/sync', ownerToken, slug, {
        taxYear: currentYear,
      });
      expect(syncPit.status, `pitFinalization/sync failed: ${syncPit.text}`).toBe(200);

      const listPit = await postRpc(page.request, 'hr/declarations/pitFinalization/list', ownerToken, slug, {
        taxYear: currentYear,
      });
      expect(listPit.status, `pitFinalization/list failed: ${listPit.text}`).toBe(200);
      const pitItems = (listPit.json as { json: { items: Array<{ id: string; employeeId: string }> } }).json.items;
      const pitItemA = pitItems.find((i) => i.employeeId === empAId);
      const pitItemB = pitItems.find((i) => i.employeeId === empBId);
      expect(pitItemA).toBeDefined();
      expect(pitItemB).toBeDefined();

      const updatePitA = await postRpc(page.request, 'hr/declarations/pitFinalization/update', ownerToken, slug, {
        itemId: pitItemA!.id,
        eligibilityStatus: 'eligible',
        authorizationStatus: 'pending_employee',
        certificate03Issued: true,
        certificate03Ref: CERT_REF_A,
      });
      expect(updatePitA.status, `pitFinalization/update staffA failed: ${updatePitA.text}`).toBe(200);

      const updatePitB = await postRpc(page.request, 'hr/declarations/pitFinalization/update', ownerToken, slug, {
        itemId: pitItemB!.id,
        eligibilityStatus: 'eligible',
        authorizationStatus: 'authorized',
        certificate03Issued: true,
        certificate03Ref: CERT_REF_B,
      });
      expect(updatePitB.status, `pitFinalization/update staffB failed: ${updatePitB.text}`).toBe(200);

      // 5) Seed 1 of 4 mandatory onboarding docs for Staff A (3 remain missing), 1 pending policy, and 1 pending profile change request
      const upsertDocA = await postRpc(page.request, 'hr/employeeDocuments/upsert', ownerToken, slug, {
        employeeId: empAId,
        documentKind: 'cccd_id',
        title: 'CCCD mặt trước và mặt sau S28B',
        issuedOn: `${priorYear}-02-01`,
      });
      expect(upsertDocA.status, `employeeDocuments/upsert failed: ${upsertDocA.text}`).toBe(200);

      const publishPolicy = await postRpc(page.request, 'hr/policies/publish', ownerToken, slug, {
        policyTitle: 'Nội quy lao động S28B',
        policyVersion: 'v2026.1',
      });
      expect(publishPolicy.status, `policies/publish failed: ${publishPolicy.text}`).toBe(200);

      const submitProfileChangeA = await postRpc(
        staffAPage.request,
        'hr/self/profileChanges/submit',
        staffAToken,
        slug,
        {
          requestKind: 'contact',
          phone: '0900000001',
          reason: 'Cập nhật số điện thoại cá nhân S28B',
        },
      );
      expect(
        submitProfileChangeA.status,
        `self/profileChanges/submit failed: ${submitProfileChangeA.text}`,
      ).toBe(200);
    });

    // Exact decimal.js expectations derived from the real calculated payroll lines
    const netDeltaA = new Decimal(octFiguresA.net).minus(sepFiguresA.net).toFixed();
    const grossDeltaA = new Decimal(octFiguresA.gross).minus(sepFiguresA.gross).toFixed();
    const pitDeltaA = new Decimal(octFiguresA.pit).minus(sepFiguresA.pit).toFixed();
    const expectedNetPctA = formatSignedPctDelta(netDeltaA, sepFiguresA.net);

    const grossYtdA = new Decimal(sepFiguresA.gross).plus(octFiguresA.gross).toFixed();
    const insuranceYtdA = new Decimal(sepFiguresA.employeeInsurance).plus(octFiguresA.employeeInsurance).toFixed();
    const taxableYtdA = new Decimal(sepFiguresA.taxableIncome).plus(octFiguresA.taxableIncome).toFixed();
    const pitYtdA = new Decimal(sepFiguresA.pit).plus(octFiguresA.pit).toFixed();
    const netYtdA = new Decimal(sepFiguresA.net).plus(octFiguresA.net).toFixed();

    await test.step('1. Staff A on /hr/my (1440x900): readiness score, pending counts & presence-only badges (zero raw sealed PII)', async () => {
      await staffAPage.goto(`/${slug}/hr/my`);

      const hub = staffAPage.getByTestId('hr-self-service-hub-panel');
      await expect(hub).toBeVisible();
      await expect(hub).toContainText('Trung tâm tự phục vụ nhân sự');

      // Readiness progress bar: 3/11 checks complete -> 27%; 10 pending action items across 6 categories
      const progressBar = hub.getByTestId('hr-self-hub-readiness-bar');
      await expect(progressBar).toHaveAttribute('role', 'progressbar');
      await expect(progressBar).toHaveAttribute('aria-valuenow', '27');
      await expect(hub.getByTestId('hr-self-hub-score-pct')).toHaveText('Hoàn thiện 27%');
      await expect(hub.getByTestId('hr-self-hub-pending-count')).toHaveText('10 việc cần xử lý');

      await expect(hub.getByTestId('hr-self-hub-action-unconfirmed_payslips')).toBeVisible();
      await expect(hub.getByTestId('hr-self-hub-action-pit_authorization_pending')).toBeVisible();
      await expect(hub.getByTestId('hr-self-hub-action-mandatory_documents_missing')).toBeVisible();
      await expect(hub.getByTestId('hr-self-hub-action-onboarding_incomplete')).toBeVisible();
      await expect(hub.getByTestId('hr-self-hub-action-pending_policies')).toBeVisible();
      await expect(hub.getByTestId('hr-self-hub-action-pending_profile_changes')).toBeVisible();

      // Presence-only profile badges (CCCD & Bank on file; MST & BHXH missing)
      const cccdBadge = hub.getByTestId('hr-self-hub-presence-cccd');
      const bankBadge = hub.getByTestId('hr-self-hub-presence-bank');
      const mstBadge = hub.getByTestId('hr-self-hub-presence-mst');
      const bhxhBadge = hub.getByTestId('hr-self-hub-presence-bhxh');
      await expect(cccdBadge).toContainText('CCCD');
      await expect(cccdBadge).toContainText('Đã có');
      await expect(bankBadge).toContainText('TK Ngân hàng');
      await expect(bankBadge).toContainText('Đã có');
      await expect(mstBadge).toContainText('MST');
      await expect(mstBadge).toContainText('Còn thiếu');
      await expect(bhxhBadge).toContainText('BHXH');
      await expect(bhxhBadge).toContainText('Còn thiếu');

      const profileCard = hub.getByTestId('hr-self-hub-profile');
      await expect(profileCard).toContainText('Hồ sơ đầu vào bắt buộc: 1/4 đã xác minh');
      await expect(profileCard).toContainText('Còn thiếu:');

      // Zero raw sealed PII values or Staff B data anywhere in Hub DOM
      const hubText = (await hub.textContent()) ?? '';
      assertZeroForbiddenTerms(
        hubText,
        [RAW_CCCD_A, RAW_BANK_A, RAW_CCCD_B, CERT_REF_B, staffBName, empAId, empBId],
        'Staff A Self-Service Hub DOM',
      );
    });

    await test.step('2. MoM Payslip Variance exact VND deltas, expandable breakdown & zero-PII Ly explainer', async () => {
      const hub = staffAPage.getByTestId('hr-self-service-hub-panel');
      const variance = hub.getByTestId('hr-self-hub-variance');

      await expect(variance).toContainText(`So sánh kỳ ${currMonth} với ${prevMonth}`);
      await expect(variance).not.toContainText(draftMonth);
      await expect(variance.getByTestId('hr-self-hub-variance-pct')).toHaveText(expectedNetPctA);
      await expect(variance.getByTestId('hr-self-hub-net-delta')).toHaveText(formatSignedVndDelta(netDeltaA));
      await expect(variance.getByTestId('hr-self-hub-gross-delta')).toHaveText(formatSignedVndDelta(grossDeltaA));

      const drivers = variance.getByTestId('hr-self-hub-variance-drivers');
      await expect(drivers).toContainText('Tăng ca / làm đêm');
      await expect(drivers).toContainText('Thưởng / truy lĩnh');
      await expect(drivers).toContainText('Phụ cấp thay đổi');
      await expect(drivers).toContainText('Thuế TNCN thay đổi');
      await expect(drivers).toContainText('Khấu trừ thay đổi');
      await expect(drivers).toContainText('Hoàn chi công tác');

      // Expand line-item breakdown table
      const toggleBtn = variance.getByTestId('hr-self-hub-variance-toggle');
      await expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
      await toggleBtn.click();
      await expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');

      const breakdown = variance.getByTestId('hr-self-hub-variance-breakdown');
      await expect(breakdown).toBeVisible();
      await expect(breakdown.getByTestId('hr-self-hub-variance-row-allowances')).toContainText(
        formatSignedVndDelta('730000'),
      );
      await expect(breakdown.getByTestId('hr-self-hub-variance-row-bonusAndRetro')).toContainText(
        formatSignedVndDelta('4000000'),
      );
      await expect(breakdown.getByTestId('hr-self-hub-variance-row-deductions')).toContainText(
        formatSignedVndDelta('500000'),
      );
      await expect(breakdown.getByTestId('hr-self-hub-variance-row-expenseReimbursement')).toContainText(
        formatSignedVndDelta('1000000'),
      );
      await expect(breakdown.getByTestId('hr-self-hub-variance-row-pit')).toContainText(
        formatSignedVndDelta(pitDeltaA),
      );
      await expect(breakdown.getByTestId('hr-self-hub-variance-row-net')).toContainText(
        formatSignedVndDelta(netDeltaA),
      );

      // Click "Giải thích biến động phiếu lương" and verify clean result (works in both AI-off and live AI modes)
      await variance.getByTestId('hr-self-hub-ly-explain').click();
      await expect(variance.getByTestId('hr-self-hub-ly-error')).toHaveCount(0);

      const lyResult = variance.getByTestId('hr-self-hub-ly-result');
      await expect(lyResult).toBeVisible();
      await expect(lyResult.getByTestId('hr-self-hub-ly-mode')).toHaveText(
        /^(AI đang tắt \(bản chuẩn xác\)|Cộng sự AI Ly|Hết hạn mức AI \(bản chuẩn xác\)|Bản chuẩn xác dự phòng)$/,
      );
      await expect(lyResult).toContainText(currMonth);
      await expect(lyResult).toContainText(prevMonth);

      const lyText = (await lyResult.textContent()) ?? '';
      assertZeroForbiddenTerms(
        lyText,
        [
          staffAName,
          staffBName,
          RAW_CCCD_A,
          RAW_BANK_A,
          CERT_REF_A,
          CERT_REF_B,
          empAId,
          empBId,
          '22.000.000',
          '22000000',
          '4.000.000',
          '4000000',
        ],
        'Ly payslip variance explanation box',
      );

      // Confirm zero-PII audit_event row recorded for hr.self.hub.ai_audit
      const auditRows = sql<{ detail: Record<string, unknown> }>(
        `SELECT detail
           FROM ludy_kernel.audit_event
          WHERE org_id = :'orgId'::uuid
            AND command = 'hr.self.hub.ai_audit'
            AND outcome = 'ok'
          ORDER BY id DESC
          LIMIT 5`,
        { orgId },
      );
      expect(auditRows.length).toBeGreaterThanOrEqual(1);
      expect(auditRows[0]?.detail).toMatchObject({
        taxYear: currentYear,
        hasComparison: true,
      });
      assertZeroForbiddenTerms(
        JSON.stringify(auditRows),
        [staffAName, RAW_CCCD_A, RAW_BANK_A, CERT_REF_A, empAId, '22000000', '4000000'],
        'audit_event hr.self.hub.ai_audit',
      );
    });

    await test.step('3. Annual PIT & 03/TNCN summary exact YTD figures and tax-year switcher reload', async () => {
      const hub = staffAPage.getByTestId('hr-self-service-hub-panel');
      const pit = hub.getByTestId('hr-self-hub-pit');

      await expect(pit).toContainText('2 tháng lương đã duyệt');
      await expect(pit).toContainText('Đủ điều kiện ủy quyền');
      await expect(pit.getByTestId('hr-self-hub-pit-auth-status')).toHaveText('Nhân sự đã cam kết');
      await expect(pit.getByTestId('hr-self-hub-cert03-status')).toHaveText(`03/TNCN đã cấp (${CERT_REF_A})`);

      await expect(pit).toContainText(formatVnd(grossYtdA));
      await expect(pit).toContainText(formatVnd(insuranceYtdA));
      await expect(pit).toContainText(formatVnd(taxableYtdA));
      await expect(pit).toContainText(formatVnd(pitYtdA));
      await expect(pit).toContainText(formatVnd(netYtdA));

      // Switch tax year to priorYear (no approved runs / no 03/TNCN in priorYear)
      const yearSelect = hub.getByTestId('hr-self-hub-tax-year');
      await yearSelect.selectOption(String(priorYear));
      await expect(pit).toContainText('0 tháng lương đã duyệt');
      await expect(pit.getByTestId('hr-self-hub-cert03-status')).toHaveText('03/TNCN chưa phát hành');
      await expect(pit.getByTestId('hr-self-hub-pit-auth-status')).toHaveText('08/UQ-QTT-TNCN: Chưa ghi nhận');
      await expect(hub.getByTestId('hr-self-hub-ly-result')).toHaveCount(0);

      // Switch back to currentYear and confirm exact values restore
      await yearSelect.selectOption(String(currentYear));
      await expect(pit).toContainText('2 tháng lương đã duyệt');
      await expect(pit.getByTestId('hr-self-hub-cert03-status')).toHaveText(`03/TNCN đã cấp (${CERT_REF_A})`);
      await expect(pit).toContainText(formatVnd(netYtdA));
    });

    await test.step('4. 1-click Hub section jumps (profile & pay), payslip confirmation & reload persistence', async () => {
      const hub = staffAPage.getByTestId('hr-self-service-hub-panel');

      // Jump to Documents on profile tab
      await hub.getByTestId('hr-self-hub-jump-documents').click();
      await expect(staffAPage.getByTestId('hr-my-tab-profile')).toHaveAttribute('aria-selected', 'true');
      await expect(staffAPage.getByTestId('hr-my-documents')).toBeVisible();

      // Jump to Profile & Letters on profile tab
      await staffAPage.getByTestId('hr-my-tab-overview').click();
      await hub.getByTestId('hr-self-hub-jump-profile-letters').click();
      await expect(staffAPage.getByTestId('hr-my-tab-profile')).toHaveAttribute('aria-selected', 'true');
      await expect(staffAPage.getByTestId('hr-my-profile-change-card')).toBeVisible();

      // Jump to 08/UQ-QTT-TNCN on pay tab
      await staffAPage.getByTestId('hr-my-tab-overview').click();
      await hub.getByTestId('hr-self-hub-jump-pit').click();
      await expect(staffAPage.getByTestId('hr-my-tab-pay')).toHaveAttribute('aria-selected', 'true');
      await expect(staffAPage.getByTestId('hr-my-pit-authorization-card')).toBeVisible();
      await expect(staffAPage.locator('#hr-my-pit')).toBeFocused();

      // Jump from Readiness unconfirmed payslip action -> pay tab -> open latest payslip -> confirm receipt
      await staffAPage.getByTestId('hr-my-tab-overview').click();
      await hub.getByTestId('hr-self-hub-action-unconfirmed_payslips').click();
      await expect(staffAPage.getByTestId('hr-my-tab-pay')).toHaveAttribute('aria-selected', 'true');
      await expect(staffAPage.getByTestId('hr-my-payslips')).toBeVisible();

      const currPayslipRow = staffAPage
        .getByTestId('hr-my-payslip-row')
        .filter({ hasText: currMonth })
        .first();
      await expect(currPayslipRow).toBeVisible();
      await currPayslipRow.getByTestId('hr-my-payslip-open').click();

      const detail = staffAPage.getByTestId('hr-my-payslip-detail');
      await expect(detail).toBeVisible();
      await detail.getByTestId('hr-my-payslip-confirm').click();
      await expect(detail.getByTestId('hr-my-payslip-receipt-status')).toHaveText('Đã xác nhận');

      // Reload /hr/my and verify unconfirmed payslip action disappears & pending count/score update persistently
      await staffAPage.reload();
      await expect(hub).toBeVisible();
      await expect(hub.getByTestId('hr-self-hub-action-unconfirmed_payslips')).toHaveCount(0);
      await expect(hub.getByTestId('hr-self-hub-pending-count')).toHaveText('9 việc cần xử lý');
      await expect(hub.getByTestId('hr-self-hub-score-pct')).toHaveText('Hoàn thiện 36%');
      await expect(hub.getByTestId('hr-self-hub-readiness-bar')).toHaveAttribute('aria-valuenow', '36');
    });

    await test.step('5. Cross-employee isolation: Staff B sees strictly own payslip, 03/TNCN & profile badges', async () => {
      await staffBPage.goto(`/${slug}/hr/my`);

      const hubB = staffBPage.getByTestId('hr-self-service-hub-panel');
      await expect(hubB).toBeVisible();

      // Staff B sees own 03/TNCN ref and authorized 08/UQ status
      await expect(hubB.getByTestId('hr-self-hub-cert03-status')).toHaveText(`03/TNCN đã cấp (${CERT_REF_B})`);
      await expect(hubB.getByTestId('hr-self-hub-pit-auth-status')).toHaveText('Đã ủy quyền (08/UQ)');

      // Staff B sees own flat payslip comparison (14,000,000 gross in both months, 0,0% net delta)
      const varianceB = hubB.getByTestId('hr-self-hub-variance');
      await expect(varianceB).toContainText(`So sánh kỳ ${currMonth} với ${prevMonth}`);
      await expect(varianceB.getByTestId('hr-self-hub-variance-pct')).toHaveText('0,0%');
      await expect(varianceB.getByTestId('hr-self-hub-net-delta')).toHaveText(formatVnd('0'));
      await expect(varianceB.getByTestId('hr-self-hub-variance-drivers')).toContainText('Thực lĩnh không đổi');
      await expect(varianceB).toContainText(formatVnd(octFiguresB.net));
      await expect(varianceB).toContainText(formatVnd(sepFiguresB.gross));

      // Staff B presence badges: CCCD on file, Bank missing (opposite of Staff A's bank on file)
      await expect(hubB.getByTestId('hr-self-hub-presence-cccd')).toContainText('Đã có');
      await expect(hubB.getByTestId('hr-self-hub-presence-bank')).toContainText('Còn thiếu');
      await expect(hubB.getByTestId('hr-self-hub-profile')).toContainText(
        'Hồ sơ đầu vào bắt buộc: 0/4 đã xác minh',
      );
      await expect(hubB.getByTestId('hr-self-hub-action-pending_profile_changes')).toHaveCount(0);

      // Strictly zero leakage of Staff A's 03/TNCN, amounts, name, or sealed PII
      const fullHubBText = (await hubB.textContent()) ?? '';
      assertZeroForbiddenTerms(
        fullHubBText,
        [
          CERT_REF_A,
          staffAName,
          RAW_CCCD_A,
          RAW_BANK_A,
          RAW_CCCD_B,
          empAId,
          formatVnd(octFiguresA.net),
          formatVnd(octFiguresA.gross),
          formatVnd(netYtdA),
          formatVnd(grossYtdA),
        ],
        'Staff B Self-Service Hub DOM',
      );
    });

    await test.step('6. WCAG 2.2 AA AxeBuilder audit on Desktop (1440x900) & Mobile (375x812) + >= 44x44px touch targets', async () => {
      const hub = staffAPage.getByTestId('hr-self-service-hub-panel');

      // Expand variance breakdown and render Ly result so full interactive surface is audited
      await staffAPage.setViewportSize({ width: 1440, height: 900 });
      await expect(hub).toBeVisible();
      const toggleBtn = hub.getByTestId('hr-self-hub-variance-toggle');
      if ((await toggleBtn.getAttribute('aria-expanded')) !== 'true') {
        await toggleBtn.click();
      }
      await expect(hub.getByTestId('hr-self-hub-variance-breakdown')).toBeVisible();
      await hub.getByTestId('hr-self-hub-ly-explain').click();
      await expect(hub.getByTestId('hr-self-hub-ly-result')).toBeVisible();
      // Reset scroll so no action row sits half-clipped beneath the sticky GlobalTopBar during axe target-size audit.
      await staffAPage.evaluate(() => window.scrollTo(0, 0));

      expect(
        await scanContainerA11y(staffAPage, 'hr-self-service-hub-panel', 'desktop 1440px Self-Service Hub'),
      ).toEqual([]);

      // Mobile 375x812: zero horizontal overflow (with breakdown & Ly result open), >= 44x44px targets, and WCAG 2.2 AA
      await staffAPage.setViewportSize({ width: 375, height: 812 });
      await expect(hub.getByTestId('hr-self-hub-variance-breakdown')).toBeVisible();
      await expect(hub.getByTestId('hr-self-hub-ly-result')).toBeVisible();

      await assertAllHubControlsMinTouchTarget(hub, 'mobile 375px Self-Service Hub');
      expect(
        await scanContainerA11y(staffAPage, 'hr-self-service-hub-panel', 'mobile 375px Self-Service Hub'),
      ).toEqual([]);
    });
  } finally {
    await staffACtx.close();
    await staffBCtx.close();
  }

  expect(pageErrors).toEqual([]);
});
