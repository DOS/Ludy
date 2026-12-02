// SPDX-License-Identifier: AGPL-3.0-only
// The segments of the published minutes (#5784): the one rule for which keys the shared summary, decisions and action items produce. It lives in a file of its own, with no import, so the translation source,
// the publish of a second-language version and the readers of a version (the .docx and the follow-up mail) all apply the same rule without the mail or the file importing a translation file (the isolation
// test of translation-isolation.test.ts keeps those two apart).

/**
 * The segments of a stage's text, in the order a translation (and a second-language version) holds them: the summary, then each decision by its place in the list, then each action item by its id. A
 * blank text has no segment. One rule for the translation source, the publish of a version (which must hold every one of these) and the readers of a version (which refuse one that lacks one).
 */
export function sourceSegments(
  result: { summary?: string | null; decisions?: unknown } | null | undefined,
  items: ReadonlyArray<{ id: string; title: string }>,
): Array<{ key: string; text: string }> {
  const segments: Array<{ key: string; text: string }> = [];
  if (result) {
    if (typeof result.summary === 'string' && result.summary.trim() !== '') segments.push({ key: 'summary', text: result.summary });
    (Array.isArray(result.decisions) ? (result.decisions as unknown[]) : []).forEach((decision, index) => {
      if (typeof decision === 'string' && decision.trim() !== '') segments.push({ key: `decision:${index}`, text: decision });
    });
  }
  for (const item of items) if (item.title.trim() !== '') segments.push({ key: `item:${item.id}`, text: item.title });
  return segments;
}
