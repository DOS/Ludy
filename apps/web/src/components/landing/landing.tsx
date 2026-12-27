// SPDX-License-Identifier: AGPL-3.0-only
import type { Dictionary } from '../../content/vi';
import type { Edition } from '../../lib/edition';
import { Agents } from './agents';
import { AppCards } from './app-cards';
import { Faq } from './faq';
import { Hero } from './hero';
import { Pricing } from './pricing';
import { ProductTour } from './product-tour';
import { ProductVideoSection } from './product-video';
import { SiteFooter } from './site-footer';
import { SiteHeader } from './site-header';
import { Trust } from './trust';

// The landing page (8 visual sections): Hero with rotating headline and interactive OrgChart, 60fps product motion video,
// 9-app 3x3 core apps grid, 3-step approval flow + keyboard shortcuts, AI team roster + safety rails, open-source proof,
// Cloud-first Pricing + in-page self-host dock, and concise FAQ + closing CTA.
export function Landing({ dict, edition = 'vn' }: { dict: Dictionary; edition?: Edition }) {
  return (
    <>
      <SiteHeader dict={dict} edition={edition} />
      <main id="main">
        <Hero dict={dict} edition={edition} />
        <ProductVideoSection dict={dict} />
        <AppCards dict={dict} edition={edition} />
        <ProductTour dict={dict} />
        <Agents dict={dict} />
        <Trust dict={dict} />
        <Pricing dict={dict} edition={edition} />
        <Faq dict={dict} showClosingCta tinted={false} edition={edition} />
      </main>
      <SiteFooter dict={dict} edition={edition} />
    </>
  );
}
