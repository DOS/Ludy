// SPDX-License-Identifier: AGPL-3.0-only
// The text of a prompt a meetings feature gave the model, without the random fence ids (#9348). Each prompt wraps its data
// in tags that carry a fresh 16 hex digit id (`<subject-1f09034a...>`); a test that asserts a short digit string such as
// "090" or "234" is absent from the prompt would fail whenever the id happens to hold it. Only the id is removed (16 hex digits right after `<label-` or `</label-` and right before `>`): every
// word, number and address of the data stays, so the "not given to the model" assertions check exactly what they did.

const FENCE_ID_RE = /(?<=<\/?[a-z]+-)[0-9a-f]{16}(?=>)/gu;

export function withoutFenceIds(prompt: string): string {
  return prompt.replace(FENCE_ID_RE, '');
}
