// SPDX-License-Identifier: AGPL-3.0-only
// The meeting page keys several sibling components by the meeting id (so a link to another meeting in place remounts each). The keys must differ from one component to the next: the same key on siblings
// makes React duplicate or drop children on a re-render, and a click on a cited line then showed the agenda card twice (#4066). The AI e2e spec of #4050 checks the page itself; this guards the source.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// A key expression written in any spelling of the meeting id (`id`, `${id}` in a template, `String(id)`, `meeting.id`), reduced to what it names, so two siblings spelled differently still collide.
const keyOfId = (expression: string): string => expression.replace(/String\(|\)|[`\s]/g, '').replace(/\$\{([^}]*)\}/g, '$1').replace(/\bmeeting\./g, '');

describe('the meeting page', () => {
  it('gives every component keyed by the meeting id a key of its own', () => {
    const source = readFileSync(new URL('../src/routes/meeting-detail.tsx', import.meta.url), 'utf8');
    const keys = [...source.matchAll(/\bkey=\{((?:[^{}]|\$\{[^}]*\})*)\}/g)].map((m) => m[1] as string).filter((k) => /\bid\b/.test(k)).map(keyOfId);
    expect(keys.length).toBeGreaterThanOrEqual(6);
    expect(new Set(keys).size).toBe(keys.length);
  });

  // A redaction removes words from the transcript. A card that holds a model's answer in its own state (an AI card: label, title, template, commitments, ask, open points, procedure, sales insight) would go on
  // showing text that was written from the words just removed (L15). The page bumps `redactedEpoch` after a redaction, and a key that ends in it remounts the card, which drops that state.
  it('keys every card that holds a model answer by the redaction epoch, so a redaction clears it', () => {
    const source = readFileSync(new URL('../src/routes/meeting-detail.tsx', import.meta.url), 'utf8');
    const keyOf = (component: string): string | undefined => new RegExp(`<${component}\\b[^>]*?\\bkey=\\{((?:[^{}]|\\$\\{[^}]*\\})*)\\}`).exec(source)?.[1];
    for (const component of ['MeetingLabelSuggest', 'MeetingTitleSuggest', 'MeetingTemplateSuggest', 'MeetingCommitments', 'MeetingAskThis', 'MeetingOpenPoints', 'MeetingProcedure', 'MeetingSalesInsight']) {
      const key = keyOf(component);
      expect(key, `${component} has a key`).toBeDefined();
      expect(key, `${component} key ends in the redaction epoch`).toMatch(/\$\{redactedEpoch\}`$/);
    }
  });

  it('hands the redaction epoch to the cards that read the meeting themselves (chapters, tracked words, adherence, notes, the transcript, the results)', () => {
    const source = readFileSync(new URL('../src/routes/meeting-detail.tsx', import.meta.url), 'utf8');
    for (const component of ['MeetingChapters', 'MeetingTrackerHits', 'MeetingAdherence', 'MeetingNotes']) {
      expect(source, `${component} gets the epoch`).toMatch(new RegExp(`<${component}\\b[^>]*\\bredactedEpoch=\\{redactedEpoch\\}`));
    }
    // The transcript and the results take it inside their `redaction` object. Only the component's own element is read: from its tag to the first self-closing `/>` on a line of its own, so a later `redactedEpoch`
    // elsewhere on the page cannot satisfy the check.
    for (const component of ['MeetingTranscript', 'MeetingResults']) {
      const element = new RegExp(`<${component}\\b[\\s\\S]*?\\n\\s*\\/>`).exec(source)?.[0] ?? '';
      expect(element, `${component} element found`).not.toBe('');
      expect(element, `${component} gets the epoch`).toMatch(/redaction=\{\{[\s\S]*?\bredactedEpoch\b[\s\S]*?\}\}/);
    }
  });

  it('reads a card key out of the source and reads a missing epoch as a missing epoch', () => {
    const keyOf = (src: string, component: string): string | undefined => new RegExp(`<${component}\\b[^>]*?\\bkey=\\{((?:[^{}]|\\$\\{[^}]*\\})*)\\}`).exec(src)?.[1];
    expect(keyOf('<Card key={`card-${id}-${redactedEpoch}`} a={1} />', 'Card')).toMatch(/\$\{redactedEpoch\}`$/);
    expect(keyOf('<Card key={`card-${id}`} a={1} />', 'Card')).not.toMatch(/\$\{redactedEpoch\}`$/);
    expect(keyOf('<Other key={`card-${id}-${redactedEpoch}`} />', 'Card')).toBeUndefined();
  });

  it('catches siblings keyed the same in different spellings', () => {
    expect(keyOfId('id')).toBe(keyOfId('`${id}`'));
    expect(keyOfId('id')).toBe(keyOfId('String(id)'));
    expect(keyOfId('`chapters-${id}`')).not.toBe(keyOfId('`adherence-${id}`'));
  });

  // A search or Ask hit opens the meeting at `?seg=<line id>` (L2, #2589; #7442): the router keeps the id only when it has the shape of one, the page reads it from the address, and the transcript gets it as
  // `focusSegmentId`. A rename of `seg` or of the prop on one side only would break "opens at its line" for every hit with every render test green.
  it('hands the route\'s seg to the transcript as focusSegmentId', () => {
    const router = readFileSync(new URL('../src/router.tsx', import.meta.url), 'utf8');
    expect(router).toMatch(/validateSearch:[^\n]*typeof search\.seg === 'string'[^\n]*\{ seg: search\.seg\.toLowerCase\(\) \}/);
    expect(router).toContain('[0-9a-f-]{36}');
    const source = readFileSync(new URL('../src/routes/meeting-detail.tsx', import.meta.url), 'utf8');
    expect(source).toMatch(/const \{ seg \} = useSearch\(\{ strict: false \}\) as \{ seg\?: string \}/);
    const element = /<MeetingTranscript\b[\s\S]*?\n\s*\/>/.exec(source)?.[0] ?? '';
    expect(element).toMatch(/\{\.\.\.\(seg \? \{ focusSegmentId: seg \} : \{\}\)\}/);
  });
});
