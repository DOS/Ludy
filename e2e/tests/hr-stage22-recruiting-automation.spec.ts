// SPDX-License-Identifier: AGPL-3.0-only
// Stage 22 (S22-3, #8391): End-to-end Playwright suite for Recruiting Automation & Handover:
// 1. VN SME JD Templates (S22-1, #8389):
//    - Open /<slug>/hr/recruiting, select 1-click VN SME JD template in OpeningForm,
//      confirm bilingual template fields, interview criteria & Art. 25 probation hint populate cleanly,
//      create the opening and verify persistence.
// 2. Follow-up Queue, PDPL Reminder Dispatch & Deep-Link (S22-1, #8389):
//    - Set up active employee + opted-in personal Zalo OA member_chat_link + Telegram admin fallback,
//      schedule upcoming interview (interview_upcoming) & overdue interview (scorecard_overdue),
//      verify HrRecruitingFollowUpPanel milestone filter tabs & counts, 1-click send + idempotency,
//      zero-PII ludy_hr.chat_delivery (status in queued/sent/skipped) & audit_event,
//      and ?candidateId=<uuid> deep-link auto-opening hr-candidate-detail.
// 3. 1-click Offer + Pre-boarding Handover (S22-2, #8390):
//    - Create/approve/accept job_offer (with probation months & wage) + submit preboarding_invite
//      (PDPL consent & sealed CCCD/MST/BHXH/Bank), verify HrHireHandoverPanel readiness badges,
//      Art. 25 clamped probation suggestion & prefilled defaults, trigger "Nhan viec & dong bo ho so",
//      and verify in Postgres payroll_employee.id === invite.id (no duplicate),
//      preboarding_invite.status === 'approved', payroll_employment terms & sealed PII intact.
// 4. Desktop (1280x800) + Mobile (375x812) horizontal overflow, >= 43.5px touch targets & WCAG 2.2 AA AxeBuilder scan.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { exec, sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';
import { nextTotp } from '../lib/totp.ts';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

async function enrollTotp(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Bật xác thực hai lớp' }).click();
  const secret = (await page.getByLabel('Khóa thiết lập').textContent())?.trim() ?? '';
  if (!secret) throw new Error('Expected non-empty TOTP setup key');
  const { code } = await nextTotp(secret);
  await page.getByLabel('Mã xác thực').fill(code);
  await page.getByRole('button', { name: 'Xác nhận', exact: true }).click();
}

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

function formatViDate(isoDate: string): string {
  const [y, m, d] = isoDate.split('-');
  if (!y || !m || !d) return isoDate;
  return `${d}/${m}/${y}`;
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

async function assertMinTouchHeight(locator: Locator, label: string, minHeight = 43.5): Promise<void> {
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

function assertZeroPii(serialized: string, forbiddenTerms: readonly string[], label: string): void {
  const lower = serialized.toLowerCase();
  for (const term of forbiddenTerms) {
    expect(lower, `${label} must not leak "${term}"`).not.toContain(term.toLowerCase());
  }
}

test('Stage 22 Recruiting Automation: SME JD Templates, Follow-up Queue, Offer/Preboarding Handover & 375px WCAG 2.2 AA', async ({
  page,
  browser,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const todayIso = vietnamTodayIso();
  const currentYear = Number(todayIso.slice(0, 4));
  const clampedProbationEndIso = addDaysIso(todayIso, 59);
  const expectedStartFormatted = formatViDate(todayIso);
  const expectedProbationEndFormatted = formatViDate(clampedProbationEndIso);

  const ownerEmail = newEmail('hr-s22-owner');
  const deptName = 'Phòng Kế toán';
  const accountantOpeningTitle = 'Kế toán tổng hợp';
  const fallbackOpeningTitle = 'Chuyên viên Vận hành Tổng hợp';

  const candUpcomingName = 'Nguyễn Sắp Phỏng Vấn';
  const candUpcomingEmail = 'upcoming.s22@example.invalid';
  const candUpcomingPhone = '0900000011';

  const candOverdueName = 'Trần Quá Hạn Chấm Điểm';
  const candOverdueEmail = 'overdue.s22@example.invalid';
  const candOverduePhone = '0900000022';

  const candHandoverName = 'Lê Thị Đồng Bộ Tiếp Nhận';
  const candHandoverEmail = 'handover.s22@example.invalid';
  const candHandoverPhone = '0900000033';
  const handoverAddress = '45 Nguyễn Huệ, Quận 1, TP HCM';
  const handoverBirthDate = '1996-08-15';
  const handoverNationalId = '079096009876';
  const handoverTaxCode = '8345678901';
  const handoverInsuranceNumber = '7909609876';
  const handoverBankAccount = '0071009988776';
  const handoverOfferJobTitle = 'Kế toán tổng hợp Senior';

  await page.goto('/');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Stage 22 Recruiting');

  await page.goto(`/${slug}/settings/security`);
  await enrollTotp(page);
  await expect(page.getByText('Đang bật')).toBeVisible();

  const ownerToken = await requireAccessToken(page);

  let orgId = '';
  let ownerUserId = '';
  let deptId = '';
  let accountantOpeningId = '';
  let fallbackOpeningId = '';
  let candUpcomingId = '';
  let candOverdueId = '';
  let candHandoverId = '';
  let offerId = '';
  let inviteId = '';
  let inviteToken = '';

  const zaloChannelId = randomUUID();
  const tgChannelId = randomUUID();

  await test.step('0. Seed department, linked active manager employee, Zalo OA opt-in & Telegram admin fallback channel', async () => {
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

    const deptRes = await postRpc(page.request, 'hr/departments/add', ownerToken, slug, {
      name: deptName,
      code: 'ACC',
      payFunction: 'admin',
    });
    expect(deptRes.status, `hr/departments/add failed: ${deptRes.text}`).toBe(200);
    deptId = (deptRes.json as { json: { departmentId: string } }).json.departmentId;

    const setMgrRes = await postRpc(page.request, 'hr/departments/setManager', ownerToken, slug, {
      departmentId: deptId,
      managerUserId: ownerUserId,
    });
    expect(setMgrRes.status, `setManager failed: ${setMgrRes.text}`).toBe(200);

    // Link owner to an active employee BEFORE hr/self/chatLink/save (required by resolveSelfEmployee).
    const addOwnerEmp = await postRpc(page.request, 'hr/payroll/employees/add', ownerToken, slug, {
      displayName: 'Trần Quản Lý Tuyển Dụng',
      departmentId: deptId,
      jobTitle: 'Trưởng phòng Kế toán',
      employment: {
        effectiveFrom: `${currentYear - 1}-01-01`,
        contractType: 'indefinite',
        region: 'I',
        baseWage: '24000000',
        payFunction: 'admin',
      },
    });
    expect(addOwnerEmp.status, `add owner employee failed: ${addOwnerEmp.text}`).toBe(200);
    const ownerEmpId = (addOwnerEmp.json as { json: { employeeId: string } }).json.employeeId;

    const linkOwner = await postRpc(page.request, 'hr/payroll/employees/linkMember', ownerToken, slug, {
      employeeId: ownerEmpId,
      userId: ownerUserId,
    });
    expect(linkOwner.status, `linkOwner failed: ${linkOwner.text}`).toBe(200);

    // Seed enabled Zalo OA (personal manager opt-in) + Telegram (admin fallback) channels in DB so E2E
    // never relies on external chat APIs and worker sweeps settle cleanly as 'skipped' or 'queued'.
    exec(
      `INSERT INTO ludy_hr.chat_channel (org_id, id, kind, label, enabled, saved_by)
       VALUES
         (:'orgId'::uuid, :'zaloId'::uuid, 'zalo_oa', 'Zalo OA HR S22', true, :'savedBy'::uuid),
         (:'orgId'::uuid, :'tgId'::uuid, 'telegram', 'Telegram HR S22', true, :'savedBy'::uuid)`,
      { orgId, zaloId: zaloChannelId, tgId: tgChannelId, savedBy: ownerUserId },
    );

    const optInRes = await postRpc(page.request, 'hr/self/chatLink/save', ownerToken, slug, {
      channelId: zaloChannelId,
      externalChatId: '9876543210987654321',
      consentAccepted: true,
    });
    expect(optInRes.status, `owner Zalo OA chatLink save failed: ${optInRes.text}`).toBe(200);
  });

  await test.step('1. VN SME JD Template (S22-1): verify bilingual templates, 1-click populate, Art. 25 hint & persistence', async () => {
    const tplRes = await postRpc(page.request, 'hr/recruiting/jdTemplates', ownerToken, slug, {});
    expect(tplRes.status, `jdTemplates failed: ${tplRes.text}`).toBe(200);
    const templates = (
      tplRes.json as {
        json: {
          templates: Array<{
            roleKey: string;
            probationRoleTier: string;
            vi: { title: string; evaluationCriteria: string[] };
            en: { title: string; evaluationCriteria: string[] };
          }>;
        };
      }
    ).json.templates;
    expect(templates).toHaveLength(6);
    const accountantTpl = templates.find((item) => item.roleKey === 'accountant');
    expect(accountantTpl?.vi.title).toBe(accountantOpeningTitle);
    expect(accountantTpl?.en.title).toBe('General Accountant');
    expect(accountantTpl?.vi.evaluationCriteria.length).toBeGreaterThanOrEqual(3);
    expect(accountantTpl?.en.evaluationCriteria.length).toBeGreaterThanOrEqual(3);
    expect(accountantTpl?.probationRoleTier).toBe('college_or_above');

    await page.goto(`/${slug}/hr/recruiting`);
    await expect(page.getByRole('heading', { name: 'Tuyển dụng', exact: true })).toBeVisible();

    await page.getByTestId('hr-opening-new').click();
    const openingForm = page.getByTestId('hr-opening-form');
    await expect(openingForm).toBeVisible();

    const templateBox = openingForm.getByTestId('hr-opening-sme-template-box');
    const templateSelect = openingForm.getByTestId('hr-opening-sme-template-select');
    await expect(templateSelect.locator('option')).toHaveCount(7);

    await templateSelect.selectOption('accountant');
    await expect(templateBox).toContainText('Đã áp dụng mẫu');
    await expect(openingForm.getByTestId('hr-opening-title')).toHaveValue(accountantOpeningTitle);
    await expect(openingForm.getByTestId('hr-opening-public-description')).toContainText('Mô tả công việc:');
    await expect(openingForm.locator('#hr-open-contract')).toHaveValue('fixed_term');
    await expect(openingForm.locator('#hr-open-payfn')).toHaveValue('admin');
    await expect(openingForm.locator('#hr-open-min')).toHaveValue('12000000');
    await expect(openingForm.locator('#hr-open-max')).toHaveValue('20000000');
    await expect(openingForm.locator('#hr-open-skills')).toHaveValue(
      'Kế toán tổng hợp, MISA, Kê khai thuế, Excel',
    );

    const criteriaBox = openingForm.getByTestId('hr-opening-sme-template-criteria');
    await expect(criteriaBox).toBeVisible();
    await expect(criteriaBox.locator('li')).toHaveCount(4);
    await expect(criteriaBox).toContainText('Nắm vững nghiệp vụ hạch toán và kê khai thuế GTGT/TNCN');
    await expect(criteriaBox).toContainText('Khung thử việc gợi ý: Cao đẳng trở lên (tối đa 60 ngày)');

    expect(await scanPanelA11y(page, 'hr-opening-form', 'desktop /hr/recruiting OpeningForm SME template')).toEqual([]);

    await openingForm.locator('#hr-open-dept-id').selectOption({ value: deptId });
    await openingForm.getByTestId('hr-opening-save').click();
    await expect(openingForm).toHaveCount(0);

    const createdOpeningRow = page.getByTestId('hr-opening-row').filter({ hasText: accountantOpeningTitle });
    await expect(createdOpeningRow).toBeVisible();
    await expect(createdOpeningRow).toContainText(deptName);

    await page.reload();
    await expect(page.getByTestId('hr-opening-row').filter({ hasText: accountantOpeningTitle })).toBeVisible();

    const openingsRes = await postRpc(page.request, 'hr/recruiting/openings/list', ownerToken, slug, {
      status: 'open',
      limit: 20,
    });
    expect(openingsRes.status).toBe(200);
    const openRows = (openingsRes.json as { json: Array<{ id: string; title: string }> }).json;
    accountantOpeningId = openRows.find((o) => o.title === accountantOpeningTitle)?.id ?? '';
    expect(accountantOpeningId).not.toBe('');

    const fallbackOpenRes = await postRpc(page.request, 'hr/recruiting/openings/add', ownerToken, slug, {
      title: fallbackOpeningTitle,
      contractType: 'indefinite',
      region: 'I',
      payFunction: 'admin',
      requiredSkills: ['Vận hành'],
    });
    expect(fallbackOpenRes.status, `fallback opening add failed: ${fallbackOpenRes.text}`).toBe(200);
    fallbackOpeningId = (fallbackOpenRes.json as { json: { openingId: string } }).json.openingId;
  });

  await test.step('2. Follow-up Queue, PDPL Reminder Dispatch, Zero-PII DB & Deep-Link (S22-1)', async () => {
    const nowMs = Date.now();
    const hourMs = 3_600_000;

    // Candidate 1: interview_upcoming (+12h) in managed department -> routes to owner Zalo OA opt-in
    const addUpcoming = await postRpc(page.request, 'hr/recruiting/candidates/add', ownerToken, slug, {
      openingId: accountantOpeningId,
      displayName: candUpcomingName,
      email: candUpcomingEmail,
      phone: candUpcomingPhone,
      expectedWage: '15000000',
      matchedSkills: ['MISA', 'Excel'],
    });
    expect(addUpcoming.status, `add candUpcoming failed: ${addUpcoming.text}`).toBe(200);
    candUpcomingId = (addUpcoming.json as { json: { candidateId: string } }).json.candidateId;

    const schedUpcoming = await postRpc(page.request, 'hr/recruiting/candidates/scheduleInterview', ownerToken, slug, {
      candidateId: candUpcomingId,
      startsAt: new Date(nowMs + 12 * hourMs).toISOString(),
      endsAt: new Date(nowMs + 12 * hourMs + 45 * 60_000).toISOString(),
    });
    expect(schedUpcoming.status, `schedule upcoming failed: ${schedUpcoming.text}`).toBe(200);

    // Candidate 2: scorecard_overdue (-30h, 0 scorecards) in no-dept opening -> routes to Telegram admin fallback
    const addOverdue = await postRpc(page.request, 'hr/recruiting/candidates/add', ownerToken, slug, {
      openingId: fallbackOpeningId,
      displayName: candOverdueName,
      email: candOverdueEmail,
      phone: candOverduePhone,
      expectedWage: '16000000',
      matchedSkills: ['Vận hành'],
    });
    expect(addOverdue.status, `add candOverdue failed: ${addOverdue.text}`).toBe(200);
    candOverdueId = (addOverdue.json as { json: { candidateId: string } }).json.candidateId;

    const schedOverdue = await postRpc(page.request, 'hr/recruiting/candidates/scheduleInterview', ownerToken, slug, {
      candidateId: candOverdueId,
      startsAt: new Date(nowMs - 30 * hourMs).toISOString(),
      endsAt: new Date(nowMs - 29 * hourMs - 15 * 60_000).toISOString(),
    });
    expect(schedOverdue.status, `schedule overdue failed: ${schedOverdue.text}`).toBe(200);

    await page.goto(`/${slug}/hr/recruiting`);
    const queuePanel = page.getByTestId('hr-recruiting-followup-panel');
    await expect(queuePanel).toBeVisible();
    await expect(queuePanel.getByTestId('hr-recruiting-followup-channel-status')).toContainText('Đã nối kênh quản trị');

    await expect(queuePanel.getByTestId('hr-recruiting-followup-filter-all')).toContainText('Tất cả (2)');
    await expect(queuePanel.getByTestId('hr-recruiting-followup-filter-interview_upcoming')).toContainText('Sắp phỏng vấn (1)');
    await expect(queuePanel.getByTestId('hr-recruiting-followup-filter-scorecard_overdue')).toContainText('Quá hạn chấm phiếu (1)');
    await expect(queuePanel.getByTestId('hr-recruiting-followup-filter-offer_ready_to_hire')).toContainText('Sẵn sàng nhận việc (0)');

    const queueRows = queuePanel.getByTestId('hr-recruiting-followup-row');
    await expect(queueRows).toHaveCount(2);

    const overdueRow = queueRows.filter({ hasText: candOverdueName });
    const upcomingRow = queueRows.filter({ hasText: candUpcomingName });
    await expect(overdueRow.getByTestId('hr-recruiting-followup-badge-scorecard_overdue')).toBeVisible();
    await expect(overdueRow.getByTestId('hr-recruiting-followup-optin-badge')).toContainText('Kênh quản trị chung');
    await expect(upcomingRow.getByTestId('hr-recruiting-followup-badge-interview_upcoming')).toBeVisible();
    await expect(upcomingRow.getByTestId('hr-recruiting-followup-optin-badge')).toContainText('Quản lý đã bật nhận tin');

    // Verify milestone filter tabs
    await queuePanel.getByTestId('hr-recruiting-followup-filter-scorecard_overdue').click();
    await expect(queueRows).toHaveCount(1);
    await expect(queueRows.first()).toContainText(candOverdueName);

    await queuePanel.getByTestId('hr-recruiting-followup-filter-interview_upcoming').click();
    await expect(queueRows).toHaveCount(1);
    await expect(queueRows.first()).toContainText(candUpcomingName);

    await queuePanel.getByTestId('hr-recruiting-followup-filter-all').click();
    await expect(queueRows).toHaveCount(2);

    // 1st click: dispatch reminders; 2nd click: idempotent dedupe
    const sendBtn = queuePanel.getByTestId('hr-recruiting-followup-send-btn');
    await sendBtn.click();
    const dispatchNotice = queuePanel.getByTestId('hr-recruiting-followup-dispatch-notice');
    await expect(dispatchNotice).toBeVisible();
    await expect(dispatchNotice).toContainText('Đã xếp hàng 2 nhắc nhở, trùng lặp bỏ qua 0, thiếu kênh 0.');

    await sendBtn.click();
    await expect(dispatchNotice).toContainText('Đã xếp hàng 0 nhắc nhở, trùng lặp bỏ qua 2, thiếu kênh 0.');

    // Verify ludy_hr.chat_delivery rows & zero PII in summary_meta and audit_event
    const deliveries = sql<{
      recipient_user_id: string | null;
      kind: string;
      dedupe_key: string;
      deep_link_path: string;
      summary_meta: Record<string, unknown>;
      status: string;
    }>(
      `SELECT recipient_user_id, kind, dedupe_key, deep_link_path, summary_meta, status
         FROM ludy_hr.chat_delivery
        WHERE org_id = :'orgId'::uuid AND kind = 'recruiting_follow_up_reminder'
        ORDER BY dedupe_key ASC`,
      { orgId },
    );
    expect(deliveries).toHaveLength(2);

    const forbiddenFollowupTerms = [
      candUpcomingName,
      candUpcomingEmail,
      candUpcomingPhone,
      candOverdueName,
      candOverdueEmail,
      candOverduePhone,
      '15000000',
      '16000000',
      'luong',
      'lương',
      'salary',
      'cccd',
    ];
    for (const d of deliveries) {
      expect(d.kind).toBe('recruiting_follow_up_reminder');
      expect(['queued', 'sent', 'skipped'].includes(d.status), `unexpected delivery status: ${d.status}`).toBe(true);
      expect(d.dedupe_key.startsWith('rec_rem:')).toBe(true);
      expect(d.deep_link_path.startsWith(`/${slug}/hr/recruiting?candidateId=`)).toBe(true);
      assertZeroPii(JSON.stringify(d.summary_meta), forbiddenFollowupTerms, 'chat_delivery.summary_meta');
    }

    const upcomingDelivery = deliveries.find((d) =>
      d.deep_link_path === `/${slug}/hr/recruiting?candidateId=${candUpcomingId}`,
    );
    const overdueDelivery = deliveries.find((d) =>
      d.deep_link_path === `/${slug}/hr/recruiting?candidateId=${candOverdueId}`,
    );
    expect(upcomingDelivery?.recipient_user_id).toBe(ownerUserId);
    expect(overdueDelivery?.recipient_user_id).toBeNull();

    const auditRows = sql<{ detail: Record<string, unknown> }>(
      `SELECT detail
         FROM ludy_kernel.audit_event
        WHERE org_id = :'orgId'::uuid AND command = 'hr.recruiting.reminders.send'
        ORDER BY occurred_at DESC
        LIMIT 1`,
      { orgId },
    );
    expect(auditRows).toHaveLength(1);
    assertZeroPii(JSON.stringify(auditRows[0]!.detail), forbiddenFollowupTerms, 'audit_event.detail');

    // Direct deep-link URL navigation auto-opens hr-candidate-detail cleanly
    await page.goto(`/${slug}/hr/recruiting?candidateId=${candUpcomingId}`);
    const deepLinkedDetail = page.getByTestId('hr-candidate-detail');
    await expect(deepLinkedDetail).toBeVisible();
    await expect(deepLinkedDetail).toContainText(candUpcomingName);
  });

  await test.step('3. 1-click Offer + Pre-boarding Handover setup & UI preview verification (S22-2)', async () => {
    const addHandoverCand = await postRpc(page.request, 'hr/recruiting/candidates/add', ownerToken, slug, {
      openingId: accountantOpeningId,
      displayName: candHandoverName,
      email: candHandoverEmail,
      phone: candHandoverPhone,
      expectedWage: '18000000',
      agreedWage: '20000000',
      plannedStartOn: todayIso,
      matchedSkills: ['MISA', 'Kê khai thuế'],
    });
    expect(addHandoverCand.status, `add candHandover failed: ${addHandoverCand.text}`).toBe(200);
    candHandoverId = (addHandoverCand.json as { json: { candidateId: string } }).json.candidateId;

    const moveOffer = await postRpc(page.request, 'hr/recruiting/candidates/moveStage', ownerToken, slug, {
      candidateId: candHandoverId,
      toStage: 'offer',
    });
    expect(moveOffer.status, `move to offer failed: ${moveOffer.text}`).toBe(200);

    // Create job offer with 3 probation months -> clamped to 60 inclusive days (Art. 25 college_or_above)
    const createOffer = await postRpc(page.request, 'hr/recruiting/offers/create', ownerToken, slug, {
      candidateId: candHandoverId,
      jobTitle: handoverOfferJobTitle,
      departmentName: deptName,
      contractType: 'fixed_term',
      offeredBaseWage: '20000000',
      probationWage: '17000000',
      allowancesWage: '1500000',
      probationMonths: 3,
      startOn: todayIso,
    });
    expect(createOffer.status, `offer create failed: ${createOffer.text}`).toBe(200);
    offerId = (createOffer.json as { json: { offerId: string } }).json.offerId;

    const approveOffer = await postRpc(page.request, 'hr/recruiting/offers/approve', ownerToken, slug, { offerId });
    expect(approveOffer.status, `offer approve failed: ${approveOffer.text}`).toBe(200);

    const markSent = await postRpc(page.request, 'hr/recruiting/offers/markStatus', ownerToken, slug, {
      offerId,
      status: 'sent',
    });
    expect(markSent.status, `offer mark sent failed: ${markSent.text}`).toBe(200);

    const markAccepted = await postRpc(page.request, 'hr/recruiting/offers/markStatus', ownerToken, slug, {
      offerId,
      status: 'accepted',
    });
    expect(markAccepted.status, `offer mark accepted failed: ${markAccepted.text}`).toBe(200);

    const createInvite = await postRpc(page.request, 'hr/preboarding/create', ownerToken, slug, {
      candidateId: candHandoverId,
      jobOfferId: offerId,
      expectedStartDate: todayIso,
    });
    expect(createInvite.status, `preboarding create failed: ${createInvite.text}`).toBe(200);
    const createdInviteJson = (createInvite.json as { json: { inviteId: string; token: string } }).json;
    inviteId = createdInviteJson.inviteId;
    inviteToken = createdInviteJson.token;
    expect(inviteId).not.toBe('');
    expect(inviteToken).not.toBe('');

    // Submit public pre-boarding invite with PDPL consent & sealed CCCD/MST/BHXH/Bank via unauthenticated context
    const publicCtx = await browser.newContext({ baseURL: new URL(page.url()).origin });
    try {
      const submitRes = await publicCtx.request.post('/api/hr/preboarding/submit', {
        data: {
          token: inviteToken,
          pdplConsentAccepted: true,
          pdplNoticeVersion: '2026-pdpl-v1',
          displayName: candHandoverName,
          email: candHandoverEmail,
          phone: candHandoverPhone,
          address: handoverAddress,
          birthDate: handoverBirthDate,
          nationalId: handoverNationalId,
          taxCode: handoverTaxCode,
          insuranceNumber: handoverInsuranceNumber,
          bankCode: 'VCB',
          bankAccount: handoverBankAccount,
          dependents: [{ fullName: 'Lê Bé An', relationship: 'child', birthDate: '2022-04-10' }],
        },
      });
      expect(submitRes.status(), `public preboarding submit failed: ${await submitRes.text()}`).toBe(200);
    } finally {
      await publicCtx.close();
    }

    await page.goto(`/${slug}/hr/recruiting?candidateId=${candHandoverId}`);

    const queuePanel = page.getByTestId('hr-recruiting-followup-panel');
    await expect(queuePanel.getByTestId('hr-recruiting-followup-filter-offer_ready_to_hire')).toContainText(
      'Sẵn sàng nhận việc (1)',
    );

    const detail = page.getByTestId('hr-candidate-detail');
    await expect(detail).toBeVisible();
    await expect(detail).toContainText(candHandoverName);

    const hirePanel = detail.getByTestId('hr-hire-panel');
    await expect(hirePanel).toBeVisible();

    const handoverPanel = hirePanel.getByTestId('hr-hire-handover-panel');
    await expect(handoverPanel).toBeVisible();

    const offerBox = handoverPanel.getByTestId('hr-hire-handover-offer');
    await expect(offerBox).toContainText('Đã đồng ý');
    await expect(offerBox).toContainText(handoverOfferJobTitle);
    await expect(offerBox).toContainText('20.000.000');
    await expect(offerBox).toContainText('Phụ cấp: 1.500.000');
    await expect(offerBox).toContainText('Lương thử việc: 17.000.000');

    const probationHint = handoverPanel.getByTestId('hr-hire-handover-probation-hint');
    await expect(probationHint).toContainText('Thử việc (3 tháng)');
    await expect(probationHint).toContainText(expectedProbationEndFormatted);
    await expect(probationHint).toContainText('Điều 25 BLLĐ');

    const preboardingBox = handoverPanel.getByTestId('hr-hire-handover-preboarding');
    await expect(preboardingBox).toContainText('Đã nộp');
    await expect(preboardingBox).toContainText('Tạo hồ sơ nhân viên mới từ dữ liệu tiếp nhận');

    const badges = preboardingBox.getByTestId('hr-hire-handover-badges');
    await expect(badges).toContainText('CCCD');
    await expect(badges).toContainText('MST');
    await expect(badges).toContainText('BHXH');
    await expect(badges).toContainText('Ngân hàng (VCB)');
    await expect(badges).toContainText('PDPL');
    await expect(badges).toContainText('1 người phụ thuộc');

    await expect(preboardingBox.getByTestId('hr-hire-sync-preboarding')).toBeChecked();

    // Verify HireCandidatePanel prefilled offer & clamped probation defaults
    await expect(hirePanel.locator('#hr-hire-date')).toHaveValue(expectedStartFormatted);
    await expect(hirePanel.locator('#hr-hire-wage')).toHaveValue(/^20000000(\.00)?$/);
    await expect(hirePanel.locator('#hr-hire-title')).toHaveValue(handoverOfferJobTitle);
    await expect(hirePanel.locator('#hr-hire-contract')).toHaveValue('fixed_term');
    await expect(hirePanel.locator('#hr-hire-dept')).toHaveValue(deptId);
    await expect(hirePanel.locator('#hr-hire-probation-wage')).toHaveValue(/^17000000(\.00)?$/);
    await expect(hirePanel.locator('#hr-hire-probation-end')).toHaveValue(expectedProbationEndFormatted);

    await expect(hirePanel.getByTestId('hr-candidate-hire')).toContainText('Nhận việc & đồng bộ hồ sơ');
  });

  await test.step('4. Desktop (1280x800) & Mobile (375x812) WCAG 2.2 AA, overflow & >= 43.5px touch-target audit', async () => {
    await page.setViewportSize({ width: 1280, height: 800 });
    expect(
      await scanPanelA11y(page, 'hr-recruiting-followup-panel', 'desktop /hr/recruiting follow-up queue'),
    ).toEqual([]);
    expect(
      await scanPanelA11y(page, 'hr-hire-panel', 'desktop /hr/recruiting hire & handover panel'),
    ).toEqual([]);
    expect(
      await scanPanelA11y(page, 'hr-candidate-detail', 'desktop /hr/recruiting candidate detail'),
    ).toEqual([]);

    await page.setViewportSize({ width: 375, height: 812 });
    const queuePanel = page.getByTestId('hr-recruiting-followup-panel');
    await expect(queuePanel).toBeVisible();

    await assertMinTouchHeight(page.getByTestId('hr-opening-new'), 'New opening button');
    await assertMinTouchHeight(page.getByTestId('hr-cv-upload-open'), 'Upload CV button');
    await assertMinTouchHeight(page.getByTestId('hr-candidate-new'), 'New candidate button');

    await assertMinTouchHeight(queuePanel.getByTestId('hr-recruiting-followup-send-btn'), 'Follow-up send button');
    await assertMinTouchHeight(queuePanel.getByTestId('hr-recruiting-followup-filter-all'), 'Follow-up filter all');
    await assertMinTouchHeight(
      queuePanel.getByTestId('hr-recruiting-followup-filter-interview_upcoming'),
      'Follow-up filter interview_upcoming',
    );
    await assertMinTouchHeight(
      queuePanel.getByTestId('hr-recruiting-followup-filter-scorecard_overdue'),
      'Follow-up filter scorecard_overdue',
    );
    await assertMinTouchHeight(
      queuePanel.getByTestId('hr-recruiting-followup-filter-offer_ready_to_hire'),
      'Follow-up filter offer_ready_to_hire',
    );
    await assertMinTouchHeight(
      queuePanel.getByTestId('hr-recruiting-followup-review-btn').first(),
      'Follow-up review button',
    );

    const hirePanel = page.getByTestId('hr-hire-panel');
    await assertMinTouchHeight(
      hirePanel.getByTestId('hr-hire-handover-preboarding').locator('label').first(),
      'Sync preboarding checkbox label',
    );
    await assertMinTouchHeight(hirePanel.getByTestId('hr-candidate-hire'), 'Hire & sync profile button');

    expect(
      await scanPanelA11y(page, 'hr-hire-panel', '375px /hr/recruiting hire & handover panel'),
    ).toEqual([]);
    expect(
      await scanPanelA11y(page, 'hr-candidate-detail', '375px /hr/recruiting candidate detail'),
    ).toEqual([]);

    // Close Candidate 360 PeekSheet before interacting with the underlying page on 375px mobile
    await page.getByTestId('hr-candidate-detail').locator('[data-slot="sheet-close"]').click();
    await expect(page.getByTestId('hr-candidate-detail')).toHaveCount(0);

    // Open OpeningForm on mobile to verify SME template select touch target & 375px a11y
    await page.getByTestId('hr-opening-new').click();
    const openingForm = page.getByTestId('hr-opening-form');
    await expect(openingForm).toBeVisible();
    await assertMinTouchHeight(
      openingForm.getByTestId('hr-opening-sme-template-select'),
      'SME JD template select',
    );
    expect(await scanPanelA11y(page, 'hr-opening-form', '375px /hr/recruiting OpeningForm')).toEqual([]);
    await openingForm.getByRole('button', { name: 'Đóng' }).click();
    await expect(openingForm).toHaveCount(0);

    expect(
      await scanPanelA11y(page, 'hr-recruiting-followup-panel', '375px /hr/recruiting follow-up queue'),
    ).toEqual([]);

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/${slug}/hr/recruiting?candidateId=${candHandoverId}`);
    await expect(page.getByTestId('hr-candidate-detail')).toBeVisible();
  });

  await test.step('5. Execute 1-click Hire & Sync Profile and verify Postgres SubjectVault + employment invariants', async () => {
    const detail = page.getByTestId('hr-candidate-detail');
    const hirePanel = detail.getByTestId('hr-hire-panel');

    await hirePanel.getByTestId('hr-hire-term-months').fill('12');
    const hireBtn = hirePanel.getByTestId('hr-candidate-hire');
    await expect(hireBtn).toBeEnabled();
    await expect(hireBtn).toContainText('Nhận việc & đồng bộ hồ sơ');
    await hireBtn.click();

    await expect(detail.getByTestId('hr-hire-done')).toBeVisible();
    await expect(detail.getByTestId('hr-hire-done')).toContainText(inviteId);

    const inviteRows = sql<{
      id: string;
      status: string;
      employee_id: string | null;
      national_id_sealed: string | null;
      tax_code_sealed: string | null;
      insurance_number_sealed: string | null;
      bank_account_sealed: string | null;
    }>(
      `SELECT id, status, employee_id, national_id_sealed, tax_code_sealed, insurance_number_sealed, bank_account_sealed
         FROM ludy_hr.preboarding_invite
        WHERE org_id = :'orgId'::uuid AND id = :'inviteId'::uuid`,
      { orgId, inviteId },
    );
    expect(inviteRows).toHaveLength(1);
    const inviteRow = inviteRows[0]!;
    expect(inviteRow.status).toBe('approved');
    expect(inviteRow.employee_id).toBe(inviteId);
    expect(inviteRow.national_id_sealed).toMatch(/^ludy:s1:/);
    expect(inviteRow.tax_code_sealed).toMatch(/^ludy:s1:/);
    expect(inviteRow.insurance_number_sealed).toMatch(/^ludy:s1:/);
    expect(inviteRow.bank_account_sealed).toMatch(/^ludy:s1:/);

    const empRows = sql<{
      id: string;
      department_id: string | null;
      job_title: string | null;
      display_name: string;
      address: string | null;
      phone: string | null;
      birth_date: string | null;
      bank_code: string | null;
      national_id_sealed: string | null;
      tax_code_sealed: string | null;
      insurance_number_sealed: string | null;
      bank_account_sealed: string | null;
    }>(
      `SELECT id, department_id, job_title, display_name, address, phone, birth_date::text, bank_code,
              national_id_sealed, tax_code_sealed, insurance_number_sealed, bank_account_sealed
         FROM ludy_hr.payroll_employee
        WHERE org_id = :'orgId'::uuid AND display_name = :'displayName'`,
      { orgId, displayName: candHandoverName },
    );
    expect(empRows).toHaveLength(1);
    const empRow = empRows[0]!;
    expect(empRow.id).toBe(inviteId);
    expect(empRow.department_id).toBe(deptId);
    expect(empRow.job_title).toBe(handoverOfferJobTitle);
    expect(empRow.address).toBe(handoverAddress);
    expect(empRow.phone).toBe(candHandoverPhone);
    expect(empRow.birth_date).toBe(handoverBirthDate);
    expect(empRow.bank_code).toBe('VCB');
    expect(empRow.national_id_sealed).toBe(inviteRow.national_id_sealed);
    expect(empRow.tax_code_sealed).toBe(inviteRow.tax_code_sealed);
    expect(empRow.insurance_number_sealed).toBe(inviteRow.insurance_number_sealed);
    expect(empRow.bank_account_sealed).toBe(inviteRow.bank_account_sealed);

    const employmentRows = sql<{
      effective_from: string;
      contract_type: string;
      term_months: number | null;
      base_wage: string;
      probation_wage: string | null;
      probation_role_tier: string | null;
      probation_end_on: string | null;
    }>(
      `SELECT effective_from::text, contract_type, term_months, base_wage::text, probation_wage::text,
              probation_role_tier, probation_end_on::text
         FROM ludy_hr.payroll_employment
        WHERE org_id = :'orgId'::uuid AND employee_id = :'empId'::uuid`,
      { orgId, empId: inviteId },
    );
    expect(employmentRows).toHaveLength(1);
    expect(employmentRows[0]).toEqual({
      effective_from: todayIso,
      contract_type: 'fixed_term',
      term_months: 12,
      base_wage: '20000000.00',
      probation_wage: '17000000.00',
      probation_role_tier: 'college_or_above',
      probation_end_on: clampedProbationEndIso,
    });
  });

  expect(pageErrors).toEqual([]);
});
