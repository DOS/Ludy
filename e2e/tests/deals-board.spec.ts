// SPDX-License-Identifier: AGPL-3.0-only
// The deal board end to end (#2226, docs/plan/crm.md step K2): a member adds three deals, moves one with the stage menu
// and drags another to Won; the columns, the order and the sums are still there after a reload. A second member moving
// a card the first one already moved gets a refusal, not a silent overwrite.
import { expect, test, type Locator, type Page } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';
import { openApp } from '../lib/app-nav.ts';

test.use({ timezoneId: 'Asia/Ho_Chi_Minh' });

// A native drag: press on the card, move over the target in steps so the browser fires dragover on it, then release. A
// target scrolled out of the board is reached the way a person would: hold the card at the board's right edge, where it
// scrolls by itself, until the target is in view.
async function drag(page: Page, card: Locator, target: Locator, at?: { x: number; y: number }): Promise<void> {
  await card.scrollIntoViewIfNeeded();
  const from = await card.boundingBox();
  const area = await page.getByTestId('deal-board').boundingBox();
  if (!from || !area) throw new Error('drag: an element is not visible');
  await page.mouse.move(from.x + from.width / 2, from.y + 8);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 10, from.y + 20, { steps: 3 });
  for (let i = 0; i < 60; i++) {
    const box = await target.boundingBox();
    if (box && box.x >= area.x && box.x + box.width <= area.x + area.width) break;
    await page.mouse.move(area.x + area.width - 20 - (i % 2), from.y + 20, { steps: 2 });
    await page.waitForTimeout(40);
  }
  const to = await target.boundingBox();
  if (!to) throw new Error('drag: the target is not visible');
  await page.mouse.move(to.x + (at?.x ?? to.width / 2), to.y + (at?.y ?? to.height / 2), { steps: 10 });
  await page.mouse.up();
}

test('a member adds deals, moves them between stages and the board keeps its order after a reload', async ({ page }) => {
  const email = newEmail('deals');
  await page.goto('/');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Công ty Cơ Hội');
  // A contact to sell to; the contacts screen comes with a later step, so it is made as the stack's database owner.
  exec(`INSERT INTO ludy_kernel.party (org_id, name, kind) SELECT org_id, 'Khách hàng ABC', 'organization' FROM ludy_kernel.tenant WHERE slug = :'slug'`, { slug });

  await openApp(page, 'CRM');
  await page.getByRole('navigation', { name: 'Menu chính' }).getByRole('link', { name: 'Deals' }).click();
  await expect(page).toHaveURL(new RegExp(`/${slug}/deals$`));
  const board = page.getByTestId('deal-board');

  await test.step('an org with no deal sees one action and the customer import, not empty columns (#3647)', async () => {
    await expect(page.locator('main')).toHaveAttribute('data-full-bleed', 'true');
    await expect(page.getByText('Bảng chưa có deal nào.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Thêm deal' })).toHaveCount(1);
    await expect(page.getByRole('link', { name: 'Nhập khách hàng từ tệp' })).toBeVisible();
    await expect(board).toHaveCount(0);
    // Nothing else to press: no stage button in the header, and no filter bar over a board with nothing to filter.
    await expect(page.getByRole('button', { name: 'Giai đoạn' })).toHaveCount(0);
    await expect(page.getByRole('searchbox', { name: 'Tìm kiếm' })).toHaveCount(0);
  });

  const column = (name: string) => board.getByRole('region', { name });
  const titles = (name: string) => column(name).getByTestId('deal-card').getByTestId('deal-title').allTextContents();
  const moveCardByMenu = async (title: string, stage: string) => {
    await page.getByRole('button', { name: `Chuyển giai đoạn cho deal ${title}` }).click();
    await page.getByRole('menuitemradio', { name: stage, exact: true }).click();
  };

  await test.step('adds three deals, each in the first stage', async () => {
    for (const [title, amount] of [['Gói kế toán năm', '15000000'], ['Tư vấn thuế', '4000000'], ['Báo cáo tài chính', '9500000']] as const) {
      await page.getByRole('button', { name: 'Thêm deal' }).click();
      const form = page.getByRole('form', { name: 'Thêm deal' });
      await form.getByLabel('Tên deal').fill(title);
      await form.getByRole('searchbox', { name: 'Khách hàng' }).fill('ABC');
      await page.getByRole('button', { name: 'Khách hàng ABC' }).click();
      await form.getByLabel('Số tiền (VND)').fill(amount);
      await form.getByRole('button', { name: 'Tạo deal', exact: true }).click();
      await expect(column('Mới').getByTestId('deal-card').filter({ hasText: title })).toBeVisible();
    }
    expect(await titles('Mới')).toEqual(['Gói kế toán năm', 'Tư vấn thuế', 'Báo cáo tài chính']);
    await expect(column('Mới')).toContainText('3');
  });

  await test.step('full-bleed board shows separate stage columns with sticky footers and moves KPIs to Báo cáo tab (#10328)', async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(page.locator('main')).toHaveAttribute('data-full-bleed', 'true');
    await expect(page.getByTestId('deal-closed-cell')).toHaveCount(0);
    await expect(page.getByTestId('deal-board-forecast')).toHaveCount(0);
    await expect(page.getByTestId('deals-stat-strip')).toHaveCount(0);
    await expect(page.getByTestId('crm-sales-week-card')).toHaveCount(0);
    // Won and Lost are separate side-by-side columns, not stacked vertically.
    await column('Thua').scrollIntoViewIfNeeded();
    const wonBox = await column('Thắng').boundingBox();
    const lostBox = await column('Thua').boundingBox();
    expect(wonBox).not.toBeNull();
    expect(lostBox).not.toBeNull();
    expect(wonBox!.x).toBeLessThan(lostBox!.x);
    await expect(page.getByRole('heading', { level: 2, name: 'Thua' })).toBeVisible();
    await expect(page.getByTestId('deal-filter-button')).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByLabel('Phụ trách')).toBeVisible();
    await expect(page.getByTestId('deal-fields-button')).toBeVisible();
    await expect(page.getByLabel('Từ số tiền')).toHaveCount(0);
    // Analytics tab (#11029) holds the KPI strip, weighted forecast, pipeline by stage, and SalesWeekCard.
    await page.getByTestId('deals-analytics-tab').click();
    await expect(page.getByTestId('deals-analytics-panel')).toBeVisible();
    await expect(page.getByTestId('deals-stat-strip')).toBeVisible();
    await expect(page.getByTestId('deals-pipeline-by-stage')).toBeVisible();
    await expect(page.getByTestId('deals-forecast-by-month')).toBeVisible();
    await expect(page.getByTestId('crm-sales-week-card')).toBeVisible();
    await page.getByTestId('deals-overview-tab').click();
    await expect(board).toBeVisible();
  });

  await test.step('a card opens the dedicated 2-column Deal Detail page with breadcrumb, tabs and Apollo activity filters (#10329)', async () => {
    const open = column('Mới').getByTestId('deal-card').filter({ hasText: 'Tư vấn thuế' }).getByTestId('deal-card-open');
    await expect(column('Mới').getByTestId('deal-card').filter({ hasText: 'Tư vấn thuế' }).getByTestId('deal-card-owner')).toBeVisible();
    await open.click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/deals/[0-9a-f-]+$`));
    const detail = page.getByTestId('deal-detail-page');
    await expect(detail).toBeVisible();
    await expect(detail.getByTestId('deal-detail-breadcrumb')).toContainText('Deals');
    await expect(detail.getByRole('heading', { level: 1, name: 'Tư vấn thuế', exact: true })).toBeVisible();
    await expect(detail.getByTestId('deal-detail-properties')).toBeVisible();
    await detail.getByTestId('deal-tab-quotes').click();
    await expect(detail.getByRole('button', { name: 'Tạo báo giá' })).toBeVisible();
    await detail.getByTestId('deal-tab-activity').click();
    await expect(detail.getByTestId('timeline-filter-tasks')).toBeVisible();
    await detail.getByTestId('deal-tab-meetings').click();
    await expect(detail.getByRole('heading', { name: 'Lịch hẹn', exact: true })).toBeVisible();
    await detail.getByTestId('deal-detail-back-link').click();
    await expect(page).toHaveURL(new RegExp(`/${slug}/deals$`));
    await expect(board).toBeVisible();
  });

  await test.step('editing inline on the Deal Detail page saves the deal and reflects on the board', async () => {
    await column('Mới').getByTestId('deal-card').filter({ hasText: 'Tư vấn thuế' }).getByTestId('deal-card-open').click();
    await expect(page.getByTestId('deal-detail-page')).toBeVisible();
    await page.getByTestId('deal-inline-title-trigger').click();
    const form = page.getByTestId('deal-inline-title-form');
    await form.getByLabel('Tên deal').fill('Tư vấn thuế quý');
    await form.getByRole('button', { name: 'Lưu', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Tư vấn thuế quý', exact: true })).toBeVisible();
    // Put the name back for the steps below.
    await page.getByTestId('deal-inline-title-trigger').click();
    const again = page.getByTestId('deal-inline-title-form');
    await again.getByLabel('Tên deal').fill('Tư vấn thuế');
    await again.getByRole('button', { name: 'Lưu', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Tư vấn thuế', exact: true })).toBeVisible();
    await page.getByTestId('deal-detail-back-link').click();
    // The exact title: "Tư vấn thuế quý" also contains it, and the move below must run on the refreshed card, not on one whose version is behind.
    await expect(column('Mới').getByTestId('deal-title').filter({ hasText: /^Tư vấn thuế$/ })).toBeVisible();
  });

  await test.step('the stage menu moves a card to another column', async () => {
    await moveCardByMenu('Tư vấn thuế', 'Báo giá');
    await expect.poll(() => titles('Báo giá')).toEqual(['Tư vấn thuế']);
    expect(await titles('Mới')).toEqual(['Gói kế toán năm', 'Báo cáo tài chính']);
  });

  await test.step('dragging a card to Won closes it, and a card dragged before another takes its place', async () => {
    await page.waitForTimeout(300);
    await drag(page, column('Mới').getByTestId('deal-card').filter({ hasText: 'Gói kế toán năm' }), column('Thắng'));
    await expect.poll(() => titles('Thắng')).toEqual(['Gói kế toán năm']);
    await page.waitForTimeout(300);
    await drag(page, column('Mới').getByTestId('deal-card').filter({ hasText: 'Báo cáo tài chính' }), column('Báo giá').getByTestId('deal-card').filter({ hasText: 'Tư vấn thuế' }), { x: 20, y: 4 });
    await expect.poll(() => titles('Báo giá')).toEqual(['Báo cáo tài chính', 'Tư vấn thuế']);
  });

  await test.step('the order, the columns and the sums are the same after a reload', async () => {
    await page.reload();
    await expect.poll(() => titles('Báo giá')).toEqual(['Báo cáo tài chính', 'Tư vấn thuế']);
    expect(await titles('Thắng')).toEqual(['Gói kế toán năm']);
    expect(await titles('Mới')).toEqual([]);
    await expect(column('Báo giá')).toContainText('13.500.000');
    await expect(column('Thắng')).toContainText('15.000.000');
    const stored = sql<{ title: string; kind: string; closed: boolean }>(
      `SELECT d.title, s.kind, d.closed_at IS NOT NULL AS closed FROM ludy_crm.deal d JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id JOIN ludy_kernel.tenant t ON t.org_id = d.org_id WHERE t.slug = :'slug' ORDER BY d.title`,
      { slug },
    );
    expect(stored).toEqual([
      { title: 'Báo cáo tài chính', kind: 'open', closed: false },
      { title: 'Gói kế toán năm', kind: 'won', closed: true },
      { title: 'Tư vấn thuế', kind: 'open', closed: false },
    ]);
  });

  await test.step('a card moved elsewhere in the meantime is refused, and the board shows the real place', async () => {
    // Someone else moves the deal while this page missed the stream's hint (#3293: a write now sends one, so the trigger is off for this statement); this page still holds the old version.
    exec(`SET session_replication_role = replica;
       UPDATE ludy_crm.deal SET version = version + 1 WHERE title = 'Tư vấn thuế'`);
    await moveCardByMenu('Tư vấn thuế', 'Thương lượng');
    await expect(page.getByText('vừa được người khác sửa').first()).toBeVisible();
    await expect.poll(() => titles('Báo giá')).toContain('Tư vấn thuế');
  });

  await test.step('a card moved by someone else shows in its new column with no reload (the stream hint, #3293)', async () => {
    // A write by another member: the deal trigger sends the hint, the board reads again through its normal query, and the hint holds no title.
    exec(
      `UPDATE ludy_crm.deal d SET stage_id = (SELECT s.id FROM ludy_crm.pipeline_stage s WHERE s.org_id = d.org_id AND s.name = 'Thương lượng'), version = version + 1, updated_at = now()
       WHERE d.title = 'Báo cáo tài chính'`,
    );
    await expect.poll(() => titles('Thương lượng'), { timeout: 15_000 }).toEqual(['Báo cáo tài chính']);
    expect(await titles('Báo giá')).toEqual(['Tư vấn thuế']);
  });

  const expectStatusFilter = async (value: 'won' | 'lost') => {
    await page.getByTestId('deal-filter-button').click();
    await expect(page.getByLabel('Trạng thái', { exact: true })).toHaveValue(value);
    await page.keyboard.press('Escape');
  };

  await test.step('a deal won more than 30 days ago is off the board, and "Xem tất cả" in Thắng lists it (crm.md section 6)', async () => {
    exec(
      `SET session_replication_role = replica;
       UPDATE ludy_crm.deal SET closed_at = now() - interval '45 days' WHERE title = 'Gói kế toán năm' AND org_id = (SELECT org_id FROM ludy_kernel.tenant WHERE slug = :'slug')`,
      { slug },
    );
    await page.reload();
    await expect(column('Thắng').getByTestId('deal-card')).toHaveCount(0);
    // Only the closed columns have the control.
    await expect(board.getByRole('button', { name: 'Xem tất cả' })).toHaveCount(2);
    await expect(column('Mới').getByRole('button', { name: /Xem tất cả/ })).toHaveCount(0);
    await column('Thắng').getByRole('button', { name: 'Xem tất cả deal ở giai đoạn Thắng trong danh sách' }).click();
    await expect(page.getByRole('tab', { name: 'Danh sách', selected: true })).toBeVisible();
    await expectStatusFilter('won');
    await expect(page.getByRole('table').getByText('Gói kế toán năm')).toBeVisible();
    await expect(page.getByRole('table').getByText('Tư vấn thuế')).toHaveCount(0);
  });

  await test.step('"Xem tất cả" with a saved view picked leaves the view unselected, so one click cannot overwrite it (#3489)', async () => {
    // Save the won filter as a view: its tab is the picked one.
    await page.getByRole('button', { name: 'Lưu thành chế độ xem' }).click();
    const form = page.getByRole('form', { name: 'Lưu thành chế độ xem' });
    await form.getByLabel('Tên chế độ xem').fill('Cơ hội thắng');
    await form.getByRole('button', { name: 'Lưu', exact: true }).click();
    await expect(page.getByRole('tab', { name: 'Cơ hội thắng', selected: true })).toBeVisible();
    // Back on the board, Thua's "Xem tất cả" replaces the filter: "Tất cả" is selected and nothing offers to save into the view.
    await page.getByRole('tab', { name: 'Bảng' }).click();
    await board.getByRole('button', { name: 'Xem tất cả deal ở giai đoạn Thua trong danh sách' }).click();
    await expectStatusFilter('lost');
    await expect(page.getByRole('tab', { name: 'Tất cả', exact: true, selected: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /Lưu thay đổi vào/ })).toHaveCount(0);
    // Picking the view still works.
    await page.getByRole('tab', { name: 'Cơ hội thắng' }).click();
    await expectStatusFilter('won');
  });

  await test.step('on a phone the board is one tab away and its Thua column opens the list of lost deals', async () => {
    await page.setViewportSize({ width: 375, height: 800 });
    await page.goto(`/${slug}/deals`);
    await page.getByRole('tab', { name: 'Bảng' }).click();
    await board.getByRole('button', { name: 'Xem tất cả deal ở giai đoạn Thua trong danh sách' }).click();
    await expect(page.getByRole('tab', { name: 'Danh sách', selected: true })).toBeVisible();
    await expectStatusFilter('lost');
  });
});
