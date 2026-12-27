// SPDX-License-Identifier: AGPL-3.0-only
import type { ComponentType, SVGProps } from 'react';
import type { CoreAppKey } from '../../content/site';

type Props = SVGProps<SVGSVGElement>;

// Calculator / accounting ledger silhouette: rounded body, top --brand-spark display bar, numeric keypad and tall "=" key.
export function FinanceLogo(props: Props) {
  return (
    <svg viewBox="0 0 28 28" fill="none" aria-hidden="true" {...props}>
      <rect x="5.25" y="3.5" width="17.5" height="21" rx="3.5" stroke="var(--accent)" strokeWidth="1.9" />
      <rect x="8.5" y="6.75" width="11" height="4" rx="1.3" fill="var(--brand-spark)" />
      <circle cx="9.75" cy="14.75" r="1.3" fill="var(--accent)" />
      <circle cx="14" cy="14.75" r="1.3" fill="var(--accent)" />
      <circle cx="9.75" cy="19.25" r="1.3" fill="var(--accent)" />
      <circle cx="14" cy="19.25" r="1.3" fill="var(--accent)" />
      <rect x="17.1" y="13.5" width="2.6" height="7" rx="1.3" fill="var(--accent)" />
    </svg>
  );
}

// Project checklist board silhouette: clipped board frame with --brand-spark completion check and task lines.
export function TeamworkLogo(props: Props) {
  return (
    <svg viewBox="0 0 28 28" fill="none" aria-hidden="true" {...props}>
      <rect x="5" y="5.5" width="18" height="19" rx="3.5" stroke="var(--accent)" strokeWidth="1.9" />
      <path d="M10.5 5.5V4.8C10.5 3.8 11.3 3 12.3 3H15.7C16.7 3 17.5 3.8 17.5 4.8V5.5" stroke="var(--accent)" strokeWidth="1.9" strokeLinecap="round" />
      <path d="M8.5 12.2L10.4 14.1L13.8 10.6" stroke="var(--brand-spark)" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M16.2 12.4H19.5" stroke="var(--accent)" strokeWidth="1.9" strokeLinecap="round" />
      <circle cx="10.2" cy="18.5" r="1.4" fill="var(--brand-spark)" />
      <path d="M13.8 18.5H19.5" stroke="var(--accent)" strokeWidth="1.9" strokeLinecap="round" />
    </svg>
  );
}

export function CrmLogo(props: Props) {
  return (
    <svg viewBox="0 0 28 28" fill="none" aria-hidden="true" {...props}>
      <path d="M14 5C9.03 5 5 8.7 5 13.3C5 15.65 6.06 17.77 7.77 19.26L6.6 23.2L10.8 21.55C11.81 21.84 12.88 22 14 22C18.97 22 23 18.3 23 13.7" stroke="var(--accent)" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="14" cy="13.5" r="2.75" stroke="var(--accent)" strokeWidth="1.9" />
      <circle cx="21.5" cy="7.5" r="3" fill="var(--brand-spark)" />
    </svg>
  );
}

// Right-facing megaphone silhouette with bottom-left handle and --brand-spark sound waves.
export function MarketingLogo(props: Props) {
  return (
    <svg viewBox="0 0 28 28" fill="none" aria-hidden="true" {...props}>
      <path d="M3.75 11.2C3.75 10.4 4.4 9.75 5.2 9.75H8.5L17.1 5.4C17.95 4.98 18.95 5.6 18.95 6.55V19.45C18.95 20.4 17.95 21.02 17.1 20.6L8.5 16.25H5.2C4.4 16.25 3.75 15.6 3.75 14.8V11.2Z" stroke="var(--accent)" strokeWidth="1.9" strokeLinejoin="round" />
      <path d="M6.75 16.25L8.25 21.9C8.45 22.65 9.1 23.15 9.85 23.15H10.4C11.3 23.15 11.95 22.3 11.7 21.45L10.3 16.25" stroke="var(--accent)" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M21.6 10.2C22.5 11 23 12 23 13C23 14 22.5 15 21.6 15.8" stroke="var(--brand-spark)" strokeWidth="1.9" strokeLinecap="round" />
      <path d="M23.8 7.9C25.15 9.2 25.85 11 25.85 13C25.85 15 25.15 16.8 23.8 18.1" stroke="var(--brand-spark)" strokeWidth="1.9" strokeLinecap="round" />
    </svg>
  );
}

export function HrLogo(props: Props) {
  return (
    <svg viewBox="0 0 28 28" fill="none" aria-hidden="true" {...props}>
      <path d="M5 22.5C5 18.2 8.9 15 14 15C19.1 15 23 18.2 23 22.5" stroke="var(--accent)" strokeWidth="1.9" strokeLinecap="round" />
      <circle cx="14" cy="9.5" r="3.5" stroke="var(--accent)" strokeWidth="1.9" />
      <path d="M9.5 22.5C9.5 20.2 11.5 18.6 14 18.6C16.5 18.6 18.5 20.2 18.5 22.5" stroke="var(--accent)" strokeWidth="1.9" strokeLinecap="round" />
      <circle cx="21.5" cy="9.5" r="2.6" fill="var(--brand-spark)" />
    </svg>
  );
}

export function SignLogo(props: Props) {
  return (
    <svg viewBox="0 0 28 28" fill="none" aria-hidden="true" {...props}>
      <path d="M14 4.5L22 12.5L15.2 22.5H12.8L6 12.5L14 4.5Z" stroke="var(--accent)" strokeWidth="1.9" strokeLinejoin="round" />
      <path d="M14 4.5V12.5" stroke="var(--accent)" strokeWidth="1.9" strokeLinecap="round" />
      <path d="M9 22.5H19" stroke="var(--accent)" strokeWidth="1.9" strokeLinecap="round" />
      <circle cx="14" cy="14" r="2.5" fill="var(--brand-spark)" />
    </svg>
  );
}

// Dual overlapping team chat bubbles with --brand-spark live message dots.
export function MessengerLogo(props: Props) {
  return (
    <svg viewBox="0 0 28 28" fill="none" aria-hidden="true" {...props}>
      <path d="M7.5 5H17C18.93 5 20.5 6.57 20.5 8.5V14C20.5 15.93 18.93 17.5 17 17.5H10.2L6.2 20.5V17.5C4.98 17.15 4 16.05 4 14.7V8.5C4 6.57 5.57 5 7.5 5Z" stroke="var(--accent)" strokeWidth="1.9" strokeLinejoin="round" />
      <path d="M20.5 11.5H21.2C22.75 11.5 24 12.75 24 14.3V19C24 20.3 23.1 21.4 21.9 21.7V24L18.5 21.8H13.5C12.1 21.8 11 20.8 10.8 19.5" stroke="var(--accent)" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="9" cy="11.25" r="1.3" fill="var(--brand-spark)" />
      <circle cx="12.25" cy="11.25" r="1.3" fill="var(--brand-spark)" />
      <circle cx="15.5" cy="11.25" r="1.3" fill="var(--brand-spark)" />
    </svg>
  );
}

// Rising 3-bar analytics chart on a clean baseline with --brand-spark peak highlight bar.
export function AnalyticsLogo(props: Props) {
  return (
    <svg viewBox="0 0 28 28" fill="none" aria-hidden="true" {...props}>
      <rect x="5.5" y="15.5" width="3.5" height="7.5" rx="1.2" stroke="var(--accent)" strokeWidth="1.9" />
      <rect x="12.45" y="11" width="3.5" height="12" rx="1.2" stroke="var(--accent)" strokeWidth="1.9" />
      <rect x="18.45" y="5.5" width="5.2" height="16.6" rx="1.4" fill="var(--brand-spark)" />
      <path d="M4 23H24" stroke="var(--accent)" strokeWidth="1.9" strokeLinecap="round" />
    </svg>
  );
}

// Vy and AI coworker emblem: primary 4-point spark with --brand-spark core and companion spark.
export function AiLogo(props: Props) {
  return (
    <svg viewBox="0 0 28 28" fill="none" aria-hidden="true" {...props}>
      <path d="M12.5 6.5Q13.3 14.2 21 15Q13.3 15.8 12.5 23.5Q11.7 15.8 4 15Q11.7 14.2 12.5 6.5Z" stroke="var(--accent)" strokeWidth="1.9" strokeLinejoin="round" />
      <circle cx="12.5" cy="15" r="1.6" fill="var(--brand-spark)" />
      <path d="M21.5 3.5Q22.1 6.9 25.5 7.5Q22.1 8.1 21.5 11.5Q20.9 8.1 17.5 7.5Q20.9 6.9 21.5 3.5Z" fill="var(--brand-spark)" />
    </svg>
  );
}

export const APP_LOGOS: Readonly<Record<CoreAppKey, ComponentType<Props>>> = {
  finance: FinanceLogo,
  teamwork: TeamworkLogo,
  crm: CrmLogo,
  marketing: MarketingLogo,
  hr: HrLogo,
  sign: SignLogo,
  messenger: MessengerLogo,
  analytics: AnalyticsLogo,
  ai: AiLogo,
};
