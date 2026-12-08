// SPDX-License-Identifier: AGPL-3.0-only
// The next step of a deal update against the action item whose due date it takes (#7185): a step that names one job and cites another loses the date, and the card can show the item the date comes from.
import { describe, expect, it } from 'vitest';
import { checkDealUpdate } from '../src/member-vy/index.ts';
import { stepTiesToItem } from '../src/member-vy/meeting-deal-update-step.ts';

const MINUTES = {
  dealTitle: 'Hợp đồng cà phê',
  stageName: 'Đàm phán',
  facts: {
    summary: 'Họp với chị Hoa về hợp đồng cà phê.',
    decisions: [] as string[],
    items: [
      { title: 'Gửi báo giá cho chị Hoa', who: 'Minh', when: 'thứ Sáu', whenDate: '2026-12-18' },
      { title: 'Ký hợp đồng', who: 'Lan', when: '20/12', whenDate: '2026-12-20' },
    ],
  },
};
const stepOf = (text: string, item: number | null) => checkDealUpdate(JSON.stringify({ nextStep: { text, item }, note: null }), MINUTES);

describe('a step and the item whose date it takes', () => {
  it('takes the date of the item the step is about, and names it', () => {
    const out = stepOf('Gửi báo giá cho chị Hoa', 1);
    expect(out.nextStep).toEqual({ text: 'Gửi báo giá cho chị Hoa', dueOn: '2026-12-18', itemNumber: 1, dueItemTitle: 'Gửi báo giá cho chị Hoa' });
    expect(out.dropped).toBe(0);
    // A paraphrase that holds most of the item's words is the same job.
    expect(stepOf('Soạn hợp đồng cho chị Hoa', 2).nextStep).toMatchObject({ dueOn: '2026-12-20', itemNumber: 2, dueItemTitle: 'Ký hợp đồng' });
  });

  it('refuses the date of an item the step is not about: the step stays, with no date and no item', () => {
    const wrong = stepOf('Gửi báo giá cho chị Hoa', 2);
    expect(wrong.nextStep).toEqual({ text: 'Gửi báo giá cho chị Hoa', dueOn: null, itemNumber: null, dueItemTitle: null });
    expect(wrong.dropped).toBe(0);
    // Hoa is in item 1's title, the one word the step shares with it, and item 2 is the one it names.
    expect(stepOf('Ký hợp đồng với chị Hoa', 1).nextStep).toMatchObject({ dueOn: null, itemNumber: null });
  });

  it('gives no date to a step with no item, as before', () => {
    expect(stepOf('Gọi lại cho chị Hoa', null).nextStep).toEqual({ text: 'Gọi lại cho chị Hoa', dueOn: null, itemNumber: null, dueItemTitle: null });
  });
});

describe('stepTiesToItem', () => {
  const items = [{ title: 'Gửi báo giá chính thức' }, { title: 'Ký hợp đồng' }, { title: 'Với khách' }];
  it('needs half of the key words of the title and no other title with more of them', () => {
    expect(stepTiesToItem('Gửi báo giá chính thức cho chị Lan', items, 0)).toBe(true);
    expect(stepTiesToItem('Gửi báo giá', items, 0)).toBe(true);
    expect(stepTiesToItem('Gửi hợp đồng', items, 0)).toBe(false);
    expect(stepTiesToItem('Ký hợp đồng và gửi báo giá', items, 1)).toBe(true);
    expect(stepTiesToItem('Gửi báo giá', items, 1)).toBe(false);
  });

  it('refuses a title of function words only, and an index off the list', () => {
    expect(stepTiesToItem('Gặp với khách', items, 2)).toBe(false);
    expect(stepTiesToItem('Gửi báo giá', items, 9)).toBe(false);
  });
});
