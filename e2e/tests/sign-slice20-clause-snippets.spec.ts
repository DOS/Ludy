// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test, type Page } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

async function enableSignApp(page: Page, slug: string): Promise<void> {
  await page.goto(`/o/${slug}/settings/apps`);
  const signSwitch = page.getByTestId('org-app-sign').getByRole('switch');
  await expect(signSwitch).toBeVisible({ timeout: 20_000 });
  if (!(await signSwitch.isChecked())) {
    await signSwitch.click();
  }
  await expect(signSwitch).toBeChecked();
}

test('Slice 20: seed 6 SME clauses, create custom clause, and 1-click insert into ContractDrafterDialog', async ({
  page,
}) => {
  await signInNewUser(page, newEmail('sign-slice20'));
  const slug = await createOrg(page, `Sign Clause Lib ${Date.now()}`);
  await enableSignApp(page, slug);

  await page.goto(`/o/${slug}/sign/templates`);
  const panel = page.getByTestId('clause-library-panel');
  await expect(panel).toBeVisible({ timeout: 20_000 });

  // 1. Seed 6 SME starter clauses
  await page.getByTestId('clause-library-seed-btn').click();
  const list = page.getByTestId('clause-library-list');
  await expect(list).toBeVisible({ timeout: 15_000 });
  await expect(list.locator('[data-testid^="clause-library-item-"]')).toHaveCount(6, { timeout: 15_000 });

  // 2. Create a custom clause snippet
  const customTitle = 'Bảo hành SLA hỗ trợ 24/7';
  const customBody = 'Bên A cam kết phản hồi sự cố kỹ thuật trong vòng 02 giờ làm việc.';
  await page.getByTestId('clause-library-create-btn').click();
  await page.getByTestId('clause-snippet-title-input').fill(customTitle);
  await page.getByTestId('clause-snippet-category-select').selectOption('warranty');
  await page.getByTestId('clause-snippet-body-input').fill(customBody);
  await page.getByTestId('clause-snippet-submit-btn').click();

  await expect(list.getByText(customTitle)).toBeVisible({ timeout: 15_000 });
  await expect(list.locator('[data-testid^="clause-library-item-"]')).toHaveCount(7, { timeout: 15_000 });

  // 3. Open ContractDrafterDialog and 1-click insert the custom clause
  await page.getByTestId('sign-tpl-open-drafter-btn').click();
  const picker = page.getByTestId('drafter-clause-library-picker');
  await expect(picker).toBeVisible({ timeout: 15_000 });

  const insertBtn = picker.getByRole('button', { name: new RegExp(customTitle) });
  await expect(insertBtn).toBeVisible({ timeout: 15_000 });
  await insertBtn.click();

  const clauseCard = page.getByTestId('drafter-clause-item-0');
  await expect(clauseCard).toBeVisible({ timeout: 10_000 });
  await expect(clauseCard.locator('#drafter-clause-heading-0')).toHaveValue(customTitle);
  await expect(clauseCard.locator('#drafter-clause-body-0')).toHaveValue(customBody);
  await expect(page.getByTestId('drafter-save-clause-to-library-0')).toBeVisible();
});
