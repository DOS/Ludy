// SPDX-License-Identifier: AGPL-3.0-only
import { Landing } from '../../components/landing/landing';
import { vi } from '../../content/vi';
import { getRequestEdition } from '../../lib/request-edition';

export default async function VietnamesePage() {
  const edition = await getRequestEdition();
  return <Landing dict={vi} edition={edition} />;
}
