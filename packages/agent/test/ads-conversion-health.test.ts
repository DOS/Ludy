// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Uy's zero-PII outbound Ad Conversions API signal-health & EMQ advisor (#13108).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  analyzeAdsConversionHealthWithUy,
  buildAdsConversionHealthPrompt,
  buildDeterministicConversionHealthAdvice,
  validateAdsConversionHealthOutput,
  withAiScope,
  type AdsConversionHealthAdvisorInput,
  type AiConfig,
  type AiMeter,
} from '../src/index.ts';

const CONFIG: AiConfig = { baseURL: 'http://127.0.0.1:9', apiKey: 'test', model: 'test-model' };

const SAMPLE_INPUT: AdsConversionHealthAdvisorInput = {
  days: 30,
  language: 'vi',
  totalDestinations: 2,
  activeDestinations: 2,
  totalEvents: 100,
  sentEvents: 80,
  queuedEvents: 5,
  failedEvents: 5,
  skippedNoConsentEvents: 10,
  deliveryRatePct: '94.1',
  emailCoveragePct: '70.0',
  phoneCoveragePct: '50.0',
  clickIdCoveragePct: '30.0',
  emqScorePct: '54.0',
  destinations: [
    {
      label: 'Meta Pixel Main',
      platform: 'meta_capi',
      enabled: true,
      testMode: false,
      hasSecret: true,
      sentCount: 60,
      queuedCount: 2,
      failedCount: 5,
      skippedNoConsentCount: 8,
      deliveryRatePct: '92.3',
      emailCoveragePct: '70.0',
      phoneCoveragePct: '50.0',
      clickIdCoveragePct: '30.0',
      emqScorePct: '54.0',
      consecutiveFailures: 3,
    },
  ],
};

describe('ads.conversion_signal_health (Uy signal-health advisor, #13108)', () => {
  it('registers ads.conversion_signal_health in AI_FEATURES under ads', () => {
    expect(AI_FEATURES['ads.conversion_signal_health']).toBe('ads');
  });

  it('builds a zero-PII fenced prompt with untrusted data instructions', () => {
    const prompt = buildAdsConversionHealthPrompt(SAMPLE_INPUT);
    expect(prompt.system).toContain('untrusted data');
    expect(prompt.prompt).toContain('<<<');
    expect(prompt.prompt).toContain('>>>');
    expect(prompt.prompt).toContain('Meta Pixel Main');
    expect(prompt.prompt).toContain('54.0');
  });

  it('produces deterministic VI and EN advice with AI off', () => {
    const viAdvice = buildDeterministicConversionHealthAdvice(SAMPLE_INPUT);
    expect(viAdvice.summary).toContain('80');
    expect(viAdvice.summary).toContain('54.0%');
    expect(viAdvice.recommendations.length).toBeGreaterThanOrEqual(2);

    const enAdvice = buildDeterministicConversionHealthAdvice({ ...SAMPLE_INPUT, language: 'en' });
    expect(enAdvice.summary).toContain('80');
    expect(enAdvice.summary).toContain('54.0%');
    expect(enAdvice.recommendations.length).toBeGreaterThanOrEqual(2);

    const emptyAdvice = buildDeterministicConversionHealthAdvice({
      ...SAMPLE_INPUT,
      totalDestinations: 0,
      activeDestinations: 0,
      totalEvents: 0,
      sentEvents: 0,
      failedEvents: 0,
      skippedNoConsentEvents: 0,
      destinations: [],
    });
    expect(emptyAdvice.recommendations.length).toBeGreaterThanOrEqual(1);
  });

  it('accepts grounded output marked tainted: true and refuses invented figures, URLs, emails, or em dashes', () => {
    const ok = validateAdsConversionHealthOutput(
      {
        summary: 'Trong 30 ngày qua có 80 sự kiện gửi thành công (94.1%), điểm EMQ đạt 54.0%.',
        recommendations: [
          'Kiểm tra đích Meta Pixel Main vì có 3 lỗi liên tiếp.',
          'Bổ sung số điện thoại để tăng tỷ lệ khớp từ 50.0%.',
        ],
      },
      SAMPLE_INPUT,
    );
    expect(ok.kind).toBe('ok');
    if (ok.kind === 'ok') {
      expect(ok.advice.tainted).toBe(true);
    }

    const ungrounded = validateAdsConversionHealthOutput(
      {
        summary: 'Trong 30 ngày có 9999 sự kiện lỗi.',
        recommendations: ['Kiểm tra lại.'],
      },
      SAMPLE_INPUT,
    );
    expect(ungrounded).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    const withUrl = validateAdsConversionHealthOutput(
      {
        summary: 'Tỷ lệ gửi đạt 94.1%.',
        recommendations: ['Mở https://phish.example để cập nhật token.'],
      },
      SAMPLE_INPUT,
    );
    expect(withUrl).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    const withEmail = validateAdsConversionHealthOutput(
      {
        summary: 'Liên hệ support@evil.example để kiểm tra.',
        recommendations: ['Tỷ lệ đạt 94.1%.'],
      },
      SAMPLE_INPUT,
    );
    expect(withEmail).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
  });

  it('meters calls under ads.conversion_signal_health via injected generator', async () => {
    let meteredFeature = '';
    const meter: AiMeter = {
      admit: async (call) => {
        meteredFeature = call.feature;
      },
      record: async () => {},
      release: async () => {},
    };
    const res = await withAiScope({ orgId: 'org-test', meter }, () =>
      analyzeAdsConversionHealthWithUy(
        {
          config: CONFIG,
          generator: async () => ({
            output: {
              summary: 'Trong 30 ngày có 80 sự kiện đã gửi (94.1%) và EMQ đạt 54.0%.',
              recommendations: ['Xem lại đích Meta Pixel Main có 3 lỗi liên tiếp.'],
            },
            usage: { inputTokens: 15, outputTokens: 25 },
          }),
        },
        SAMPLE_INPUT,
      ),
    );
    expect(meteredFeature).toBe('ads.conversion_signal_health');
    expect(res.kind).toBe('ok');
  });
});
