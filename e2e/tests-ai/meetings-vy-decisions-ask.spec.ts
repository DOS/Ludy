// SPDX-License-Identifier: AGPL-3.0-only
// "Hỏi Vy về các quyết định" (Meetings #6257 slice 2, #6370, #6559) against the fake model:
// - Decision register tab shows MeetingDecisionsAsk with zero runs before submit;
// - submitting a question runs meetings.ask (via decisions.ask_lines), keeps the grounded cited sentence, drops ungrounded ones, and renders clickable meeting citation chips;
// - when all sentences fail grounding ([fake:bad]) or the model is down ([fake:down]), the box shows plain decision hits fallback.
import { expect, test } from '@playwright/test';
import { SCENARIO_TOKENS } from '../fake-model/fixtures.ts';
import { publishOutcome, runsOf, seedMeeting } from '../lib/meetings-seed.ts';
import { createOrg, newEmail, signInNewUser } from '../lib/session.ts';

test('decisions.ask_lines: Vy answers across published decisions with cited meeting chips and falls back to plain hits (#6257)', async ({ page }) => {
  test.setTimeout(180_000);
  const email = newEmail('meetings-decisions-ask');
  await signInNewUser(page, email);
  const slug = await createOrg(page, 'Công ty Hỏi Quyết Định');

  const discountMeeting = seedMeeting(slug, email, 'Họp chiết khấu khách cũ', { daysAgo: 2, visibility: 'org' });
  publishOutcome(discountMeeting, ['Chiết khấu 10% cho khách hàng lâu năm.'], []);

  const warrantyMeeting = seedMeeting(slug, email, 'Họp bảo trì thiết bị', { daysAgo: 1, visibility: 'org' });
  publishOutcome(warrantyMeeting, [`Bảo trì máy móc văn phòng trọn đời ${SCENARIO_TOKENS.bad}`], []);

  const shippingMeeting = seedMeeting(slug, email, 'Họp giao nhận nội thành', { daysAgo: 0, visibility: 'org' });
  publishOutcome(shippingMeeting, [`Vận chuyển nội thành miễn phí toàn quốc ${SCENARIO_TOKENS.down}`], []);

  await page.goto(`/o/${slug}/meetings`);
  await page.getByTestId('meetings-tab-decisions').click();
  const box = page.getByTestId('meeting-decisions-ask');
  await expect(box).toBeVisible();

  await test.step('opening the Quyết định tab runs nothing before submit', async () => {
    await expect(box.getByTestId('decision-ask-submit')).toBeVisible();
    await expect(page.getByTestId('decision-ask-answer')).toHaveCount(0);
    expect(runsOf(slug, 'meetings.ask')).toBe(0);
  });

  await test.step('asking about chiết khấu keeps the grounded sentence, drops 3 ungrounded ones, and links to the meeting', async () => {
    await box.getByLabel('Hỏi Vy về các quyết định').fill('Chiết khấu cho khách hàng lâu năm là bao nhiêu?');
    await box.getByTestId('decision-ask-submit').click();

    const answer = page.getByTestId('decision-ask-answer');
    await expect(answer).toBeVisible();
    const sentences = answer.getByTestId('decision-ask-sentence');
    await expect(sentences).toHaveCount(1);
    await expect(sentences.first()).toContainText('Đã chốt trong cuộc họp: Chiết khấu 10% cho khách hàng lâu năm.');
    await expect(answer).toContainText('Đã bỏ 3 câu vì không có quyết định nào được dẫn xác nhận.');
    await expect(answer).not.toContainText('999.000.000');
    await expect(answer).not.toContainText('example.com');
    expect(runsOf(slug, 'meetings.ask')).toBe(1);

    const chip = sentences.first().getByTestId('decision-ask-chip');
    await expect(chip).toContainText('Họp chiết khấu khách cũ');
    await expect(chip).toHaveAttribute('href', new RegExp(`/o/${slug}/meetings/${discountMeeting}$`));
  });

  await test.step('when every sentence is dropped ([fake:bad]), the box shows none + plain decision hits fallback', async () => {
    await box.getByLabel('Hỏi Vy về các quyết định').fill('Bảo trì máy móc văn phòng như thế nào?');
    await box.getByTestId('decision-ask-submit').click();

    const noneBox = page.getByTestId('decision-ask-none');
    await expect(noneBox).toBeVisible();
    await expect(noneBox).toContainText('Không thấy quyết định nào khớp trong các cuộc họp bạn được xem');
    await expect(noneBox.getByTestId('decision-ask-hit')).toHaveCount(1);
    await expect(noneBox.getByTestId('decision-ask-hit').first()).toContainText('Bảo trì máy móc văn phòng trọn đời');
    expect(runsOf(slug, 'meetings.ask')).toBe(2);
  });

  await test.step('when the model is down ([fake:down]), the box shows failure + plain decision hits fallback', async () => {
    await box.getByLabel('Hỏi Vy về các quyết định').fill('Vận chuyển nội thành miễn phí ra sao?');
    await box.getByTestId('decision-ask-submit').click();

    const failedBox = page.getByTestId('decision-ask-failed');
    await expect(failedBox).toBeVisible();
    await expect(failedBox).toContainText('Vy chưa trả lời được lần này.');
    await expect(failedBox.getByTestId('decision-ask-hit')).toHaveCount(1);
    await expect(failedBox.getByTestId('decision-ask-hit').first()).toContainText('Vận chuyển nội thành miễn phí toàn quốc');
    expect(runsOf(slug, 'meetings.ask')).toBe(3);
  });

  await test.step('clearing and clicking a meeting chip in a fresh answer navigates to the meeting', async () => {
    await box.getByTestId('decision-ask-clear').click();
    await box.getByLabel('Hỏi Vy về các quyết định').fill('Chiết khấu cho khách hàng lâu năm');
    await box.getByTestId('decision-ask-submit').click();
    const chip = page.getByTestId('decision-ask-chip').first();
    await expect(chip).toBeVisible();
    await chip.click();
    await expect(page).toHaveURL(new RegExp(`/o/${slug}/meetings/${discountMeeting}$`));
  });
});
