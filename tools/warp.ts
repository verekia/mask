// Reshaping the modified image before it is blended: a puppet warp driven by handles, for the
// touch-ups an edit still needs once it is in place (a blade that came out bent). Each handle says
// "what is here goes there"; pins say "this stays". In between, the picture follows as rigidly as
// it can — moving least squares with rigid transforms (Schaefer, McPhail, Warren 2006).
//
// The map is evaluated backwards (for every output pixel, where it comes from), with the handles'
// roles swapped, so nothing is left unfilled. Past `reach` from the nearest moved handle the image
// is untouched, exactly.

import type { Point, Rgba } from './lib'
import type { Placement } from './place'

export interface Warp {
  /** `[fromX, fromY, toX, toY]` in source pixels: what is at `from` ends up at `to`. */
  handles: [number, number, number, number][]
  /** Points that stay where they are. */
  pins?: Point[]
  /** Distance from the nearest moved handle, in source pixels, past which nothing moves. Default 30. */
  reach?: number
}

export interface WarpReport {
  /** Pixels that moved. */
  moved: number
  /** Largest displacement, in image pixels. */
  maxShift: number
  /** Smallest local area ratio of the map: below 0 the picture folds over itself. */
  minStretch: number
  maxStretch: number
}

interface Field {
  x0: number
  y0: number
  w: number
  h: number
  /** Where each pixel of the box comes from. */
  fromX: Float32Array
  fromY: Float32Array
}

function smoothstep(t: number): number {
  const c = Math.max(0, Math.min(1, t))
  return c * c * (3 - 2 * c)
}

/** The backward map over the box that the moved handles can reach. Handle coordinates in image pixels. */
function backwardField(
  px: Float64Array,
  py: Float64Array,
  qx: Float64Array,
  qy: Float64Array,
  moving: Uint8Array,
  reach: number,
  width: number,
  height: number,
): Field | null {
  const n = px.length
  let left = Infinity
  let right = -Infinity
  let top = Infinity
  let bottom = -Infinity
  for (let i = 0; i < n; i++) {
    if (!moving[i]) continue
    left = Math.min(left, px[i])
    right = Math.max(right, px[i])
    top = Math.min(top, py[i])
    bottom = Math.max(bottom, py[i])
  }
  if (left > right) return null
  const x0 = Math.max(0, Math.floor(left - reach))
  const y0 = Math.max(0, Math.floor(top - reach))
  const w = Math.min(width, Math.ceil(right + reach) + 1) - x0
  const h = Math.min(height, Math.ceil(bottom + reach) + 1) - y0
  if (w <= 0 || h <= 0) return null
  const fromX = new Float32Array(w * h)
  const fromY = new Float32Array(w * h)
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const vx = x0 + i
      const vy = y0 + j
      let sw = 0
      let spx = 0
      let spy = 0
      let sqx = 0
      let sqy = 0
      let nearest = Infinity
      let hit = -1
      for (let k = 0; k < n; k++) {
        const dx = px[k] - vx
        const dy = py[k] - vy
        const d2 = dx * dx + dy * dy
        if (moving[k] && d2 < nearest) nearest = d2
        if (d2 < 1e-9) {
          hit = k
          break
        }
        const wk = 1 / (d2 * Math.sqrt(d2))
        sw += wk
        spx += wk * px[k]
        spy += wk * py[k]
        sqx += wk * qx[k]
        sqy += wk * qy[k]
      }
      const o = j * w + i
      const fade = 1 - smoothstep((Math.sqrt(nearest) - reach / 2) / (reach / 2))
      if (hit >= 0) {
        fromX[o] = vx + fade * (qx[hit] - vx)
        fromY[o] = vy + fade * (qy[hit] - vy)
        continue
      }
      if (fade <= 0) {
        fromX[o] = vx
        fromY[o] = vy
        continue
      }
      const cpx = spx / sw
      const cpy = spy / sw
      const cqx = sqx / sw
      const cqy = sqy / sw
      // The rotation that best carries the handles' destinations onto their origins, around here.
      let a = 0
      let b = 0
      for (let k = 0; k < n; k++) {
        const dx = px[k] - vx
        const dy = py[k] - vy
        const d2 = dx * dx + dy * dy
        const wk = 1 / (d2 * Math.sqrt(d2))
        const ux = px[k] - cpx
        const uy = py[k] - cpy
        const tx = qx[k] - cqx
        const ty = qy[k] - cqy
        a += wk * (ux * tx + uy * ty)
        b += wk * (ux * ty - uy * tx)
      }
      // A single handle has no turn to speak of: it just carries the picture along.
      const norm = Math.hypot(a, b)
      const cos = norm > 1e-12 ? a / norm : 1
      const sin = norm > 1e-12 ? b / norm : 0
      const rx = vx - cpx
      const ry = vy - cpy
      const fx = cos * rx - sin * ry + cqx
      const fy = sin * rx + cos * ry + cqy
      fromX[o] = vx + fade * (fx - vx)
      fromY[o] = vy + fade * (fy - vy)
    }
  }
  return { x0, y0, w, h, fromX, fromY }
}

function sampleInto(src: Rgba, width: number, height: number, x: number, y: number, out: Rgba, o: number): void {
  const cx = Math.max(0, Math.min(width - 1.001, x))
  const cy = Math.max(0, Math.min(height - 1.001, y))
  const ix = Math.floor(cx)
  const iy = Math.floor(cy)
  const fx = cx - ix
  const fy = cy - iy
  const p = (iy * width + ix) * 4
  const q = p + width * 4
  for (let c = 0; c < 4; c++) {
    const a = src[p + c] + (src[p + 4 + c] - src[p + c]) * fx
    const b = src[q + c] + (src[q + 4 + c] - src[q + c]) * fx
    out[o + c] = a + (b - a) * fy
  }
}

/**
 * Applies the warps, one after the other, to an image whose pixel (u, v) sits at source pixel
 * (x + u·scaleX, y + v·scaleY) — a patch at its own resolution, or `null` for an image already at
 * the source's size.
 */
export function warpImage(
  image: Rgba,
  width: number,
  height: number,
  warps: Warp[],
  placement: Placement | null,
): { image: Rgba; reports: WarpReport[] } {
  const p = placement ?? { x: 0, y: 0, scaleX: 1, scaleY: 1 }
  const scale = Math.sqrt(p.scaleX * p.scaleY)
  let current = image
  const reports: WarpReport[] = []
  for (const warp of warps) {
    const pins = warp.pins ?? []
    const n = warp.handles.length + pins.length
    const px = new Float64Array(n)
    const py = new Float64Array(n)
    const qx = new Float64Array(n)
    const qy = new Float64Array(n)
    const moving = new Uint8Array(n)
    warp.handles.forEach(([fx, fy, tx, ty], i) => {
      qx[i] = (fx - p.x) / p.scaleX
      qy[i] = (fy - p.y) / p.scaleY
      px[i] = (tx - p.x) / p.scaleX
      py[i] = (ty - p.y) / p.scaleY
      moving[i] = +(fx !== tx || fy !== ty)
    })
    pins.forEach(([x, y], k) => {
      const i = warp.handles.length + k
      qx[i] = px[i] = (x - p.x) / p.scaleX
      qy[i] = py[i] = (y - p.y) / p.scaleY
    })
    const field = backwardField(px, py, qx, qy, moving, (warp.reach ?? 30) / scale, width, height)
    const report: WarpReport = { moved: 0, maxShift: 0, minStretch: 1, maxStretch: 1 }
    reports.push(report)
    if (!field) continue
    const out = current.slice()
    const { x0, y0, w, h, fromX, fromY } = field
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        const o = j * w + i
        const shift = Math.hypot(fromX[o] - (x0 + i), fromY[o] - (y0 + j))
        if (shift < 1e-3) continue
        report.moved++
        report.maxShift = Math.max(report.maxShift, shift)
        if (i + 1 < w && j + 1 < h) {
          const ax = fromX[o + 1] - fromX[o]
          const ay = fromY[o + 1] - fromY[o]
          const bx = fromX[o + w] - fromX[o]
          const by = fromY[o + w] - fromY[o]
          const area = ax * by - ay * bx
          report.minStretch = Math.min(report.minStretch, area)
          report.maxStretch = Math.max(report.maxStretch, area)
        }
        sampleInto(current, width, height, fromX[o], fromY[o], out, ((y0 + j) * width + x0 + i) * 4)
      }
    }
    current = out
  }
  return { image: current, reports }
}
