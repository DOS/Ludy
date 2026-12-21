// SPDX-License-Identifier: AGPL-3.0-only
import type { SVGProps } from 'react';

type Props = SVGProps<SVGSVGElement>;

export function FinanceLogo(props: Props) {
  return (
    <svg viewBox="0 0 28 28" fill="none" aria-hidden="true" {...props}>
      <rect x="4" y="5" width="20" height="18" rx="4.5" stroke="var(--accent)" strokeWidth="1.9" />
      <path d="M14 5V23" stroke="var(--accent)" strokeWidth="1.9" />
      <path d="M8.5 11H11" stroke="var(--accent)" strokeWidth="1.9" strokeLinecap="round" />
      <path d="M8.5 16H11" stroke="var(--accent)" strokeWidth="1.9" strokeLinecap="round" />
      <path d="M17 16H19.5" stroke="var(--accent)" strokeWidth="1.9" strokeLinecap="round" />
      <rect x="16.75" y="9.25" width="3.75" height="3.75" rx="1.2" fill="var(--brand-spark)" />
    </svg>
  );
}

export function TeamworkLogo(props: Props) {
  return (
    <svg viewBox="0 0 28 28" fill="none" aria-hidden="true" {...props}>
      <rect x="4" y="4" width="8.5" height="8.5" rx="2.6" stroke="var(--accent)" strokeWidth="1.9" />
      <rect x="15.5" y="4" width="8.5" height="8.5" rx="2.6" stroke="var(--accent)" strokeWidth="1.9" />
      <rect x="4" y="15.5" width="8.5" height="8.5" rx="2.6" stroke="var(--accent)" strokeWidth="1.9" />
      <path d="M12.5 8.25H15.5M8.25 12.5V15.5" stroke="var(--accent)" strokeWidth="1.9" strokeLinecap="round" />
      <rect x="16" y="16" width="7.5" height="7.5" rx="2.4" fill="var(--brand-spark)" />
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

export function MarketingLogo(props: Props) {
  return (
    <svg viewBox="0 0 28 28" fill="none" aria-hidden="true" {...props}>
      <path d="M5.5 14L17.5 6.8C18.8 6 20.4 6.95 20.4 8.45V19.55C20.4 21.05 18.8 22 17.5 21.2L5.5 14Z" stroke="var(--accent)" strokeWidth="1.9" strokeLinejoin="round" />
      <path d="M23.5 10.5C24.4 11.5 24.9 12.7 24.9 14C24.9 15.3 24.4 16.5 23.5 17.5" stroke="var(--accent)" strokeWidth="1.9" strokeLinecap="round" />
      <circle cx="14.5" cy="14" r="2.6" fill="var(--brand-spark)" />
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

export const APP_LOGOS = {
  finance: FinanceLogo,
  teamwork: TeamworkLogo,
  crm: CrmLogo,
  marketing: MarketingLogo,
  hr: HrLogo,
  sign: SignLogo,
};
