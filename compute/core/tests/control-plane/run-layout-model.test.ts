import { beforeEach, describe, expect, test, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  lastFeeds: null as Record<string, unknown> | null,
  runOutput: {
    fetch_name_0: { data: new Float32Array(), dims: [0, 10] },
    fetch_name_1: { data: new Int32Array([0]), dims: [1] },
    fetch_name_2: { data: new BigInt64Array(300), dims: [1, 300] },
    fetch_name_3: { data: new Float32Array(300 * 300), dims: [1, 300, 300] },
    fetch_name_4: { data: new Float32Array(300 * 300), dims: [1, 300, 300] },
    fetch_name_5: { data: new Float32Array(5), dims: [1, 5] },
  } as Record<string, { data: ArrayLike<number | bigint>; dims: number[] }>,
}));

vi.mock('onnxruntime-node', () => ({
  InferenceSession: {
    create: vi.fn(async () => ({
      inputNames: ['im_shape', 'image', 'scale_factor'],
      outputNames: [
        'fetch_name_0',
        'fetch_name_1',
        'fetch_name_2',
        'fetch_name_3',
        'fetch_name_4',
        'fetch_name_5',
      ],
      run: vi.fn(async (feeds: Record<string, unknown>) => {
        mockState.lastFeeds = feeds;
        return mockState.runOutput;
      }),
    })),
  },
  Tensor: class Tensor {
    constructor(
      public type: string,
      public data: Float32Array,
      public dims: number[],
    ) {}
  },
}));

vi.mock('fs/promises', () => ({
  readFile: vi.fn(async (path: string) => {
    if (path === '/tmp/model-config.yml') {
      return [
        'Preprocess:',
        '- target_size:',
        '  - 800',
        '  - 800',
        '  type: Resize',
        'label_list:',
        '- text',
        '- table',
        '- image',
        '- header',
      ].join('\n');
    }

    throw new Error(`unexpected readFile path: ${path}`);
  }),
}));

vi.mock('@napi-rs/canvas', () => {
  const createCanvas = (width: number, height: number) => ({
    getContext: () => ({
      fillStyle: '#ffffff',
      fillRect: () => {},
      drawImage: () => {},
      imageSmoothingEnabled: false,
      imageSmoothingQuality: 'low',
      getImageData: () => ({
        data: new Uint8ClampedArray(width * height * 4).fill(255),
      }),
    }),
  });
  const loadImage = vi.fn(async () => ({ width: 400, height: 800 }));

  return {
    createCanvas,
    loadImage,
    default: {
      createCanvas,
      loadImage,
    },
  };
});

vi.mock('../../src/pdf/model', () => ({
  ensureModel: vi.fn(async () => '/tmp/PP-DocLayoutV4.onnx'),
  MODEL_CONFIG_PATH: '/tmp/model-config.yml',
}));

vi.mock('../../src/config/cpu-budget', () => ({
  getOnnxThreadsPerJob: vi.fn(() => 1),
}));

function makeLogitMatrices(queryStride: number, relPairs: Array<[number, number, number]>, roorPairs: Array<[number, number, number]>) {
  const rel = new Float32Array(queryStride * queryStride);
  const roor = new Float32Array(queryStride * queryStride);
  for (const [i, j, val] of relPairs) rel[i * queryStride + j] = val;
  for (const [i, j, val] of roorPairs) roor[i * queryStride + j] = val;
  return { rel, roor };
}

describe('runLayoutModel (PP-DocLayoutV4)', () => {
  beforeEach(() => {
    vi.resetModules();
    mockState.lastFeeds = null;
    mockState.runOutput = {
      fetch_name_0: { data: new Float32Array(), dims: [0, 10] },
      fetch_name_1: { data: new Int32Array([0]), dims: [1] },
      fetch_name_2: { data: new BigInt64Array(300), dims: [1, 300] },
      fetch_name_3: { data: new Float32Array(300 * 300), dims: [1, 300, 300] },
      fetch_name_4: { data: new Float32Array(300 * 300), dims: [1, 300, 300] },
      fetch_name_5: { data: new Float32Array(5), dims: [1, 5] },
    };
  });

  test('passes V4 feeds and orders detections by D2RO reading order instead of raw score', async () => {
    // Query 2 (text, score 0.72) precedes Query 5 (table, score 0.91)
    const { rel, roor } = makeLogitMatrices(
      300,
      [[2, 5, 6.0], [5, 2, -6.0]],
      [[2, 5, 4.0]],
    );
    const qi = new BigInt64Array(300);
    qi[0] = 5n;
    qi[1] = 2n;

    mockState.runOutput = {
      fetch_name_0: {
        data: new Float32Array([
          // row 0: table (id 1) at query 5, score 0.91, quad [100,100..200,200]
          1, 0.91, 100, 100, 200, 100, 200, 200, 100, 200,
          // row 1: text (id 0) at query 2, score 0.72, quad [10,10..90,60]
          0, 0.72, 10, 10, 90, 10, 90, 60, 10, 60,
        ]),
        dims: [2, 10],
      },
      fetch_name_1: { data: new Int32Array([2]), dims: [1] },
      fetch_name_2: { data: qi, dims: [1, 300] },
      fetch_name_3: { data: rel, dims: [1, 300, 300] },
      fetch_name_4: { data: roor, dims: [1, 300, 300] },
      fetch_name_5: { data: new Float32Array(5), dims: [1, 5] },
    };

    const { runLayoutModel } = await import('../../src/pdf/runLayoutModel');
    const regions = await runLayoutModel({
      pageWidth: 400,
      pageHeight: 800,
      textItems: [{} as never],
      pageImage: Buffer.from([1]),
    });

    const feeds = mockState.lastFeeds as Record<string, { dims: number[]; data: Float32Array }>;
    expect(Array.from(feeds.im_shape!.data)).toEqual([800, 800]);
    expect(Array.from(feeds.scale_factor!.data)).toEqual([1, 2]);
    expect(feeds.image!.dims).toEqual([1, 3, 800, 800]);

    expect(regions).toHaveLength(2);
    expect(regions[0]?.label).toBe('text');
    expect(regions[0]?.readingOrder).toBe(0);
    expect(regions[0]?.confidence).toBeCloseTo(0.72, 5);
    // ox = 0.5 * 400 / 800 = 0.25, oy = 0.5 * 800 / 800 = 0.5
    expect(regions[0]?.bbox).toEqual([10.25, 10.5, 90.25, 60.5]);
    expect(regions[0]?.quad).toEqual([
      [10.25, 10.5],
      [90.25, 10.5],
      [90.25, 60.5],
      [10.25, 60.5],
    ]);

    expect(regions[1]?.label).toBe('table');
    expect(regions[1]?.readingOrder).toBe(1);
    expect(regions[1]?.confidence).toBeCloseTo(0.91, 5);
  });

  test('applies class thresholds, drops padded -1 rows, suppresses NMS duplicates, and drops full-page images', async () => {
    const { rel, roor } = makeLogitMatrices(300, [[1, 3, 3.0], [3, 1, -3.0]], [[1, 3, 2.0]]);
    const qi = new BigInt64Array(300);
    qi[0] = 0n;
    qi[1] = 1n;
    qi[2] = 2n;
    qi[3] = 3n;

    mockState.runOutput = {
      fetch_name_0: {
        data: new Float32Array([
          // row 0: full-page image (id 2), score 0.85 -> dropped since > 0.93*area & other boxes exist
          2, 0.85, 0, 0, 400, 0, 400, 800, 0, 800,
          // row 1: header (id 3), score 0.42 -> kept (header threshold is 0.40)
          3, 0.42, 20, 10, 200, 10, 200, 40, 20, 40,
          // row 2: text (id 0), score 0.45 -> dropped (text threshold is 0.50)
          0, 0.45, 20, 100, 200, 100, 200, 200, 20, 200,
          // row 3: text (id 0), score 0.88 -> kept
          0, 0.88, 20, 100, 300, 100, 300, 220, 20, 220,
          // row 4: overlapping duplicate text (id 0), score 0.70 -> suppressed by NMS (IoU > 0.6)
          0, 0.70, 22, 102, 298, 102, 298, 218, 22, 218,
          // row 5: padded -1 row -> ignored
          -1, 0.99, 0, 0, 100, 0, 100, 100, 0, 100,
        ]),
        dims: [6, 10],
      },
      fetch_name_1: { data: new Int32Array([6]), dims: [1] },
      fetch_name_2: { data: qi, dims: [1, 300] },
      fetch_name_3: { data: rel, dims: [1, 300, 300] },
      fetch_name_4: { data: roor, dims: [1, 300, 300] },
    };

    const { runLayoutModel } = await import('../../src/pdf/runLayoutModel');
    const regions = await runLayoutModel({
      pageWidth: 400,
      pageHeight: 800,
      textItems: [{} as never],
      pageImage: Buffer.from([1]),
    });

    expect(regions.map((r) => r.label)).toEqual(['header', 'text']);
    expect(regions[0]?.confidence).toBeCloseTo(0.42, 5);
    expect(regions[1]?.confidence).toBeCloseTo(0.88, 5);
  });
});
