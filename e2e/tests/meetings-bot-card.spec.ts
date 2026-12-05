// SPDX-License-Identifier: AGPL-3.0-only
// MeetingBotCard E2E coverage (#6083, ADR-0052 L4b-5):
// 1. Verifies the real e2e stack behavior with MEETINGS_BOT=off (default per Q8 gate): even when a bot_session row
//    exists in PostgreSQL, meetings.bot.status returns { enabled: false, session: null } and MeetingBotCard stays hidden.
// 2. Exercises the full MeetingBotCard browser UI flow (notice confirmation unblocking chunks, Zoom disclosure copy,
//    and Stop & Delete ConfirmDialog cancel/confirm transitions) by routing /api/rpc/meetings/bot/* on a real seeded meeting.
import { randomBytes, createHash, randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { exec } from '../lib/db.ts';
import { seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

test('hides MeetingBotCard on the real MEETINGS_BOT=off stack even when bot_session exists in DB (#6083)', async ({ page }) => {
  const email = newEmail('meetings-bot-off');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Công ty Bot Tắt');
  const meetingId = seedMeeting(slug, email, 'Họp kiểm tra công tắc bot');

  // Seed a claimed bot_session row directly in DB (ludy_meetings.bot_session is definer-only).
  const grantHash = createHash('sha256').update(randomBytes(32)).digest('hex');
  exec(
    `INSERT INTO ludy_meetings.bot_session (org_id, id, meeting_id, recorder_user_id, platform, grant_hash, status, expires_at, claimed_at)
     SELECT m.org_id, gen_random_uuid(), m.id, m.recorder_user_id, 'zoom', :'hash', 'claimed', now() + interval '10 minutes', now()
       FROM ludy_meetings.meeting m
      WHERE m.id = :'mid'::uuid`,
    { mid: meetingId, hash: grantHash },
  );

  const botStatusPromise = page.waitForResponse((res) => res.url().includes('/api/rpc/meetings/bot/status') && res.request().method() === 'POST');
  await page.goto(`/o/${slug}/meetings/${meetingId}`);
  const botStatusRes = await botStatusPromise;
  expect(botStatusRes.status()).toBe(200);
  const body = (await botStatusRes.json()) as { json?: { enabled: boolean; session: unknown } };
  expect(body.json).toEqual({ enabled: false, session: null });
  await expect(page.getByTestId('meeting-bot-card')).toHaveCount(0);
});

test('MeetingBotCard confirms in-call notice, updates chunk count, and runs Stop & Delete ConfirmDialog (#6083)', async ({ page }) => {
  const email = newEmail('meetings-bot-card');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Công ty Bot Dự Họp');
  const meetingId = seedMeeting(slug, email, 'Họp với Bot Zoom');
  const sessionId = randomUUID();
  const createdAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();

  const botState: {
    status: 'waiting' | 'claimed' | 'ended';
    noticeConfirmedAt: string | null;
    endedAt: string | null;
    captureOpen: boolean;
    captureLost: boolean;
    chunkCount: number;
  } = {
    status: 'claimed',
    noticeConfirmedAt: null,
    endedAt: null,
    captureOpen: true,
    captureLost: false,
    chunkCount: 0,
  };
  let confirmNoticeCalls = 0;
  let stopCalls = 0;

  await page.route('**/api/rpc/meetings/bot/status', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        json: {
          enabled: true,
          session: {
            sessionId,
            status: botState.status,
            createdAt,
            expiresAt,
            claimedAt: createdAt,
            noticeConfirmedAt: botState.noticeConfirmedAt,
            endedAt: botState.endedAt,
            captureOpen: botState.captureOpen,
            captureLost: botState.captureLost,
            chunkCount: botState.chunkCount,
          },
        },
      }),
    });
  });

  await page.route('**/api/rpc/meetings/bot/confirmNotice', async (route) => {
    const req = route.request().postDataJSON() as { json?: { meetingId?: string; confirmed?: boolean } } | null;
    expect(req?.json).toEqual({ meetingId, confirmed: true });
    confirmNoticeCalls += 1;
    const confirmedAt = new Date().toISOString();
    botState.noticeConfirmedAt = confirmedAt;
    // Once notice is confirmed, chunk capture unblocks and stored live chunks increment.
    botState.chunkCount = 2;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        json: {
          sessionId,
          meetingId,
          noticeConfirmedAt: confirmedAt,
        },
      }),
    });
  });

  await page.route('**/api/rpc/meetings/bot/stop', async (route) => {
    const req = route.request().postDataJSON() as { json?: { meetingId?: string } } | null;
    expect(req?.json).toEqual({ meetingId });
    stopCalls += 1;
    botState.status = 'ended';
    botState.captureOpen = false;
    botState.chunkCount = 0;
    botState.endedAt = new Date().toISOString();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        json: {
          meetingId,
          sessionId,
          stopped: true,
          chunksDiscarded: 2,
          liveLinesDeleted: 1,
        },
      }),
    });
  });

  await page.goto(`/o/${slug}/meetings/${meetingId}`);

  const card = page.getByTestId('meeting-bot-card');
  await expect(card).toBeVisible();
  await expect(card.getByTestId('meeting-bot-badge')).toHaveText('Đã kết nối');
  await expect(card.getByTestId('meeting-bot-notice-pending')).toBeVisible();
  await expect(card.getByTestId('meeting-bot-zoom-controls')).toBeVisible();
  await expect(card).toContainText('Số đoạn trực tiếp đang giữ: 0');

  await test.step('confirming in-call notice unlocks chunk storage and updates status', async () => {
    await card.getByTestId('meeting-bot-confirm-notice').click();
    expect(confirmNoticeCalls).toBe(1);
    await expect(card.getByTestId('meeting-bot-notice-pending')).toHaveCount(0);
    await expect(card.getByTestId('meeting-bot-notice-confirmed')).toBeVisible();
    await expect(card).toContainText('Số đoạn trực tiếp đang giữ: 2');
  });

  await test.step('Stop & Delete ConfirmDialog keeps session on Cancel and discards chunks/lines on Confirm', async () => {
    await card.getByTestId('meeting-bot-stop').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Dừng bot và xóa các đoạn đã ghi?');
    await dialog.getByRole('button', { name: 'Hủy', exact: true }).click();
    await expect(dialog).toBeHidden();
    expect(stopCalls).toBe(0);
    await expect(card.getByTestId('meeting-bot-badge')).toHaveText('Đã kết nối');

    await card.getByTestId('meeting-bot-stop').click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Dừng và xóa', exact: true }).click();
    expect(stopCalls).toBe(1);
    await expect(card.getByTestId('meeting-bot-stopped-summary')).toContainText('Đã dừng bot. Đã xóa 2 đoạn âm thanh trực tiếp và 1 dòng xem trước.');
    await expect(card.getByTestId('meeting-bot-badge')).toHaveText('Đã dừng');
    await expect(card.getByTestId('meeting-bot-stop')).toHaveCount(0);
  });
});
