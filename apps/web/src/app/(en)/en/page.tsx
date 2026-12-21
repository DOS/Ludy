// SPDX-License-Identifier: AGPL-3.0-only
import { Landing } from '../../../components/landing/landing';
import { getDictionary } from '../../../content/global-en';
import { getRequestEdition } from '../../../lib/request-edition';

export default async function EnglishPage() {
  const edition = await getRequestEdition();
  return <Landing dict={getDictionary('en', edition)} edition={edition} />;
}
