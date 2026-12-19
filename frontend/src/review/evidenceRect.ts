import type { BBox } from './api'

export type Rotation = 0 | 90 | 180 | 270
export type Rect = { left: number; top: number; width: number; height: number }

/**
 * Where a stored box lands on the rendered page, in CSS pixels from its top-left
 * corner. The box is in PDF points on the page at 0° rotation; `zoom` is CSS
 * pixels per point and `rotation` is the clockwise turn applied by the viewer.
 */
export function evidenceRect(
  bbox: BBox,
  pageWidth: number,
  pageHeight: number,
  zoom: number,
  rotation: Rotation,
): Rect {
  const { x, y, width: w, height: h } = bbox
  const s = zoom
  switch (rotation) {
    case 0:
      return { left: x * s, top: y * s, width: w * s, height: h * s }
    case 90:
      return { left: (pageHeight - y - h) * s, top: x * s, width: h * s, height: w * s }
    case 180:
      return { left: (pageWidth - x - w) * s, top: (pageHeight - y - h) * s, width: w * s, height: h * s }
    case 270:
      return { left: y * s, top: (pageWidth - x - w) * s, width: h * s, height: w * s }
  }
}

/** The size of the page as displayed at this zoom and rotation. */
export function pageSize(pageWidth: number, pageHeight: number, zoom: number, rotation: Rotation) {
  const turned = rotation === 90 || rotation === 270
  return { width: (turned ? pageHeight : pageWidth) * zoom, height: (turned ? pageWidth : pageHeight) * zoom }
}

export const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const
