// SPDX-License-Identifier: AGPL-3.0-only
// The chat recap of a published meeting, end to end (Meetings #8896, #8908): with AI off (the default stack has no model) the "Tóm tắt cho nhóm chat" dialog shows the list built in code from the PUBLISHED
// decisions and action items ("• title (owner, date)"), leaves out every row that carries a phone number, never shows a draft row, says when the list was cut, "Ngắn hơn" gives at most three lines, and
// "Sao chép" puts the lines on the clipboard. A colleague who reads the meeting gets the same published list, and a meeting with nothing published (or nothing left after the contact rule) has no button.
// There is no "Nhờ AI viết lại" button with AI off. The rows are written straight to the database. Its own users and org.
import { expect, test, type Page } from '@playwright/test';
import { signInColleague } from '../lib/meetings-members.ts';
import { storeOutcome, type OutcomeItem } from '../lib/meetings-outcome.ts';
import { seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const PUBLISHED_DECISIONS = ['Chốt giá mới cho quý bốn', 'Liên hệ anh Tuấn qua số 0912345678'];
const PUBLISHED_ITEMS: OutcomeItem[] = [
  { title: 'Gửi bảng giá cho khách A', who: 'Lan', when: 'thứ sáu' },
  { title: 'Họp lại với đối tác', who: 'Minh', when: 'thứ hai' },
  { title: 'Gọi lại số 0987654321 của khách', who: 'Hà', when: 'hôm nay' },
  { title: 'Soạn hợp đồng cho khách B', who: 'Hà', when: 'cuối tháng' },
  { title: 'Báo giá lô hàng thứ ba', who: 'Lan', when: 'tuần sau' },
  { title: 'Cập nhật bảng công nợ', who: 'Minh', when: 'thứ tư' },
  { title: 'Chuẩn bị quà cuối năm', who: 'Hà', when: 'tháng mười hai' },
];
// What the recap holds: the one decision with no phone number, then the six items with none; the recap shows six lines of the seven.
const LINES = [
  '• Chốt giá mới cho quý bốn',
  '• Gửi bảng giá cho khách A (Lan, thứ sáu)',
  '• Họp lại với đối tác (Minh, thứ hai)',
  '• Soạn hợp đồng cho khách B (Hà, cuối tháng)',
  '• Báo giá lô hàng thứ ba (Lan, tuần sau)',
  '• Cập nhật bảng công nợ (Minh, thứ tư)',
];
const DRAFT_DECISION = 'Nháp chưa công bố: giảm giá năm mươi phần trăm';
const DRAFT_ITEM = 'Việc nháp chưa duyệt của ban giám đốc';

async function openRecap(page: Page, slug: string, meetingId: string) {
  await page.goto(`/${slug}/meetings/${meetingId}`);
  await page.getByTestId('chat-recap-open').click();
  const body = page.getByTestId('chat-recap-body');
  await expect(body).toBeVisible();
  return body;
}

test('the chat recap is built in code from the published rows, leaves out phone numbers and drafts, shortens, copies, and shows the same to a reader (#8896)', async ({ browser, page }) => {
  test.setTimeout(180_000);
  const ownerEmail = newEmail('chat-recap-owner');
  const lanEmail = newEmail('chat-recap-lan');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Tóm Tắt Nhóm Chat');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);

  const meeting = seedMeeting(slug, ownerEmail, 'Họp chốt kế hoạch quý bốn', { visibility: 'org', segments: [] });
  storeOutcome(meeting, 'published', PUBLISHED_DECISIONS, PUBLISHED_ITEMS);
  storeOutcome(meeting, 'draft', [DRAFT_DECISION], [{ title: DRAFT_ITEM, who: 'Lan', when: 'thứ sáu' }]);
  // Nothing published yet, and a meeting whose only published row is a phone number: neither has anything to recap.
  const unpublished = seedMeeting(slug, ownerEmail, 'Họp chưa công bố', { segments: [] });
  storeOutcome(unpublished, 'draft', ['Quyết định còn ở bản nháp'], []);
  const onlyPhone = seedMeeting(slug, ownerEmail, 'Họp chỉ có số điện thoại', { segments: [] });
  storeOutcome(onlyPhone, 'published', ['Gọi anh Tuấn số 0912345678'], []);

  const body = await openRecap(page, slug, meeting);
  const editor = body.getByTestId('chat-recap-lines');

  await test.step('with AI off the dialog says the list is built in code, and offers no AI button', async () => {
    await expect(body.getByTestId('chat-recap-source')).toHaveText('Danh sách dựng sẵn từ biên bản đã công bố, không dùng AI.');
    await expect(body.getByTestId('chat-recap-ask')).toHaveCount(0);
    await expect(body.getByTestId('chat-recap-estimate')).toHaveCount(0);
  });

  await test.step('the list is the published decision then the published items, six lines of seven, with the cut said', async () => {
    await expect(editor).toHaveValue(LINES.join('\n'));
    await expect(body.getByTestId('chat-recap-cut')).toHaveText('Đang hiển thị 6 trên 7 mục; xem đủ trong biên bản.');
  });

  await test.step('no row with a phone number and no draft row is in the list', async () => {
    const text = (await editor.inputValue()).replace(/\s+/gu, ' ');
    for (const left of ['0912345678', '0987654321', 'Liên hệ anh Tuấn', 'Gọi lại số', DRAFT_DECISION, DRAFT_ITEM]) expect(text).not.toContain(left);
  });

  await test.step('"Ngắn hơn" gives three lines and says so; "Đầy đủ hơn" gives them back', async () => {
    const shorter = body.getByTestId('chat-recap-shorter');
    await expect(shorter).toHaveText('Ngắn hơn');
    await expect(shorter).toHaveAttribute('aria-pressed', 'false');
    await shorter.click();
    await expect(editor).toHaveValue(LINES.slice(0, 3).join('\n'));
    await expect(shorter).toHaveText('Đầy đủ hơn');
    await expect(shorter).toHaveAttribute('aria-pressed', 'true');
    await expect(body.getByTestId('chat-recap-cut')).toHaveText('Đang hiển thị 3 trên 7 mục; xem đủ trong biên bản.');
  });

  await test.step('"Sao chép tin nhắn" puts the three lines on the clipboard, one to a line', async () => {
    const copy = body.getByTestId('chat-recap-copy');
    await expect(copy).toHaveText('Sao chép tin nhắn');
    await copy.click();
    await expect(copy).toHaveText('Đã sao chép');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(LINES.slice(0, 3).join('\n'));
    // Another length is another text: the notice goes until it is copied again.
    await body.getByTestId('chat-recap-shorter').click();
    await expect(editor).toHaveValue(LINES.join('\n'));
    await expect(copy).toHaveText('Sao chép tin nhắn');
  });

  await test.step('a colleague who reads the meeting gets the same published list, and the copy works for her', async () => {
    const lanPage = await signInColleague(browser, slug, lanEmail);
    try {
      await lanPage.context().grantPermissions(['clipboard-read', 'clipboard-write']);
      const theirs = await openRecap(lanPage, slug, meeting);
      await expect(theirs.getByTestId('chat-recap-lines')).toHaveValue(LINES.join('\n'));
      await expect(theirs.getByTestId('chat-recap-source')).toHaveText('Danh sách dựng sẵn từ biên bản đã công bố, không dùng AI.');
      await expect(theirs.getByTestId('chat-recap-ask')).toHaveCount(0);
      await theirs.getByTestId('chat-recap-copy').click();
      await expect(theirs.getByTestId('chat-recap-copy')).toHaveText('Đã sao chép');
      expect(await lanPage.evaluate(() => navigator.clipboard.readText())).toBe(LINES.join('\n'));
      expect(await theirs.getByTestId('chat-recap-lines').inputValue()).not.toContain(DRAFT_DECISION);
    } finally {
      await lanPage.close();
    }
  });

  await test.step('a meeting with nothing published, or nothing left after the phone rule, has no recap button', async () => {
    // The button is only mounted once the minutes are published; the status read (which answers "empty") is waited for where it is made.
    await page.goto(`/${slug}/meetings/${unpublished}`);
    await expect(page.getByTestId('meeting-results')).toBeVisible();
    await expect(page.getByTestId('chat-recap-open')).toHaveCount(0);
    const answered = page.waitForResponse((r) => /chat[_-]?recap/i.test(r.url()));
    await page.goto(`/${slug}/meetings/${onlyPhone}`);
    // The status answer says why there is nothing to recap; the button is then absent, not merely not rendered yet.
    expect(await (await answered).text()).toContain('empty');
    await expect(page.getByTestId('meeting-results')).toBeVisible();
    await expect(page.getByTestId('chat-recap-open')).toHaveCount(0);
  });
});
