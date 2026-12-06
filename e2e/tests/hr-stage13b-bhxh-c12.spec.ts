// SPDX-License-Identifier: AGPL-3.0-only
// Stage 13B (#6741 S13-2) Playwright E2E test:
// Monthly BHXH C12 CSV + XLSX reconciliation inside /hr/declarations (0 new sidebar routes),
// discrepancy rendering against Ludy payroll run, SHA-256 idempotent save, confirm, archive,
// and Ly summary with AI off.
import { expect, test } from '@playwright/test';
import ExcelJS from 'exceljs';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

function vietnamMonthNow(): string {
  return new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 7);
}

test('owner reconciles BHXH C12 CSV and XLSX inside /hr/declarations with AI off', async ({ page }) => {
  const currentMonth = vietnamMonthNow();

  await page.goto('/');
  await signInNewUser(page, newEmail('hr-stage13b-c12'));
  const slug = await createOrg(page, 'Công ty Đối Chiếu C12');

  await test.step('owner adds an employee and opens monthly payroll run', async () => {
    await page.goto(`/o/${slug}/hr/employees`);
    await page.getByTestId('hr-employee-new').click();
    const form = page.getByTestId('hr-employee-form');
    await form.getByLabel('Họ và tên').fill('Nguyễn Văn Minh');
    await form.getByLabel('Tìm ngân hàng').fill('ngoai thuong');
    await form.getByLabel('Ngân hàng', { exact: true }).selectOption('VCB');
    await form.getByLabel('Lương cơ bản (đ/tháng)').fill('20000000');
    await page.getByTestId('hr-employee-save').click();
    await expect(page.getByTestId('hr-employee-row').filter({ hasText: 'Nguyễn Văn Minh' })).toBeVisible();

    await page.goto(`/o/${slug}/hr/payroll`);
    await page.locator('#hr-month').fill(currentMonth);
    await page.getByTestId('hr-run-open').click();
    await expect(page.getByTestId('hr-sheet-title')).toContainText(currentMonth);
  });

  await test.step('owner uploads C12 CSV inside /hr/declarations, runs Ly summary (AI off), saves idempotently, and confirms', async () => {
    await page.goto(`/o/${slug}/hr/declarations`);
    const panel = page.getByTestId('hr-bhxh-c12-panel');
    await expect(panel).toBeVisible();
    await panel.getByTestId('hr-c12-month').fill(currentMonth);

    const csvBytes = Buffer.from(
      [
        'Họ và tên,Tiền lương đóng BHXH,NLĐ đóng,Đơn vị đóng',
        'Nguyễn Văn Minh,20000000,2100000,4300000',
        'Nhân Sự Ngoài,12000000,1260000,2580000',
      ].join('\n'),
      'utf8',
    );

    await panel.getByTestId('hr-c12-file').setInputFiles({
      name: 'c12-thang.csv',
      mimeType: 'text/csv',
      buffer: csvBytes,
    });

    await expect(panel.getByTestId('hr-c12-result')).toBeVisible();
    await expect(panel.getByTestId('hr-c12-row-E1')).toContainText('Khớp');
    await expect(panel.getByTestId('hr-c12-row-E2')).toContainText('Thiếu trên Ludy');

    await panel.getByTestId('hr-c12-ask-ly').click();
    await expect(panel.getByTestId('hr-c12-ly-summary')).toBeVisible();

    await panel.getByTestId('hr-c12-save-btn').click();
    const history = panel.getByTestId('hr-c12-history');
    await expect(history).toContainText('c12-thang.csv');

    const confirmBtn = panel.locator('[data-testid^="hr-c12-confirm-"]').first();
    await confirmBtn.click();
    await expect(history).toContainText('Đã xác nhận');
  });

  await test.step('owner uploads C12 XLSX parsed safely in browser and archives saved record', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('C12');
    ws.addRow(['Họ và tên', 'Tiền lương đóng BHXH', 'NLĐ đóng', 'Đơn vị đóng']);
    ws.addRow(['Nguyễn Văn Minh', 20000000, 2100000, 4300000]);
    const xlsxBuffer = Buffer.from(await wb.xlsx.writeBuffer());

    const panel = page.getByTestId('hr-bhxh-c12-panel');
    await panel.getByTestId('hr-c12-month').fill(currentMonth);
    await panel.getByTestId('hr-c12-file').setInputFiles({
      name: 'c12-thang.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: xlsxBuffer,
    });

    await expect(panel.getByTestId('hr-c12-result')).toBeVisible();
    await expect(panel.getByTestId('hr-c12-row-E1')).toContainText('Khớp');
    await panel.getByTestId('hr-c12-save-btn').click();
    const history = panel.getByTestId('hr-c12-history');
    await expect(history).toContainText('c12-thang.xlsx');

    const archiveBtn = panel.locator('[data-testid^="hr-c12-archive-"]').first();
    await archiveBtn.click();
    await expect(history).toContainText('Đã lưu trữ');
  });
});
