import { describe, expect, test } from 'vitest';
import {
  computeReadingOrder,
  dropFullPageImageBoxes,
  layoutNms,
  parseInferenceYaml,
  pointInQuad,
} from '../../src/pdf/v4-postprocess';

describe('v4-postprocess', () => {
  test('parseInferenceYaml extracts target_size and 25-class label_list', () => {
    const sampleYml = `
mode: paddle
Global:
  model_name: PP-DocLayoutV4
Preprocess:
- interp: 2
  keep_ratio: false
  target_size:
  - 800
  - 800
  type: Resize
label_list:
- abstract
- algorithm
- text
- vision_footnote
Hpi:
  backend_configs: {}
`;
    const parsed = parseInferenceYaml(sampleYml);
    expect(parsed.inputWidth).toBe(800);
    expect(parsed.inputHeight).toBe(800);
    expect(parsed.labels).toEqual(['abstract', 'algorithm', 'text', 'vision_footnote']);
  });

  test('computeReadingOrder breaks cycles by weakest edge and orders components via global precedence', () => {
    const stride = 6;
    const rel = new Float32Array(stride * stride);
    const roor = new Float32Array(stride * stride);

    // Component A: queries 1 -> 2 -> 4 with weak back-edge 4 -> 1 (cycle)
    roor[1 * stride + 2] = 5.0;
    roor[2 * stride + 4] = 4.0;
    roor[4 * stride + 1] = 0.2; // weakest edge, should be removed

    // Component B: isolated query 0 that comes AFTER Component A globally
    // In global precedence matrix: A items precede 0 (positive rel[a, 0], negative rel[0, a])
    for (const a of [1, 2, 4]) {
      rel[a * stride + 0] = 1e4;
      rel[0 * stride + a] = -1e4;
    }

    // Duplicate query index 2 to verify inv_map assignment
    const order = computeReadingOrder([0, 4, 2, 1, 2], rel, roor, stride);
    // Expected sorted order: 1 (0), 2 (1), 4 (2), 0 (3)
    expect(order).toEqual([3, 2, 1, 0, 1]);
    expect(order.every((n) => Number.isFinite(n))).toBe(true);
  });

  test('layoutNms enforces stricter IoU for same-class than cross-class boxes', () => {
    const candidates = [
      { rawClassId: 22, score: 0.95, bbox: [0, 0, 100, 100] as [number, number, number, number] },
      // Same class, ~0.81 IoU -> suppressed (> 0.6)
      { rawClassId: 22, score: 0.85, bbox: [0, 0, 90, 90] as [number, number, number, number] },
      // Different class, ~0.81 IoU -> kept (<= 0.98)
      { rawClassId: 21, score: 0.80, bbox: [0, 0, 90, 90] as [number, number, number, number] },
    ];
    expect(layoutNms(candidates, 0.6, 0.98)).toEqual([0, 2]);
  });

  test('dropFullPageImageBoxes drops oversized background image unless it is the only box', () => {
    const portraitBg = {
      rawLabel: 'image',
      bbox: [0, 0, 790, 990] as [number, number, number, number],
    };
    const text = {
      rawLabel: 'text',
      bbox: [50, 50, 700, 200] as [number, number, number, number],
    };

    expect(dropFullPageImageBoxes([portraitBg, text], 800, 1000)).toEqual([text]);
    expect(dropFullPageImageBoxes([portraitBg], 800, 1000)).toEqual([portraitBg]);
    // Landscape threshold is 0.82
    const landscapeBg = {
      rawLabel: 'image',
      bbox: [0, 0, 920, 760] as [number, number, number, number],
    };
    expect(dropFullPageImageBoxes([landscapeBg, text], 1000, 800)).toEqual([text]);
  });

  test('pointInQuad handles skewed quadrilaterals accurately', () => {
    const skewedQuad: [[number, number], [number, number], [number, number], [number, number]] = [
      [50, 0],
      [100, 50],
      [50, 100],
      [0, 50],
    ];
    // Center is inside
    expect(pointInQuad(50, 50, skewedQuad)).toBe(true);
    // Boundary vertex/edge is inside
    expect(pointInQuad(50, 0, skewedQuad)).toBe(true);
    // Corner of bounding box [0, 0, 100, 100] is outside diamond quad
    expect(pointInQuad(5, 5, skewedQuad)).toBe(false);
    expect(pointInQuad(95, 95, skewedQuad)).toBe(false);
  });
});
