// SPDX-License-Identifier: AGPL-3.0-only
// Dismissed contact profile suggestions (#6494): "Bỏ qua" is remembered per partyId:field:value
// in localStorage so a dismissed suggestion does not reappear in this browser. Guarded against
// SSR, private browsing, or blocked storage (following conversation-dismissed.ts).
const KEY = 'ludy:dismissed-profile-suggestions';
export const DISMISSED_PROFILE_SUGGESTIONS_MAX = 200;

export function profileSuggestionDismissKey(partyId: string, field: string, value: string): string {
  return `${partyId}:${field}:${value}`;
}

function read(): string[] {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return [];
    const parsed: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

export function dismissedProfileSuggestions(): string[] {
  return read();
}

export function isProfileSuggestionDismissed(partyId: string, field: string, value: string): boolean {
  return read().includes(profileSuggestionDismissKey(partyId, field, value));
}

export function dismissProfileSuggestion(partyId: string, field: string, value: string): string[] {
  const key = profileSuggestionDismissKey(partyId, field, value);
  const current = read().filter((item) => item !== key);
  const kept = [...current, key].slice(-DISMISSED_PROFILE_SUGGESTIONS_MAX);
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(KEY, JSON.stringify(kept));
    }
  } catch {
    // Not remembered; the dismissal still holds in local component state.
  }
  return kept;
}
