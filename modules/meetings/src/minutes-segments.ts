// SPDX-License-Identifier: AGPL-3.0-only
// The segments of the published minutes (#5784): the one rule for which keys the shared summary, decisions and action items produce. It lives in a file of its own, with no import, so the translation source,
// the publish of a second-language version and the readers of a version (the .docx and the follow-up mail) all apply the same rule without the mail or the file importing a translation file (the isolation
// test of translation-isolation.test.ts keeps those two apart).

// Controls (\p{Cc}), format/BiDi/zero-width (\p{Cf}), lone surrogates (\p{Cs}), invisible fillers,
// interlinear annotation controls, Unicode Tags, and whitespace. U+034F (CGJ) stays outside [...] for lint.
const INVISIBLE_OR_BLANK_RE =
  /(?:[\p{Cc}\p{Cf}\p{Cs}\s\u115f\u1160\u180e\u2800\u3164\uffa0\ufff9-\ufffb\u{e0000}-\u{e007f}]|\u034f)+/gu;
const INVISIBLE_ID_CHAR_RE =
  /(?:[\p{Cc}\p{Cf}\p{Cs}\u115f\u1160\u180e\u2800\u3164\uffa0\ufff9-\ufffb\u{e0000}-\u{e007f}]|\u034f)/u;

function isBlankOrInvisible(value: string): boolean {
  return value.replace(INVISIBLE_OR_BLANK_RE, '') === '';
}

/**
 * The segments of a stage's text, in the order a translation (and a second-language version) holds them: the summary, then each decision by its place in the list, then each action item by its id. A
 * blank text has no segment. One rule for the translation source, the publish of a version (which must hold every one of these) and the readers of a version (which refuse one that lacks one).
 */
export function sourceSegments(
  result: { summary?: string | null; decisions?: unknown } | null | undefined,
  items: ReadonlyArray<{ id: string; title: string }> | null | undefined,
): Array<{ key: string; text: string }> {
  const segments: Array<{ key: string; text: string }> = [];
  if (result !== null && result !== undefined && typeof result === 'object' && !Array.isArray(result)) {
    if (typeof result.summary === 'string' && !isBlankOrInvisible(result.summary)) {
      segments.push({ key: 'summary', text: result.summary });
    }
    if (Array.isArray(result.decisions)) {
      for (let index = 0; index < result.decisions.length; index += 1) {
        const decision: unknown = result.decisions[index];
        if (typeof decision === 'string' && !isBlankOrInvisible(decision)) {
          segments.push({ key: `decision:${index}`, text: decision });
        }
      }
    }
  }
  if (Array.isArray(items)) {
    const seenItemKeys = new Set<string>();
    for (const item of items) {
      if (item === null || item === undefined || typeof item !== 'object' || Array.isArray(item)) continue;
      const rawId: unknown = item.id;
      const rawTitle: unknown = item.title;
      if (typeof rawId !== 'string' || typeof rawTitle !== 'string') continue;
      const trimmedId = rawId.trim();
      if (trimmedId === '' || INVISIBLE_ID_CHAR_RE.test(trimmedId) || isBlankOrInvisible(rawTitle)) continue;
      const canonicalId = trimmedId.toLowerCase();
      if (seenItemKeys.has(canonicalId)) continue;
      seenItemKeys.add(canonicalId);
      segments.push({ key: `item:${canonicalId}`, text: rawTitle });
    }
  }
  return segments;
}
