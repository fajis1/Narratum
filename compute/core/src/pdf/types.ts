import type { ParsedPdfBlockKind } from '../types/parsed-pdf';

export interface PdfTextItem {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export type LayoutQuad = [
  [number, number],
  [number, number],
  [number, number],
  [number, number],
];

export interface LayoutRegion {
  bbox: [number, number, number, number];
  quad?: LayoutQuad;
  label: ParsedPdfBlockKind;
  confidence?: number;
  readingOrder?: number;
}
