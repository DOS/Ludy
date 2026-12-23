// SPDX-License-Identifier: AGPL-3.0-only
import type { Locale } from './locale.ts';
import type { Messages } from './messages/vi.ts';

// Keep use-intl/core's AppConfig aligned with the app's Locale and Messages types without wrapping Messages in
// Branded<T> eagerly across 53k+ keys; branded tokens are stripped lazily per leaf in use-intl-types.d.ts (#11923).
declare module 'use-intl/core' {
  interface AppConfig {
    Locale: Locale;
    Messages: Messages;
  }
}
