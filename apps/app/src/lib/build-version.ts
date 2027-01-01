// SPDX-License-Identifier: AGPL-3.0-only
// The commit this bundle was built from; '' for a bundle the kernel serves itself.
export const BUILD: string = (import.meta.env['VITE_BUILD'] as string | undefined) ?? '';
