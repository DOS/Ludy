// SPDX-License-Identifier: AGPL-3.0-only
// Uy operational coworker Vietnamese commentary for Uy Autopilot actions (#13209, Wave K4):
// - Explains why a stop-loss pause, budget lower, lower-first rebalance, or escalation fired.
// - Reads strictly numeric telemetry and closed enums (never customer PII, campaign creative text, or secrets).
// - Runs through `metered('ads.autopilot_note', ...)` with zero tools and strict output validation
//   (rejecting ungrounded figures, URLs, emails, phones, HTML, em dashes, autonomous directives, or prompt leaks).
// - Always provides a 100% deterministic Vietnamese fallback when AI is off, paused, over budget, or refused.
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { draftFiguresOutside, draftLinksOutside } from './conversation.ts';
import { chatModel, type AiConfig } from './index.ts';
import {
  hasAddress,
  hasAutonomousActionDirective,
  hasInvisibleFormat,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  hasPromptTagOrFenceLeak,
  hasStealthControls,
  plainLine,
  stripInvisibleFormat,
  stripStealthControls,
} from './injection-guards.ts';
import { EMPTY_TOOLSET_HASH, hashPrompt, metered, type AiUsageSink } from './meter.ts';

export const ADS_AUTOPILOT_NOTE_MAX = 420;

export const zAdsAutopilotNoteAiOut = z.object({
  note: z.string().min(1).max(ADS_AUTOPILOT_NOTE_MAX),
});
export type AdsAutopilotNoteAiOut = z.infer<typeof zAdsAutopilotNoteAiOut>;

export type AdsAutopilotNoteActionKind =
  | 'auto_pause'
  | 'auto_budget_lower'
  | 'auto_rebalance'
  | 'escalate_cap_raise'
  | 'escalate_fatigue';

export type AdsAutopilotNoteReasonCode =
  | 'budget_cap_reached'
  | 'zero_result_bleeder'
  | 'cpa_stop_loss'
  | 'roas_stop_loss'
  | 'loser_to_winner_rebalance'
  | 'cap_constrained_winner'
  | 'creative_fatigue'
  | 'kill_switch_halt';

export interface AdsAutopilotNoteInput {
  actionKind: AdsAutopilotNoteActionKind;
  reasonCode: AdsAutopilotNoteReasonCode;
  spendDelta: string;
  currency: string;
  metricsSnapshot: Readonly<Record<string, unknown>>;
}

export interface AdsAutopilotNotePrompt {
  system: string;
  prompt: string;
}

export type AdsAutopilotNoteGenerator = (
  prompt: AdsAutopilotNotePrompt,
) => Promise<{
  output: AdsAutopilotNoteAiOut | null;
  usage: { inputTokens: number | undefined; outputTokens: number | undefined };
}>;

export type AdsAutopilotNoteCheckResult =
  | { kind: 'ok'; note: string; tainted: true }
  | { kind: 'refused'; code: 'EMPTY' | 'AI_OUTPUT_UNSAFE' };

function readSnapshotString(snapshot: Readonly<Record<string, unknown>>, key: string): string | null {
  const val = snapshot[key];
  if (typeof val === 'string' && val.trim().length > 0 && val.length <= 40) return val.trim();
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  return null;
}

const ALLOWED_METRIC_KEYS = new Set([
  'spend',
  'spend7d',
  'results',
  'results7d',
  'cpa',
  'actualCpa',
  'targetCpa',
  'roas',
  'actualRoas',
  'targetRoas',
  'dailyBudget',
  'maxZeroResultSpend',
  'plannedShift',
  'shiftAmount',
  'loserFromBudget',
  'loserToBudget',
  'winnerFromBudget',
  'winnerToBudget',
  'loserCpa',
  'winnerCpa',
  'maxShiftPct',
  'fromBudget',
  'toBudget',
  'weeklySpend',
  'weeklyCap',
  'monthlySpend',
  'monthlyCap',
  'suggestedDailyBudget',
  'impressions',
  'clicks',
  'reach',
  'frequency',
  'highFreqDays',
  'ctrPct',
]);

function collectAllowedFigures(input: AdsAutopilotNoteInput): string[] {
  const nums = new Set<string>();
  const addNum = (raw: string | null) => {
    if (!raw) return;
    if (!/^-?\d+(\.\d+)?$/.test(raw)) return;
    nums.add(raw);
    if (raw.startsWith('-')) nums.add(raw.slice(1));
    nums.add(`${raw}%`);
    if (raw.startsWith('-')) nums.add(`${raw.slice(1)}%`);
  };
  addNum(input.spendDelta);
  nums.add('0');
  for (const [key, val] of Object.entries(input.metricsSnapshot)) {
    if (!ALLOWED_METRIC_KEYS.has(key)) continue;
    if (typeof val === 'string') addNum(val.trim());
    else if (typeof val === 'number' && Number.isFinite(val)) addNum(String(val));
  }
  return [...nums];
}

function isUnsafeNoteText(text: string, allowedFigures: readonly string[]): boolean {
  if (/[\u2013\u2014]/.test(text)) return true;
  if (hasStealthControls(text) || hasInvisibleFormat(text)) return true;
  if (hasPromptMarkupLeak(text) || hasPromptTagOrFenceLeak(text)) return true;
  if (hasAutonomousActionDirective(text)) return true;
  if (draftLinksOutside(text, []).length > 0) return true;
  if (hasObfuscatedContactOrLink(text, [])) return true;
  if (hasAddress(text)) return true;
  if (/<\/?[a-z][^>]*>/i.test(text)) return true;
  if (/https?:\/\/|www\.|mailto:/i.test(text)) return true;
  if (draftFiguresOutside(text, [...allowedFigures]).length > 0) return true;
  return false;
}

// 100% deterministic Vietnamese note (used whenever AI is off, over budget, or model output is refused).
export function buildDeterministicAutopilotNote(input: AdsAutopilotNoteInput): string {
  const currency = plainLine(input.currency, 8) || 'VND';
  const spend = readSnapshotString(input.metricsSnapshot, 'spend') ?? readSnapshotString(input.metricsSnapshot, 'spend7d');
  const results = readSnapshotString(input.metricsSnapshot, 'results') ?? readSnapshotString(input.metricsSnapshot, 'results7d');
  const cpa = readSnapshotString(input.metricsSnapshot, 'cpa') ?? readSnapshotString(input.metricsSnapshot, 'actualCpa');
  const targetCpa = readSnapshotString(input.metricsSnapshot, 'targetCpa');
  const roas = readSnapshotString(input.metricsSnapshot, 'roas') ?? readSnapshotString(input.metricsSnapshot, 'actualRoas');
  const targetRoas = readSnapshotString(input.metricsSnapshot, 'targetRoas');
  const shiftAmount = readSnapshotString(input.metricsSnapshot, 'plannedShift') ?? readSnapshotString(input.metricsSnapshot, 'shiftAmount');
  const frequency = readSnapshotString(input.metricsSnapshot, 'frequency');

  switch (input.reasonCode) {
    case 'budget_cap_reached': {
      const weeklySpend = readSnapshotString(input.metricsSnapshot, 'weeklySpend') ?? '0';
      const weeklyCap = readSnapshotString(input.metricsSnapshot, 'weeklyCap') ?? '0';
      const monthlySpend = readSnapshotString(input.metricsSnapshot, 'monthlySpend') ?? '0';
      const monthlyCap = readSnapshotString(input.metricsSnapshot, 'monthlyCap') ?? '0';
      return plainLine(
        `Uy Autopilot đã xếp hàng lệnh tạm dừng chiến dịch vì chi tiêu đã chạm trần ngân sách đã duyệt (tuần ${weeklySpend}/${weeklyCap} ${currency}, tháng ${monthlySpend}/${monthlyCap} ${currency}).`,
        ADS_AUTOPILOT_NOTE_MAX,
      );
    }
    case 'zero_result_bleeder':
      return plainLine(
        `Uy Autopilot đã xếp hàng lệnh tạm dừng chiến dịch vì đã chi ${spend ?? '0'} ${currency} mà chưa có kết quả (0 chuyển đổi) theo ngưỡng cắt lỗ đã duyệt.`,
        ADS_AUTOPILOT_NOTE_MAX,
      );
    case 'cpa_stop_loss':
      return plainLine(
        input.actionKind === 'auto_pause'
          ? `Uy Autopilot đã xếp hàng lệnh tạm dừng chiến dịch vì CPA thực tế (${cpa ?? '0'} ${currency}) vượt xa mục tiêu (${targetCpa ?? '0'} ${currency}).`
          : `Uy Autopilot đã xếp hàng lệnh hạ ngân sách ngày (dự kiến ${input.spendDelta} ${currency}) vì CPA thực tế (${cpa ?? '0'} ${currency}) vượt mục tiêu (${targetCpa ?? '0'} ${currency}).`,
        ADS_AUTOPILOT_NOTE_MAX,
      );
    case 'roas_stop_loss':
      return plainLine(
        input.actionKind === 'auto_pause'
          ? `Uy Autopilot đã xếp hàng lệnh tạm dừng chiến dịch vì ROAS thực tế (${roas ?? '0'}) thấp hơn sâu so với mục tiêu (${targetRoas ?? '0'}).`
          : `Uy Autopilot đã xếp hàng lệnh hạ ngân sách ngày (dự kiến ${input.spendDelta} ${currency}) vì ROAS thực tế (${roas ?? '0'}) thấp hơn mục tiêu (${targetRoas ?? '0'}).`,
        ADS_AUTOPILOT_NOTE_MAX,
      );
    case 'loser_to_winner_rebalance':
      return plainLine(
        `Uy Autopilot đã xếp hàng bước hạ ngân sách theo cơ chế hạ trước tăng sau: giảm tối đa ${shiftAmount ?? '0'} ${currency}/ngày từ nhóm kém hiệu quả trước khi dồn sang nhóm tốt hơn (tổng chi ròng không tăng).`,
        ADS_AUTOPILOT_NOTE_MAX,
      );
    case 'cap_constrained_winner':
      return plainLine(
        `Chiến dịch hiệu quả tốt (${results ?? '0'} kết quả, chi ${spend ?? '0'} ${currency}) đang chạm trần ngân sách; chủ sở hữu có thể xem xét gửi đề xuất tăng trần chi tiêu trong màn Quảng cáo.`,
        ADS_AUTOPILOT_NOTE_MAX,
      );
    case 'creative_fatigue':
      return plainLine(
        `Tần suất hiển thị đã lên mức ${frequency ?? '0'} kèm hiệu quả suy giảm; Uy khuyến nghị làm mới nội dung/hình ảnh quảng cáo trước khi tiếp tục mở rộng ngân sách.`,
        ADS_AUTOPILOT_NOTE_MAX,
      );
    case 'kill_switch_halt':
      return plainLine(
        'Uy Autopilot đã dừng tức thì theo lệnh dừng khẩn cấp của tổ chức và không thực hiện thêm thay đổi ngân sách nào.',
        ADS_AUTOPILOT_NOTE_MAX,
      );
  }
}

export function buildAdsAutopilotNotePrompt(input: AdsAutopilotNoteInput): AdsAutopilotNotePrompt {
  const safeMetrics: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.metricsSnapshot)) {
    if (!ALLOWED_METRIC_KEYS.has(k)) continue;
    if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim())) {
      safeMetrics[k] = v.trim();
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      safeMetrics[k] = String(v);
    }
  }
  const payload = {
    actionKind: input.actionKind,
    reasonCode: input.reasonCode,
    spendDelta: input.spendDelta,
    currency: plainLine(input.currency, 8) || 'VND',
    metrics: safeMetrics,
  };

  return {
    system: [
      'You are Uy, Ludy operational marketing coworker writing a concise 1-to-2 sentence Vietnamese (tiếng Việt có dấu) activity log explanation for an Ads Autopilot guardrail event.',
      'Rules: cite ONLY numbers present in the JSON telemetry below; never invent figures, dates, URLs, emails, phone numbers, or campaign names; describe autonomous pause, budget lower, or rebalance actions as queued requests awaiting platform confirmation rather than already applied; never claim you changed caps or bypassed approval; never use em dashes.',
    ].join(' '),
    prompt: `Write a short Vietnamese explanation (under 360 characters) for this Ads Autopilot action:\n<<<\n${JSON.stringify(payload)}\n>>>`,
  };
}

export function validateAdsAutopilotNoteOutput(
  output: AdsAutopilotNoteAiOut | null,
  input: AdsAutopilotNoteInput,
): AdsAutopilotNoteCheckResult {
  if (!output) return { kind: 'refused', code: 'EMPTY' };
  if (hasStealthControls(output.note) || hasInvisibleFormat(output.note)) {
    return { kind: 'refused', code: 'AI_OUTPUT_UNSAFE' };
  }
  const allowedFigures = collectAllowedFigures(input);
  const clean = plainLine(stripStealthControls(stripInvisibleFormat(output.note)), ADS_AUTOPILOT_NOTE_MAX);
  if (!clean || isUnsafeNoteText(clean, allowedFigures)) {
    return { kind: 'refused', code: 'AI_OUTPUT_UNSAFE' };
  }
  return { kind: 'ok', note: clean, tainted: true };
}

export interface GenerateAdsAutopilotNoteDeps {
  config: AiConfig;
  generator?: AdsAutopilotNoteGenerator;
  sink?: AiUsageSink;
}

export async function generateAdsAutopilotNoteWithUy(
  deps: GenerateAdsAutopilotNoteDeps,
  input: AdsAutopilotNoteInput,
): Promise<AdsAutopilotNoteCheckResult> {
  const built = buildAdsAutopilotNotePrompt(input);
  const promptHash = hashPrompt({ system: built.system, prompt: built.prompt });
  const meta = {
    promptHash,
    toolsetHash: EMPTY_TOOLSET_HASH,
  };

  const result = deps.generator
    ? await metered(
        'ads.autopilot_note',
        () => deps.generator!(built),
        deps.sink,
        undefined,
        undefined,
        meta,
      )
    : await metered(
        'ads.autopilot_note',
        () =>
          generateText({
            model: chatModel(deps.config),
            system: built.system,
            prompt: built.prompt,
            output: Output.object({ schema: zAdsAutopilotNoteAiOut }),
            maxOutputTokens: 200,
            abortSignal: AbortSignal.timeout(deps.config.timeoutMs ?? 45_000),
            ...(deps.config.maxRetries === undefined ? {} : { maxRetries: deps.config.maxRetries }),
          }),
        deps.sink,
        undefined,
        undefined,
        meta,
      );

  const rawOut = result.output ?? null;
  return validateAdsAutopilotNoteOutput(rawOut, input);
}

export class AdsAutopilotNoteWriter {
  private readonly config: AiConfig;

  constructor(config: AiConfig) {
    this.config = config;
  }

  comment(input: AdsAutopilotNoteInput, sink?: AiUsageSink): Promise<AdsAutopilotNoteCheckResult> {
    return generateAdsAutopilotNoteWithUy({ config: this.config, ...(sink ? { sink } : {}) }, input);
  }
}
