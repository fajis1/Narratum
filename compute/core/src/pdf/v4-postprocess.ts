import type { LayoutQuad } from './types';

export const CANONICAL_V4_LABELS: readonly string[] = [
  'abstract',
  'algorithm',
  'aside_text',
  'chart',
  'content',
  'display_formula',
  'doc_title',
  'figure_title',
  'footer',
  'footer_image',
  'footnote',
  'formula_number',
  'header',
  'header_image',
  'image',
  'inline_formula',
  'number',
  'paragraph_title',
  'reference',
  'reference_content',
  'seal',
  'table',
  'text',
  'vertical_text',
  'vision_footnote',
];

export interface ParsedInferenceYaml {
  inputWidth: number;
  inputHeight: number;
  labels: string[];
}

export function parseInferenceYaml(raw: string): ParsedInferenceYaml {
  const lines = raw.split(/\r?\n/);
  let inputHeight = 800;
  let inputWidth = 800;
  const labels: string[] = [];

  let inTargetSize = false;
  const targetSizeValues: number[] = [];
  let inLabelList = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (inTargetSize) {
      if (trimmed.startsWith('-')) {
        const num = Number(trimmed.slice(1).trim());
        if (Number.isFinite(num) && num > 0) targetSizeValues.push(num);
        if (targetSizeValues.length >= 2) {
          inputHeight = targetSizeValues[0]!;
          inputWidth = targetSizeValues[1]!;
          inTargetSize = false;
        }
        continue;
      }
      inTargetSize = false;
    }

    if (inLabelList) {
      if (trimmed.startsWith('-')) {
        const label = trimmed.slice(1).trim().replace(/^['"]|['"]$/g, '');
        if (label) labels.push(label);
        continue;
      }
      if (!rawLine.startsWith(' ') && !rawLine.startsWith('\t')) {
        inLabelList = false;
      }
    }

    if (/^target_size\s*:/.test(trimmed)) {
      const inlineMatch = trimmed.match(/target_size\s*:\s*\[\s*(\d+)\s*,\s*(\d+)\s*\]/);
      if (inlineMatch) {
        inputHeight = Math.max(1, Number(inlineMatch[1]));
        inputWidth = Math.max(1, Number(inlineMatch[2]));
      } else {
        inTargetSize = true;
      }
      continue;
    }

    if (/^label_list\s*:/.test(trimmed)) {
      inLabelList = true;
    }
  }

  return {
    inputWidth,
    inputHeight,
    labels: labels.length > 0 ? labels : [...CANONICAL_V4_LABELS],
  };
}

interface DirectedEdge {
  u: number;
  v: number;
  weight: number;
}

function findCycle(n: number, adjacency: Map<number, Set<number>>): number[] | null {
  const visited = new Uint8Array(n);
  const onStack = new Uint8Array(n);
  const path: number[] = [];

  function dfs(vertex: number): number[] | null {
    visited[vertex] = 1;
    onStack[vertex] = 1;
    path.push(vertex);

    const neighbors = adjacency.get(vertex);
    if (neighbors) {
      for (const neighbor of neighbors) {
        if (!visited[neighbor]) {
          const cycle = dfs(neighbor);
          if (cycle) return cycle;
        } else if (onStack[neighbor]) {
          const start = path.indexOf(neighbor);
          return path.slice(start);
        }
      }
    }

    path.pop();
    onStack[vertex] = 0;
    return null;
  }

  for (let node = 0; node < n; node += 1) {
    if (!visited[node]) {
      const cycle = dfs(node);
      if (cycle) return cycle;
    }
  }

  return null;
}

function removeCycles(n: number, edges: readonly DirectedEdge[]): DirectedEdge[] {
  const edgeMap = new Map<string, DirectedEdge>();
  const adjacency = new Map<number, Set<number>>();

  for (const edge of edges) {
    const key = `${edge.u}:${edge.v}`;
    edgeMap.set(key, edge);
    let neighbors = adjacency.get(edge.u);
    if (!neighbors) {
      neighbors = new Set<number>();
      adjacency.set(edge.u, neighbors);
    }
    neighbors.add(edge.v);
  }

  while (true) {
    const cycle = findCycle(n, adjacency);
    if (!cycle) break;

    let minKey: string | null = null;
    let minEdge: DirectedEdge | null = null;
    let minWeight = 1e8;

    for (let idx = 0; idx < cycle.length; idx += 1) {
      const u = cycle[idx]!;
      const v = cycle[(idx + 1) % cycle.length]!;
      const key = `${u}:${v}`;
      const edge = edgeMap.get(key);
      if (edge && edge.weight < minWeight) {
        minKey = key;
        minEdge = edge;
        minWeight = edge.weight;
      }
    }

    if (!minKey || !minEdge) break;
    edgeMap.delete(minKey);
    adjacency.get(minEdge.u)?.delete(minEdge.v);
  }

  return Array.from(edgeMap.values());
}

function findConnectedComponents(n: number, edges: readonly DirectedEdge[]): number[][] {
  const parent = Array.from({ length: n }, (_, idx) => idx);

  const find = (x: number): number => {
    let cur = x;
    while (parent[cur] !== cur) {
      parent[cur] = parent[parent[cur]!]!;
      cur = parent[cur]!;
    }
    return cur;
  };

  for (const edge of edges) {
    const ra = find(edge.u);
    const rb = find(edge.v);
    if (ra !== rb) {
      parent[ra] = rb;
    }
  }

  const compMap = new Map<number, number[]>();
  for (let i = 0; i < n; i += 1) {
    const root = find(i);
    let list = compMap.get(root);
    if (!list) {
      list = [];
      compMap.set(root, list);
    }
    list.push(i);
  }

  return Array.from(compMap.values());
}

function topologicalSort(
  n: number,
  edges: readonly DirectedEdge[],
  localRel: Float64Array,
): number[] {
  const inDegree = new Int32Array(n);
  const graph: number[][] = Array.from({ length: n }, () => []);
  for (const edge of edges) {
    graph[edge.u]!.push(edge.v);
    inDegree[edge.v] += 1;
  }

  const candidates: number[] = [];
  for (let i = 0; i < n; i += 1) {
    if (inDegree[i] === 0) candidates.push(i);
  }

  const result: number[] = [];
  while (candidates.length > 0) {
    let bestIdx = 0;
    if (candidates.length > 1) {
      let bestScore = -1.0;
      let bestNode = Number.POSITIVE_INFINITY;
      for (let i = 0; i < candidates.length; i += 1) {
        const c = candidates[i]!;
        let score = 0;
        for (let j = 0; j < candidates.length; j += 1) {
          if (i !== j) {
            score += localRel[c * n + candidates[j]!]!;
          }
        }
        if (score > bestScore || (score === bestScore && c < bestNode)) {
          bestScore = score;
          bestNode = c;
          bestIdx = i;
        }
      }
    }

    const best = candidates.splice(bestIdx, 1)[0]!;
    result.push(best);
    for (const neighbor of graph[best]!) {
      inDegree[neighbor] -= 1;
      if (inDegree[neighbor] === 0) {
        candidates.push(neighbor);
      }
    }
  }

  return result;
}

/**
 * Port of PaddleX's D2RO reading-order decoder (`compute_reading_order`).
 */
export function computeReadingOrder(
  queryIndices: readonly number[],
  relLogits: ArrayLike<number>,
  roorLogits: ArrayLike<number>,
  queryStride = 300,
): number[] {
  const count = queryIndices.length;
  if (count <= 1) return new Array<number>(count).fill(0);

  const uniqueQi = Array.from(new Set(queryIndices)).sort((a, b) => a - b);
  const m = uniqueQi.length;
  if (m <= 1) return new Array<number>(count).fill(0);

  const qiToUnique = new Map<number, number>();
  for (let i = 0; i < m; i += 1) {
    const q = uniqueQi[i]!;
    if (!Number.isInteger(q) || q < 0 || q >= queryStride) {
      throw new Error(`layout-model-invalid-query-index: ${q} (stride=${queryStride})`);
    }
    qiToUnique.set(q, i);
  }

  const subRoor = new Float64Array(m * m);
  const relScores = new Float64Array(m * m);
  const edges: DirectedEdge[] = [];

  for (let i = 0; i < m; i += 1) {
    const qi = uniqueQi[i]!;
    for (let j = 0; j < m; j += 1) {
      const qj = uniqueQi[j]!;
      const srcIdx = qi * queryStride + qj;
      const dstIdx = i * m + j;
      const roorVal = Number(roorLogits[srcIdx] ?? 0);
      subRoor[dstIdx] = roorVal;
      if (i !== j && roorVal > 0) {
        edges.push({ u: i, v: j, weight: roorVal });
      }

      if (i !== j) {
        const r = Number(relLogits[srcIdx] ?? 0);
        const absExp = Math.exp(-Math.abs(r));
        relScores[dstIdx] = r >= 0 ? 1 / (1 + absExp) : absExp / (1 + absExp);
      }
    }
  }

  const dagEdges = removeCycles(m, edges);
  const components = findConnectedComponents(m, dagEdges);

  const nodeVotes = new Float64Array(m);
  for (let j = 0; j < m; j += 1) {
    let sum = 0;
    for (let i = 0; i < m; i += 1) {
      sum += relScores[i * m + j]!;
    }
    nodeVotes[j] = sum;
  }

  const compEntries: Array<{ avgRank: number; sequence: number[] }> = [];
  for (const comp of components) {
    let sequence: number[];
    if (comp.length === 1) {
      sequence = [comp[0]!];
    } else {
      const sortedComp = [...comp].sort((a, b) => a - b);
      const oldToNew = new Map<number, number>();
      for (let idx = 0; idx < sortedComp.length; idx += 1) {
        oldToNew.set(sortedComp[idx]!, idx);
      }

      const compEdges: DirectedEdge[] = [];
      for (const edge of dagEdges) {
        const u = oldToNew.get(edge.u);
        const v = oldToNew.get(edge.v);
        if (u !== undefined && v !== undefined) {
          compEdges.push({ u, v, weight: edge.weight });
        }
      }

      const cm = sortedComp.length;
      const localRel = new Float64Array(cm * cm);
      for (let i = 0; i < cm; i += 1) {
        const si = sortedComp[i]!;
        for (let j = 0; j < cm; j += 1) {
          const sj = sortedComp[j]!;
          localRel[i * cm + j] = relScores[si * m + sj]!;
        }
      }

      sequence = topologicalSort(cm, compEdges, localRel).map((idx) => sortedComp[idx]!);
    }

    let voteSum = 0;
    for (const node of comp) voteSum += nodeVotes[node]!;
    compEntries.push({
      avgRank: voteSum / comp.length,
      sequence,
    });
  }

  compEntries.sort((a, b) => a.avgRank - b.avgRank);

  const pos = new Int32Array(m);
  let rank = 0;
  for (const entry of compEntries) {
    for (const node of entry.sequence) {
      pos[node] = rank;
      rank += 1;
    }
  }

  return queryIndices.map((q) => pos[qiToUnique.get(q)!]!);
}

export interface NmsCandidate {
  rawClassId: number;
  score: number;
  bbox: [number, number, number, number];
}

function boxArea(bbox: readonly [number, number, number, number]): number {
  return Math.max(0, bbox[2] - bbox[0]) * Math.max(0, bbox[3] - bbox[1]);
}

function boxIoU(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
): number {
  const x1 = Math.max(a[0], b[0]);
  const y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[2], b[2]);
  const y2 = Math.min(a[3], b[3]);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  if (inter <= 0) return 0;
  const union = boxArea(a) + boxArea(b) - inter + 1e-9;
  return inter / union;
}

export function layoutNms(
  candidates: readonly NmsCandidate[],
  iouSame = 0.6,
  iouDiff = 0.98,
): number[] {
  const order = candidates
    .map((_, idx) => idx)
    .sort((a, b) => (candidates[b]!.score - candidates[a]!.score) || (a - b));

  const keep: number[] = [];
  let remaining = order;
  while (remaining.length > 0) {
    const i = remaining[0]!;
    keep.push(i);
    const ref = candidates[i]!;
    const next: number[] = [];
    for (let k = 1; k < remaining.length; k += 1) {
      const j = remaining[k]!;
      const other = candidates[j]!;
      const threshold = other.rawClassId === ref.rawClassId ? iouSame : iouDiff;
      if (boxIoU(ref.bbox, other.bbox) <= threshold) {
        next.push(j);
      }
    }
    remaining = next;
  }

  return keep;
}

export function dropFullPageImageBoxes<T extends { rawLabel: string; bbox: [number, number, number, number] }>(
  regions: readonly T[],
  pageWidth: number,
  pageHeight: number,
): T[] {
  if (regions.length <= 1) return [...regions];
  const areaRatioThreshold = pageWidth > pageHeight ? 0.82 : 0.93;
  const limit = areaRatioThreshold * pageWidth * pageHeight;
  const isLargeImage = regions.map(
    (r) => r.rawLabel === 'image' && boxArea(r.bbox) > limit,
  );
  if (isLargeImage.every(Boolean)) {
    return [...regions];
  }
  return regions.filter((_, idx) => !isLargeImage[idx]);
}

function pointOnSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  eps = 1e-6,
): boolean {
  const cross = (px - ax) * (by - ay) - (py - ay) * (bx - ax);
  const segLen = Math.hypot(bx - ax, by - ay);
  if (Math.abs(cross) > eps * Math.max(1, segLen)) return false;
  const dot = (px - ax) * (bx - ax) + (py - ay) * (by - ay);
  if (dot < -eps) return false;
  const sqLen = (bx - ax) * (bx - ax) + (by - ay) * (by - ay);
  return dot <= sqLen + eps;
}

export function pointInQuad(x: number, y: number, quad: LayoutQuad): boolean {
  let inside = false;
  for (let i = 0, j = quad.length - 1; i < quad.length; j = i, i += 1) {
    const [xi, yi] = quad[i]!;
    const [xj, yj] = quad[j]!;
    if (pointOnSegment(x, y, xj, yj, xi, yi)) return true;

    const intersects = ((yi > y) !== (yj > y))
      && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi);
    if (intersects) inside = !inside;
  }
  return inside;
}
