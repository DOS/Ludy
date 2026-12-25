// SPDX-License-Identifier: AGPL-3.0-only
// Pure-JS PDF canvas renderer built on unpdf/pdfjs with zero .wasm binaries and zero Worker threads (#3325).
// Because unpdf/pdfjs binds WorkerMessageHandler in-process and we disable WASM and eval/font-face injection,
// rendering satisfies Ludy's zero-wasm image guard and strict CSP / Trusted Types headers.
import { groupPdfTextItemsToParagraphs } from './sign-pdf-reader.ts';

export interface PdfPageSize {
  readonly width: number;
  readonly height: number;
}

export interface PdfRenderPageOptions {
  readonly skipImageCheck?: boolean | undefined;
}

export interface PdfDocumentHandle {
  readonly pageCount: number;
  getPageSize(pageNumber: number): Promise<PdfPageSize>;
  renderPage(
    pageNumber: number,
    canvas: HTMLCanvasElement,
    scale: number,
    signal?: AbortSignal,
    options?: PdfRenderPageOptions,
  ): Promise<PdfPageSize>;
  getPageText?: (pageNumber: number) => Promise<string[]>;
  destroy(): Promise<void>;
}

export const PDF_UNSUPPORTED_IMAGE_DECODER_ERROR = 'PDF_UNSUPPORTED_IMAGE_DECODER';

const UNSUPPORTED_IMAGE_FILTER_PATTERN =
  /\/Filter\s*(?:\[[^\]]{0,256}?)?\/(?:CCITTFaxDecode|CCF|JBIG2Decode|JPXDecode)(?=[^A-Za-z0-9_]|$)/;

export function looksLikePdfBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 5) return false;
  return bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
}

export function hasUnsupportedPdfImageFilter(bytes: Uint8Array): boolean {
  // Scan Latin-1 text of PDF objects/streams for scanned-image filters that require WASM in pdf.js
  // (e.g., ImageMask + CCITTFaxDecode is silently dropped by unpdf's ignoreErrors pipeline).
  return UNSUPPORTED_IMAGE_FILTER_PATTERN.test(new TextDecoder('latin1').decode(bytes));
}

function extractImageObjId(args: unknown): string | null {
  if (!Array.isArray(args) || args.length === 0) return null;
  const first = args[0];
  if (typeof first === 'string') return first;
  if (first && typeof first === 'object' && 'data' in first) {
    const data = (first as { data?: unknown }).data;
    if (typeof data === 'string') return data;
  }
  return null;
}

export function hasUnresolvedImageOperators(
  operatorList: { fnArray: ArrayLike<number>; argsArray: ArrayLike<unknown> },
  imageOpCodes: ReadonlySet<number>,
  stores: {
    objs: { has(id: string): boolean; get(id: string): unknown };
    commonObjs: { has(id: string): boolean; get(id: string): unknown };
  },
): boolean {
  for (let i = 0; i < operatorList.fnArray.length; i += 1) {
    const op = operatorList.fnArray[i];
    if (op === undefined || !imageOpCodes.has(op)) continue;
    const objId = extractImageObjId(operatorList.argsArray[i]);
    if (!objId) continue;
    const primary = objId.startsWith('g_') ? stores.commonObjs : stores.objs;
    const fallback = objId.startsWith('g_') ? stores.objs : stores.commonObjs;
    const store = primary.has(objId) ? primary : fallback.has(objId) ? fallback : null;
    if (!store || store.get(objId) == null) {
      return true;
    }
  }
  return false;
}

async function openPdfDocument(rawBytes: Uint8Array | ArrayBuffer) {
  const bytes = rawBytes instanceof Uint8Array ? rawBytes.slice() : new Uint8Array(rawBytes.slice(0));
  if (!looksLikePdfBytes(bytes)) {
    throw new Error('INVALID_PDF_HEADER');
  }

  const pdfjs = await import('unpdf/pdfjs');
  const loadingTask = pdfjs.getDocument({
    data: bytes,
    useWasm: false,
    useWorkerFetch: false,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    disableFontFace: true,
    useSystemFonts: true,
    disableRange: true,
    disableStream: true,
    disableAutoFetch: true,
    enableXfa: false,
    verbosity: pdfjs.VerbosityLevel.ERRORS,
  });

  const doc = await loadingTask.promise;
  return { pdfjs, loadingTask, doc };
}

export const SIGN_AI_MAX_PAGE_CHARS = 250_000;
// Leave generous headroom below /api/rpc/*'s 1 MiB body limit for oRPC envelope framing and UTF-8 / JSON escaping.
export const SIGN_AI_MAX_PAGES_JSON_BYTES = 768 * 1024;

function trimBeforeSplitSurrogate(text: string, end: number): string {
  let limit = Math.min(end, text.length);
  if (limit > 0) {
    const code = text.charCodeAt(limit - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      limit -= 1;
    }
  }
  return text.slice(0, limit).trimEnd();
}

export function budgetPdfPagesForAi(
  rawPages: ReadonlyArray<{ page: number; text: string }>,
  maxJsonBytes = SIGN_AI_MAX_PAGES_JSON_BYTES,
): Array<{ page: number; text: string }> {
  const encoder = new TextEncoder();
  const result: Array<{ page: number; text: string }> = [];
  let usedBytes = 2; // '[' and ']'

  for (const entry of rawPages) {
    const clipped = entry.text.trim().slice(0, SIGN_AI_MAX_PAGE_CHARS);
    if (!clipped) continue;
    const separator = result.length > 0 ? 1 : 0;
    const itemBytes = encoder.encode(JSON.stringify({ page: entry.page, text: clipped })).byteLength;
    if (usedBytes + separator + itemBytes <= maxJsonBytes) {
      result.push({ page: entry.page, text: clipped });
      usedBytes += separator + itemBytes;
      continue;
    }

    const availableForItem = maxJsonBytes - usedBytes - separator;
    let lo = 0;
    let hi = clipped.length;
    let best = '';
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const candidate = trimBeforeSplitSurrogate(clipped, mid);
      const bytes = encoder.encode(JSON.stringify({ page: entry.page, text: candidate })).byteLength;
      if (bytes <= availableForItem) {
        best = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best.length > 0) {
      result.push({ page: entry.page, text: best });
    }
    break;
  }

  return result;
}

export async function extractPdfPagesText(
  rawBytes: Uint8Array | ArrayBuffer,
  options?: {
    priorityPages?: readonly number[] | undefined;
    maxPages?: number | undefined;
    maxChars?: number | undefined;
  },
): Promise<Array<{ page: number; text: string }>> {
  const { loadingTask, doc } = await openPdfDocument(rawBytes);
  try {
    const pages: Array<{ page: number; text: string }> = [];
    const totalAvailablePages = Math.min(doc.numPages, 200);
    const pageBudget = options?.maxPages !== undefined ? Math.max(1, Math.min(totalAvailablePages, options.maxPages)) : totalAvailablePages;
    const orderedPages: number[] = [];
    const seen = new Set<number>();
    for (const p of options?.priorityPages ?? []) {
      if (Number.isInteger(p) && p >= 1 && p <= totalAvailablePages && !seen.has(p)) {
        seen.add(p);
        orderedPages.push(p);
        if (orderedPages.length >= pageBudget) break;
      }
    }
    for (let pageNumber = 1; pageNumber <= totalAvailablePages && orderedPages.length < pageBudget; pageNumber += 1) {
      if (!seen.has(pageNumber)) {
        orderedPages.push(pageNumber);
      }
    }
    const encoder = new TextEncoder();
    let usedBytes = 2;
    let totalChars = 0;
    for (const pageNumber of orderedPages) {
      const page = await doc.getPage(pageNumber);
      try {
        const textContent = await page.getTextContent();
        const rawText = textContent.items
          .map((item) => ('str' in item && typeof item.str === 'string' ? item.str : ''))
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, SIGN_AI_MAX_PAGE_CHARS);
        const remainingChars =
          options?.maxChars !== undefined ? Math.max(0, options.maxChars - totalChars) : rawText.length;
        const text = rawText.slice(0, remainingChars).trimEnd();
        if (text.length > 0) {
          pages.push({ page: pageNumber, text });
          totalChars += text.length;
          usedBytes += encoder.encode(JSON.stringify({ page: pageNumber, text })).byteLength + 1;
          if (usedBytes >= SIGN_AI_MAX_PAGES_JSON_BYTES || (options?.maxChars !== undefined && totalChars >= options.maxChars)) {
            break;
          }
        }
        if (options?.maxChars !== undefined && totalChars >= options.maxChars) {
          break;
        }
      } finally {
        page.cleanup();
      }
    }
    return budgetPdfPagesForAi(pages, SIGN_AI_MAX_PAGES_JSON_BYTES);
  } finally {
    await doc.cleanup();
    await loadingTask.destroy();
  }
}

type OpenedPdfDocument = Awaited<ReturnType<typeof openPdfDocument>>;

interface CachedPdfDocumentEntry {
  readonly promise: Promise<OpenedPdfDocument>;
  readonly pageActiveCounts: Map<number, number>;
  refs: number;
  destroyed: boolean;
}

const sharedPdfDocumentCache = new WeakMap<Uint8Array, CachedPdfDocumentEntry>();

export function getSharedPdfCacheRefCount(bytes: Uint8Array): number {
  return sharedPdfDocumentCache.get(bytes)?.refs ?? 0;
}

function createPdfDocumentHandle(
  opened: OpenedPdfDocument,
  pageActiveCounts: Map<number, number>,
  onRelease: () => Promise<void>,
): PdfDocumentHandle {
  const { pdfjs, doc } = opened;
  let released = false;

  const acquirePage = async (pageNumber: number) => {
    if (released) {
      throw new Error('PDF_DOCUMENT_DESTROYED');
    }
    const next = (pageActiveCounts.get(pageNumber) ?? 0) + 1;
    pageActiveCounts.set(pageNumber, next);
    try {
      return await doc.getPage(pageNumber);
    } catch (error) {
      const remaining = (pageActiveCounts.get(pageNumber) ?? 1) - 1;
      if (remaining <= 0) {
        pageActiveCounts.delete(pageNumber);
      } else {
        pageActiveCounts.set(pageNumber, remaining);
      }
      throw error;
    }
  };

  const releasePage = (pageNumber: number, page: { cleanup?: () => void }) => {
    const remaining = (pageActiveCounts.get(pageNumber) ?? 1) - 1;
    if (remaining <= 0) {
      pageActiveCounts.delete(pageNumber);
      if (!released) {
        page.cleanup?.();
      }
    } else {
      pageActiveCounts.set(pageNumber, remaining);
    }
  };

  return {
    pageCount: doc.numPages,

    async getPageSize(pageNumber: number): Promise<PdfPageSize> {
      const page = await acquirePage(pageNumber);
      try {
        const viewport = page.getViewport({ scale: 1 });
        return { width: viewport.width, height: viewport.height };
      } finally {
        releasePage(pageNumber, page);
      }
    },

    async renderPage(
      pageNumber: number,
      canvas: HTMLCanvasElement,
      scale: number,
      signal?: AbortSignal,
      options?: PdfRenderPageOptions,
    ): Promise<PdfPageSize> {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const page = await acquirePage(pageNumber);
      try {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        const viewport = page.getViewport({ scale });
        const dpr = typeof window !== 'undefined' ? Math.min(Math.max(window.devicePixelRatio || 1, 1), 2) : 1;
        const pixelWidth = Math.max(1, Math.floor(viewport.width * dpr));
        const pixelHeight = Math.max(1, Math.floor(viewport.height * dpr));

        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;

        const context = canvas.getContext('2d');
        if (!context) {
          throw new Error('CANVAS_2D_UNAVAILABLE');
        }

        const renderTask = page.render({
          canvas,
          canvasContext: context,
          viewport,
          annotationMode: pdfjs.AnnotationMode.ENABLE,
          ...(dpr !== 1 ? { transform: [dpr, 0, 0, dpr, 0, 0] } : {}),
        });

        const onAbort = () => {
          renderTask.cancel();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
          await renderTask.promise;
        } catch (error) {
          if (error instanceof pdfjs.RenderingCancelledException) {
            throw new DOMException('Cancelled', 'AbortError');
          }
          throw error;
        } finally {
          signal?.removeEventListener('abort', onAbort);
        }

        if (!options?.skipImageCheck) {
          if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
          const operatorList = await page.getOperatorList();
          if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

          const imageOps = new Set<number>([
            pdfjs.OPS.paintImageXObject,
            pdfjs.OPS.paintImageXObjectRepeat,
            pdfjs.OPS.paintImageMaskXObject,
            pdfjs.OPS.paintImageMaskXObjectRepeat,
          ]);
          if (hasUnresolvedImageOperators(operatorList, imageOps, page)) {
            throw new Error(PDF_UNSUPPORTED_IMAGE_DECODER_ERROR);
          }
        }

        return { width: viewport.width, height: viewport.height };
      } finally {
        releasePage(pageNumber, page);
      }
    },

    async getPageText(pageNumber: number): Promise<string[]> {
      if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > doc.numPages) {
        return [];
      }
      const page = await acquirePage(pageNumber);
      try {
        const textContent = await page.getTextContent();
        return groupPdfTextItemsToParagraphs(textContent.items);
      } finally {
        releasePage(pageNumber, page);
      }
    },

    async destroy(): Promise<void> {
      if (released) return;
      released = true;
      await onRelease();
    },
  };
}

export async function loadPdfDocument(rawBytes: Uint8Array | ArrayBuffer): Promise<PdfDocumentHandle> {
  if (rawBytes instanceof Uint8Array) {
    let entry = sharedPdfDocumentCache.get(rawBytes);
    if (!entry) {
      if (!looksLikePdfBytes(rawBytes)) {
        throw new Error('INVALID_PDF_HEADER');
      }
      if (hasUnsupportedPdfImageFilter(rawBytes)) {
        throw new Error(PDF_UNSUPPORTED_IMAGE_DECODER_ERROR);
      }
      entry = {
        promise: openPdfDocument(rawBytes),
        pageActiveCounts: new Map(),
        refs: 0,
        destroyed: false,
      };
      sharedPdfDocumentCache.set(rawBytes, entry);
    }

    const activeEntry = entry;
    activeEntry.refs += 1;
    let opened: OpenedPdfDocument;
    try {
      opened = await activeEntry.promise;
    } catch (error) {
      activeEntry.refs -= 1;
      if (activeEntry.refs <= 0 && sharedPdfDocumentCache.get(rawBytes) === activeEntry) {
        sharedPdfDocumentCache.delete(rawBytes);
      }
      throw error;
    }

    return createPdfDocumentHandle(opened, activeEntry.pageActiveCounts, async () => {
      activeEntry.refs -= 1;
      if (activeEntry.refs <= 0 && !activeEntry.destroyed) {
        activeEntry.destroyed = true;
        if (sharedPdfDocumentCache.get(rawBytes) === activeEntry) {
          sharedPdfDocumentCache.delete(rawBytes);
        }
        try {
          await opened.doc.cleanup();
        } finally {
          await opened.loadingTask.destroy();
        }
      }
    });
  }

  const bytes = new Uint8Array(rawBytes);
  if (!looksLikePdfBytes(bytes)) {
    throw new Error('INVALID_PDF_HEADER');
  }
  if (hasUnsupportedPdfImageFilter(bytes)) {
    throw new Error(PDF_UNSUPPORTED_IMAGE_DECODER_ERROR);
  }
  const opened = await openPdfDocument(bytes);
  return createPdfDocumentHandle(opened, new Map(), async () => {
    try {
      await opened.doc.cleanup();
    } finally {
      await opened.loadingTask.destroy();
    }
  });
}

const SIGN_SCAN_VISION_MAX_PAGES = 3;
const SIGN_SCAN_VISION_MAX_DIM_PX = 1280;
const SIGN_SCAN_VISION_MAX_BASE64_CHARS = 280_000;

export interface RasterizedScanPage {
  page: number;
  mediaType: 'image/png' | 'image/jpeg';
  dataBase64: string;
  dataUrl: string;
  widthPx: number;
  heightPx: number;
}

export function selectScanVisionPageNumbers(pageCount: number): number[] {
  if (!Number.isInteger(pageCount) || pageCount <= 0) return [];
  if (pageCount === 1) return [1];
  if (pageCount === 2) return [1, 2];
  if (pageCount === 3) return [1, 2, 3];
  return [1, pageCount - 1, pageCount];
}

export function selectScanThumbnailPageNumbers(pageCount: number): number[] {
  if (!Number.isInteger(pageCount) || pageCount <= 0) return [];
  if (pageCount === 1) return [1];
  return [1, pageCount];
}

function encodeCanvasForScan(
  canvas: HTMLCanvasElement,
  pageNumber: number,
  mediaType: 'image/png' | 'image/jpeg',
  quality?: number,
): RasterizedScanPage | null {
  const dataUrl = mediaType === 'image/jpeg' ? canvas.toDataURL('image/jpeg', quality ?? 0.78) : canvas.toDataURL('image/png');
  const prefix = `data:${mediaType};base64,`;
  if (!dataUrl.startsWith(prefix)) return null;
  return {
    page: pageNumber,
    mediaType,
    dataBase64: dataUrl.slice(prefix.length),
    dataUrl,
    widthPx: canvas.width,
    heightPx: canvas.height,
  };
}

export async function rasterizePdfScanPages(
  rawBytes: Uint8Array | ArrayBuffer,
  options?: {
    thumbnailOnly?: boolean | undefined;
    maxDimPx?: number | undefined;
  },
): Promise<{
  pageCount: number;
  visionPages: RasterizedScanPage[];
  thumbnails: Array<{ page: number; dataUrl: string }>;
}> {
  if (typeof document === 'undefined') {
    return { pageCount: 0, visionPages: [], thumbnails: [] };
  }
  const handle = await loadPdfDocument(rawBytes);
  try {
    const pageCount = handle.pageCount;
    const targetPages = options?.thumbnailOnly
      ? selectScanThumbnailPageNumbers(pageCount)
      : selectScanVisionPageNumbers(pageCount);
    const thumbPageSet = new Set(selectScanThumbnailPageNumbers(pageCount));
    const maxDimCap = Math.min(
      SIGN_SCAN_VISION_MAX_DIM_PX,
      Math.max(120, options?.maxDimPx ?? (options?.thumbnailOnly ? 320 : SIGN_SCAN_VISION_MAX_DIM_PX)),
    );
    const dpr = typeof window !== 'undefined' ? Math.min(Math.max(window.devicePixelRatio || 1, 1), 2) : 1;
    const visionPages: RasterizedScanPage[] = [];
    const thumbnails: Array<{ page: number; dataUrl: string }> = [];

    for (const pageNumber of targetPages.slice(0, SIGN_SCAN_VISION_MAX_PAGES)) {
      const size = await handle.getPageSize(pageNumber);
      const maxPt = Math.max(1, size.width, size.height);
      const dimensionTiers = options?.thumbnailOnly ? [maxDimCap] : [maxDimCap, 960, 720];
      let chosenVision: RasterizedScanPage | null = null;
      let thumbDataUrl: string | null = null;

      for (const dim of dimensionTiers) {
        const canvas = document.createElement('canvas');
        const scale = Math.min(2, dim / (maxPt * dpr));
        await handle.renderPage(pageNumber, canvas, Math.max(0.1, scale), undefined, { skipImageCheck: true });

        let outCanvas = canvas;
        if (canvas.width > SIGN_SCAN_VISION_MAX_DIM_PX || canvas.height > SIGN_SCAN_VISION_MAX_DIM_PX) {
          const downScale = SIGN_SCAN_VISION_MAX_DIM_PX / Math.max(canvas.width, canvas.height);
          const resized = document.createElement('canvas');
          resized.width = Math.max(1, Math.floor(canvas.width * downScale));
          resized.height = Math.max(1, Math.floor(canvas.height * downScale));
          const rCtx = resized.getContext('2d');
          if (rCtx) {
            rCtx.drawImage(canvas, 0, 0, resized.width, resized.height);
            outCanvas = resized;
          }
        }

        // Capture lightweight thumbnail independently of the Vision payload cap so Page 1 / Last Page preview never drops.
        if (thumbPageSet.has(pageNumber) && !thumbDataUrl) {
          const thumbCanvas = document.createElement('canvas');
          const thumbScale = Math.min(1, 320 / Math.max(1, outCanvas.width, outCanvas.height));
          thumbCanvas.width = Math.max(1, Math.floor(outCanvas.width * thumbScale));
          thumbCanvas.height = Math.max(1, Math.floor(outCanvas.height * thumbScale));
          const tCtx = thumbCanvas.getContext('2d');
          if (tCtx) {
            tCtx.drawImage(outCanvas, 0, 0, thumbCanvas.width, thumbCanvas.height);
            thumbDataUrl = thumbCanvas.toDataURL('image/jpeg', 0.72);
          } else {
            thumbDataUrl = outCanvas.toDataURL('image/jpeg', 0.72);
          }
        }

        if (options?.thumbnailOnly) {
          break;
        }

        const pngCandidate = encodeCanvasForScan(outCanvas, pageNumber, 'image/png');
        if (pngCandidate && pngCandidate.dataBase64.length <= SIGN_SCAN_VISION_MAX_BASE64_CHARS) {
          chosenVision = pngCandidate;
          break;
        }

        // Full-color camera scans and red-stamp photos compress much better as JPEG while staying crisp at 1280px.
        const jpegCandidate = encodeCanvasForScan(outCanvas, pageNumber, 'image/jpeg', 0.78);
        if (jpegCandidate && jpegCandidate.dataBase64.length <= SIGN_SCAN_VISION_MAX_BASE64_CHARS) {
          chosenVision = jpegCandidate;
          break;
        }
      }

      if (thumbDataUrl) {
        thumbnails.push({ page: pageNumber, dataUrl: thumbDataUrl });
      }
      if (chosenVision) {
        visionPages.push(chosenVision);
      }
    }

    return {
      pageCount,
      visionPages: options?.thumbnailOnly ? [] : visionPages,
      thumbnails,
    };
  } finally {
    await handle.destroy();
  }
}
