// SPDX-License-Identifier: AGPL-3.0-only
// Creative Studio pictures on the ad texts of an autopilot draft (#13638): which approved picture a brief is matched with (and that an unrelated or
// unapproved one never is), what the plan carries, and the picker each ad text shows.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { zAdsAdVariant, type AdsAdVariant, type AdsCreativeAssetView } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', () => ({
  orpc: {},
  queryClient: {},
  client: {},
  errorMessage: (e: unknown) => String(e),
  isStepUpRequired: () => false,
  fetchFile: () => Promise.resolve(new Blob()),
}));
vi.mock('../src/components/two-factor.tsx', () => ({ StepUpDialog: () => null }));

const { pictureFields, pictureMatch, picturesForBrief, sameAdTexts } = await import('../src/lib/ads-autopilot-pictures.ts');
const { AutopilotVariantPicture } = await import('../src/components/ads-autopilot-draft-builder.tsx');

const at = '2026-12-27T00:00:00.000Z';
const id = (n: number) => `11111111-2222-4333-8444-${String(n).padStart(12, '0')}`;
const BRIEF = 'Cà phê Arabica Đà Lạt rang mộc cho quán nhỏ, giảm giá 20% cuối tuần, giao nhanh trong ngày.';

const picture = (n: number, over: Partial<AdsCreativeAssetView> = {}): AdsCreativeAssetView => ({
  id: id(n),
  fileId: id(n + 100),
  filename: `anh-${n}.png`,
  contentType: 'image/png',
  imageWidth: 512,
  imageHeight: 512,
  aspectRatio: '1:1',
  headline: 'Cà phê rang mộc Đà Lạt',
  primaryText: 'Hương vị rang mộc.',
  cta: 'learn_more',
  copyVariants: [],
  promptSummary: 'Cà phê rang mộc Đà Lạt',
  origin: 'template',
  status: 'approved',
  styleProfileId: null,
  createdBy: 'u1',
  createdAt: at,
  updatedAt: at,
  ...over,
});

const text = (over: Partial<AdsAdVariant> = {}): AdsAdVariant => ({ headline: 'Cà phê mộc', primaryText: 'Rang mới mỗi ngày.', callToAction: 'learn_more', ...over });

describe('picturesForBrief', () => {
  it('gives every ad text the approved picture that matches', () => {
    expect(picturesForBrief(BRIEF, [picture(1)], 3)).toEqual([id(1), id(1), id(1)]);
  });

  it('takes matching pictures in turn, the best match first', () => {
    const partly = picture(2, { promptSummary: 'Cà phê rang mộc Buôn Mê' });
    expect(picturesForBrief(BRIEF, [partly, picture(1)], 3)).toEqual([id(1), id(2), id(1)]);
  });

  it('takes the approved logo copy in place of the picture it was made from, and only once it is approved (#14089)', () => {
    const copyVariants: AdsCreativeAssetView['copyVariants'] = [{ headline: 'Cà phê mộc', primaryText: 'Rang mới mỗi ngày.', callToAction: 'learn_more' }];
    const made = picture(1, { copyVariants });
    // Approving with another text chosen changes the headline of the copy, not its list of texts.
    const copy = picture(2, { copyVariants, origin: 'upload', filename: 'anh-1-logo.png', headline: 'Cà phê mộc' });
    const other = picture(3, { copyVariants: [{ ...copyVariants[0]!, headline: 'Quán cà phê' }] });
    expect(picturesForBrief(BRIEF, [made, copy], 2)).toEqual([id(2), id(2)]);
    expect(picturesForBrief(BRIEF, [made, { ...copy, status: 'draft' }], 2)).toEqual([id(1), id(1)]);
    // Another picture, or a library picture that is no logo copy, takes nothing out.
    expect(picturesForBrief(BRIEF, [made, copy, other], 2)).toEqual([id(2), id(3)]);
    expect(picturesForBrief(BRIEF, [made, { ...copy, filename: 'anh.png' }], 2)).toEqual([id(1), id(2)]);
  });

  it('never takes an unapproved or archived picture', () => {
    expect(picturesForBrief(BRIEF, [picture(1, { status: 'draft' }), picture(2, { status: 'archived' })], 2)).toEqual([null, null]);
  });

  it('does not match another product that shares only offer words and numbers', () => {
    const shoes = picture(1, { headline: 'Giày chạy bộ', promptSummary: 'Giày chạy bộ giảm giá 20% cuối tuần, giao nhanh trong ngày' });
    expect(pictureMatch(BRIEF, shoes)).toBe(0);
    expect(picturesForBrief(BRIEF, [shoes], 2)).toEqual([null, null]);
  });

  it('does not match two products that share one two-syllable word', () => {
    expect(pictureMatch('Áo chống nắng cho nữ', picture(1, { promptSummary: 'Kem chống nắng' }))).toBe(0);
    expect(pictureMatch('Quần áo thể thao cho nam', picture(1, { promptSummary: 'Giày thể thao' }))).toBe(0);
  });

  it('ignores the prefix the Studio puts on a template picture', () => {
    expect(pictureMatch('Cà phê mộc', picture(1, { promptSummary: 'Mẫu chuẩn (1:1): Cà phê mộc' }))).toBe(1);
  });

  it('reads the headline when the picture has no description, and composed and decomposed Vietnamese alike', () => {
    expect(pictureMatch(BRIEF.normalize('NFD'), picture(1, { promptSummary: '' }))).toBe(1);
  });

  it('leaves the texts without a picture when there is none', () => {
    expect(picturesForBrief(BRIEF, [], 2)).toEqual([null, null]);
    expect(picturesForBrief('', [picture(1)], 1)).toEqual([null]);
  });
});

describe('the plan of an ad text', () => {
  it('carries the picture with its own file, and nothing when there is no picture', () => {
    expect(zAdsAdVariant.parse({ ...text(), ...pictureFields(picture(1)) })).toEqual({ ...text(), creativeAssetId: id(1), mediaFileId: id(101) });
    expect(pictureFields(null)).toEqual({});
  });

  it('keeps the texts as drafted when only a picture was chosen, not when a text was edited', () => {
    expect(sameAdTexts([text()], [text({ ...pictureFields(picture(1)) })])).toBe(true);
    expect(sameAdTexts([text()], [text({ headline: 'Khác' })])).toBe(false);
    expect(sameAdTexts([text(), text()], [text()])).toBe(false);
  });
});

describe('AutopilotVariantPicture', () => {
  const render = (node: ReactNode, locale: 'vi' | 'en' = 'vi') =>
    renderToStaticMarkup(
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>,
    );
  const picker = (over: Partial<Parameters<typeof AutopilotVariantPicture>[0]> = {}) => (
    <AutopilotVariantPicture assets={[picture(1), picture(2, { status: 'draft', aspectRatio: '9:16' })]} loading={false} picture={null} auto={false} onPick={() => undefined} {...over} />
  );

  it('offers no picture and each picture of the org, with an unapproved one marked', () => {
    const html = render(picker());
    expect(html).toContain('Không dùng ảnh');
    expect(html).toContain('Cà phê rang mộc Đà Lạt (1:1)');
    expect(html).toContain('Cà phê rang mộc Đà Lạt (9:16, chưa duyệt)');
    expect(html).not.toContain('creative-preview-frame');
    expect(html).not.toContain('Ludy tự chọn');
  });

  it('shows the chosen picture, and says so when Ludy chose it', () => {
    expect(render(picker({ picture: picture(1), auto: true }))).toContain('Ludy tự chọn');
    const own = render(picker({ picture: picture(1), auto: false }), 'en');
    expect(own).toContain(`data-file-id="${id(101)}"`);
    expect(own).not.toContain('Ludy chose');
  });

  it('points to the Studio when there is no picture, but not while the list loads', () => {
    expect(render(picker({ assets: [] }))).toContain('Chưa có ảnh nào');
    expect(render(picker({ assets: [], loading: true }))).not.toContain('Chưa có ảnh nào');
  });
});
