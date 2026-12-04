// SPDX-License-Identifier: AGPL-3.0-only
// The place of the quote's link in a follow-up draft (#3114): the link takes the place when the person uses the text, and with no link the place leaves no trace for the customer.
import { describe, expect, it } from 'vitest';
import { CRM_FOLLOWUP_LINK_SLOT, fillCrmFollowupLink, holdsCrmFollowupLink } from '../src/crm-followup.ts';

const DRAFT = ['Chào Công ty Hoa Mai,', '', 'Bên mình nhắn hỏi thăm.', '', 'Báo giá số BG-2026-0042: tổng cộng 3.814.861 đồng.', `Xem báo giá: ${CRM_FOLLOWUP_LINK_SLOT}`, '', 'Rất mong phản hồi.'].join('\n');
const URL_ = 'https://app.example.test/-/quote#tok_en-1';

describe('the place of the quote link in a follow-up draft', () => {
  it('holds no figure and no address, so the draft checks read it as a plain word', () => {
    expect(CRM_FOLLOWUP_LINK_SLOT).not.toMatch(/[0-9./:@]/);
  });

  it('takes the link in every place it holds, and leaves a text with no place as it is', () => {
    expect(holdsCrmFollowupLink(DRAFT)).toBe(true);
    const filled = fillCrmFollowupLink(DRAFT, URL_);
    expect(filled).toContain(`Xem báo giá: ${URL_}`);
    expect(holdsCrmFollowupLink(filled)).toBe(false);
    expect(fillCrmFollowupLink(`${CRM_FOLLOWUP_LINK_SLOT} và ${CRM_FOLLOWUP_LINK_SLOT}`, URL_)).toBe(`${URL_} và ${URL_}`);
    expect(fillCrmFollowupLink('Chào chị', URL_)).toBe('Chào chị');
    expect(fillCrmFollowupLink('Chào chị', null)).toBe('Chào chị');
  });

  it('with no link, drops the line that held only the place or a label before it, and cuts the place from a line the person wrote around it', () => {
    const none = fillCrmFollowupLink(DRAFT, null);
    expect(none).not.toContain(CRM_FOLLOWUP_LINK_SLOT);
    expect(none).not.toContain('Xem báo giá:');
    expect(none).toContain('tổng cộng 3.814.861 đồng.');
    expect(none.split('\n')).toHaveLength(DRAFT.split('\n').length - 1);
    expect(fillCrmFollowupLink(`Mời chị mở ${CRM_FOLLOWUP_LINK_SLOT} để xem`, null)).toBe('Mời chị mở để xem');
    expect(fillCrmFollowupLink(`${CRM_FOLLOWUP_LINK_SLOT} để xem`, null)).toBe('để xem');
    expect(fillCrmFollowupLink(`  ${CRM_FOLLOWUP_LINK_SLOT}  `, null)).toBe('');
  });
});
