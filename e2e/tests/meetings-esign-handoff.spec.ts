// SPDX-License-Identifier: AGPL-3.0-only
// The minutes sent to eSign, end to end (Meetings #3811 ADR-0047, #4532, #8908): with the minutes shared, the recorder's "Ký xác nhận qua eSign" on the printable minutes page builds the minutes as a PDF,
// makes a signing envelope for them (a draft, named for the meeting and its day, of source kind meeting minutes) with the recorder and each person who reads the meeting as signers, and opens the envelope;
// back on the minutes page the envelope's status shows and the button is gone; when the shared minutes change after that the envelope is marked as made for other minutes and the button is back; and a
// colleague who only reads the meeting is never offered it. No AI is involved. The meeting and its shared rows are written straight to the database; the PDF is built and uploaded by the page. Its own users and org.
import { expect, test } from '@playwright/test';
import { exec, sql } from '../lib/db.ts';
import { signInColleague } from '../lib/meetings-members.ts';
import { publishOutcome, seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

const TITLE = 'Họp chốt giá quý bốn';

interface EnvelopeRow {
  id: string;
  title: string;
  status: string;
  source_kind: string;
}

const envelopesOf = (meetingId: string): EnvelopeRow[] =>
  sql<EnvelopeRow>(`SELECT id, title, status, source_kind FROM ludy_sign.envelope WHERE source_id = :'id'::uuid`, { id: meetingId });

test('the recorder sends the shared minutes to eSign, the envelope has the attendees as signers, it goes stale when the minutes change, and a reader cannot send (#3811, #4532)', async ({ browser, page }) => {
  test.setTimeout(180_000);
  const ownerEmail = newEmail('esign-handoff-owner');
  const lanEmail = newEmail('esign-handoff-lan');
  await signInNewUser(page, ownerEmail);
  const slug = await createOrg(page, 'Công ty Ký Biên Bản');
  const lanPage = await signInColleague(browser, slug, lanEmail);

  try {
    const meeting = seedMeeting(slug, ownerEmail, TITLE, { readers: [lanEmail], segments: [] });
    publishOutcome(meeting, ['Chốt giá mới cho quý bốn'], ['Gửi bảng giá cho khách A'], 'Lan');
    // The org setting "Ký biên bản họp" (#4703) is off by default: while it is off the server refuses a new minutes envelope, whatever the page shows.
    exec(`UPDATE ludy_kernel.tenant SET meeting_minutes_esign = true WHERE slug = :'slug'`, { slug });
    const minutesPage = `/${slug}/print/meeting-minutes/${meeting}`;
    let envelopeId = '';

    await test.step('with the minutes shared the recorder is offered the signature, and a click makes the envelope and opens it', async () => {
      await page.goto(minutesPage);
      const send = page.getByTestId('meeting-minutes-send-esign');
      await expect(send).toBeVisible({ timeout: 30_000 });
      await expect(send).toHaveText('Ký xác nhận qua eSign');
      expect(envelopesOf(meeting)).toEqual([]);
      await send.click();
      await expect(page).toHaveURL(new RegExp(`/${slug}/sign/envelopes/[^/]+$`), { timeout: 60_000 });
    });

    await test.step('the envelope is a draft of the meeting minutes, named for the meeting and its day', async () => {
      await expect.poll(() => envelopesOf(meeting).length, { timeout: 30_000 }).toBe(1);
      const [envelope] = envelopesOf(meeting) as [EnvelopeRow];
      envelopeId = envelope.id;
      expect(envelope.source_kind).toBe('meeting_minutes');
      expect(envelope.status).toBe('draft');
      expect(envelope.title).toMatch(new RegExp(`^Biên bản cuộc họp - ${TITLE} \\(\\d{1,2}/\\d{1,2}/\\d{4}\\)$`, 'u'));
      expect(page.url()).toContain(envelope.id);
    });

    await test.step('the recorder and the person who reads the meeting are its signers, the recorder first', async () => {
      const signers = sql<{ role_label: string; email: string | null; delivery_mode: string; routing_order: number }>(
        `SELECT role_label, email, delivery_mode, routing_order FROM ludy_sign.signer WHERE envelope_id = :'id'::uuid ORDER BY routing_order`,
        { id: envelopeId },
      );
      expect(signers.map((s) => s.role_label)).toEqual(['Người ghi biên bản', 'Người tham dự']);
      expect(signers.map((s) => s.email)).toEqual([ownerEmail.toLowerCase(), lanEmail.toLowerCase()]);
      expect(signers.map((s) => s.delivery_mode)).toEqual(['email', 'email']);
    });

    await test.step('back on the minutes page the envelope shows its status and the button is gone', async () => {
      await page.goto(minutesPage);
      const status = page.getByTestId('meeting-minutes-sign-status');
      await expect(status).toBeVisible({ timeout: 30_000 });
      await expect(status).toHaveAttribute('data-status', 'draft');
      await expect(status).toContainText('Nháp');
      await expect(status).not.toHaveAttribute('data-stale', 'true');
      await expect(page.getByTestId('meeting-minutes-send-esign')).toHaveCount(0);
    });

    await test.step('when the shared minutes change after that, the envelope is marked as made for other minutes and the button is back', async () => {
      exec(
        `UPDATE ludy_meetings.meeting_result SET decisions = :'decisions'::jsonb WHERE meeting_id = :'id'::uuid AND stage = 'published'`,
        { id: meeting, decisions: JSON.stringify(['Chốt giá mới cho quý bốn', 'Thêm quyết định sau khi gửi ký']) },
      );
      await page.reload();
      await expect(page.getByTestId('meeting-minutes-sign-status')).toHaveAttribute('data-stale', 'true', { timeout: 30_000 });
      await expect(page.getByTestId('meeting-minutes-send-esign')).toBeVisible();
    });

    await test.step('a colleague who only reads the meeting is not offered the signature', async () => {
      await lanPage.goto(minutesPage);
      await expect(lanPage.getByTestId('minutes-sheet')).toBeVisible();
      await expect(lanPage.getByTestId('minutes-action')).toHaveCount(1);
      // A reader reads the envelope of minutes shared with them: its status link shows once the sign read has come back, so the missing button below is not a page that has not rendered yet.
      await expect(lanPage.getByTestId('meeting-minutes-sign-status')).toBeVisible({ timeout: 30_000 });
      await expect(lanPage.getByTestId('meeting-minutes-send-esign')).toHaveCount(0);
    });
  } finally {
    await lanPage.close();
  }
});
