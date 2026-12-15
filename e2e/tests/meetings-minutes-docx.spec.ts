// SPDX-License-Identifier: AGPL-3.0-only
// The minutes as a Word file, end to end (Meetings #4774, #8908): on the printable minutes page the recorder types the place and "Tải về Word (.docx)" saves a file named for the meeting and its date, built on the
// server from the PUBLISHED rows only (the company, the place, the summary, the decision, the action item with its due date), never a word of the draft rows that sit beside them. A colleague who reads the meeting
// gets the same file. A meeting with nothing published shows the draft stamp and offers no Word file. No AI is involved. The meetings and their rows are written straight to the database. Its own users and org.
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { docxParagraphs, docxParts } from '../lib/docx.ts';
import { signInColleague } from '../lib/meetings-members.ts';
import { storeOutcome } from '../lib/meetings-outcome.ts';
import { seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const COMPANY = 'Công ty Biên Bản Word';
const TITLE = 'Họp chốt kế hoạch quý bốn';
const SUMMARY = 'Cả nhóm thống nhất giá mới cho quý bốn';
const DECISION = 'Chốt giá mới cho quý bốn';
const ITEM = 'Gửi bảng giá cho khách A';
const DRAFT_SUMMARY = 'Bản nháp chưa chia sẻ về ngân sách';
const DRAFT_DECISION = 'Quyết định nháp chưa công bố';
const DRAFT_ITEM = 'Việc nháp chưa duyệt của ban giám đốc';
const PLACE = 'Phòng họp Hà Nội';

/** Types the place on the minutes page, saves the Word file and returns the text of its parts and the paragraphs of its document. */
async function saveWord(page: Page, slug: string, meetingId: string): Promise<{ filename: string; document: string; paragraphs: string[] }> {
  await page.goto(`/${slug}/print/meeting-minutes/${meetingId}`);
  await expect(page.getByTestId('minutes-sheet')).toBeVisible();
  await page.getByLabel('Địa điểm họp').fill(PLACE);
  await expect(page.getByTestId('minutes-place')).toHaveText(PLACE);
  const download = page.waitForEvent('download');
  await page.getByTestId('minutes-docx').click();
  const file = await download;
  const parts = docxParts(readFileSync(await file.path()));
  expect([...parts.keys()]).toEqual(expect.arrayContaining(['[Content_Types].xml', 'word/document.xml']));
  const document = parts.get('word/document.xml') ?? '';
  return { filename: file.suggestedFilename(), document, paragraphs: docxParagraphs(document) };
}

const holds = (paragraphs: readonly string[], text: string): boolean => paragraphs.some((p) => p.includes(text));

test('the recorder and a reader save the published minutes as a Word file with the typed place, and no draft row is in it (#4774)', async ({ browser, page }) => {
  test.setTimeout(150_000);
  const ownerEmail = newEmail('minutes-docx-owner');
  const lanEmail = newEmail('minutes-docx-lan');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, COMPANY);

  const meeting = seedMeeting(slug, ownerEmail, TITLE, { visibility: 'org', segments: [] });
  storeOutcome(meeting, 'published', [DECISION], [{ title: ITEM, who: 'Lan', when: 'thứ sáu', whenDate: '2027-01-15' }], SUMMARY);
  storeOutcome(meeting, 'draft', [DRAFT_DECISION], [{ title: DRAFT_ITEM, who: 'Lan', when: 'thứ hai' }], DRAFT_SUMMARY);
  const unpublished = seedMeeting(slug, ownerEmail, 'Họp chưa công bố', { segments: [] });
  storeOutcome(unpublished, 'draft', ['Quyết định còn ở bản nháp'], [], 'Tóm tắt còn ở bản nháp');

  const checkFile = (file: { filename: string; document: string; paragraphs: string[] }) => {
    expect(file.filename).toMatch(new RegExp(`^Biên bản họp - ${TITLE} - \\d{4}-\\d{2}-\\d{2}\\.docx$`, 'u'));
    expect(holds(file.paragraphs, COMPANY.toUpperCase())).toBe(true);
    for (const present of [PLACE, SUMMARY, DECISION, ITEM, '15/01/2027']) expect(holds(file.paragraphs, present), `the file holds "${present}"`).toBe(true);
    for (const absent of [DRAFT_SUMMARY, DRAFT_DECISION, DRAFT_ITEM]) expect(file.document, `the file leaves out "${absent}"`).not.toContain(absent);
  };

  await test.step('the recorder reads the published minutes on the page and saves them as a Word file', async () => {
    await page.goto(`/${slug}/print/meeting-minutes/${meeting}`);
    await expect(page.getByTestId('minutes-sheet')).toBeVisible();
    await expect(page.getByTestId('minutes-action')).toHaveCount(1);
    await expect(page.getByTestId('minutes-draft')).toHaveCount(0);
    checkFile(await saveWord(page, slug, meeting));
  });

  await test.step('a colleague who reads the meeting saves the same file', async () => {
    const lanPage = await signInColleague(browser, slug, lanEmail);
    try {
      checkFile(await saveWord(lanPage, slug, meeting));
    } finally {
      await lanPage.close();
    }
  });

  await test.step('a meeting with nothing published shows the draft stamp and offers no Word file', async () => {
    await page.goto(`/${slug}/print/meeting-minutes/${unpublished}`);
    await expect(page.getByTestId('minutes-draft')).toBeVisible();
    await expect(page.getByTestId('minutes-nothing')).toBeVisible();
    await expect(page.getByTestId('minutes-docx')).toHaveCount(0);
  });
});
