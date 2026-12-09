// SPDX-License-Identifier: AGPL-3.0-only
// Stage 13C (#6742, S13-3): End-to-end Playwright test for PIT finalization checklist on /hr/declarations,
// employee 08/UQ-QTT-TNCN single-income attestation & PDF download on /hr/my, Ly readiness summary (AI off),
// manual confirmation & 03/TNCN tracking, and finalizationAuthorizedYears sync.
import { expect, test } from '@playwright/test';
import { createOrg, newEmail, signInNewUser, storedSession } from '../lib/session.ts';

test('Stage 13C: self-attestation on /hr/my, 08/UQ-QTT-TNCN PDF, checklist sync, Ly summary, and confirmation on /hr/declarations', async ({
  page,
}) => {
  const currentYear = Number(new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 4));
  const ownerEmail = newEmail('hr-stage13c-owner');

  await page.goto('/');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Quyết Toán Thuế 13C');
  const session = await storedSession(page);
  const token = session?.access_token ?? '';
  expect(token).not.toBe('');

  await test.step('owner creates full-year employee linked to self and a mid-year employee', async () => {
    const addEmp1 = await page.request.post('/api/rpc/hr/payroll/employees/add', {
      headers: {
        authorization: `Bearer ${token}`,
        'x-ludy-org': slug,
        'content-type': 'application/json',
      },
      data: {
        json: {
          displayName: 'Nguyễn Thị Quyết Toán',
          taxCode: '8123456789',
          employment: {
            effectiveFrom: `${currentYear - 1}-01-01`,
            contractType: 'indefinite',
            region: 'I',
            baseWage: '20000000',
          },
        },
      },
    });
    expect(addEmp1.status()).toBe(200);
    const emp1 = ((await addEmp1.json()) as { json: { employeeId: string } }).json;

    // Link current owner user to emp1 so /hr/my self-service card is unlocked for E2E verification.
    const orgGetRes = await page.request.post('/api/rpc/org/get', {
      headers: {
        authorization: `Bearer ${token}`,
        'x-ludy-org': slug,
        'content-type': 'application/json',
      },
      data: { json: {} },
    });
    expect(orgGetRes.status()).toBe(200);
    const orgDetail = ((await orgGetRes.json()) as { json: { members: { userId: string; email: string }[] } }).json;
    const selfUser = orgDetail.members.find((m) => m.email === ownerEmail) ?? orgDetail.members[0]!;

    const linkRes = await page.request.post('/api/rpc/hr/payroll/employees/linkMember', {
      headers: {
        authorization: `Bearer ${token}`,
        'x-ludy-org': slug,
        'content-type': 'application/json',
      },
      data: {
        json: {
          employeeId: emp1.employeeId,
          userId: selfUser.userId,
        },
      },
    });
    expect(linkRes.status()).toBe(200);

    const addEmp2 = await page.request.post('/api/rpc/hr/payroll/employees/add', {
      headers: {
        authorization: `Bearer ${token}`,
        'x-ludy-org': slug,
        'content-type': 'application/json',
      },
      data: {
        json: {
          displayName: 'Trần Văn Giữa Năm',
          employment: {
            effectiveFrom: `${currentYear}-07-01`,
            contractType: 'fixed_term',
            termMonths: 12,
            region: 'I',
            baseWage: '15000000',
          },
        },
      },
    });
    expect(addEmp2.status()).toBe(200);
  });

  await test.step('employee submits single-income attestation and downloads 08/UQ-QTT-TNCN PDF on /hr/my', async () => {
    await page.goto(`/o/${slug}/hr/my`);
    await page.getByTestId('hr-my-tab-pay').click();
    const selfCard = page.getByTestId('hr-my-pit-authorization-card');
    await expect(selfCard).toBeVisible();

    await selfCard.getByTestId('hr-my-pit-attestation').selectOption('single');
    await selfCard.getByTestId('hr-my-pit-note').fill('Chỉ có thu nhập một nơi tại công ty');
    await selfCard.getByTestId('hr-my-pit-submit').click();

    await expect(selfCard.getByTestId('hr-my-pit-submitted-notice')).toBeVisible();
    await expect(selfCard.getByTestId('hr-my-pit-auth-status')).toHaveText(/đã cam kết/i);

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      selfCard.getByTestId('hr-my-pit-download-pdf').click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^08-uq-qtt-tncn-\d{4}-.+\.pdf$/);
  });

  await test.step('owner syncs checklist, runs Ly summary (AI off), confirms authorization, and marks 03/TNCN on /hr/declarations', async () => {
    await page.goto(`/o/${slug}/hr/declarations`);
    const panel = page.getByTestId('hr-pit-finalization-panel');
    await expect(panel).toBeVisible();

    await panel.getByTestId('hr-pit-sync').click();
    const rows = panel.getByTestId('hr-pit-finalization-row');
    await expect(rows).toHaveCount(2);

    const emp1Row = rows.filter({ hasText: 'Nguyễn Thị Quyết Toán' });
    const emp2Row = rows.filter({ hasText: 'Trần Văn Giữa Năm' });
    await expect(emp1Row.getByTestId('hr-pit-row-auth-status')).toHaveText(/đã cam kết/i);
    await expect(emp2Row.getByTestId('hr-pit-row-auth-status')).toHaveText(/không áp dụng/i);

    await panel.getByTestId('hr-pit-ly-summary-btn').click();
    const lyCard = panel.getByTestId('hr-pit-ly-summary-card');
    await expect(lyCard).toBeVisible();
    await expect(lyCard).toContainText(String(currentYear));

    const [adminDownload] = await Promise.all([
      page.waitForEvent('download'),
      emp1Row.getByTestId('hr-pit-download-pdf').click(),
    ]);
    expect(adminDownload.suggestedFilename()).toMatch(/^08-uq-qtt-tncn-\d{4}-.+\.pdf$/);

    await emp1Row.getByTestId('hr-pit-confirm-authorized').click();
    await expect(emp1Row.getByTestId('hr-pit-row-auth-status')).toHaveText(/đã ủy quyền/i);

    await emp2Row.getByTestId('hr-pit-cert03-ref-input').fill(`CT-${currentYear}-001`);
    await emp2Row.getByTestId('hr-pit-toggle-cert03').click();
    await expect(emp2Row.getByTestId('hr-pit-row-cert03-badge')).toContainText(`CT-${currentYear}-001`);
  });

  await test.step('employee detail reflects synced finalizationAuthorizedYears for 05/QTT-TNCN & 03/TNCN', async () => {
    await page.goto(`/o/${slug}/hr/employees`);
    await page.getByTestId('hr-employee-row').filter({ hasText: 'Nguyễn Thị Quyết Toán' }).getByTestId('hr-employee-open').click();
    const detail = page.getByTestId('hr-employee-detail');
    const authorized = detail.getByTestId('hr-employee-authorized').getByRole('checkbox');
    await expect(authorized).toBeChecked();
  });
});
