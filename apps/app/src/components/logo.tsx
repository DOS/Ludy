// SPDX-License-Identifier: AGPL-3.0-only
import { brandName } from '../i18n/brand.ts';

// The Ludy mark (four keys that spell L, U, D and Y, the Y key teal), the same as on the marketing site.
export function LogoMark({ className = 'size-6' }: { className?: string }) {
  return (
    <svg viewBox="0 0 92 92" className={className} aria-hidden="true">
      <path className="fill-brand-lip" d="M0 15A11 11 0 0 1 11 4H32A11 11 0 0 1 43 15V32A11 11 0 0 1 32 43H11A11 11 0 0 1 0 32ZM49 15A11 11 0 0 1 60 4H81A11 11 0 0 1 92 15V32A11 11 0 0 1 81 43H60A11 11 0 0 1 49 32ZM0 64A11 11 0 0 1 11 53H32A11 11 0 0 1 43 64V81A11 11 0 0 1 32 92H11A11 11 0 0 1 0 81Z" />
      <path className="fill-brand-spark-lip" d="M49 64A11 11 0 0 1 60 53H81A11 11 0 0 1 92 64V81A11 11 0 0 1 81 92H60A11 11 0 0 1 49 81Z" />
      <path className="fill-brand" d="M0 11A11 11 0 0 1 11 0H32A11 11 0 0 1 43 11V28A11 11 0 0 1 32 39H11A11 11 0 0 1 0 28ZM49 11A11 11 0 0 1 60 0H81A11 11 0 0 1 92 11V28A11 11 0 0 1 81 39H60A11 11 0 0 1 49 28ZM0 60A11 11 0 0 1 11 49H32A11 11 0 0 1 43 60V77A11 11 0 0 1 32 88H11A11 11 0 0 1 0 77Z" />
      <path className="fill-brand-spark" d="M49 60A11 11 0 0 1 60 49H81A11 11 0 0 1 92 60V77A11 11 0 0 1 81 88H60A11 11 0 0 1 49 77Z" />
      <path className="fill-none stroke-brand-ink" strokeWidth="7" strokeLinecap="round" strokeLinejoin="round" d="M14.85 8.1V30.9H28.15M61.95 8.1V22.35A8.55 8.55 0 0 0 79.05 22.35V8.1M12 57.1H19.6A11.4 11.4 0 0 1 19.6 79.9H12Z" />
      <path className="fill-none stroke-brand-spark-ink" strokeWidth="7" strokeLinecap="round" strokeLinejoin="round" d="M61.95 57.1L70.5 69.1L79.05 57.1M70.5 69.1V79.9" />
    </svg>
  );
}

export function Logo() {
  return (
    <span className="inline-flex items-center gap-2 font-semibold tracking-tight text-foreground">
      <LogoMark className="h-6 w-6" />
      {brandName()}
    </span>
  );
}
