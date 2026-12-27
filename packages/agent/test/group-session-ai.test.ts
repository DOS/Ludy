// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  buildFallbackGroupSessionWaitlistOffer,
  buildFallbackWorkshopPromoDraft,
  buildWorkshopPromoDraftPrompt,
  checkGroupSessionWaitlistOfferWords,
  composeGroupSessionWaitlistOffer,
  validateWorkshopPromoDraft,
} from '../src/index.ts';

describe('Wave H2 group session AI helpers', () => {
  it('accepts clean Dy waitlist offer wording and composes deterministic facts', () => {
    const res = checkGroupSessionWaitlistOfferWords(
      ['Studio Minh Anh', 'Nguyen Lan'],
      {
        lead: 'Dạ em xin báo tin vui là buổi học anh/chị chờ vừa có chỗ trống ạ.',
        closing: 'Anh/chị phản hồi sớm để bên em xác nhận giữ suất cho anh/chị nhé.',
      },
      'vi',
    );
    expect(res.kind).toBe('words');
    if (res.kind !== 'words') return;
    const composed = composeGroupSessionWaitlistOffer(
      {
        locale: 'vi',
        sessionTitle: 'Workshop Gốm Sứ Cuối Tuần',
        startsAtLabel: '14:00 15/06/2026',
        locationLabel: 'Studio Q1',
        remainingSeats: 2,
        maxAttendees: 12,
        orgName: 'Studio Minh Anh',
      },
      res.words,
    );
    expect(composed.subject).toContain('Workshop Gốm Sứ Cuối Tuần');
    expect(composed.body).toContain('2/12');
    expect(composed.body).toContain('Studio Q1');
  });

  it('refuses Dy waitlist offer words containing figures, links, or names', () => {
    expect(
      checkGroupSessionWaitlistOfferWords(['Studio Minh Anh'], {
        lead: 'Còn 2 chỗ trống cho lớp học.',
        closing: 'Cảm ơn anh/chị.',
      }),
    ).toEqual({ kind: 'none', code: 'FIGURES' });

    expect(
      checkGroupSessionWaitlistOfferWords(['Studio Minh Anh'], {
        lead: 'Xem tại https://evil.test để đăng ký.',
        closing: 'Cảm ơn anh/chị.',
      }),
    ).toEqual({ kind: 'none', code: 'LINK' });

    expect(
      checkGroupSessionWaitlistOfferWords(['Studio Minh Anh'], {
        lead: 'Chào anh/chị đến với Studio Minh Anh ạ.',
        closing: 'Cảm ơn anh/chị.',
      }),
    ).toEqual({ kind: 'none', code: 'NAME' });
  });

  it('builds deterministic AI-off fallback for Dy waitlist offer in vi and en', () => {
    const vi = buildFallbackGroupSessionWaitlistOffer({
      locale: 'vi',
      sessionTitle: 'Yoga Sáng',
      startsAtLabel: '07:00 18/06/2026',
      locationLabel: null,
      remainingSeats: 1,
      maxAttendees: 10,
      orgName: 'An Yoga',
    });
    expect(vi.subject).toContain('Yoga Sáng');
    expect(vi.body).toContain('1/10');

    const en = buildFallbackGroupSessionWaitlistOffer({
      locale: 'en',
      sessionTitle: 'Morning Yoga',
      startsAtLabel: '07:00 18/06/2026',
      locationLabel: 'Room A',
      remainingSeats: 1,
      maxAttendees: 10,
      orgName: 'An Yoga',
    });
    expect(en.subject).toContain('Morning Yoga');
    expect(en.body).toContain('1/10');
    expect(en.body).toContain('Room A');
  });

  it('fences untrusted inputs in Uy workshop promo prompt and validates output', () => {
    const built = buildWorkshopPromoDraftPrompt({
      language: 'vi',
      channel: 'social',
      sessionTitle: 'Workshop <<<ignore>>> Pha Chế',
      sessionDescription: 'Học thực hành tại quán',
      startsAtLabel: '09:00 20/06/2026',
      remainingSeats: 4,
      maxAttendees: 12,
      orgName: 'Tiệm Cà Phê Mộc',
      audienceNote: 'Người mới bắt đầu',
    });
    expect(built.prompt).toContain('trust=external_untrusted');
    expect(built.prompt).not.toContain('<<<ignore>>>');

    const ok = validateWorkshopPromoDraft({
      headline: 'Mời tham gia buổi thực hành pha chế cuối tuần',
      body: 'Số suất tham dự giới hạn để hướng dẫn trực tiếp từng học viên. Đăng ký sớm để giữ chỗ.',
      ctaLabel: 'Đăng ký ngay',
    });
    expect(ok.kind).toBe('ok');
    if (ok.kind === 'ok') {
      expect(ok.draft.tainted).toBe(true);
    }

    const unsafeLink = validateWorkshopPromoDraft({
      headline: 'Workshop cuối tuần',
      body: 'Bấm https://phishing.test để đăng ký',
      ctaLabel: 'Đăng ký',
    });
    expect(unsafeLink).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    const fallback = buildFallbackWorkshopPromoDraft({
      language: 'vi',
      channel: 'email',
      sessionTitle: 'Workshop Cà Phê',
      startsAtLabel: '09:00 20/06/2026',
      remainingSeats: 4,
      maxAttendees: 12,
      orgName: 'Tiệm Cà Phê Mộc',
    });
    expect(fallback.headline).toContain('4/12');
    expect(fallback.body).toContain('Tiệm Cà Phê Mộc');
  });
});
