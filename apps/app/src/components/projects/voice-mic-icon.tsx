// SPDX-License-Identifier: AGPL-3.0-only
// Lightweight microphone icon kept separate from VoiceTaskCaptureSheet so callers can lazy-load
// the capture sheet and Web Speech adapter without defeating code splitting (#11627).
import { cn } from '@ludy/ui/lib/utils';

export function VoiceMicIcon({ className }: { className?: string | undefined }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn('size-4 shrink-0', className)}
    >
      <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
      <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
      <line x1="12" x2="12" y1="19" y2="22" />
    </svg>
  );
}
