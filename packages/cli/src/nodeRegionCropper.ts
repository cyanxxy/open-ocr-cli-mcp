import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import path from 'node:path';

import type { NormalizedRegion, RegionCropResult, RegionCropper } from '@open-ocr/engine/agentTypes';
import { abortReason, extractBase64Payload, type MediaInput } from '@open-ocr/engine/shared';

const PDF_RENDER_SCALE = 2;
export const MAX_PDF_RENDER_PIXELS = 32_000_000;
const MIN_PDF_RENDER_SCALE = 0.25;

let pdfjsRootDirectory: string | undefined;
function pdfjsPackageRoot(): string {
  pdfjsRootDirectory ??= path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  return pdfjsRootDirectory;
}

/** Local pdfjs-dist asset directories for CJK CMaps, standard fonts, and WASM decoders. */
export function pdfjsDocumentAssetOptions(): {
  cMapUrl: string;
  cMapPacked: true;
  standardFontDataUrl: string;
  wasmUrl: string;
} {
  const root = pdfjsPackageRoot();
  return {
    cMapUrl: `${path.join(root, 'cmaps')}${path.sep}`,
    cMapPacked: true,
    standardFontDataUrl: `${path.join(root, 'standard_fonts')}${path.sep}`,
    wasmUrl: `${path.join(root, 'wasm')}${path.sep}`,
  };
}

type CanvasModule = typeof import('@napi-rs/canvas');
type SharpModule = typeof import('sharp');

let cachedCanvas: Promise<CanvasModule> | undefined;
let cachedSharp: Promise<SharpModule['default']> | undefined;

const loadCanvas = (): Promise<CanvasModule> => (cachedCanvas ??= import('@napi-rs/canvas'));
const loadSharp = (): Promise<SharpModule['default']> => (
  cachedSharp ??= import('sharp').then((mod) => mod.default)
);

function createNapiCanvasFactory(createCanvas: CanvasModule['createCanvas']) {
  return class NapiCanvasFactory {
    constructor(_options?: unknown) {}
    create(width: number, height: number) {
      if (width <= 0 || height <= 0) throw new Error('Invalid canvas size');
      const canvas = createCanvas(width, height);
      return { canvas, context: canvas.getContext('2d') };
    }
    reset(cc: { canvas: ReturnType<CanvasModule['createCanvas']> | null; context: unknown }, width: number, height: number): void {
      if (!cc.canvas) throw new Error('Canvas is not specified');
      if (width <= 0 || height <= 0) throw new Error('Invalid canvas size');
      cc.canvas.width = width;
      cc.canvas.height = height;
    }
    destroy(cc: { canvas: ReturnType<CanvasModule['createCanvas']> | null; context: unknown }): void {
      if (!cc.canvas) throw new Error('Canvas is not specified');
      cc.canvas.width = 0;
      cc.canvas.height = 0;
      cc.canvas = null;
      cc.context = null;
    }
  };
}

const CANVAS_GLOBAL_NAMES = ['DOMMatrix', 'ImageData', 'Path2D'] as const;
type CanvasGlobalName = (typeof CANVAS_GLOBAL_NAMES)[number];
let pdfRenderQueue: Promise<void> = Promise.resolve();

function pixelBox(region: NormalizedRegion, width: number, height: number) {
  const left = Math.max(0, Math.min(width - 1, Math.floor(region.x * width)));
  const top = Math.max(0, Math.min(height - 1, Math.floor(region.y * height)));
  const right = Math.max(left + 1, Math.min(width, Math.ceil((region.x + region.width) * width)));
  const bottom = Math.max(top + 1, Math.min(height, Math.ceil((region.y + region.height) * height)));
  return { left, top, width: right - left, height: bottom - top };
}

/** Inspect EXIF-oriented dimensions and format of an image buffer (lazy-loads sharp). */
export async function inspectImageMetadata(bytes: Uint8Array): Promise<{ width?: number; height?: number; format?: string }> {
  const sharp = await loadSharp();
  const meta = await sharp(bytes, { failOn: 'error' }).metadata();
  const swapsAxes = meta.orientation !== undefined && meta.orientation >= 5 && meta.orientation <= 8;
  return {
    width: swapsAxes ? meta.height : meta.width,
    height: swapsAxes ? meta.width : meta.height,
    format: meta.format,
  };
}

async function cropRaster(bytes: Buffer, region: NormalizedRegion): Promise<RegionCropResult> {
  const sharp = await loadSharp();
  const meta = await sharp(bytes, { failOn: 'error' }).metadata();
  if (!meta.width || !meta.height) throw new Error('Unable to determine document image dimensions');
  // Auto-orient EXIF-rotated images and extract in a single streaming pipeline so normalized
  // coordinates match visual pixels without decoding the entire full-resolution bitmap into JS.
  const swapsAxes = meta.orientation !== undefined && meta.orientation >= 5 && meta.orientation <= 8;
  const width = swapsAxes ? meta.height : meta.width;
  const height = swapsAxes ? meta.width : meta.height;
  const box = pixelBox(region, width, height);
  const output = await sharp(bytes, { failOn: 'error' }).autoOrient().extract(box).png().toBuffer();
  return {
    dataUrl: `data:image/png;base64,${output.toString('base64')}`,
    mimeType: 'image/png',
    width: box.width,
    height: box.height,
  };
}

async function waitForTurn(previousRender: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return previousRender;
  signal.throwIfAborted();
  let onAbort: () => void = () => undefined;
  try {
    await Promise.race([
      previousRender,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(abortReason(signal, 'PDF render aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function renderPdfPagesRaw(
  bytes: Uint8Array,
  pageNumbers: readonly number[],
  signal?: AbortSignal,
): Promise<Array<{ pageNumber: number; buffer: Buffer }>> {
  let releaseQueue: () => void = () => undefined;
  const previousRender = pdfRenderQueue;
  const currentRender = new Promise<void>((resolve) => { releaseQueue = resolve; });
  pdfRenderQueue = previousRender.then(() => currentRender);
  try {
    await waitForTurn(previousRender, signal);
  } catch (error) {
    releaseQueue();
    throw error;
  }

  const canvasMod = await loadCanvas();
  const globals = globalThis as unknown as Record<CanvasGlobalName, unknown>;
  const previousGlobals = Object.fromEntries(
    CANVAS_GLOBAL_NAMES.map((name) => [name, {
      existed: Object.prototype.hasOwnProperty.call(globalThis, name),
      value: globals[name],
    }]),
  ) as Record<CanvasGlobalName, { existed: boolean; value: unknown }>;
  Object.assign(globalThis, {
    DOMMatrix: canvasMod.DOMMatrix,
    ImageData: canvasMod.ImageData,
    Path2D: canvasMod.Path2D,
  });

  let onAbort: (() => void) | undefined;
  try {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    signal?.throwIfAborted();
    const loadingTask = pdfjs.getDocument({
      data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength).slice(),
      useSystemFonts: true,
      CanvasFactory: createNapiCanvasFactory(canvasMod.createCanvas),
      ...pdfjsDocumentAssetOptions(),
      verbosity: pdfjs.VerbosityLevel.ERRORS,
    });
    let renderTask: { cancel: () => void } | undefined;
    onAbort = () => {
      renderTask?.cancel();
      void loadingTask.destroy();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const pdf = await loadingTask.promise;
      const results: Array<{ pageNumber: number; buffer: Buffer }> = [];
      for (const pageNumber of pageNumbers) {
        signal?.throwIfAborted();
        if (pageNumber < 1 || pageNumber > pdf.numPages) {
          throw new RangeError(`Requested region page ${pageNumber} exceeds PDF page count ${pdf.numPages}`);
        }
        const page = await pdf.getPage(pageNumber);
        const base = page.getViewport({ scale: 1 });
        const scale = Math.min(
          PDF_RENDER_SCALE,
          Math.sqrt(MAX_PDF_RENDER_PIXELS / Math.max(1, base.width * base.height)),
        );
        if (scale < MIN_PDF_RENDER_SCALE) {
          throw new RangeError(
            `PDF page ${pageNumber} is too large to render for region refinement `
            + `(${Math.round(base.width)} x ${Math.round(base.height)} points)`,
          );
        }
        const viewport = page.getViewport({ scale });
        const pixels = (val: number): number => Math.max(1, scale < PDF_RENDER_SCALE ? Math.floor(val) : Math.ceil(val));
        const canvas = canvasMod.createCanvas(pixels(viewport.width), pixels(viewport.height));
        const task = page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport });
        renderTask = task;
        if (signal?.aborted) task.cancel();
        await task.promise;
        signal?.throwIfAborted();
        page.cleanup();
        results.push({ pageNumber, buffer: canvas.toBuffer('image/png') });
      }
      return results;
    } catch (error) {
      if (signal?.aborted) throw abortReason(signal, 'Region crop aborted');
      throw error;
    } finally {
      await loadingTask.destroy();
    }
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    for (const name of CANVAS_GLOBAL_NAMES) {
      const prev = previousGlobals[name];
      if (prev.existed) globals[name] = prev.value;
      else Reflect.deleteProperty(globalThis, name);
    }
    releaseQueue();
  }
}

/** Render selected 1-based PDF pages into PNG MediaInput payloads for `--pages`. */
export async function renderPdfPages(
  bytes: Uint8Array,
  pageNumbers: readonly number[],
  signal?: AbortSignal,
): Promise<MediaInput[]> {
  const rendered = await renderPdfPagesRaw(bytes, pageNumbers, signal);
  return rendered.map(({ pageNumber, buffer }) => ({
    pageNumber,
    mimeType: 'image/png',
    dataUrl: `data:image/png;base64,${buffer.toString('base64')}`,
  }));
}

export const nodeRegionCropper: RegionCropper = async (fileData, mimeType, region, signal) => {
  signal?.throwIfAborted();
  const payload = extractBase64Payload(fileData);
  if (!payload) throw new Error('Document data is missing its base64 payload');
  const bytes = Buffer.from(payload, 'base64');
  if (mimeType === 'application/pdf') {
    const [{ buffer }] = await renderPdfPagesRaw(bytes, [region.page], signal);
    signal?.throwIfAborted();
    return cropRaster(buffer, region);
  }
  if (mimeType.startsWith('image/')) {
    if (region.page !== 1) throw new RangeError(`Image documents only contain page 1, requested page ${region.page}`);
    return cropRaster(bytes, region);
  }
  throw new Error(`Region refinement is not supported for MIME type "${mimeType}"`);
};
