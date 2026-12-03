// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end test for the first-use read-only sample meeting (#6178):
// A fresh org sees the "Ví dụ" sample card (and 0 real meeting-rows), opens it, sees canned minutes/decisions/action items
// with disabled actions, removes it in one click, and confirms it never comes back after reload or direct navigation.
import { expect, test } from '@playwright/test';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

test('new org sees sample meeting on first use, opens it, removes it, and it stays gone (#6178)', async ({ page }) => {
  const email = newEmail('meetings-sample');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Công ty Họp Mẫu E2E');

  await test.step('empty Meetings list shows the clearly badged sample card and 0 real rows', async () => {
    await page.goto(`/o/${slug}/meetings`);
    const card = page.getByTestId('sample-meeting-card');
    await expect(card).toBeVisible();
    await expect(card.getByTestId('sample-meeting-badge')).toHaveText('Ví dụ');
    await expect(page.getByTestId('meeting-row')).toHaveCount(0);
  });

  await test.step('opening the sample shows canned Vietnamese minutes, decisions, action items, script, and disabled actions', async () => {
    await page.getByTestId('sample-meeting-open').click();
    await expect(page).toHaveURL(new RegExp(`/o/${slug}/meetings/sample$`));
    await expect(page.getByTestId('sample-meeting-badge')).toHaveText('Ví dụ');
    await expect(page.getByTestId('sample-meeting-notice')).toBeVisible();
    await expect(page.getByText('Minh (Giám đốc)').first()).toBeVisible();
    await expect(page.getByTestId('sample-action-create-task')).toBeDisabled();
    await expect(page.getByTestId('sample-action-send-followup')).toBeDisabled();
  });

  await test.step('removing the sample in one click returns to Meetings and it stays gone across reloads and direct visits', async () => {
    await page.getByTestId('sample-meeting-remove').click();
    await expect(page).toHaveURL(new RegExp(`/o/${slug}/meetings$`));
    await expect(page.getByTestId('sample-meeting-card')).toHaveCount(0);
    await expect(page.getByText('Chưa có cuộc họp nào được ghi lại.')).toBeVisible();

    await page.reload();
    await expect(page.getByText('Chưa có cuộc họp nào được ghi lại.')).toBeVisible();
    await expect(page.getByTestId('sample-meeting-card')).toHaveCount(0);

    await page.goto(`/o/${slug}/meetings/sample`);
    await expect(page.getByRole('heading', { level: 1, name: 'Cuộc họp ví dụ đã được bỏ' })).toBeVisible();
    await expect(page.getByText('Minh (Giám đốc)')).toHaveCount(0);
  });
});
