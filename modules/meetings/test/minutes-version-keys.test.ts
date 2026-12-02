// SPDX-License-Identifier: AGPL-3.0-only
// Unit checks for the keys of a second-language minutes version (#5784): the one rule for what the published original holds, and the refusal for a version that lacks a part of it.
import { describe, expect, it } from 'vitest';
import { DomainError } from '@ludy/kernel-runtime';
import { missingVersionKeys, versionIncomplete } from '../src/minutes-version.ts';
import { sourceSegments } from '../src/minutes-segments.ts';

const ITEM_A = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const ITEM_B = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c';

describe('the segments of the published original', () => {
  it('lists the summary, each non-blank decision by its place in the list, then each action item with a title, in that order', () => {
    const segments = sourceSegments(
      { summary: 'Chốt báo giá.', decisions: ['Giữ giá cũ', '   ', 7, 'Gửi lại hợp đồng'] },
      [
        { id: ITEM_A, title: 'Gửi báo giá' },
        { id: ITEM_B, title: '  ' },
      ],
    );
    // The blank decision keeps its place (decision:1 is not used, decision:3 is the last), a blank item has no segment.
    expect(segments.map((s) => s.key)).toEqual(['summary', 'decision:0', 'decision:3', `item:${ITEM_A}`]);
    expect(segments.map((s) => s.text)).toEqual(['Chốt báo giá.', 'Giữ giá cũ', 'Gửi lại hợp đồng', 'Gửi báo giá']);
  });

  it('has no summary segment for a blank summary, none for a result that is missing, and no segment at all for nothing', () => {
    expect(sourceSegments({ summary: ' ', decisions: [] }, []).map((s) => s.key)).toEqual([]);
    expect(sourceSegments(undefined, [{ id: ITEM_A, title: 'Gửi báo giá' }]).map((s) => s.key)).toEqual([`item:${ITEM_A}`]);
    expect(sourceSegments(null, []).map((s) => s.key)).toEqual([]);
    expect(sourceSegments({ summary: 'Chốt báo giá.', decisions: 'not a list' }, []).map((s) => s.key)).toEqual(['summary']);
  });
});

describe('the parts of the original a version leaves out', () => {
  const original = [{ key: 'summary' }, { key: 'decision:0' }, { key: `item:${ITEM_A}` }];

  it('is empty for a whole version, whatever order or extra keys it holds', () => {
    expect(missingVersionKeys(original, new Set(['summary', 'decision:0', `item:${ITEM_A}`]))).toEqual([]);
    expect(missingVersionKeys(original, new Set([`item:${ITEM_A}`, 'decision:0', 'summary', 'decision:9']))).toEqual([]);
    expect(missingVersionKeys([], new Set())).toEqual([]);
  });

  it('names each missing key, in the original\'s order', () => {
    expect(missingVersionKeys(original, new Set(['summary']))).toEqual(['decision:0', `item:${ITEM_A}`]);
    expect(missingVersionKeys(original, new Set(['decision:0']))).toEqual(['summary', `item:${ITEM_A}`]);
    expect(missingVersionKeys(original, new Set())).toEqual(['summary', 'decision:0', `item:${ITEM_A}`]);
  });

  it('is refused as one code with the status of the place that met it, naming the count and the first key and no text', () => {
    const atPublish = versionIncomplete(['decision:0', `item:${ITEM_A}`], 422);
    expect(atPublish).toBeInstanceOf(DomainError);
    expect(atPublish).toMatchObject({ code: 'MINUTES_VERSION_INCOMPLETE', status: 422 });
    expect(atPublish.message).toContain('2 parts');
    expect(atPublish.message).toContain('decision:0');
    expect(versionIncomplete(['summary'], 409)).toMatchObject({ code: 'MINUTES_VERSION_INCOMPLETE', status: 409 });
    expect(versionIncomplete(['summary'], 409).message).toContain('1 part ');
  });
});
