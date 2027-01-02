// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic Meeting Coaching & Sales Scorecard engine (#12444):
// computes talk-to-listen balance, longest continuous monologue alert (> 90s) with timestamp jump,
// question engagement cadence, optional cached speaking-style snapshot, a 5-point VI/EN diacritic-safe
// SME Sales/Discovery coverage checklist with clickable [mm:ss] citations, sanitized plain-text export,
// and optional Vy coaching prompt handoff. 100% AI-off compatible, ADR-0047 reader-scoped, zero RPCs.
import {
  coveredSeconds,
  type ActionItemView,
  type MeetingLink,
  type MeetingResults,
  type SpeakerFigure,
  type SpeakingStyle,
  type TranscriptSegment,
} from '@ludy/kernel-contract';
import {
  QUESTION_RATE_MIN_SECONDS,
  speakerFigures,
  wholePercents,
} from './talk-time.ts';
import { copyAnalyticsText, sanitizeInlineText } from './meeting-analytics-workbench.ts';

export const LONGEST_MONOLOGUE_ALERT_SECONDS = 90;
export const TOP_BAR_SPEAKERS_MAX = 4;
export const DOMINANT_SHARE_PERCENT = 70;
export const BALANCED_SHARE_MAX_PERCENT = 65;

export const SCORECARD_CHECKLIST_IDS = [
  'needs',
  'pricing',
  'objections',
  'timeline',
  'next_step',
] as const;

export type ScorecardChecklistId = (typeof SCORECARD_CHECKLIST_IDS)[number];
export type ScorecardChecklistStatus = 'covered' | 'partial' | 'missing';
export type ScorecardMode = 'sales' | 'general';
export type TalkBalanceStatus = 'balanced' | 'dominant' | 'slightly_tilted' | 'single_speaker';
export type ScorecardLocale = 'vi' | 'en';

export interface ScorecardSpeakerRow {
  speaker: string;
  seconds: number;
  share: number;
  percent: number;
  turns: number;
  longestMonologue: number;
  questions: number;
  questionsPer10Min: number | null;
}

export interface ScorecardBarSegment {
  key: string;
  label: string;
  percent: number;
  seconds: number;
  isOthers: boolean;
}

export interface LongestMonologueInfo {
  speaker: string;
  durationSeconds: number;
  startSeconds: number;
  segmentId: string;
  exceedsThreshold: boolean;
}

export interface QuestionCadenceInfo {
  totalQuestions: number;
  questionsPer10Min: number | null;
  topQuestioner: { speaker: string; questions: number } | null;
}

export interface SpeakingStyleSnapshot {
  wordsPerMinute: number | null;
  fillerShare: number;
  fillerWords: number;
  totalWords: number;
  speakerCount: number;
}

export interface ScorecardCitation {
  segmentId: string | null;
  startSeconds: number;
  speaker: string | null;
}

export interface ScorecardChecklistItem {
  id: ScorecardChecklistId;
  status: ScorecardChecklistStatus;
  citation: ScorecardCitation | null;
  matchedSegments: number;
  matchedInMinutes: boolean;
}

export interface MeetingCoachingScorecardModel {
  mode: ScorecardMode;
  meetingTitle: string;
  totalTalkSeconds: number;
  speakerCount: number;
  speakers: readonly ScorecardSpeakerRow[];
  barSegments: readonly ScorecardBarSegment[];
  topSpeaker: ScorecardSpeakerRow;
  balanceStatus: TalkBalanceStatus;
  longestMonologue: LongestMonologueInfo;
  questionCadence: QuestionCadenceInfo;
  speakingStyle: SpeakingStyleSnapshot | null;
  checklist: readonly ScorecardChecklistItem[];
  coveredCount: number;
  partialCount: number;
  missingCount: number;
}

export interface BuildScorecardInput {
  meetingTitle?: string | null | undefined;
  segments: readonly TranscriptSegment[];
  isRecorder: boolean;
  results?: MeetingResults | null | undefined;
  links?: readonly MeetingLink[] | null | undefined;
  speakingStyle?: SpeakingStyle | null | undefined;
}

export interface ScorecardCopy {
  titleSales: string;
  titleGeneral: string;
  modeBadgeSales: string;
  modeBadgeGeneral: string;
  subtitle: string;
  talkBalanceLabel: string;
  balanceBalanced: string;
  balanceDominant: string;
  balanceSlightlyTilted: string;
  balanceSingleSpeaker: string;
  othersSpeaker: string;
  speakerFallback: string;
  longestMonologueLabel: string;
  monologueAlertBadge: string;
  questionsLabel: string;
  questionsUnit: string;
  questionsPer10Min: (rate: string) => string;
  questionsRateNone: string;
  speakingStyleLabel: string;
  wpmValue: (wpm: number) => string;
  wpmNone: string;
  fillersValue: (pct: string) => string;
  checklistTitle: string;
  checklistSummary: (covered: number, total: number) => string;
  statusCovered: string;
  statusPartial: string;
  statusMissing: string;
  checklistItems: Record<ScorecardChecklistId, string>;
  jumpAria: (time: string) => string;
  monologueJumpAria: (speaker: string, time: string) => string;
  copyButton: string;
  copiedButton: string;
  copiedStatus: string;
  copyFailedStatus: string;
  vyCoachingButton: string;
  vyCoachingHint: string;
  vyCopyFailedToast: string;
  disclaimer: string;
  copyLabels: {
    modeSales: string;
    modeGeneral: string;
    talkBalance: string;
    longestMonologue: string;
    monologueAlertNote: string;
    questions: string;
    speakingStyle: string;
    checklistHeading: string;
  };
}

export const SCORECARD_COPY: Record<ScorecardLocale, ScorecardCopy> = {
  vi: {
    titleSales: 'Bảng điểm huấn luyện bán hàng',
    titleGeneral: 'Bảng điểm cuộc họp',
    modeBadgeSales: 'Cuộc gọi bán hàng',
    modeBadgeGeneral: 'Cuộc họp chung',
    subtitle: 'Tổng hợp số liệu trực tiếp từ lời thoại hiển thị để tự rà soát kỹ năng trao đổi.',
    talkBalanceLabel: 'Tỷ lệ nói giữa các người tham gia',
    balanceBalanced: 'Trao đổi cân bằng',
    balanceDominant: 'Một người nói chiếm ưu thế',
    balanceSlightlyTilted: 'Hơi nghiêng về một người',
    balanceSingleSpeaker: 'Chỉ có một người nói',
    othersSpeaker: 'Người khác',
    speakerFallback: 'Người nói',
    longestMonologueLabel: 'Đoạn nói liên tục dài nhất',
    monologueAlertBadge: 'Đoạn nói dài > 90 giây',
    questionsLabel: 'Câu hỏi tương tác',
    questionsUnit: 'câu hỏi',
    questionsPer10Min: (rate) => `${rate} câu / 10 phút`,
    questionsRateNone: 'Chưa đủ thời lượng',
    speakingStyleLabel: 'Tốc độ nói & từ đệm',
    wpmValue: (wpm) => `${wpm} từ/phút`,
    wpmNone: 'Chưa rõ tốc độ',
    fillersValue: (pct) => `${pct}% từ đệm`,
    checklistTitle: 'Danh mục 5 điểm cần trao đổi',
    checklistSummary: (covered, total) => `${covered}/${total} đầy đủ`,
    statusCovered: 'Đầy đủ',
    statusPartial: 'Một phần',
    statusMissing: 'Chưa thấy',
    checklistItems: {
      needs: 'Nhu cầu & vấn đề khách hàng',
      pricing: 'Ngân sách, báo giá & phạm vi',
      objections: 'Băn khoăn, phản biện & rủi ro',
      timeline: 'Tiến độ & quy trình chốt',
      next_step: 'Bước tiếp theo & người phụ trách',
    },
    jumpAria: (time) => `Mở lời thoại tại ${time}`,
    monologueJumpAria: (speaker, time) => `Mở đoạn nói liên tục dài nhất của ${speaker} tại ${time}`,
    copyButton: 'Sao chép bảng điểm',
    copiedButton: 'Đã sao chép',
    copiedStatus: 'Đã sao chép bảng điểm vào bộ nhớ tạm.',
    copyFailedStatus: 'Không thể sao chép bảng điểm. Vui lòng thử lại.',
    vyCoachingButton: 'Nhờ Vy gợi ý cải thiện cuộc họp',
    vyCoachingHint: 'Mở Vy với bản tóm tắt bảng điểm đã sao chép sẵn.',
    vyCopyFailedToast: 'Đã mở Vy nhưng không thể tự sao chép bảng điểm. Bạn có thể sao chép lại từ cuộc họp.',
    disclaimer: 'Số liệu từ lời thoại hiển thị nhằm hỗ trợ tự rà soát cuộc họp, không phải đánh giá nhân sự.',
    copyLabels: {
      modeSales: 'Chế độ: Cuộc gọi bán hàng',
      modeGeneral: 'Chế độ: Cuộc họp chung',
      talkBalance: 'Tỷ lệ nói',
      longestMonologue: 'Đoạn nói liên tục dài nhất',
      monologueAlertNote: 'vượt 90 giây',
      questions: 'Câu hỏi tương tác',
      speakingStyle: 'Tốc độ nói & từ đệm',
      checklistHeading: 'Danh mục 5 điểm cần trao đổi',
    },
  },
  en: {
    titleSales: 'Sales Call Scorecard',
    titleGeneral: 'Meeting Coaching Scorecard',
    modeBadgeSales: 'Sales call',
    modeBadgeGeneral: 'General meeting',
    subtitle: 'Factual metrics from the visible transcript to review and improve call habits.',
    talkBalanceLabel: 'Talk-to-listen balance',
    balanceBalanced: 'Balanced dialogue',
    balanceDominant: 'Single-speaker dominant',
    balanceSlightlyTilted: 'Slightly tilted',
    balanceSingleSpeaker: 'Single speaker',
    othersSpeaker: 'Others',
    speakerFallback: 'Speaker',
    longestMonologueLabel: 'Longest monologue',
    monologueAlertBadge: 'Monologue > 90s',
    questionsLabel: 'Question cadence',
    questionsUnit: 'questions',
    questionsPer10Min: (rate) => `${rate} / 10 min`,
    questionsRateNone: 'Under 1 min',
    speakingStyleLabel: 'Speaking pace & fillers',
    wpmValue: (wpm) => `${wpm} WPM`,
    wpmNone: 'Pace unavailable',
    fillersValue: (pct) => `${pct}% fillers`,
    checklistTitle: '5-point call coverage checklist',
    checklistSummary: (covered, total) => `${covered}/${total} covered`,
    statusCovered: 'Covered',
    statusPartial: 'Partial',
    statusMissing: 'Missing',
    checklistItems: {
      needs: 'Customer needs & pain points',
      pricing: 'Pricing, budget & scope',
      objections: 'Objections, risks & concerns',
      timeline: 'Timeline & decision process',
      next_step: 'Confirmed next step & owner',
    },
    jumpAria: (time) => `Jump to transcript at ${time}`,
    monologueJumpAria: (speaker, time) => `Jump to longest monologue by ${speaker} at ${time}`,
    copyButton: 'Copy scorecard',
    copiedButton: 'Copied',
    copiedStatus: 'Scorecard copied to clipboard.',
    copyFailedStatus: 'Could not copy scorecard. Please try again.',
    vyCoachingButton: 'Get coaching tips from Vy',
    vyCoachingHint: 'Opens Vy with the structured coaching prompt copied to your clipboard.',
    vyCopyFailedToast: 'Opened Vy, but could not copy the scorecard prompt automatically.',
    disclaimer: 'Transcript facts for self-coaching only, not an employee performance rating.',
    copyLabels: {
      modeSales: 'Mode: Sales call',
      modeGeneral: 'Mode: General meeting',
      talkBalance: 'Talk-to-listen balance',
      longestMonologue: 'Longest monologue',
      monologueAlertNote: 'exceeds 90s',
      questions: 'Question cadence',
      speakingStyle: 'Speaking pace & fillers',
      checklistHeading: '5-point call coverage checklist',
    },
  },
};

export function resolveScorecardLocale(locale: string | null | undefined): ScorecardLocale {
  if (typeof locale === 'string' && locale.toLowerCase().startsWith('en')) return 'en';
  return 'vi';
}

const VIETNAMESE_DIACRITICS_RE = /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/i;

/** Normalizes Vietnamese/English text to lowercase NFC while preserving Vietnamese diacritics. */
function normalizeDiacriticText(raw: string): string {
  if (typeof raw !== 'string' || raw === '') return '';
  return raw
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}%$]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Normalizes Vietnamese/English text to ASCII lowercase for diacritic-safe deterministic keyword matching. */
export function normalizeScorecardText(raw: string): string {
  if (typeof raw !== 'string' || raw === '') return '';
  return raw
    .replace(/Đ/g, 'D')
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9%$?]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const CHECKLIST_PATTERNS: Record<Exclude<ScorecardChecklistId, 'next_step'>, readonly RegExp[]> = {
  needs: [
    /\bnhu cau\b/,
    /\bkho khan\b/,
    /\bmong muon\b/,
    /\bmuc tieu\b/,
    /\bnoi dau\b/,
    /\bcan giai quyet\b/,
    /\byeu cau\b/,
    /\bdiem nghen\b/,
    /\bthat co chai\b/,
    /\bpain points?\b/,
    /\brequirements?\b/,
    /\bchallenges?\b/,
    /\bgoals?\b/,
    /\bneeds?\b/,
    /\bproblems?\b/,
    /\bbottlenecks?\b/,
    /\bstruggl(?:e|ing)\b/,
  ],
  pricing: [
    /\bbao gia\b/,
    /\bngan sach\b/,
    /\bchi phi\b/,
    /\bdon gia\b/,
    /\bbang gia\b/,
    /\bchiet khau\b/,
    /\bpham vi\b/,
    /\bgoi dich vu\b/,
    /\bgia tri\b/,
    /\btrieu\b/,
    /\bty dong\b/,
    /\bvnd\b/,
    /\busd\b/,
    /\bpricing\b/,
    /\bprice\b/,
    /\bbudget\b/,
    /\bquotes?\b/,
    /\bquotations?\b/,
    /\bcosts?\b/,
    /\bdiscounts?\b/,
    /\bscope\b/,
    /\bfees?\b/,
  ],
  objections: [
    /\bban khoan\b/,
    /\blo ngai\b/,
    /\brui ro\b/,
    /\bphan bien\b/,
    /\bvuong mac\b/,
    /\bchua yen tam\b/,
    /\bhoi cao\b/,
    /\bgia cao\b/,
    /\bcan nhac\b/,
    /\btro ngai\b/,
    /\bobjections?\b/,
    /\bconcerns?\b/,
    /\brisks?\b/,
    /\bworried\b/,
    /\bhesitat(?:e|ion|ing)\b/,
    /\btoo expensive\b/,
    /\bblockers?\b/,
    /\bpushback\b/,
  ],
  timeline: [
    /\btien do\b/,
    /\bquy trinh chot\b/,
    /\bquyet dinh\b/,
    /\bphe duyet\b/,
    /\btrinh duyet\b/,
    /\bbao gio\b/,
    /\bkhi nao\b/,
    /\btrien khai\b/,
    /\bthoi han\b/,
    /\bhan chot\b/,
    /\btuan sau\b/,
    /\bthang sau\b/,
    /\bquy nay\b/,
    /\btimeline\b/,
    /\bdeadlines?\b/,
    /\bdecision process\b/,
    /\bdecision maker\b/,
    /\bapprovals?\b/,
    /\bgo live\b/,
    /\blaunch\b/,
    /\bschedule\b/,
    /\bsign off\b/,
  ],
};

// Diacritic-sensitive Vietnamese phrases whose stripped ASCII forms collide with unrelated words
// (e.g. "đặt qua app" vs "đắt quá", "vẫn để" vs "vấn đề"). Match with diacritics first when diacritics exist;
// fall back to ASCII form only for diacritic-free text.
const AMBIGUOUS_DIACRITIC_PATTERNS: Partial<
  Record<Exclude<ScorecardChecklistId, 'next_step'>, readonly { diacritic: RegExp; ascii: RegExp }[]>
> = {
  needs: [
    { diacritic: /(?:^|\s)vấn đề(?=$|\s)/u, ascii: /\bvan de\b/ },
  ],
  objections: [
    { diacritic: /(?:^|\s)đắt quá(?=$|\s)/u, ascii: /\bdat qua\b/ },
    { diacritic: /(?:^|\s)e ngại(?=$|\s)/u, ascii: /\be ngai\b/ },
  ],
};

const NEXT_STEP_PATTERNS: readonly RegExp[] = [
  /\bbuoc tiep theo\b/,
  /\bke hoach tiep theo\b/,
  /\bchot lai\b/,
  /\bse gui\b/,
  /\bse bao gia\b/,
  /\bse lien he\b/,
  /\bse xac nhan\b/,
  /\bhen gap\b/,
  /\bphu trach\b/,
  /\bdau moi\b/,
  /\bgiao cho\b/,
  /\bnext steps?\b/,
  /\bfollow up\b/,
  /\baction items?\b/,
  /\bwill send\b/,
  /\bwill share\b/,
  /\bwill follow up\b/,
  /\bowner\b/,
  /\bassigned to\b/,
];

interface NormalizedSegment {
  id: string;
  startSeconds: number;
  endSeconds: number;
  speaker: string;
  text: string;
  normalizedText: string;
  diacriticText: string;
  hasDiacritics: boolean;
}

type Span = readonly [start: number, end: number];

function safeNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function safeNonNegativeOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00';
  const whole = Math.floor(seconds);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

/** Formats seconds as `m:ss` or `h:mm:ss` for timestamp chips and plain-text copy. */
export function formatScorecardClock(seconds: number): string {
  return formatClock(safeNonNegative(seconds));
}

function formatDecimal(value: number, locale: ScorecardLocale): string {
  const tag = locale === 'vi' ? 'vi-VN' : 'en-US';
  try {
    return new Intl.NumberFormat(tag, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(value);
  } catch {
    return value.toFixed(1);
  }
}

function matchesAny(normalizedText: string, patterns: readonly RegExp[]): boolean {
  if (normalizedText === '') return false;
  for (const re of patterns) {
    if (re.test(normalizedText)) return true;
  }
  return false;
}

function matchesChecklistCategory(
  id: Exclude<ScorecardChecklistId, 'next_step'>,
  normalizedText: string,
  diacriticText: string,
  hasDiacritics: boolean,
): boolean {
  if (matchesAny(normalizedText, CHECKLIST_PATTERNS[id])) return true;
  const ambiguous = AMBIGUOUS_DIACRITIC_PATTERNS[id];
  if (!ambiguous) return false;
  for (const entry of ambiguous) {
    if (hasDiacritics) {
      if (entry.diacritic.test(diacriticText)) return true;
    } else if (entry.ascii.test(normalizedText)) {
      return true;
    }
  }
  return false;
}

function selectVisibleSegments(
  segments: readonly TranscriptSegment[],
  isRecorder: boolean,
): NormalizedSegment[] {
  if (!Array.isArray(segments) || segments.length === 0) return [];
  const visible: NormalizedSegment[] = [];
  for (const raw of segments) {
    if (!raw || typeof raw !== 'object') continue;
    // ADR-0047: non-recorders strictly read published segments only.
    if (!isRecorder && raw.stage !== 'published') continue;
    const startSeconds = raw.startSeconds;
    const endSeconds = raw.endSeconds;
    if (
      typeof startSeconds !== 'number' ||
      typeof endSeconds !== 'number' ||
      !Number.isFinite(startSeconds) ||
      !Number.isFinite(endSeconds) ||
      startSeconds < 0 ||
      endSeconds <= startSeconds
    ) {
      continue;
    }
    const speaker = sanitizeInlineText(raw.speakerLabel);
    const text = sanitizeInlineText(raw.text);
    if (speaker === '' || text === '') continue;
    const diacriticText = normalizeDiacriticText(text);
    visible.push({
      id: typeof raw.id === 'string' ? raw.id : '',
      startSeconds: startSeconds === 0 ? 0 : startSeconds,
      endSeconds,
      speaker,
      text,
      normalizedText: normalizeScorecardText(text),
      diacriticText,
      hasDiacritics: VIETNAMESE_DIACRITICS_RE.test(diacriticText),
    });
  }
  visible.sort((a, b) => (a.startSeconds < b.startSeconds ? -1 : a.startSeconds > b.startSeconds ? 1 : 0));
  return visible;
}

function selectVisibleMinutesText(
  results: MeetingResults | null | undefined,
  isRecorder: boolean,
): { corpus: string; diacriticCorpus: string; hasDiacritics: boolean; items: ActionItemView[] } {
  if (!results) {
    return { corpus: '', diacriticCorpus: '', hasDiacritics: false, items: [] };
  }
  const summaries: string[] = [];
  const decisions: string[] = [];
  // ADR-0047: non-recorders strictly read published minutes and published non-dismissed action items.
  const views = isRecorder ? [results.published, results.draft] : [results.published];
  for (const view of views) {
    if (!view) continue;
    if (!isRecorder && view.stage !== 'published') continue;
    const cleanSummary = sanitizeInlineText(view.summary);
    if (cleanSummary !== '') summaries.push(cleanSummary);
    if (Array.isArray(view.decisions)) {
      for (const decision of view.decisions) {
        const cleanDecision = sanitizeInlineText(decision);
        if (cleanDecision !== '') decisions.push(cleanDecision);
      }
    }
  }
  const items = Array.isArray(results.items)
    ? results.items.filter((item) => {
        if (!item || item.status === 'dismissed') return false;
        return isRecorder || item.stage === 'published';
      })
    : [];
  const rawCombined = [...summaries, ...decisions].join(' ');
  const diacriticCorpus = normalizeDiacriticText(rawCombined);
  const corpus = normalizeScorecardText(rawCombined);
  return {
    corpus,
    diacriticCorpus,
    hasDiacritics: VIETNAMESE_DIACRITICS_RE.test(diacriticCorpus),
    items,
  };
}

function findLongestMonologue(segments: readonly NormalizedSegment[]): LongestMonologueInfo {
  let best: LongestMonologueInfo = {
    speaker: segments[0]?.speaker ?? '',
    durationSeconds: 0,
    startSeconds: segments[0]?.startSeconds ?? 0,
    segmentId: segments[0]?.id ?? '',
    exceedsThreshold: false,
  };
  let run: { speaker: string; startSeconds: number; segmentId: string; spans: Span[] } | null = null;

  const commitRun = () => {
    if (!run) return;
    const duration = coveredSeconds(run.spans);
    const wholeDuration = Math.floor(duration);
    if (
      duration > best.durationSeconds ||
      (duration === best.durationSeconds && run.startSeconds < best.startSeconds)
    ) {
      best = {
        speaker: run.speaker,
        durationSeconds: duration,
        startSeconds: run.startSeconds,
        segmentId: run.segmentId,
        // Align threshold with displayed m:ss clock (Math.floor) so 1:30 never shows beside "> 90s".
        exceedsThreshold: wholeDuration > LONGEST_MONOLOGUE_ALERT_SECONDS,
      };
    }
    run = null;
  };

  for (const seg of segments) {
    const span: Span = [seg.startSeconds, seg.endSeconds];
    if (run && run.speaker === seg.speaker) {
      run.spans.push(span);
    } else {
      commitRun();
      run = {
        speaker: seg.speaker,
        startSeconds: seg.startSeconds,
        segmentId: seg.id,
        spans: [span],
      };
    }
  }
  commitRun();
  return best;
}

function resolveTalkBalanceStatus(speakerCount: number, topPercent: number): TalkBalanceStatus {
  if (speakerCount <= 1) return 'single_speaker';
  if (topPercent >= DOMINANT_SHARE_PERCENT) return 'dominant';
  if (topPercent <= BALANCED_SHARE_MAX_PERCENT) return 'balanced';
  return 'slightly_tilted';
}

function buildBarSegments(speakers: readonly ScorecardSpeakerRow[]): ScorecardBarSegment[] {
  if (speakers.length <= TOP_BAR_SPEAKERS_MAX) {
    return speakers.map((row, index) => ({
      key: `${row.speaker}:${index}`,
      label: row.speaker,
      percent: row.percent,
      seconds: row.seconds,
      isOthers: false,
    }));
  }
  const head = speakers.slice(0, TOP_BAR_SPEAKERS_MAX);
  const tail = speakers.slice(TOP_BAR_SPEAKERS_MAX);
  const othersPercent = Math.max(0, 100 - head.reduce((acc, s) => acc + s.percent, 0));
  const othersSeconds = tail.reduce((acc, s) => acc + s.seconds, 0);
  const segments: ScorecardBarSegment[] = head.map((row, index) => ({
    key: `${row.speaker}:${index}`,
    label: row.speaker,
    percent: row.percent,
    seconds: row.seconds,
    isOthers: false,
  }));
  if (othersPercent > 0 || othersSeconds > 0) {
    segments.push({
      key: '__others__',
      label: '',
      percent: othersPercent,
      seconds: othersSeconds,
      isOthers: true,
    });
  }
  return segments;
}

function computeSpeakingStyleSnapshot(
  speakingStyle: SpeakingStyle | null | undefined,
  isRecorder: boolean,
): SpeakingStyleSnapshot | null {
  if (!speakingStyle || !Array.isArray(speakingStyle.speakers) || speakingStyle.speakers.length === 0) {
    return null;
  }
  // ADR-0047: non-recorders must never read draft speaking-style metrics.
  if (!isRecorder && speakingStyle.stage !== 'published') {
    return null;
  }
  let weightedWpmSum = 0;
  let weightedWpmSeconds = 0;
  let totalWords = 0;
  let totalFillers = 0;
  let fallbackShareSum = 0;
  let validCount = 0;

  for (const s of speakingStyle.speakers) {
    if (!s || typeof s !== 'object') continue;
    validCount += 1;
    const secs = safeNonNegative(s.seconds);
    const words = Math.round(safeNonNegative(s.words));
    const fillers = Math.round(safeNonNegative(s.fillerWords));
    const share = Math.min(1, safeNonNegative(s.fillerShare));
    totalWords += words;
    totalFillers += fillers;
    fallbackShareSum += share;
    const wpm = safeNonNegativeOrNull(s.wordsPerMinute);
    if (wpm !== null && wpm > 0) {
      const weight = secs > 0 ? secs : 1;
      weightedWpmSum += wpm * weight;
      weightedWpmSeconds += weight;
    }
  }
  if (validCount === 0) return null;

  const wordsPerMinute =
    weightedWpmSeconds > 0 ? Math.round(weightedWpmSum / weightedWpmSeconds) : null;
  const fillerShare =
    totalWords > 0
      ? Math.min(1, totalFillers / totalWords)
      : Math.min(1, fallbackShareSum / validCount);

  return {
    wordsPerMinute,
    fillerShare,
    fillerWords: totalFillers,
    totalWords,
    speakerCount: validCount,
  };
}

function buildChecklist(
  segments: readonly NormalizedSegment[],
  minutes: { corpus: string; diacriticCorpus: string; hasDiacritics: boolean; items: ActionItemView[] },
): ScorecardChecklistItem[] {
  const items: ScorecardChecklistItem[] = [];

  for (const id of ['needs', 'pricing', 'objections', 'timeline'] as const) {
    let firstCitation: ScorecardCitation | null = null;
    let matchedSegments = 0;
    for (const seg of segments) {
      if (matchesChecklistCategory(id, seg.normalizedText, seg.diacriticText, seg.hasDiacritics)) {
        matchedSegments += 1;
        if (firstCitation === null) {
          firstCitation = {
            segmentId: seg.id || null,
            startSeconds: seg.startSeconds,
            speaker: seg.speaker,
          };
        }
      }
    }
    const matchedInMinutes = matchesChecklistCategory(
      id,
      minutes.corpus,
      minutes.diacriticCorpus,
      minutes.hasDiacritics,
    );
    let status: ScorecardChecklistStatus = 'missing';
    if (matchedSegments >= 2 || (matchedSegments >= 1 && matchedInMinutes)) {
      status = 'covered';
    } else if (matchedSegments >= 1 || matchedInMinutes) {
      status = 'partial';
    }
    items.push({
      id,
      status,
      citation: firstCitation,
      matchedSegments,
      matchedInMinutes,
    });
  }

  // Item 5: Confirmed Next Step & Owner (visible action items with owner/due date or explicit next-step phrases).
  let nextStepSegmentCount = 0;
  let nextStepTranscriptCitation: ScorecardCitation | null = null;
  for (const seg of segments) {
    if (matchesAny(seg.normalizedText, NEXT_STEP_PATTERNS)) {
      nextStepSegmentCount += 1;
      if (nextStepTranscriptCitation === null) {
        nextStepTranscriptCitation = {
          segmentId: seg.id || null,
          startSeconds: seg.startSeconds,
          speaker: seg.speaker,
        };
      }
    }
  }

  let hasConfirmedOwnerAndDue = false;
  let confirmedCitation: ScorecardCitation | null = null;
  let hasOwnerOnly = false;
  let ownerOnlyCitation: ScorecardCitation | null = null;
  let fallbackActionItemCitation: ScorecardCitation | null = null;
  for (const actionItem of minutes.items) {
    const hasOwner =
      (typeof actionItem.whoUserId === 'string' && actionItem.whoUserId.trim() !== '') ||
      sanitizeInlineText(actionItem.who) !== '';
    const hasDue =
      (typeof actionItem.whenDate === 'string' && actionItem.whenDate.trim() !== '') ||
      sanitizeInlineText(actionItem.when) !== '';
    const itemCitation: ScorecardCitation | null =
      typeof actionItem.transcriptSeconds === 'number' &&
      Number.isFinite(actionItem.transcriptSeconds) &&
      actionItem.transcriptSeconds >= 0
        ? {
            segmentId: null,
            startSeconds: actionItem.transcriptSeconds,
            speaker: sanitizeInlineText(actionItem.who) || null,
          }
        : null;
    if (hasOwner && hasDue) {
      hasConfirmedOwnerAndDue = true;
      if (confirmedCitation === null && itemCitation !== null) {
        confirmedCitation = itemCitation;
      }
    } else if (hasOwner) {
      hasOwnerOnly = true;
      if (ownerOnlyCitation === null && itemCitation !== null) {
        ownerOnlyCitation = itemCitation;
      }
    }
    if (fallbackActionItemCitation === null && itemCitation !== null) {
      fallbackActionItemCitation = itemCitation;
    }
  }

  const matchedNextStepInMinutes =
    minutes.items.length > 0 || matchesAny(minutes.corpus, NEXT_STEP_PATTERNS);

  // Owner-only action items without a due date remain partial unless corroborated by a next-step
  // transcript cue, and citations stay paired with the qualifying item (never an unrelated unowned item).
  let nextStepStatus: ScorecardChecklistStatus = 'missing';
  let nextStepCitation: ScorecardCitation | null = null;
  if (hasConfirmedOwnerAndDue) {
    nextStepStatus = 'covered';
    nextStepCitation = confirmedCitation ?? nextStepTranscriptCitation;
  } else if (hasOwnerOnly && nextStepSegmentCount >= 1) {
    nextStepStatus = 'covered';
    nextStepCitation = ownerOnlyCitation ?? nextStepTranscriptCitation;
  } else if (hasOwnerOnly) {
    nextStepStatus = 'partial';
    nextStepCitation = ownerOnlyCitation ?? nextStepTranscriptCitation;
  } else if (minutes.items.length > 0 || nextStepSegmentCount >= 1 || matchedNextStepInMinutes) {
    nextStepStatus = 'partial';
    nextStepCitation = fallbackActionItemCitation ?? nextStepTranscriptCitation;
  }

  items.push({
    id: 'next_step',
    status: nextStepStatus,
    citation: nextStepCitation,
    matchedSegments: nextStepSegmentCount,
    matchedInMinutes: matchedNextStepInMinutes,
  });

  return items;
}

/**
 * Computes the unified deterministic Meeting Coaching & Sales Scorecard model from already-loaded
 * transcript segments, visible minutes/action items, cached links, and optional cached speaking style.
 * Returns `null` when fewer than 1 valid visible timed segment exists.
 */
export function buildMeetingCoachingScorecard(
  input: BuildScorecardInput,
): MeetingCoachingScorecardModel | null {
  const visibleSegments = selectVisibleSegments(input.segments, input.isRecorder);
  if (visibleSegments.length === 0) return null;

  const talkLines = visibleSegments.map((s) => ({
    startSeconds: s.startSeconds,
    endSeconds: s.endSeconds,
    speakerLabel: s.speaker,
    text: s.text,
  }));
  const figures = speakerFigures(talkLines);
  if (!figures || figures.speakers.length === 0) return null;

  const percents = wholePercents(figures.speakers.map((s) => safeNonNegative(s.share)));
  const speakers: ScorecardSpeakerRow[] = figures.speakers.map((s: SpeakerFigure, idx: number) => ({
    speaker: sanitizeInlineText(s.speaker),
    seconds: safeNonNegative(s.seconds),
    share: safeNonNegative(s.share),
    percent: Math.min(100, Math.round(safeNonNegative(percents[idx]))),
    turns: Math.round(safeNonNegative(s.turns)),
    longestMonologue: safeNonNegative(s.longestMonologue),
    questions: Math.round(safeNonNegative(s.questions)),
    questionsPer10Min: safeNonNegativeOrNull(s.questionsPer10Min),
  }));

  const topSpeaker = speakers[0]!;
  const balanceStatus = resolveTalkBalanceStatus(speakers.length, topSpeaker.percent);
  const barSegments = buildBarSegments(speakers);
  const longestMonologue = findLongestMonologue(visibleSegments);

  let totalQuestions = 0;
  let topQuestioner: { speaker: string; questions: number } | null = null;
  for (const s of speakers) {
    totalQuestions += s.questions;
    if (s.questions > 0 && (topQuestioner === null || s.questions > topQuestioner.questions)) {
      topQuestioner = { speaker: s.speaker, questions: s.questions };
    }
  }
  const totalTalkSeconds = safeNonNegative(figures.totalSeconds);
  const questionsPer10Min =
    totalTalkSeconds >= QUESTION_RATE_MIN_SECONDS
      ? Math.round((totalQuestions / totalTalkSeconds) * 6000) / 10
      : null;

  const isDealLinked = Array.isArray(input.links) && input.links.some((l) => l && l.kind === 'deal');
  const mode: ScorecardMode = isDealLinked ? 'sales' : 'general';
  const minutes = selectVisibleMinutesText(input.results, input.isRecorder);
  const checklist = buildChecklist(visibleSegments, minutes);

  let coveredCount = 0;
  let partialCount = 0;
  let missingCount = 0;
  for (const item of checklist) {
    if (item.status === 'covered') coveredCount += 1;
    else if (item.status === 'partial') partialCount += 1;
    else missingCount += 1;
  }

  return {
    mode,
    meetingTitle: sanitizeInlineText(input.meetingTitle),
    totalTalkSeconds,
    speakerCount: speakers.length,
    speakers,
    barSegments,
    topSpeaker,
    balanceStatus,
    longestMonologue,
    questionCadence: {
      totalQuestions,
      questionsPer10Min,
      topQuestioner,
    },
    speakingStyle: computeSpeakingStyleSnapshot(input.speakingStyle, input.isRecorder),
    checklist,
    coveredCount,
    partialCount,
    missingCount,
  };
}

export function balanceLabelOf(status: TalkBalanceStatus, copy: ScorecardCopy): string {
  switch (status) {
    case 'balanced':
      return copy.balanceBalanced;
    case 'dominant':
      return copy.balanceDominant;
    case 'slightly_tilted':
      return copy.balanceSlightlyTilted;
    case 'single_speaker':
      return copy.balanceSingleSpeaker;
  }
}

function statusLabelOf(status: ScorecardChecklistStatus, copy: ScorecardCopy): string {
  switch (status) {
    case 'covered':
      return copy.statusCovered;
    case 'partial':
      return copy.statusPartial;
    case 'missing':
      return copy.statusMissing;
  }
}

/**
 * Formats a clean VI/EN plain-text scorecard summary suitable for clipboard sharing:
 * strips BiDi/control characters and raw UUIDs, zero em dashes, strictly factual.
 */
export function formatCoachingScorecardText(
  model: MeetingCoachingScorecardModel,
  localeInput: string | null | undefined,
): string {
  const locale = resolveScorecardLocale(localeInput);
  const copy = SCORECARD_COPY[locale];
  const title = model.mode === 'sales' ? copy.titleSales : copy.titleGeneral;
  const cleanMeetingTitle = sanitizeInlineText(model.meetingTitle);
  const header = cleanMeetingTitle !== '' ? `${title}: ${cleanMeetingTitle}` : title;

  const speakerSummary = model.barSegments
    .map((seg) => {
      const name = seg.isOthers ? copy.othersSpeaker : sanitizeInlineText(seg.label) || copy.speakerFallback;
      return `${name} ${seg.percent}% (${formatClock(seg.seconds)})`;
    })
    .join(', ');

  const balanceText = balanceLabelOf(model.balanceStatus, copy);
  const monoSpeaker = sanitizeInlineText(model.longestMonologue.speaker) || copy.speakerFallback;
  const monoDuration = formatClock(model.longestMonologue.durationSeconds);
  const monoStart = formatClock(model.longestMonologue.startSeconds);
  const monoLine = model.longestMonologue.exceedsThreshold
    ? `${copy.copyLabels.longestMonologue}: ${monoSpeaker} ${monoDuration} [${monoStart}] (${copy.copyLabels.monologueAlertNote})`
    : `${copy.copyLabels.longestMonologue}: ${monoSpeaker} ${monoDuration} [${monoStart}]`;

  const qRate =
    model.questionCadence.questionsPer10Min !== null
      ? copy.questionsPer10Min(formatDecimal(model.questionCadence.questionsPer10Min, locale))
      : copy.questionsRateNone;
  const qLine = `${copy.copyLabels.questions}: ${model.questionCadence.totalQuestions} ${copy.questionsUnit} (${qRate})`;

  const lines: string[] = [
    header,
    model.mode === 'sales' ? copy.copyLabels.modeSales : copy.copyLabels.modeGeneral,
    `${copy.copyLabels.talkBalance}: ${balanceText} (${speakerSummary})`,
    monoLine,
    qLine,
  ];

  if (model.speakingStyle) {
    const wpmPart =
      model.speakingStyle.wordsPerMinute !== null
        ? copy.wpmValue(model.speakingStyle.wordsPerMinute)
        : copy.wpmNone;
    const fillerPct = formatDecimal(model.speakingStyle.fillerShare * 100, locale);
    lines.push(`${copy.copyLabels.speakingStyle}: ${wpmPart}, ${copy.fillersValue(fillerPct)}`);
  }

  lines.push('');
  lines.push(`${copy.copyLabels.checklistHeading} (${copy.checklistSummary(model.coveredCount, model.checklist.length)}):`);
  for (const item of model.checklist) {
    const label = copy.checklistItems[item.id];
    const status = statusLabelOf(item.status, copy);
    const cite = item.citation ? ` [${formatClock(item.citation.startSeconds)}]` : '';
    lines.push(`- [${status}] ${label}${cite}`);
  }

  lines.push('');
  lines.push(copy.disclaimer);

  return lines.map((line) => (line === '' ? '' : sanitizeInlineText(line))).join('\n');
}

/**
 * Builds a concise, sanitized coaching prompt for Vy using only factual scorecard metrics
 * (never leaks raw UUIDs, BiDi controls, or non-visible draft transcript lines).
 */
export function buildVyCoachingPrompt(
  model: MeetingCoachingScorecardModel,
  localeInput: string | null | undefined,
): string {
  const locale = resolveScorecardLocale(localeInput);
  const copy = SCORECARD_COPY[locale];
  const missingLabels = model.checklist
    .filter((item) => item.status === 'missing')
    .map((item) => copy.checklistItems[item.id]);
  const partialLabels = model.checklist
    .filter((item) => item.status === 'partial')
    .map((item) => copy.checklistItems[item.id]);
  const cleanTitle = sanitizeInlineText(model.meetingTitle);
  const balanceText = balanceLabelOf(model.balanceStatus, copy);

  if (locale === 'en') {
    const parts = [
      cleanTitle !== ''
        ? `Please review this meeting scorecard for "${cleanTitle}" and suggest 3 practical improvements for the next call:`
        : 'Please review this meeting scorecard and suggest 3 practical improvements for the next call:',
      `- ${copy.copyLabels.talkBalance}: ${balanceText} (top speaker ${sanitizeInlineText(model.topSpeaker.speaker) || copy.speakerFallback} ${model.topSpeaker.percent}%).`,
      `- ${copy.copyLabels.longestMonologue}: ${formatClock(model.longestMonologue.durationSeconds)} at [${formatClock(model.longestMonologue.startSeconds)}].`,
      `- ${copy.copyLabels.questions}: ${model.questionCadence.totalQuestions}.`,
    ];
    if (missingLabels.length > 0) {
      parts.push(`- Missing checklist topics: ${missingLabels.join(', ')}.`);
    }
    if (partialLabels.length > 0) {
      parts.push(`- Partially covered topics: ${partialLabels.join(', ')}.`);
    }
    return parts.map((line) => sanitizeInlineText(line)).join('\n');
  }

  const parts = [
    cleanTitle !== ''
      ? `Nhờ Vy xem bảng điểm cuộc họp "${cleanTitle}" và gợi ý 3 điểm cải thiện cụ thể cho cuộc họp tiếp theo:`
      : 'Nhờ Vy xem bảng điểm cuộc họp này và gợi ý 3 điểm cải thiện cụ thể cho cuộc họp tiếp theo:',
    `- ${copy.copyLabels.talkBalance}: ${balanceText} (người nói nhiều nhất: ${sanitizeInlineText(model.topSpeaker.speaker) || copy.speakerFallback} ${model.topSpeaker.percent}%).`,
    `- ${copy.copyLabels.longestMonologue}: ${formatClock(model.longestMonologue.durationSeconds)} tại [${formatClock(model.longestMonologue.startSeconds)}].`,
    `- ${copy.copyLabels.questions}: ${model.questionCadence.totalQuestions}.`,
  ];
  if (missingLabels.length > 0) {
    parts.push(`- Mục chưa thấy trao đổi: ${missingLabels.join(', ')}.`);
  }
  if (partialLabels.length > 0) {
    parts.push(`- Mục mới trao đổi một phần: ${partialLabels.join(', ')}.`);
  }
  return parts.map((line) => sanitizeInlineText(line)).join('\n');
}

export const copyScorecardText = copyAnalyticsText;
