// SPDX-License-Identifier: AGPL-3.0-only
// Conditional native Web Share action button for public Project share URLs (#14269).
// Delegates to the shared NativeShareButton component with double-click, unmount,
// URL-change, and caller staleness guards matching #14256.
import { NativeShareButton, type NativeShareButtonProps } from '../native-share-button.tsx';

export type ProjectNativeShareButtonProps = NativeShareButtonProps;

export function ProjectNativeShareButton(props: ProjectNativeShareButtonProps) {
  return <NativeShareButton {...props} />;
}
