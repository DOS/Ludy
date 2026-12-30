// SPDX-License-Identifier: AGPL-3.0-only
// Minimal 16px stroke icons for Ludy Mail UI using currentColor (zero raw colors, zero extra deps).
import type { SVGProps } from 'react';
import { cn } from '@ludy/ui/lib/utils';

type IconProps = SVGProps<SVGSVGElement>;

function IconFrame({ className, children, ...props }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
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

export function MailComposeIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </IconFrame>
  );
}

export function MailStarIcon({ filled = false, ...props }: IconProps & { filled?: boolean }) {
  return (
    <IconFrame fill={filled ? 'currentColor' : 'none'} {...props}>
      <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
    </IconFrame>
  );
}

export function MailImportantIcon({ filled = false, ...props }: IconProps & { filled?: boolean }) {
  return (
    <IconFrame fill={filled ? 'currentColor' : 'none'} {...props}>
      <path d="M4 5h10l6 7-6 7H4l5-7Z" />
    </IconFrame>
  );
}

export function MailPaperclipIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
    </IconFrame>
  );
}

export function MailReplyIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <polyline points="9 17 4 12 9 7" />
      <path d="M20 18v-2a4 4 0 0 0-4-4H4" />
    </IconFrame>
  );
}

export function MailForwardIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <polyline points="15 17 20 12 15 7" />
      <path d="M4 18v-2a4 4 0 0 1 4-4h12" />
    </IconFrame>
  );
}

export function MailArchiveIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <rect width="20" height="5" x="2" y="3" rx="1" />
      <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" />
      <path d="M10 12h4" />
    </IconFrame>
  );
}

export function MailTrashIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path d="M3 6h18" />
      <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
      <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
    </IconFrame>
  );
}

export function MailInboxIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path d="M22 12h-6l-2 3h-4l-2-3H2" />
      <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z" />
    </IconFrame>
  );
}

export function MailSpamIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path d="M7.86 2h8.28L22 7.86v8.28L16.14 22H7.86L2 16.14V7.86Z" />
      <path d="M12 8v4" />
      <path d="M12 16h.01" />
    </IconFrame>
  );
}

export function MailUnreadIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <rect width="20" height="16" x="2" y="4" rx="2" />
      <path d="m22 7-10 6L2 7" />
    </IconFrame>
  );
}

export function MailReadIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path d="M21.2 8.4c.5.38.8.97.8 1.6v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V10a2 2 0 0 1 .8-1.6l8-6a2 2 0 0 1 2.4 0l8 6Z" />
      <path d="m22 10-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 10" />
    </IconFrame>
  );
}

export function MailSendIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path d="m22 2-7 20-4-9-9-4Z" />
      <path d="M22 2 11 13" />
    </IconFrame>
  );
}

export function MailArrowLeftIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path d="m12 19-7-7 7-7" />
      <path d="M19 12H5" />
    </IconFrame>
  );
}

export function MailImageOffIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <line x1="2" x2="22" y1="2" y2="22" />
      <path d="M10.41 10.41a2 2 0 1 1-2.83-2.83" />
      <line x1="13.5" x2="6" y1="13.5" y2="21" />
      <path d="M3.59 3.59A1.99 1.99 0 0 0 3 5v14a2 2 0 0 0 2 2h14c.55 0 1.052-.22 1.41-.59" />
      <path d="M21 15V5a2 2 0 0 0-2-2H9" />
    </IconFrame>
  );
}

export function MailAlertIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </IconFrame>
  );
}

export function MailFolderIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
    </IconFrame>
  );
}

export function MailKeyboardIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <rect width="20" height="16" x="2" y="4" rx="2" />
      <path d="M6 8h.01" />
      <path d="M10 8h.01" />
      <path d="M14 8h.01" />
      <path d="M18 8h.01" />
      <path d="M8 12h.01" />
      <path d="M12 12h.01" />
      <path d="M16 12h.01" />
      <path d="M7 16h10" />
    </IconFrame>
  );
}

export function MailPrintIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" />
      <path d="M6 9V3a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v6" />
      <rect width="12" height="8" x="6" y="14" rx="1" />
    </IconFrame>
  );
}

export function MailDownloadIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" x2="12" y1="15" y2="3" />
    </IconFrame>
  );
}

export function MailExpandAllIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path d="m7 15 5 5 5-5" />
      <path d="m7 9 5-5 5 5" />
    </IconFrame>
  );
}

export function MailCollapseAllIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path d="m7 20 5-5 5 5" />
      <path d="m7 4 5 5 5-5" />
    </IconFrame>
  );
}

export function MailListIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <line x1="8" x2="21" y1="6" y2="6" />
      <line x1="8" x2="21" y1="12" y2="12" />
      <line x1="8" x2="21" y1="18" y2="18" />
      <line x1="3" x2="3.01" y1="6" y2="6" />
      <line x1="3" x2="3.01" y1="12" y2="12" />
      <line x1="3" x2="3.01" y1="18" y2="18" />
    </IconFrame>
  );
}

export function MailListOrderedIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <line x1="10" x2="21" y1="6" y2="6" />
      <line x1="10" x2="21" y1="12" y2="12" />
      <line x1="10" x2="21" y1="18" y2="18" />
      <path d="M4 6h1v4" />
      <path d="M4 10h2" />
      <path d="M6 18H4c0-1 2-2 2-3s-1-1.5-2-1" />
    </IconFrame>
  );
}

export function MailLinkIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
    </IconFrame>
  );
}

export function MailUploadIcon(props: IconProps) {
  return (
    <IconFrame {...props}>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="17 8 12 3 7 8" />
      <line x1="12" x2="12" y1="3" y2="15" />
    </IconFrame>
  );
}
