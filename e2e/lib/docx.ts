// SPDX-License-Identifier: AGPL-3.0-only
// A .docx read back in a spec (#8908): the parts of the zip (each entry inflated, by the central directory) and the paragraphs of its document as plain text (a paragraph's runs joined, table cells included).
import { inflateRawSync } from 'node:zlib';
import { expect } from '@playwright/test';

export function docxParts(bytes: Buffer): Map<string, string> {
  const end = bytes.length - 22;
  expect(bytes.readUInt32LE(end)).toBe(0x06054b50);
  const out = new Map<string, string>();
  let at = bytes.readUInt32LE(end + 16);
  for (let i = 0; i < bytes.readUInt16LE(end + 10); i++) {
    const packed = bytes.readUInt32LE(at + 20);
    const nameLength = bytes.readUInt16LE(at + 28);
    const local = bytes.readUInt32LE(at + 42);
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    out.set(bytes.subarray(at + 46, at + 46 + nameLength).toString('utf8'), inflateRawSync(bytes.subarray(start, start + packed)).toString('utf8'));
    at += 46 + nameLength;
  }
  return out;
}

export const docxParagraphs = (document: string): string[] =>
  document
    .split('</w:p>')
    .map((paragraph) => [...paragraph.matchAll(/<w:t xml:space="preserve">([^<]*)<\/w:t>/gu)].map((m) => m[1] as string).join(''))
    .filter((line) => line !== '');
