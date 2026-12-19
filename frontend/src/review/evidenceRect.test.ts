import { describe, expect, it } from 'vitest'
import { evidenceRect, pageSize } from './evidenceRect'

// A Letter page, 612 x 792 points, and a box 200 x 14 at (72, 100).
const BOX = { x: 72, y: 100, width: 200, height: 14 }

describe('evidenceRect', () => {
  it('scales by zoom at 0°', () => {
    expect(evidenceRect(BOX, 612, 792, 1, 0)).toEqual({ left: 72, top: 100, width: 200, height: 14 })
    expect(evidenceRect(BOX, 612, 792, 1.5, 0)).toEqual({ left: 108, top: 150, width: 300, height: 21 })
  })

  it('turns the box with the page', () => {
    expect(evidenceRect(BOX, 612, 792, 1, 90)).toEqual({ left: 678, top: 72, width: 14, height: 200 })
    expect(evidenceRect(BOX, 612, 792, 1, 180)).toEqual({ left: 340, top: 678, width: 200, height: 14 })
    expect(evidenceRect(BOX, 612, 792, 1, 270)).toEqual({ left: 100, top: 340, width: 14, height: 200 })
  })

  it('always stays inside the displayed page', () => {
    for (const rotation of [0, 90, 180, 270] as const) {
      for (const zoom of [0.5, 1, 2]) {
        const r = evidenceRect(BOX, 612, 792, zoom, rotation)
        const size = pageSize(612, 792, zoom, rotation)
        expect(r.left).toBeGreaterThanOrEqual(0)
        expect(r.top).toBeGreaterThanOrEqual(0)
        expect(r.left + r.width).toBeLessThanOrEqual(size.width)
        expect(r.top + r.height).toBeLessThanOrEqual(size.height)
      }
    }
  })

  it('swaps the page size for sideways rotations', () => {
    expect(pageSize(612, 792, 2, 90)).toEqual({ width: 1584, height: 1224 })
    expect(pageSize(612, 792, 1, 180)).toEqual({ width: 612, height: 792 })
  })
})
