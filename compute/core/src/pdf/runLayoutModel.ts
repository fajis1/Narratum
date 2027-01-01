import * as ort from 'onnxruntime-node';
import { readFile } from 'fs/promises';
import type { LayoutQuad, LayoutRegion, PdfTextItem } from './types';
import { ensureModel, MODEL_CONFIG_PATH } from './model';
import { getOnnxThreadsPerJob } from '../config/cpu-budget';
import { createConfiguredOnnxSession } from '../config/onnx-execution-provider';
import {
  CANONICAL_V4_LABELS,
  computeReadingOrder,
  dropFullPageImageBoxes,
  layoutNms,
  parseInferenceYaml,
  type ParsedInferenceYaml,
} from './v4-postprocess';

interface RunLayoutInput {
  pageWidth: number;
  pageHeight: number;
  textItems: PdfTextItem[];
  pageImage: Buffer;
}

const DEFAULT_INPUT_SIZE = 800;
const DEFAULT_QUERY_COUNT = 300;
const MIN_SCORE = 0.5;
const CLASS_MIN_SCORE: Partial<Record<LayoutRegion['label'], number>> = {
  header: 0.4,
  footer: 0.4,
  figure_title: 0.45,
  footnote: 0.45,
  vision_footnote: 0.45,
};

const LABEL_MAP: Record<string, LayoutRegion['label'] | null> = {
  // PP-DocLayoutV4 labels
  abstract: 'abstract',
  algorithm: 'algorithm',
  aside_text: 'aside_text',
  chart: 'chart',
  content: 'content',
  display_formula: 'formula',
  doc_title: 'doc_title',
  figure_title: 'figure_title',
  footer: 'footer',
  footer_image: 'footer',
  footnote: 'footnote',
  formula_number: 'formula_number',
  header: 'header',
  header_image: 'header',
  image: 'image',
  inline_formula: 'formula',
  number: 'number',
  paragraph_title: 'paragraph_title',
  reference: 'reference',
  reference_content: 'reference_content',
  seal: 'seal',
  table: 'table',
  text: 'text',
  vertical_text: 'text',
  vision_footnote: 'vision_footnote',
};

const MIN_REGION_SIZE: Partial<Record<LayoutRegion['label'], { minWidth: number; minHeight: number }>> = {
  abstract: { minWidth: 24, minHeight: 14 },
  algorithm: { minWidth: 24, minHeight: 14 },
  aside_text: { minWidth: 24, minHeight: 14 },
  content: { minWidth: 24, minHeight: 14 },
  text: { minWidth: 24, minHeight: 14 },
  reference: { minWidth: 24, minHeight: 14 },
  reference_content: { minWidth: 24, minHeight: 14 },
  paragraph_title: { minWidth: 24, minHeight: 14 },
  doc_title: { minWidth: 24, minHeight: 14 },
  number: { minWidth: 18, minHeight: 12 },
  figure_title: { minWidth: 18, minHeight: 10 },
  footnote: { minWidth: 18, minHeight: 10 },
  vision_footnote: { minWidth: 18, minHeight: 10 },
  header: { minWidth: 18, minHeight: 10 },
  footer: { minWidth: 18, minHeight: 10 },
};

let sessionPromise: Promise<ort.InferenceSession> | null = null;
let modelMetaPromise: Promise<ParsedInferenceYaml> | null = null;
let canvasFnsPromise: Promise<{
  createCanvasFn: (width: number, height: number) => { getContext: (kind: '2d') => CanvasRenderingContext2D };
  loadImageFn: (src: Buffer) => Promise<{ width: number; height: number } & CanvasImageSource>;
}> | null = null;

async function getCanvasFns(): Promise<{
  createCanvasFn: (width: number, height: number) => { getContext: (kind: '2d') => CanvasRenderingContext2D };
  loadImageFn: (src: Buffer) => Promise<{ width: number; height: number } & CanvasImageSource>;
}> {
  if (!canvasFnsPromise) {
    canvasFnsPromise = (async () => {
      const mod = await import('@napi-rs/canvas');
      const namespace = mod as Record<string, unknown>;
      const fallback = (namespace.default ?? {}) as Record<string, unknown>;
      const createCanvasFn = (namespace.createCanvas ?? fallback.createCanvas) as
        | ((width: number, height: number) => { getContext: (kind: '2d') => CanvasRenderingContext2D })
        | undefined;
      const loadImageFn = (namespace.loadImage ?? fallback.loadImage) as
        | ((src: Buffer) => Promise<{ width: number; height: number } & CanvasImageSource>)
        | undefined;

      if (typeof createCanvasFn !== 'function' || typeof loadImageFn !== 'function') {
        throw new Error(
          `Canvas runtime missing createCanvas/loadImage exports (keys=${Object.keys(namespace).join(',')}; defaultKeys=${Object.keys(fallback).join(',')})`,
        );
      }

      return { createCanvasFn, loadImageFn };
    })();
  }
  return canvasFnsPromise;
}

async function getSession(): Promise<ort.InferenceSession> {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const modelPath = await ensureModel();
      const onnxThreadsPerJob = getOnnxThreadsPerJob();
      const stableSessionOptions: Omit<ort.InferenceSession.SessionOptions, 'executionProviders'> = {
        graphOptimizationLevel: 'all',
        intraOpNumThreads: onnxThreadsPerJob,
        interOpNumThreads: 1,
        executionMode: 'sequential',
      };
      return createConfiguredOnnxSession({
        workload: 'pdf-layout',
        modelPath,
        sessionOptions: stableSessionOptions,
      });
    })().catch((error) => {
      sessionPromise = null;
      throw error;
    });
  }
  return sessionPromise;
}

export async function releaseLayoutModelSession(): Promise<void> {
  const pending = sessionPromise;
  sessionPromise = null;
  if (!pending) return;
  const session = await pending.catch(() => null);
  if (session) await session.release();
}

async function getModelMeta(): Promise<ParsedInferenceYaml> {
  if (!modelMetaPromise) {
    modelMetaPromise = (async () => {
      await ensureModel();
      const raw = await readFile(MODEL_CONFIG_PATH, 'utf8');
      return parseInferenceYaml(raw);
    })().catch((error) => {
      modelMetaPromise = null;
      throw error;
    });
  }
  return modelMetaPromise;
}

function preprocessResized(
  image: CanvasImageSource,
  inputWidth: number,
  inputHeight: number,
  createCanvasFn: (width: number, height: number) => { getContext: (kind: '2d') => CanvasRenderingContext2D },
): ort.Tensor {
  const canvas = createCanvasFn(inputWidth, inputHeight);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, inputWidth, inputHeight);
  // PP-DocLayoutV4 resizes directly to 800x800 without preserving aspect ratio
  // (keep_ratio: false) using bicubic interpolation and [0, 1] RGB scaling.
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, 0, 0, inputWidth, inputHeight);

  const imageData = ctx.getImageData(0, 0, inputWidth, inputHeight);
  const chw = new Float32Array(1 * 3 * inputHeight * inputWidth);
  const channelSize = inputWidth * inputHeight;
  const rescaleFactor = 1 / 255;
  for (let y = 0; y < inputHeight; y += 1) {
    for (let x = 0; x < inputWidth; x += 1) {
      const pixelIndex = (y * inputWidth + x) * 4;
      const idx = y * inputWidth + x;
      chw[idx] = imageData.data[pixelIndex]! * rescaleFactor;
      chw[channelSize + idx] = imageData.data[pixelIndex + 1]! * rescaleFactor;
      chw[channelSize * 2 + idx] = imageData.data[pixelIndex + 2]! * rescaleFactor;
    }
  }
  return new ort.Tensor('float32', chw, [1, 3, inputHeight, inputWidth]);
}

function clampCoord(value: number, max: number): number {
  return Math.max(0, Math.min(max, value));
}

function clampBox(
  bbox: [number, number, number, number],
  pageWidth: number,
  pageHeight: number,
): [number, number, number, number] | null {
  const x0 = clampCoord(bbox[0], pageWidth);
  const y0 = clampCoord(bbox[1], pageHeight);
  const x1 = clampCoord(bbox[2], pageWidth);
  const y1 = clampCoord(bbox[3], pageHeight);
  if (x1 <= x0 || y1 <= y0) return null;
  return [x0, y0, x1, y1];
}

function normalizeModelLabel(rawLabel: string): string {
  const normalized = rawLabel.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (normalized.endsWith('_image')) {
    const base = normalized.slice(0, -'_image'.length);
    if (base === 'header' || base === 'footer') return normalized;
  }
  return normalized.replace(/_\d+$/g, '');
}

type TensorLike = {
  data: ArrayLike<number | bigint>;
  dims?: readonly number[];
};

interface ResolvedV4Outputs {
  det: ArrayLike<number | bigint>;
  num: ArrayLike<number | bigint>;
  qi: ArrayLike<number | bigint>;
  rel: ArrayLike<number | bigint>;
  roor: ArrayLike<number | bigint>;
  queryStride: number;
}

function resolveV4Outputs(
  session: ort.InferenceSession,
  output: Record<string, TensorLike | undefined>,
): ResolvedV4Outputs | null {
  const names = Array.isArray(session.outputNames) && session.outputNames.length >= 5
    ? session.outputNames
    : ['fetch_name_0', 'fetch_name_1', 'fetch_name_2', 'fetch_name_3', 'fetch_name_4'];

  const detTensor = output[names[0]!] ?? output.fetch_name_0;
  const numTensor = output[names[1]!] ?? output.fetch_name_1;
  const qiTensor = output[names[2]!] ?? output.fetch_name_2;
  const relTensor = output[names[3]!] ?? output.fetch_name_3;
  const roorTensor = output[names[4]!] ?? output.fetch_name_4;

  if (!detTensor?.data || !numTensor?.data || !qiTensor?.data || !relTensor?.data || !roorTensor?.data) {
    return null;
  }

  const relDims = relTensor.dims;
  const queryStride = relDims && relDims.length >= 3 && Number.isFinite(relDims[2]) && relDims[2]! > 0
    ? Number(relDims[2])
    : DEFAULT_QUERY_COUNT;

  return {
    det: detTensor.data,
    num: numTensor.data,
    qi: qiTensor.data,
    rel: relTensor.data,
    roor: roorTensor.data,
    queryStride,
  };
}

interface CandidateDetection {
  rawClassId: number;
  rawLabel: string;
  label: LayoutRegion['label'];
  score: number;
  bbox: [number, number, number, number];
  quad: LayoutQuad;
  queryIndex: number;
  readingOrder: number;
  nmsOrder: number;
}

export async function runLayoutModel(input: RunLayoutInput): Promise<LayoutRegion[]> {
  const { pageWidth, pageHeight, textItems, pageImage } = input;
  if (!textItems.length) return [];
  if (!pageImage || pageImage.byteLength === 0) {
    throw new Error('layout-render-missing-page-image');
  }

  try {
    const [session, modelMeta, canvasFns] = await Promise.all([
      getSession(),
      getModelMeta(),
      getCanvasFns(),
    ]);

    const inputWidth = modelMeta.inputWidth || DEFAULT_INPUT_SIZE;
    const inputHeight = modelMeta.inputHeight || DEFAULT_INPUT_SIZE;
    const labels = modelMeta.labels.length > 0 ? modelMeta.labels : CANONICAL_V4_LABELS;

    const decodedPageImage = await canvasFns.loadImageFn(pageImage);
    const imageTensor = preprocessResized(decodedPageImage, inputWidth, inputHeight, canvasFns.createCanvasFn);

    const allFeeds: Record<string, ort.Tensor> = {
      image: imageTensor,
      im_shape: new ort.Tensor('float32', new Float32Array([inputHeight, inputWidth]), [1, 2]),
      scale_factor: new ort.Tensor(
        'float32',
        new Float32Array([inputHeight / Math.max(1, pageHeight), inputWidth / Math.max(1, pageWidth)]),
        [1, 2],
      ),
    };

    const inputNames = Array.isArray(session.inputNames) && session.inputNames.length > 0
      ? session.inputNames
      : ['image', 'im_shape', 'scale_factor'];
    const feeds: Record<string, ort.Tensor> = {};
    for (const name of inputNames) {
      if (allFeeds[name]) feeds[name] = allFeeds[name]!;
    }

    const output = await session.run(feeds) as Record<string, TensorLike | undefined>;
    const resolved = resolveV4Outputs(session, output);
    if (!resolved) return [];

    const totalDetRows = Math.floor(resolved.det.length / 10);
    if (resolved.det.length % 10 !== 0) {
      throw new Error(`layout-model-invalid-det-shape: length ${resolved.det.length} is not divisible by 10`);
    }

    const declaredRows = Math.max(0, Number(resolved.num[0] ?? 0));
    const rowCount = Math.min(declaredRows, totalDetRows);
    if (rowCount === 0) return [];

    const ox = (0.5 * pageWidth) / inputWidth;
    const oy = (0.5 * pageHeight) / inputHeight;

    const candidates: CandidateDetection[] = [];
    for (let i = 0; i < rowCount; i += 1) {
      const base = i * 10;
      const rawClassId = Math.round(Number(resolved.det[base]));
      const score = Number(resolved.det[base + 1]);
      if (rawClassId < 0 || rawClassId >= labels.length) continue;

      const rawLabel = labels[rawClassId]!;
      const mapped = LABEL_MAP[normalizeModelLabel(rawLabel)];
      if (!mapped) continue;

      const minScore = CLASS_MIN_SCORE[mapped] ?? MIN_SCORE;
      if (!Number.isFinite(score) || score < minScore) continue;

      const quad: LayoutQuad = [
        [clampCoord(Number(resolved.det[base + 2]) + ox, pageWidth), clampCoord(Number(resolved.det[base + 3]) + oy, pageHeight)],
        [clampCoord(Number(resolved.det[base + 4]) + ox, pageWidth), clampCoord(Number(resolved.det[base + 5]) + oy, pageHeight)],
        [clampCoord(Number(resolved.det[base + 6]) + ox, pageWidth), clampCoord(Number(resolved.det[base + 7]) + oy, pageHeight)],
        [clampCoord(Number(resolved.det[base + 8]) + ox, pageWidth), clampCoord(Number(resolved.det[base + 9]) + oy, pageHeight)],
      ];

      const xs = [quad[0][0], quad[1][0], quad[2][0], quad[3][0]];
      const ys = [quad[0][1], quad[1][1], quad[2][1], quad[3][1]];
      const clamped = clampBox(
        [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
        pageWidth,
        pageHeight,
      );
      if (!clamped) continue;

      const queryIndex = Number(resolved.qi[i] ?? 0);
      candidates.push({
        rawClassId,
        rawLabel: normalizeModelLabel(rawLabel),
        label: mapped,
        score,
        bbox: clamped,
        quad,
        queryIndex,
        readingOrder: 0,
        nmsOrder: 0,
      });
    }

    if (candidates.length === 0) return [];

    const relNumeric = resolved.rel as ArrayLike<number>;
    const roorNumeric = resolved.roor as ArrayLike<number>;
    const orders = computeReadingOrder(
      candidates.map((c) => c.queryIndex),
      relNumeric,
      roorNumeric,
      resolved.queryStride,
    );
    for (let i = 0; i < candidates.length; i += 1) {
      candidates[i]!.readingOrder = orders[i] ?? i;
    }

    const nmsIndices = layoutNms(candidates, 0.6, 0.98);
    const afterNms = nmsIndices.map((idx, nmsOrder) => ({
      ...candidates[idx]!,
      nmsOrder,
    }));

    const afterImageFilter = dropFullPageImageBoxes(afterNms, pageWidth, pageHeight);

    const filtered = afterImageFilter.filter((region) => {
      const sizeRule = MIN_REGION_SIZE[region.label];
      if (!sizeRule) return true;
      const width = region.bbox[2] - region.bbox[0];
      const height = region.bbox[3] - region.bbox[1];
      return width >= sizeRule.minWidth && height >= sizeRule.minHeight;
    });

    filtered.sort((a, b) => (a.readingOrder - b.readingOrder) || (a.nmsOrder - b.nmsOrder));

    return filtered.map((region, index) => ({
      bbox: region.bbox,
      quad: region.quad,
      label: region.label,
      confidence: region.score,
      readingOrder: index,
    }));
  } catch (error) {
    throw new Error(
      `layout-model-inference-failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
