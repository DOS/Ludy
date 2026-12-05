// SPDX-License-Identifier: AGPL-3.0-only
// Word-fix Slice 2 (#6190, #6559) against the fake model:
// - after fixing one word on a draft transcript line, the recorder sees the Slice 1 exact offer, the Slice 2 Vy trigger (word-fix-ask-vy), and the owner/admin org glossary offer (word-fix-glossary-add);
// - clicking word-fix-ask-vy runs meetings.word_lookalikes once, drops hallucinated tokens, and lists look-alike cards with ALL checkboxes initially unticked;
// - ticking and applying one look-alike card updates only the ticked segment and leaves unticked look-alike segments untouched;
// - clicking word-fix-glossary-add saves the corrected word into ludy_meetings.glossary_term.
import { expect, test } from '@playwright/test';
import { SCENARIO_TOKENS } from '../fake-model/fixtures.ts';
import { sql } from '../lib/db.ts';
import { runsOf, seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const LINES = [
  { from: 0, to: 10, who: 'Hà', said: 'Crôp ra mắt hôm nay.' },
  { from: 10, to: 20, who: 'Nam', said: 'Crôp có hai bản.' },
  { from: 20, to: 30, who: 'Hà', said: 'Crốp đang được thử nghiệm.' },
  { from: 30, to: 40, who: 'Nam', said: 'Crộp cần kiểm tra thêm.' },
];

test('word-fix Slice 2: Vy suggests look-alike tokens unticked, applies chosen line only, and adds corrected word to glossary (#6190)', async ({ page }) => {
  test.setTimeout(180_000);
  const email = newEmail('meetings-word-lookalikes');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Công ty Sửa Từ Tương Tự');

  const meetingId = seedMeeting(slug, email, 'Họp sửa từ nghe nhầm', { segments: LINES });
  const stored = () =>
    sql<{ text: string; corrected: boolean }>(
      `SELECT text, corrected FROM ludy_meetings.transcript_segment WHERE meeting_id = :'id'::uuid ORDER BY start_seconds`,
      { id: meetingId },
    );
  const glossaryTerms = () =>
    sql<{ term: string }>(
      `SELECT g.term FROM ludy_meetings.glossary_term g JOIN ludy_kernel.tenant t ON t.org_id = g.org_id WHERE t.slug = :'slug' ORDER BY g.created_at`,
      { slug },
    );

  await page.goto(`/o/${slug}/meetings/${meetingId}`);
  await expect(page.getByTestId('transcript-line')).toHaveCount(LINES.length);

  await test.step('fixing one word on line 0 shows Slice 2 Vy trigger and glossary offer with zero runs before click', async () => {
    await page.getByRole('button', { name: 'Sửa dòng lúc 0:00' }).click();
    await page.getByLabel('Nội dung nói').fill('Crove ra mắt hôm nay.');
    await page.getByRole('button', { name: 'Lưu', exact: true }).click();

    await expect(page.getByTestId('word-fix')).toBeVisible();
    await expect(page.getByTestId('word-fix-vy')).toBeVisible();
    await expect(page.getByTestId('word-fix-ask-vy')).toHaveText('Nhờ Vy tìm từ nghe nhầm tương tự');
    await expect(page.getByTestId('word-fix-glossary-add')).toContainText('Thêm "Crove" vào bảng thuật ngữ');
    expect(runsOf(slug, 'meetings.word_lookalikes')).toBe(0);
    expect(glossaryTerms()).toEqual([]);
  });

  await test.step('clicking asks Vy once, drops hallucinated tokens, and lists look-alike lines unticked', async () => {
    await page.getByTestId('word-fix-ask-vy').click();
    const cards = page.getByTestId('word-fix-lookalike');
    await expect(cards).toHaveCount(2);
    await expect(cards.nth(0)).toContainText('Crốp');
    await expect(cards.nth(1)).toContainText('Crộp');
    await expect(page.getByText('TuKhongTonTai')).toHaveCount(0);
    expect(runsOf(slug, 'meetings.word_lookalikes')).toBe(1);

    const firstCard = cards.nth(0);
    await expect(firstCard.getByRole('checkbox')).not.toBeChecked();
    await expect(cards.nth(1).getByRole('checkbox')).not.toBeChecked();
    await expect(firstCard.getByRole('button', { name: /Sửa/ })).toBeDisabled();
  });

  await test.step('ticking and applying the first look-alike fixes only that line and keeps the unticked one unchanged', async () => {
    const firstCard = page.getByTestId('word-fix-lookalike').nth(0);
    await firstCard.getByRole('checkbox').click();
    await expect(firstCard.getByRole('checkbox')).toBeChecked();
    await firstCard.getByRole('button', { name: 'Sửa 1 dòng đã chọn' }).click();
    await expect(page.getByTestId('word-fix-lookalike-done')).toBeVisible();

    expect(stored()).toEqual([
      { text: 'Crove ra mắt hôm nay.', corrected: true },
      { text: 'Crôp có hai bản.', corrected: false },
      { text: 'Crove đang được thử nghiệm.', corrected: true },
      { text: 'Crộp cần kiểm tra thêm.', corrected: false },
    ]);
  });

  await test.step('adding "Crove" to the org glossary saves it to ludy_meetings.glossary_term', async () => {
    await page.getByTestId('word-fix-glossary-add').click();
    await expect(page.getByTestId('word-fix-glossary-done')).toContainText('Đã thêm "Crove" vào bảng thuật ngữ.');
    expect(glossaryTerms()).toEqual([{ term: 'Crove' }]);
  });

  await test.step('when a draft transcript holds [fake:bad], Vy reports no look-alikes found', async () => {
    const badMeeting = seedMeeting(slug, email, 'Họp sửa từ không có gợi ý', {
      segments: [
        { from: 0, to: 10, who: 'Hà', said: 'Crôp bắt đầu họp.' },
        { from: 10, to: 20, who: 'Nam', said: `Ghi chú kiểm tra ${SCENARIO_TOKENS.bad}` },
      ],
    });
    await page.goto(`/o/${slug}/meetings/${badMeeting}`);
    await page.getByRole('button', { name: 'Sửa dòng lúc 0:00' }).click();
    await page.getByLabel('Nội dung nói').fill('Crove bắt đầu họp.');
    await page.getByRole('button', { name: 'Lưu', exact: true }).click();
    await page.getByTestId('word-fix-ask-vy').click();
    await expect(page.getByTestId('word-fix-vy-none')).toContainText('Vy không tìm thấy từ nào khác giống lỗi nghe nhầm này.');
    expect(runsOf(slug, 'meetings.word_lookalikes')).toBe(2);
  });
});
