// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for Social media upload limits, video detection, and progress/cancel state (#414).
// Kept separate from api.ts so component tests that mock ../lib/api.ts do not need extra stub exports.
import { MAX_SOCIAL_VIDEO_BYTES, SOCIAL_VIDEO_TYPES } from '@ludy/kernel-contract';

export interface UploadProgress {
  loaded: number;
  total: number;
  percent: number;
  fileIndex: number;
  fileCount: number;
  filename: string;
}

export interface UploadFilesOptions {
  onProgress?: ((progress: UploadProgress) => void) | undefined;
  signal?: AbortSignal | undefined;
}

export function resolveSocialVideoMaxBytes(configured?: number | null): number {
  if (typeof configured === 'number' && Number.isSafeInteger(configured) && configured >= 1024 * 1024 && configured <= MAX_SOCIAL_VIDEO_BYTES) {
    return configured;
  }
  return MAX_SOCIAL_VIDEO_BYTES;
}

export function resolveSocialVideoMaxMb(configured?: number | null): number {
  return Math.round(resolveSocialVideoMaxBytes(configured) / (1024 * 1024));
}

export function isSocialVideoFile(file: Pick<File, 'type' | 'name'>): boolean {
  const mime = (file.type || '').toLowerCase();
  if (SOCIAL_VIDEO_TYPES.includes(mime)) return true;
  return /\.(?:mp4|mov|m4v)$/i.test(file.name);
}

export function isUploadAborted(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}
