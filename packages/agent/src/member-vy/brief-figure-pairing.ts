// SPDX-License-Identifier: AGPL-3.0-only
// Pairs figures and dates in a meeting brief or digest sentence with the cited fact that owns them (#7308).
// A whole-sentence set check lets a sentence citing two deals put deal A's amount or closing date under deal B
// because both figures appear somewhere in the cited set. This module checks each clause against the cited facts:
//   - Every figure and date in the sentence must still appear in the cited set (preserving the existing grounding rule).
//   - Every figure and date in one clause must belong to at least one common cited fact (no mixing deal A's amount with
//     deal B's date in the same clause), and must not swap two amounts within that fact (via amountPairingGuard).
//   - When several cited facts hold figures or dates, a clause whose subject tokens clearly match one fact must hold
//     figures/dates from that fact; a comma-separated continuation clause without its own subject inherits the active
//     fact when it supplies the complementary kind (a date after a figure, or a figure after a date).
import { amountPairingGuard } from './amount-pairing.ts';
import { figuresIn, sameFigure, type Figure } from './meeting-ask.ts';

// A date as people write it: "2026-12-01", "01/12/2026" or "1/12" (day first, as Vietnamese write it; the year may be left out).
const DATE = /(?<![\d./-])(?:\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{2,4}|\d{1,2}\/\d{1,2})(?![\d/]|-\d)/gu;

export interface Day {
  y: number | null;
  m: number;
  d: number;
}

export function daysIn(text: string): Day[] {
  return [...text.matchAll(DATE)].map((hit) => {
    const iso = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(hit[0]);
    if (iso) return { y: Number(iso[1]), m: Number(iso[2]), d: Number(iso[3]) };
    const [d = 0, m = 0, y] = hit[0].split('/').map(Number);
    return { y: y === undefined ? null : y < 100 ? 2000 + y : y, m, d };
  });
}

export const withoutDays = (text: string): string => text.replace(DATE, ' ');

export const sameDay = (claimed: Day, held: Day): boolean =>
  held.m === claimed.m && held.d === claimed.d && (claimed.y === null || held.y === null || held.y === claimed.y);

// Each figure of a clause needs a figure of its own in the fact (#9392): "2 trên 2 người đã ký" is not "signed: 1 of 2", whose only 2 is the second figure of the fact, although every figure of the clause is written
// somewhere in it. A figure the clause writes twice must be written twice. Each text's figures are counted once into a map from the figure to its count (a decision or a note has no length limit), so the check is
// linear in the figures of the clause and of the fact, never a rescan of the fact's figures for every figure of the clause.
const figureKey = (figure: Figure): string => `${figure.digits}|${figure.separators}`;
function countFigures(figures: readonly Figure[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const figure of figures) {
    const key = figureKey(figure);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

const TOKEN = /(?<![\p{L}\p{N}])\p{L}(?:[\p{L}\p{N}]|-(?=[\p{L}\p{N}]))*/gu;
const CLAUSE_SEP = /([;\n]|[.!?,](?=\s|$)|\s(?:và|and)\s)/giu;
const MAX_CLAUSES = 400;

const SKIP = new Set([
  // Currencies and scales.
  'triệu', 'trieu', 'nghìn', 'ngàn', 'nghin', 'tỷ', 'tỉ', 'trăm', 'tr', 'đồng', 'dong', 'vnd', 'usd', 'eur', 'đô', 'la',
  'million', 'billion', 'thousand', 'hundred', 'trillion', 'bn',
  // Function words (Vietnamese and English).
  'và', 'là', 'của', 'cho', 'với', 'các', 'những', 'một', 'được', 'đã', 'sẽ', 'có', 'không', 'về', 'tại', 'trong', 'trên',
  'theo', 'này', 'đó', 'từ', 'đến', 'tới', 'trước', 'sau',
  'the', 'and', 'for', 'with', 'that', 'this', 'are', 'was', 'will', 'has', 'have', 'from', 'about', 'of', 'in', 'to', 'do',
  'as', 'not', 'yet', 'or', 'by', 'on', 'at',
  // Generic money, date, and brief framing words.
  'giá', 'trị', 'tổng', 'tiền', 'mức', 'khoản', 'số', 'ngày', 'tháng', 'năm', 'hạn', 'chốt', 'dự', 'kiến', 'cơ', 'hội',
  'việc', 'buổi', 'họp', 'mới',
  'open', 'deal', 'item', 'decision', 'last', 'meeting', 'stage', 'amount', 'expected', 'close', 'due', 'status', 'owner',
  'accepted', 'task', 'given', 'anyone', 'supplier', 'payable', 'recent', 'bill', 'bills', 'customer', 'receivable', 'sales',
  'invoice', 'invoices', 'number', 'date', 'issued', 'total', 'paid', 'unpaid', 'overdue', 'since', 'oldest', 'esign',
  'contract', 'confirmed', 'obligation', 'value', 'expires', 'renewal', 'notice', 'auto-renew', 'pending', 'signed',
  'completed', 'progress', 'other', 'currency', 'currencies',
]);

function subjectTokens(noDaysText: string): Map<string, number> {
  const normalized = noDaysText.normalize('NFKC');
  const out = new Map<string, number>();
  let prevWord: string | null = null;
  let prevEnd = 0;

  for (const m of normalized.matchAll(TOKEN)) {
    const raw = m[0];
    const lower = raw.toLowerCase();
    const start = m.index;
    const end = start + raw.length;
    const len = [...lower].length;
    const adjacent = prevWord !== null && /^\s+$/u.test(normalized.slice(prevEnd, start));

    if (len === 1) {
      if (adjacent && prevWord !== null) {
        const bigram = `${prevWord} ${lower}`;
        out.set(bigram, Math.max(out.get(bigram) ?? 0, 2));
      }
      prevWord = null;
    } else if (SKIP.has(lower)) {
      prevWord = null;
    } else {
      const weight = /\d/.test(raw) || (raw === raw.toUpperCase() && /^[A-Z]{2,}$/.test(raw)) ? 2 : 1;
      out.set(lower, Math.max(out.get(lower) ?? 0, weight));
      prevWord = lower;
      prevEnd = end;
    }
  }
  return out;
}

interface FactInfo {
  noDays: string;
  days: Day[];
  figures: Figure[];
  figureCounts: Map<string, number>;
  tokens: Map<string, number>;
  swapped: (text: string) => boolean;
}

function hasAtMostOneDistinctiveToken(leader: FactInfo, others: readonly FactInfo[]): boolean {
  let distinctive = 0;
  for (const tok of leader.tokens.keys()) {
    if (!others.some((o) => o.tokens.has(tok))) {
      distinctive += 1;
      if (distinctive > 1) return false;
    }
  }
  return true;
}

/**
 * Whether every date and figure in a brief or digest sentence is grounded in the cited facts and paired with the
 * cited fact that owns it.
 */
export function briefFiguresPaired(sentenceText: string, citedTexts: readonly string[]): boolean {
  const sentenceDays = daysIn(sentenceText);
  const sentenceNoDays = withoutDays(sentenceText);
  const sentenceFigures = figuresIn(sentenceNoDays);
  if (sentenceDays.length === 0 && sentenceFigures.length === 0) return true;

  const factInfos: FactInfo[] = citedTexts.map((text) => {
    const noDays = withoutDays(text);
    const figures = figuresIn(noDays);
    return {
      noDays,
      days: daysIn(text),
      figures,
      figureCounts: countFigures(figures),
      tokens: subjectTokens(noDays),
      swapped: amountPairingGuard(noDays),
    };
  });

  // Whole-sentence grounding check (preserves the existing rule for dates and figures).
  const allDays = factInfos.flatMap((f) => f.days);
  for (const day of sentenceDays) {
    if (!allDays.some((held) => sameDay(day, held))) return false;
  }
  const allFigures = factInfos.flatMap((f) => f.figures);
  for (const figure of sentenceFigures) {
    if (!allFigures.some((held) => sameFigure(held, figure))) return false;
  }

  const parts = sentenceText.normalize('NFKC').split(CLAUSE_SEP);
  let active: { leaders: FactInfo[]; kind: 'figure' | 'date' } | null = null;

  for (let i = 0, clauseCount = 0; i < parts.length && clauseCount < MAX_CLAUSES; i += 2, clauseCount += 1) {
    const leadingSep = i === 0 ? '' : (parts[i - 1] ?? '').trim();
    if (leadingSep !== ',') active = null;

    const clause = (parts[i] ?? '').trim();
    if (clause === '') continue;

    const clauseDays = daysIn(clause);
    const clauseNoDays = withoutDays(clause);
    const clauseFigures = figuresIn(clauseNoDays);
    if (clauseDays.length === 0 && clauseFigures.length === 0) continue;

    // Same-fact holder check: every figure and date in one clause must belong to at least one common cited fact. `holders` is the facts that write each figure of the clause somewhere (the set rule, as before #9392);
    // `onceHolders` is those that write each figure as often as the clause does, one to one. The one-to-one rule only ever DROPS more (a clause no fact holds one to one, below, and a confident leader that does
    // not hold it one to one); every other decision below reads `holders` as it did, so a sentence dropped before is still dropped.
    const clauseCounts = countFigures(clauseFigures);
    const holders: FactInfo[] = [];
    const onceHolders: FactInfo[] = [];
    for (const f of factInfos) {
      if (!clauseDays.every((d) => f.days.some((k) => sameDay(d, k)))) continue;
      let written = true;
      let writtenAsOften = true;
      for (const [key, need] of clauseCounts) {
        const have = f.figureCounts.get(key) ?? 0;
        if (have === 0) {
          written = false;
          break;
        }
        if (have < need) writtenAsOften = false;
      }
      if (!written) continue;
      holders.push(f);
      if (writtenAsOften) onceHolders.push(f);
    }
    if (holders.length === 0 || onceHolders.length === 0) return false;

    // Intra-fact swap check: reject swapped amounts within every holding fact.
    if (holders.every((h) => h.swapped(clauseNoDays))) return false;

    // Cross-fact pairing check when multiple cited facts exist.
    if (factInfos.length > 1) {
      const competitors =
        clauseFigures.length > 0 && clauseDays.length > 0
          ? factInfos.filter((f) => f.figures.length > 0 || f.days.length > 0)
          : clauseFigures.length > 0
            ? factInfos.filter((f) => f.figures.length > 0)
            : factInfos.filter((f) => f.days.length > 0);

      if (competitors.length >= 2) {
        const clauseTokens = subjectTokens(clauseNoDays);
        let bestScore = 0;
        let leaders: FactInfo[] = [];

        for (const c of competitors) {
          let score = 0;
          for (const [tok, cw] of clauseTokens) {
            const fw = c.tokens.get(tok);
            if (fw !== undefined) score += Math.max(cw, fw);
          }
          if (score > bestScore) {
            bestScore = score;
            leaders = [c];
          } else if (score === bestScore && score > 0) {
            leaders.push(c);
          }
        }

        const leaderHolds = leaders.some((l) => holders.includes(l));
        const confident =
          bestScore >= 2 ||
          (bestScore === 1 &&
            leaders.length < competitors.length &&
            leaders.every((l) =>
              hasAtMostOneDistinctiveToken(
                l,
                leaderHolds ? competitors.filter((c) => !leaders.includes(c)) : holders,
              ),
            ));

        if (confident) {
          if (!leaderHolds) return false;
          if (!leaders.some((l) => onceHolders.includes(l))) return false;
          if (leaders.length < competitors.length) {
            if (clauseFigures.length > 0 && clauseDays.length === 0) {
              active = { leaders, kind: 'figure' };
            } else if (clauseDays.length > 0 && clauseFigures.length === 0) {
              active = { leaders, kind: 'date' };
            } else {
              active = null;
            }
          }
        } else if (bestScore === 0 && leadingSep === ',' && active !== null) {
          const complementary =
            (active.kind === 'figure' && clauseDays.length > 0 && clauseFigures.length === 0) ||
            (active.kind === 'date' && clauseFigures.length > 0 && clauseDays.length === 0);
          if (
            complementary &&
            active.leaders.every((a) => competitors.includes(a)) &&
            !active.leaders.some((a) => holders.includes(a))
          ) {
            return false;
          }
        }
      }
    }
  }

  return true;
}
