// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Email campaign subject A/B testing pure domain helpers (#8769):
// content hashing across Variant B fields, dual-variant linting, deterministic domain-stratified split,
// and privacy-respecting winner evaluation (opt-in clicks vs delivered fallback, deterministic tie-break to A).
import { describe, expect, it } from 'vitest';
import type { EmailBlock } from '@ludy/kernel-contract';
import {
  campaignContentHash,
  evaluateAbTestWinner,
  lintEmailCampaign,
  normalizeCampaignSubject,
  splitAbTestRecipients,
} from '../src/domain/campaigns.ts';

const SAMPLE_BLOCKS: EmailBlock[] = [
  { type: 'heading', level: 2, text: 'Tin mới cho {{recipient_name}}' },
  { type: 'text', text: 'Nội dung bản tin từ {{org_name}}.' },
  { type: 'button', label: 'Xem chi tiết', url: 'https://ludy.vn/promo' },
];

describe('Email campaign A/B content hashing & dual-variant linting (#8769)', () => {
  const baseInput = {
    topicId: '11111111-1111-4111-8111-111111111111',
    audienceId: '22222222-2222-4222-8222-222222222222',
    locale: 'vi' as const,
    fromLocalPart: 'news',
    replyTo: 'hello@shop.example',
    subject: '[QC] Tiêu đề bản A',
    preheader: 'Xem trước bản A',
    blocks: SAMPLE_BLOCKS,
  };

  it('keeps non-A/B hash stable and changes hash when any Variant B field changes', () => {
    const plain = campaignContentHash(baseInput);
    const plainExplicitFalse = campaignContentHash({ ...baseInput, abEnabled: false });
    expect(plainExplicitFalse).toBe(plain);

    const abBase = campaignContentHash({
      ...baseInput,
      abEnabled: true,
      abSubjectB: '[QC] Tiêu đề bản B',
      abPreheaderB: 'Xem trước bản B',
      abSplitPercent: 20,
      abWaitHours: 4,
      abWinnerMetric: 'clicks',
    });
    expect(abBase).not.toBe(plain);

    const diffSubjectB = campaignContentHash({
      ...baseInput,
      abEnabled: true,
      abSubjectB: '[QC] Tiêu đề bản B khác',
      abPreheaderB: 'Xem trước bản B',
      abSplitPercent: 20,
      abWaitHours: 4,
      abWinnerMetric: 'clicks',
    });
    const diffPreheaderB = campaignContentHash({
      ...baseInput,
      abEnabled: true,
      abSubjectB: '[QC] Tiêu đề bản B',
      abPreheaderB: 'Xem trước khác',
      abSplitPercent: 20,
      abWaitHours: 4,
      abWinnerMetric: 'clicks',
    });
    const diffSplit = campaignContentHash({
      ...baseInput,
      abEnabled: true,
      abSubjectB: '[QC] Tiêu đề bản B',
      abPreheaderB: 'Xem trước bản B',
      abSplitPercent: 30,
      abWaitHours: 4,
      abWinnerMetric: 'clicks',
    });
    const diffWait = campaignContentHash({
      ...baseInput,
      abEnabled: true,
      abSubjectB: '[QC] Tiêu đề bản B',
      abPreheaderB: 'Xem trước bản B',
      abSplitPercent: 20,
      abWaitHours: 8,
      abWinnerMetric: 'clicks',
    });
    const diffMetric = campaignContentHash({
      ...baseInput,
      abEnabled: true,
      abSubjectB: '[QC] Tiêu đề bản B',
      abPreheaderB: 'Xem trước bản B',
      abSplitPercent: 20,
      abWaitHours: 4,
      abWinnerMetric: 'delivered',
    });

    expect(new Set([abBase, diffSubjectB, diffPreheaderB, diffSplit, diffWait, diffMetric]).size).toBe(6);
  });

  it('normalizes [QC] and runs deterministic lint checks on BOTH Subject A and Subject B', () => {
    expect(normalizeCampaignSubject('Ưu đãi B', true)).toBe('[QC] Ưu đãi B');
    expect(normalizeCampaignSubject('[qc] [QC] Ưu đãi B', true)).toBe('[QC] Ưu đãi B');

    const issues = lintEmailCampaign({
      subject: '[QC] Tiêu đề bản A hợp lệ',
      preheader: 'Xem trước hợp lệ',
      blocks: SAMPLE_BLOCKS,
      qcLabelEnabled: true,
      abEnabled: true,
      abSubjectB: 'GIẢM GIÁ KHỦNG {{unknown_field}} bit.ly/abc',
      abPreheaderB: 'Xem trước {{bad_tag',
    });

    expect(issues.some((i) => i.path === 'abSubjectB' && i.code === 'MISSING_QC_LABEL' && i.severity === 'error')).toBe(true);
    expect(issues.some((i) => i.path === 'abSubjectB' && i.code === 'UNKNOWN_MERGE_FIELD' && i.severity === 'error')).toBe(true);
    expect(issues.some((i) => i.path === 'abSubjectB' && i.code === 'LINK_SHORTENER' && i.severity === 'warning')).toBe(true);
    expect(issues.some((i) => i.path === 'abPreheaderB' && i.code === 'MALFORMED_MERGE_FIELD' && i.severity === 'error')).toBe(true);

    const capsIssues = lintEmailCampaign({
      subject: '[QC] Tiêu đề bản A hợp lệ',
      preheader: 'Xem trước hợp lệ',
      blocks: SAMPLE_BLOCKS,
      qcLabelEnabled: true,
      abEnabled: true,
      abSubjectB: '[QC] GIẢM GIÁ KHỦNG NGAY HÔM NAY',
    });
    expect(capsIssues.some((i) => i.path === 'abSubjectB' && i.code === 'ALL_CAPS_SUBJECT' && i.severity === 'warning')).toBe(true);

    const cleanIssues = lintEmailCampaign({
      subject: '[QC] Tiêu đề bản A hợp lệ',
      preheader: 'Xem trước A',
      blocks: SAMPLE_BLOCKS,
      qcLabelEnabled: true,
      abEnabled: true,
      abSubjectB: '[QC] Tiêu đề bản B dành cho {{recipient_name}}',
      abPreheaderB: 'Xem trước B từ {{org_name}}',
    });
    expect(cleanIssues.filter((i) => i.severity === 'error')).toEqual([]);
  });
});

describe('splitAbTestRecipients deterministic domain-stratified split (#8769)', () => {
  const makeCandidates = (count: number) =>
    Array.from({ length: count }, (_, idx) => ({
      contactPointId: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
      email: `user${idx + 1}@${idx % 2 === 0 ? 'gmail.com' : 'company.vn'}`,
    }));

  it('refuses audiences with fewer than 20 eligible recipients', () => {
    const res = splitAbTestRecipients('camp-1', makeCandidates(19), 20);
    expect(res).toEqual({
      ok: false,
      code: 'CAMPAIGN_AB_MIN_RECIPIENTS',
      minRequired: 20,
      actual: 19,
    });
  });

  it('splits evenly into A and B test buckets and holds remainder deterministically with domain stratification', () => {
    const candidates = makeCandidates(40);
    const first = splitAbTestRecipients('camp-abc', candidates, 20);
    const second = splitAbTestRecipients('camp-abc', [...candidates].reverse(), 20);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(first.testACount).toBe(4);
    expect(first.testBCount).toBe(4);
    expect(first.remainderCount).toBe(32);

    const mapOf = (res: typeof first) =>
      new Map(res.assignments.map((a) => [a.item.contactPointId, `${a.abPhase}:${a.abVariant ?? ''}`]));
    expect(mapOf(first)).toEqual(mapOf(second));

    const testA = first.assignments.filter((a) => a.abPhase === 'test' && a.abVariant === 'A');
    const testB = first.assignments.filter((a) => a.abPhase === 'test' && a.abVariant === 'B');
    const rem = first.assignments.filter((a) => a.abPhase === 'remainder');
    expect(testA).toHaveLength(4);
    expect(testB).toHaveLength(4);
    expect(rem).toHaveLength(32);
    expect(rem.every((r) => r.abVariant === null)).toBe(true);

    // Stratification ensures BOTH Variant A and Variant B independently get a balanced domain mix (even on 2 domains).
    const testADomains = new Set(testA.map((a) => a.item.email.split('@')[1]));
    const testBDomains = new Set(testB.map((a) => a.item.email.split('@')[1]));
    expect(testADomains).toEqual(new Set(['gmail.com', 'company.vn']));
    expect(testBDomains).toEqual(new Set(['gmail.com', 'company.vn']));
  });
});

describe('evaluateAbTestWinner deterministic privacy-respecting selection (#8769)', () => {
  it('picks higher click rate when click tracking is enabled and metric is clicks', () => {
    expect(
      evaluateAbTestWinner({
        metric: 'clicks',
        clickTrackingEnabled: true,
        variantA: { sent: 10, delivered: 10, clicked: 2 },
        variantB: { sent: 10, delivered: 10, clicked: 5 },
      }),
    ).toEqual({ winner: 'B', winnerCode: 'higher_click_rate', metricUsed: 'clicks' });

    expect(
      evaluateAbTestWinner({
        metric: 'clicks',
        clickTrackingEnabled: true,
        variantA: { sent: 10, delivered: 10, clicked: 4 },
        variantB: { sent: 10, delivered: 10, clicked: 1 },
      }),
    ).toEqual({ winner: 'A', winnerCode: 'higher_click_rate', metricUsed: 'clicks' });
  });

  it('falls back to delivered rate on click tie and defaults to A on full tie', () => {
    expect(
      evaluateAbTestWinner({
        metric: 'clicks',
        clickTrackingEnabled: true,
        variantA: { sent: 10, delivered: 8, clicked: 0 },
        variantB: { sent: 10, delivered: 10, clicked: 0 },
      }),
    ).toEqual({ winner: 'B', winnerCode: 'click_tie_fallback_delivered_rate', metricUsed: 'delivered' });

    expect(
      evaluateAbTestWinner({
        metric: 'clicks',
        clickTrackingEnabled: true,
        variantA: { sent: 10, delivered: 10, clicked: 3 },
        variantB: { sent: 10, delivered: 10, clicked: 3 },
      }),
    ).toEqual({ winner: 'A', winnerCode: 'tie_default_a', metricUsed: 'clicks' });
  });

  it('ignores clicks when click tracking is disabled (PDPL default) and uses delivered rate', () => {
    expect(
      evaluateAbTestWinner({
        metric: 'clicks',
        clickTrackingEnabled: false,
        variantA: { sent: 10, delivered: 9, clicked: 0 },
        variantB: { sent: 10, delivered: 10, clicked: 99 },
      }),
    ).toEqual({ winner: 'B', winnerCode: 'click_tracking_off_delivered_rate', metricUsed: 'delivered' });

    expect(
      evaluateAbTestWinner({
        metric: 'clicks',
        clickTrackingEnabled: false,
        variantA: { sent: 10, delivered: 10, clicked: 0 },
        variantB: { sent: 10, delivered: 10, clicked: 5 },
      }),
    ).toEqual({ winner: 'A', winnerCode: 'click_tracking_off_tie_default_a', metricUsed: 'delivered' });
  });

  it('uses delivered rate directly when metric is delivered and handles zero sent safely', () => {
    expect(
      evaluateAbTestWinner({
        metric: 'delivered',
        clickTrackingEnabled: true,
        variantA: { sent: 10, delivered: 7, clicked: 5 },
        variantB: { sent: 10, delivered: 9, clicked: 0 },
      }),
    ).toEqual({ winner: 'B', winnerCode: 'higher_delivered_rate', metricUsed: 'delivered' });

    expect(
      evaluateAbTestWinner({
        metric: 'delivered',
        clickTrackingEnabled: false,
        variantA: { sent: 0, delivered: 0, clicked: 0 },
        variantB: { sent: 0, delivered: 0, clicked: 0 },
      }),
    ).toEqual({ winner: 'A', winnerCode: 'tie_default_a', metricUsed: 'delivered' });
  });
});
