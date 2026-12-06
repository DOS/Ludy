// SPDX-License-Identifier: AGPL-3.0-only
// The URL search of the Household screen (#6784): ?legalEntityId= picks the household it opens on, so a notice about one household opens that one and not the first. A param that fails its check is left out, as on the
// other list screens (plan section 9, #1513).
import { z } from 'zod';
import { zId } from '@ludy/kernel-contract';
import { readSearch, type Defined } from './search.ts';

const zHouseholdSearch = z.object({ legalEntityId: zId.optional().catch(undefined) });
export type HouseholdSearch = Defined<z.output<typeof zHouseholdSearch>>;
export const parseHouseholdSearch = (search: Record<string, unknown>): HouseholdSearch => readSearch(zHouseholdSearch, search);
