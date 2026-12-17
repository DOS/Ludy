// SPDX-License-Identifier: AGPL-3.0-only
// Helpers shared by the Social flow specs (social-flows.spec.ts and social-flows-board.spec.ts, split for the E2E shards in #9387):
// connecting sandbox channels, composing a post, and scheduling or publishing it on the offline sandbox channel.
import { expect, type Locator, type Page } from '@playwright/test';
import { exec } from './db.ts';
import { openApp } from './app-nav.ts';
import { connectSandboxChannel } from './social-channels.ts';

// From the org's first screen: connects one sandbox channel per name, and stays on the channels screen.
export async function connectSandbox(page: Page, ...names: string[]): Promise<void> {
  await openApp(page, 'Marketing');
  await page.getByRole('navigation', { name: 'Menu chính' }).getByRole('link', { name: 'Bài đăng', exact: true }).click();
  await page.getByRole('link', { name: 'Kết nối kênh' }).first().click();
  for (const name of names) {
    await connectSandboxChannel(page, name);
  }
}

// From the channels screen: opens the composer with the shared text filled in. With one channel it is chosen for
// you; with several, each named one is picked.
export async function compose(page: Page, body: string, channels: string[] = []): Promise<void> {
  await page.getByRole('link', { name: 'Về Bài đăng' }).click();
  await page.getByRole('link', { name: 'Soạn bài' }).first().click();
  await page.getByLabel('Nội dung chung').fill(body);
  for (const name of channels) {
    const pick = page.locator('button[aria-pressed]').filter({ hasText: name });
    await pick.click();
    await expect(pick).toHaveAttribute('aria-pressed', 'true');
  }
}

// A channel's card on the post screen: the one with that channel's name (the review panel names every channel too, but is
// no channel card).
export function channelCard(page: Page, name: string): Locator {
  return page.getByTestId('channel-card').filter({ hasText: name });
}

export const postIdOf = (page: Page) => new URL(page.url()).pathname.split('/').pop() ?? '';

// Submits the composed post, approves every channel, schedules them an hour from now and checks each card says so.
export async function submitApproveSchedule(page: Page, channels: string[]): Promise<void> {
  await page.getByRole('button', { name: 'Lưu và gửi duyệt' }).click();
  await expect(page).toHaveURL(/\/social\/[0-9a-f-]{36}$/);
  await page.getByRole('button', { name: 'Duyệt để lên lịch', exact: true }).click();
  await expect(page.getByText(`Lên lịch ${channels.length} kênh đã duyệt`)).toBeVisible();
  await page.getByRole('button', { name: 'Lên lịch', exact: true }).click();
  for (const name of channels) await expect(channelCard(page, name).getByText('Đã lên lịch', { exact: true })).toBeVisible();
}

// A post published to the sandbox: scheduled through the screens, then due now, so the worker's sweep publishes it.
// Returns the post's id.
export async function publishOnSandbox(page: Page, channel: string, body: string): Promise<string> {
  await connectSandbox(page, channel);
  await compose(page, body);
  await submitApproveSchedule(page, [channel]);
  const postId = postIdOf(page);
  exec(`UPDATE ludy_social.post_variant SET scheduled_at = now() - interval '1 second' WHERE post_id = :'post'`, { post: postId });
  await expect(channelCard(page, channel).getByText('Đã đăng', { exact: true })).toBeVisible({ timeout: 45_000 });
  return postId;
}
