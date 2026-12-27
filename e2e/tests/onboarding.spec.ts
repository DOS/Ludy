// Onboarding a new organization (#6923): the form asks only for the organization name and its kind, then goes straight
// to the org overview. A second org is added from the top bar with a way back.
import { expect, test } from '@playwright/test';
import { sql } from '../lib/db.ts';
import { newEmail, signUp } from '../lib/session.ts';

test('creating an organization asks only for name and kind, then opens overview and lets the user add another', async ({ page }) => {
  const email = newEmail('onboard');
  await page.goto('/');
  await signUp(page, email);

  await test.step('validate the required name, verify removed fields are absent, and create the org', async () => {
    await expect(page.getByRole('heading', { name: 'Tạo tổ chức đầu tiên' })).toBeVisible();
    await expect(page.getByLabel('Mã số thuế (không bắt buộc)')).toHaveCount(0);
    await expect(page.getByLabel('Địa chỉ (không bắt buộc)')).toHaveCount(0);
    await expect(page.getByLabel('Email người cần mời (không bắt buộc)')).toHaveCount(0);

    // An empty name is refused on submit; the error sits under the field and is linked to it (#1515).
    const nameInput = page.getByLabel('Tên công ty hoặc hộ kinh doanh');
    const nameError = page.getByText('Hãy nhập tên công ty hoặc hộ kinh doanh.');
    await page.getByRole('button', { name: 'Tạo tổ chức' }).click();
    await expect(nameError).toBeVisible();
    await expect(nameInput).toHaveAttribute('aria-invalid', 'true');
    const describedBy = (await nameInput.getAttribute('aria-describedby')) ?? '';
    expect(describedBy).not.toBe('');
    await expect(page.locator(`[id="${describedBy}"]`)).toHaveText(/^Hãy nhập tên công ty hoặc hộ kinh doanh\./);
    await expect(nameInput).toHaveAccessibleDescription(/Hãy nhập tên công ty hoặc hộ kinh doanh\./);
    await expect(nameInput).toBeFocused();
    await expect(page).toHaveURL(/\/onboarding$/);

    await nameInput.fill('Công ty TNHH Khách hàng Một');
    await page.getByRole('button', { name: 'Tạo tổ chức' }).click();
    await expect(page).toHaveURL(/\/[^/]+\/vy$/);
  });

  const slug = new URL(page.url()).pathname.split('/')[1] ?? '';

  await test.step('the new org is persisted with its name', async () => {
    const [org] = sql<{ name: string }>("SELECT name FROM ludy_kernel.tenant WHERE slug = :'slug'", { slug });
    expect(org).toEqual({ name: 'Công ty TNHH Khách hàng Một' });
  });

  await test.step('the rail account menu opens the form again for the next organization, with a way back', async () => {
    const appRail = page.getByRole('navigation', { name: 'Ứng dụng' });
    await appRail.getByRole('button', { name: /^Tài khoản:/ }).click();
    await appRail.getByRole('button', { name: /^Tổ chức:/ }).click();
    await page.getByRole('menuitem', { name: 'Thêm tổ chức' }).click();
    await expect(page).toHaveURL(/\/onboarding$/);
    await expect(page.getByRole('heading', { name: 'Thêm tổ chức' })).toBeVisible();
    await page.getByRole('link', { name: 'Quay lại' }).click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/vy$`));
  });
});

// The type a new org picks (#4802): "Một mình tôi" is chosen by default and leaves Engage, Nhân sự and eSign off; "Có nhân viên" leaves every app on.
test('a new org picks its type: solo by default, or with staff', async ({ page }) => {
  await page.goto('/');
  await signUp(page, newEmail('kind'));
  await expect(page.getByRole('radio', { name: /^Một mình tôi/ })).toBeChecked();
  await expect(page.getByRole('radio', { name: /^Có nhân viên/ })).not.toBeChecked();
  // The radios are one group: the arrow keys move the choice.
  await page.getByRole('radio', { name: /^Một mình tôi/ }).focus();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('radio', { name: /^Có nhân viên/ })).toBeChecked();
  await page.keyboard.press('ArrowUp');
  await expect(page.getByRole('radio', { name: /^Một mình tôi/ })).toBeChecked();

  await page.getByLabel('Tên công ty hoặc hộ kinh doanh').fill('Cửa hàng Một Mình');
  await page.getByRole('button', { name: 'Tạo tổ chức' }).click();
  await expect(page).toHaveURL(/\/[^/]+\/vy$/);
  const soloSlug = new URL(page.url()).pathname.split('/')[1] ?? '';
  const [solo] = sql<{ apps_off: string }>("SELECT array_to_string(apps_off, ',') AS apps_off FROM ludy_kernel.tenant WHERE slug = :'slug'", { slug: soloSlug });
  expect(solo?.apps_off).toBe('ads,analytics,crm,email,hr,sign,social');

  await page.goto('/onboarding');
  await page.getByLabel('Tên công ty hoặc hộ kinh doanh').fill('Công ty Có Nhân Viên');
  await page.getByRole('radio', { name: /^Có nhân viên/ }).check();
  await page.getByRole('button', { name: 'Tạo tổ chức' }).click();
  await expect(page).toHaveURL(/\/[^/]+\/vy$/);
  const teamSlug = new URL(page.url()).pathname.split('/')[1] ?? '';
  const [team] = sql<{ apps_off: string }>("SELECT array_to_string(apps_off, ',') AS apps_off FROM ludy_kernel.tenant WHERE slug = :'slug'", { slug: teamSlug });
  expect(team?.apps_off).toBe('analytics');
});
