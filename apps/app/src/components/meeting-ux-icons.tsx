// SPDX-License-Identifier: AGPL-3.0-only
// Minimal accessible SVG icon primitives for Meeting Detail UX (#9221, DESIGN.md §3.7).
import type { SVGProps } from 'react';
import { cn } from '@ludy/ui/lib/utils';

type MeetingIconProps = SVGProps<SVGSVGElement>;

function IconFrame({ className, children, ...props }: MeetingIconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn('size-4 shrink-0', className)}
      {...props}
    >
      {children}
    </svg>
  );
}

export function ChevronRightIcon(props: MeetingIconProps) {
  return (
    <IconFrame {...props}>
      <path d="m9 6 6 6-6 6" />
    </IconFrame>
  );
}

export function PlayIcon(props: MeetingIconProps) {
  return (
    <IconFrame {...props}>
      <polygon points="7 4.5 19 12 7 19.5 7 4.5" />
    </IconFrame>
  );
}

export function PauseIcon(props: MeetingIconProps) {
  return (
    <IconFrame {...props}>
      <rect x="6.5" y="4.5" width="4" height="15" rx="1" />
      <rect x="13.5" y="4.5" width="4" height="15" rx="1" />
    </IconFrame>
  );
}

export function Rewind10Icon(props: MeetingIconProps) {
  return (
    <IconFrame {...props}>
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
    </IconFrame>
  );
}

export function Forward10Icon(props: MeetingIconProps) {
  return (
    <IconFrame {...props}>
      <path d="M21 12a9 9 0 1 1-3-6.7L21 8" />
      <path d="M21 3v5h-5" />
    </IconFrame>
  );
}

export function FollowTranscriptIcon(props: MeetingIconProps) {
  return (
    <IconFrame {...props}>
      <path d="M4 6h10" />
      <path d="M4 12h16" />
      <path d="M4 18h12" />
    </IconFrame>
  );
}
