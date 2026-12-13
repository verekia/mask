// Placement of a patch: a modified image that only covers part of the source, at its own scale —
// typically a crop that was regenerated on its own, larger than it sits in the picture.
//
// `findPlacement` locates the patch from scratch (scale and position, by correlation on reduced
// copies), `refinePlacement` then matches small blocks between the two images and fits the scale
// and offset of each axis to them, robustly, to a fraction of a pixel. `warpPatch` resamples the
// patch into the source's frame; where it has nothing to offer, the alpha is 0.

import type { Rgba } from './lib'

/** Patch pixel (u, v) sits at source pixel (x + u·scaleX, y + v·scaleY). */
export interface Placement {
  x: number
  y: number
  scaleX: number
  scaleY: number
}

export function luminance(rgba: Rgba, n: number): Float32Array {
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const p = i * 4
    out[i] = (0.2126 * rgba[p] + 0.7152 * rgba[p + 1] + 0.0722 * rgba[p + 2]) / 255
  }
  return out
}

/**
 * For each output pixel along one axis, the input pixels it averages and their weights. Shrinking
 * averages the whole footprint (no aliasing), enlarging interpolates linearly. An output pixel whose
 * footprint leaves the input gets no taps.
 */
function axisTaps(inSize: number, outSize: number, offset: number, scale: number) {
  const start = new Int32Array(outSize)
  const taps: Float32Array[] = []
  for (let o = 0; o < outSize; o++) {
    const a = (o - offset) / scale
    const b = (o + 1 - offset) / scale
    if (a < -1e-6 || b > inSize + 1e-6) {
      taps.push(new Float32Array(0))
      continue
    }
    if (scale >= 1) {
      const c = (a + b) / 2 - 0.5
      const i0 = Math.max(0, Math.min(inSize - 1, Math.floor(c)))
      const i1 = Math.min(inSize - 1, i0 + 1)
      const f = Math.max(0, Math.min(1, c - i0))
      start[o] = i0
      taps.push(i1 === i0 ? Float32Array.of(1) : Float32Array.of(1 - f, f))
      continue
    }
    const i0 = Math.max(0, Math.floor(a + 1e-6))
    const i1 = Math.min(inSize - 1, Math.ceil(b - 1e-6) - 1)
    const w = new Float32Array(i1 - i0 + 1)
    let sum = 0
    for (let i = i0; i <= i1; i++) {
      w[i - i0] = Math.max(0, Math.min(b, i + 1) - Math.max(a, i))
      sum += w[i - i0]
    }
    for (let k = 0; k < w.length; k++) w[k] /= sum
    start[o] = i0
    taps.push(w)
  }
  return { start, taps }
}

/** Resamples `channels` interleaved planes from in → out under a per-axis scale and offset. */
function resample(
  src: ArrayLike<number>,
  channels: number,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
  p: Placement,
): { data: Float32Array; ok: Uint8Array } {
  const xs = axisTaps(sw, dw, p.x, p.scaleX)
  const ys = axisTaps(sh, dh, p.y, p.scaleY)
  const mid = new Float32Array(dw * sh * channels)
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < dw; x++) {
      const w = xs.taps[x]
      const base = (y * sw + xs.start[x]) * channels
      for (let c = 0; c < channels; c++) {
        let v = 0
        for (let k = 0; k < w.length; k++) v += w[k] * src[base + k * channels + c]
        mid[(y * dw + x) * channels + c] = v
      }
    }
  }
  const data = new Float32Array(dw * dh * channels)
  const ok = new Uint8Array(dw * dh)
  for (let y = 0; y < dh; y++) {
    const w = ys.taps[y]
    if (w.length === 0) continue
    for (let x = 0; x < dw; x++) {
      if (xs.taps[x].length === 0) continue
      ok[y * dw + x] = 1
      for (let c = 0; c < channels; c++) {
        let v = 0
        for (let k = 0; k < w.length; k++) v += w[k] * mid[((ys.start[y] + k) * dw + x) * channels + c]
        data[(y * dw + x) * channels + c] = v
      }
    }
  }
  return { data, ok }
}

/**
 * The patch in the source's frame. Pixels the patch doesn't fully cover — and a margin of `inset`
 * px inside its border, where a regenerated crop is least reliable — are transparent black.
 */
export function warpPatch(patch: Rgba, pw: number, ph: number, p: Placement, width: number, height: number, inset = 1) {
  const { data, ok } = resample(patch, 4, pw, ph, width, height, p)
  const out = new Uint8ClampedArray(width * height * 4)
  const x0 = Math.ceil(p.x) + inset
  const y0 = Math.ceil(p.y) + inset
  const x1 = Math.floor(p.x + pw * p.scaleX) - inset
  const y1 = Math.floor(p.y + ph * p.scaleY) - inset
  for (let y = Math.max(0, y0); y < Math.min(height, y1); y++) {
    for (let x = Math.max(0, x0); x < Math.min(width, x1); x++) {
      const i = y * width + x
      if (!ok[i]) continue
      out[i * 4] = Math.round(data[i * 4])
      out[i * 4 + 1] = Math.round(data[i * 4 + 1])
      out[i * 4 + 2] = Math.round(data[i * 4 + 2])
      out[i * 4 + 3] = 255
    }
  }
  return out
}

function resizePlane(src: Float32Array, sw: number, sh: number, dw: number, dh: number): Float32Array {
  return resample(src, 1, sw, sh, dw, dh, { x: 0, y: 0, scaleX: dw / sw, scaleY: dh / sh }).data
}

/** Best zero-mean normalized correlation of template `t` over image `s`, within the given window of offsets. */
function bestCorrelation(
  s: Float32Array,
  sw: number,
  sh: number,
  t: Float32Array,
  tw: number,
  th: number,
  x0 = 0,
  y0 = 0,
  x1 = sw - tw,
  y1 = sh - th,
) {
  const n = tw * th
  let mean = 0
  for (let k = 0; k < n; k++) mean += t[k]
  mean /= n
  const tz = new Float32Array(n)
  let tt = 0
  for (let k = 0; k < n; k++) {
    tz[k] = t[k] - mean
    tt += tz[k] * tz[k]
  }
  // Integral images of s and s², for the window energy.
  const iw = sw + 1
  const sum = new Float64Array(iw * (sh + 1))
  const sq = new Float64Array(iw * (sh + 1))
  for (let y = 0; y < sh; y++) {
    let rs = 0
    let rq = 0
    for (let x = 0; x < sw; x++) {
      const v = s[y * sw + x]
      rs += v
      rq += v * v
      sum[(y + 1) * iw + x + 1] = sum[y * iw + x + 1] + rs
      sq[(y + 1) * iw + x + 1] = sq[y * iw + x + 1] + rq
    }
  }
  const box = (a: Float64Array, x: number, y: number) =>
    a[(y + th) * iw + x + tw] - a[y * iw + x + tw] - a[(y + th) * iw + x] + a[y * iw + x]
  let best = { score: -Infinity, x: 0, y: 0 }
  for (let y = Math.max(0, y0); y <= Math.min(sh - th, y1); y++) {
    for (let x = Math.max(0, x0); x <= Math.min(sw - tw, x1); x++) {
      const m = box(sum, x, y)
      const energy = box(sq, x, y) - (m * m) / n
      if (energy < 1e-6 || tt < 1e-6) continue
      let cross = 0
      for (let j = 0; j < th; j++) {
        const row = (y + j) * sw + x
        const trow = j * tw
        for (let i = 0; i < tw; i++) cross += s[row + i] * tz[trow + i]
      }
      const score = cross / Math.sqrt(energy * tt)
      if (score > best.score) best = { score, x, y }
    }
  }
  return best
}

/**
 * Where a patch sits in the source, from nothing: every scale at which it fits (4% apart) is tried
 * on copies reduced until the patch is ~`size` px across, then the best is redone finer.
 */
export function findPlacement(source: Rgba, width: number, height: number, patch: Rgba, pw: number, ph: number) {
  const s = luminance(source, width * height)
  const t = luminance(patch, pw * ph)
  const tryScale = (scale: number, size: number, near?: { x: number; y: number; reach: number }) => {
    const f = Math.max(1, (Math.min(pw, ph) * scale) / size)
    const sw = Math.round(width / f)
    const sh = Math.round(height / f)
    const tw = Math.max(4, Math.round((pw * scale) / f))
    const th = Math.max(4, Math.round((ph * scale) / f))
    if (tw > sw || th > sh) return null
    const rs = resizePlane(s, width, height, sw, sh)
    const rt = resizePlane(t, pw, ph, tw, th)
    const fx = width / sw
    const fy = height / sh
    const hit = near
      ? bestCorrelation(
          rs,
          sw,
          sh,
          rt,
          tw,
          th,
          Math.floor((near.x - near.reach) / fx),
          Math.floor((near.y - near.reach) / fy),
          Math.ceil((near.x + near.reach) / fx),
          Math.ceil((near.y + near.reach) / fy),
        )
      : bestCorrelation(rs, sw, sh, rt, tw, th)
    return { score: hit.score, scale, x: hit.x * fx, y: hit.y * fy, step: Math.max(fx, fy) }
  }
  const largest = Math.min(width / pw, height / ph)
  let best: NonNullable<ReturnType<typeof tryScale>> | null = null
  for (let scale = largest; scale > largest / 12; scale /= 1.04) {
    const hit = tryScale(scale, 28)
    if (hit && (!best || hit.score > best.score)) best = hit
  }
  if (!best) throw new Error('The patch does not fit in the source at any scale.')
  const coarse = best
  for (let k = -8; k <= 8; k++) {
    const hit = tryScale(coarse.scale * 1.005 ** k, 96, { x: coarse.x, y: coarse.y, reach: 3 * coarse.step })
    if (hit && (k === -8 || hit.score > best.score)) best = hit
  }
  const placement: Placement = { x: best.x, y: best.y, scaleX: best.scale, scaleY: best.scale }
  return { placement, score: best.score }
}

export interface BlockMatch {
  /** Block centre, source px. */
  x: number
  y: number
  /** How far the patch's content is from where the source has it (px); 0 = aligned. */
  dx: number
  dy: number
  /** Correlation of the block at its best shift. */
  score: number
  /** What it counted for in the fit, 0..1. */
  weight: number
}

/** Sub-pixel position of a correlation peak from its two neighbours (−0.5..0.5). */
function vertex(a: number, b: number, c: number): number {
  const d = a - 2 * b + c
  return d < -1e-9 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / d)) : 0
}

/** Shift of each textured block of the placed patch against the source (zero-mean correlation, sub-pixel). */
function matchBlocks(
  s: Float32Array,
  m: Float32Array,
  usable: Uint8Array,
  width: number,
  height: number,
  size: number,
  reach: number,
): BlockMatch[] {
  const blocks: BlockMatch[] = []
  const n = size * size
  const tz = new Float32Array(n)
  const corr = new Float32Array((2 * reach + 1) ** 2)
  const span = 2 * reach + 1
  for (let by = reach; by + size + reach <= height; by += size >> 1) {
    blocks: for (let bx = reach; bx + size + reach <= width; bx += size >> 1) {
      for (let j = -reach; j < size + reach; j += 2) {
        for (let i = -reach; i < size + reach; i += 2) if (!usable[(by + j) * width + bx + i]) continue blocks
      }
      let mean = 0
      for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) mean += s[(by + j) * width + bx + i]
      mean /= n
      let tt = 0
      for (let j = 0; j < size; j++) {
        for (let i = 0; i < size; i++) {
          const v = s[(by + j) * width + bx + i] - mean
          tz[j * size + i] = v
          tt += v * v
        }
      }
      if (tt / n < 0.02 * 0.02) continue // flat: nothing to hold on to
      let best = -Infinity
      let bi = 0
      for (let oy = -reach; oy <= reach; oy++) {
        for (let ox = -reach; ox <= reach; ox++) {
          let sum = 0
          let sq = 0
          let cross = 0
          for (let j = 0; j < size; j++) {
            const row = (by + oy + j) * width + bx + ox
            for (let i = 0; i < size; i++) {
              const v = m[row + i]
              sum += v
              sq += v * v
              cross += v * tz[j * size + i]
            }
          }
          const energy = sq - (sum * sum) / n
          const c = energy > 1e-6 ? cross / Math.sqrt(energy * tt) : -1
          const k = (oy + reach) * span + ox + reach
          corr[k] = c
          if (c > best) {
            best = c
            bi = k
          }
        }
      }
      const ox = (bi % span) - reach
      const oy = Math.floor(bi / span) - reach
      if (Math.abs(ox) === reach || Math.abs(oy) === reach) continue // peak on the border: not found
      blocks.push({
        x: bx + size / 2,
        y: by + size / 2,
        dx: ox + vertex(corr[bi - 1], best, corr[bi + 1]),
        dy: oy + vertex(corr[bi - span], best, corr[bi + span]),
        score: best,
        weight: 0,
      })
    }
  }
  return blocks
}

/** Robust line d ≈ slope·(t − centre) + shift through the blocks (IRLS, Cauchy weights of `scale` px). */
function fitAxis(blocks: BlockMatch[], prior: Float32Array, axis: 'x' | 'y', centre: number, scale: number) {
  let slope = 0
  let shift = 0
  const d = axis === 'x' ? 'dx' : 'dy'
  for (let it = 0; it < 12; it++) {
    let sw = 0
    let st = 0
    let stt = 0
    let sd = 0
    let std = 0
    blocks.forEach((b, k) => {
      const t = b[axis] - centre
      const r = b[d] - (slope * t + shift)
      const w = prior[k] / (1 + (r * r) / (scale * scale))
      sw += w
      st += w * t
      stt += w * t * t
      sd += w * b[d]
      std += w * t * b[d]
    })
    const det = sw * stt - st * st
    if (!(Math.abs(det) > 1e-9)) break
    slope = (sw * std - st * sd) / det
    shift = (stt * sd - st * std) / det
  }
  return { slope, shift }
}

export interface RefineOptions {
  /** Source pixels to leave out of the matching (≥ 128): what is known to differ, e.g. the painted mask. */
  ignore?: Uint8Array
  /** When set, blocks count less the further they are from the `ignore` pixels (this many px = e-fold). */
  near?: number
  /** Block size in source px. */
  block?: number
}

/**
 * Tightens a placement on the picture itself: blocks of the placed patch are matched to the source
 * and each axis' scale and offset are refitted to their shifts, a few times over. Returns the
 * blocks of the last pass, shifts being what is left over.
 */
export function refinePlacement(
  source: Rgba,
  width: number,
  height: number,
  patch: Rgba,
  pw: number,
  ph: number,
  start: Placement,
  opts: RefineOptions = {},
) {
  const s = luminance(source, width * height)
  const size = opts.block ?? 24
  let p = { ...start }
  let blocks: BlockMatch[] = []
  let residual = Infinity
  // Distance to the ignored pixels, for the `near` weighting (a coarse chamfer is plenty).
  let far: Float32Array | null = null
  if (opts.ignore && opts.near) {
    far = new Float32Array(width * height).fill(1e9)
    for (let i = 0; i < far.length; i++) if (opts.ignore[i] >= 128) far[i] = 0
    for (let pass = 0; pass < 2; pass++) {
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = y * width + x
          if (x > 0) far[i] = Math.min(far[i], far[i - 1] + 1)
          if (y > 0) far[i] = Math.min(far[i], far[i - width] + 1)
        }
      }
      for (let y = height - 1; y >= 0; y--) {
        for (let x = width - 1; x >= 0; x--) {
          const i = y * width + x
          if (x < width - 1) far[i] = Math.min(far[i], far[i + 1] + 1)
          if (y < height - 1) far[i] = Math.min(far[i], far[i + width] + 1)
        }
      }
    }
  }
  for (let it = 0; it < 6; it++) {
    const placed = warpPatch(patch, pw, ph, p, width, height, 0)
    const m = luminance(placed, width * height)
    const usable = new Uint8Array(width * height)
    for (let i = 0; i < usable.length; i++)
      usable[i] = placed[i * 4 + 3] === 255 && !(opts.ignore && opts.ignore[i] >= 128) ? 1 : 0
    blocks = matchBlocks(s, m, usable, width, height, size, it === 0 ? 6 : 3)
    if (blocks.length < 8) throw new Error('Too little texture in common to place the patch: give a placement by hand.')
    const prior = new Float32Array(blocks.length)
    blocks.forEach((b, k) => {
      const reliability = Math.max(0, b.score - 0.5) * 2
      const closeness = far && opts.near ? Math.exp(-far[Math.round(b.y) * width + Math.round(b.x)] / opts.near) : 1
      prior[k] = reliability * closeness
    })
    const cx = p.x + (pw * p.scaleX) / 2
    const cy = p.y + (ph * p.scaleY) / 2
    const fx = fitAxis(blocks, prior, 'x', cx, 0.5)
    const fy = fitAxis(blocks, prior, 'y', cy, 0.5)
    // A patch pixel now at X belongs at the b where b + shift(b) = X.
    p = {
      x: (p.x + fx.slope * cx - fx.shift) / (1 + fx.slope),
      scaleX: p.scaleX / (1 + fx.slope),
      y: (p.y + fy.slope * cy - fy.shift) / (1 + fy.slope),
      scaleY: p.scaleY / (1 + fy.slope),
    }
    let sum = 0
    let total = 0
    blocks.forEach((b, k) => {
      const rx = b.dx - (fx.slope * (b.x - cx) + fx.shift)
      const ry = b.dy - (fy.slope * (b.y - cy) + fy.shift)
      b.dx = rx
      b.dy = ry
      b.weight = prior[k] / (1 + (rx * rx + ry * ry) / 0.25)
      sum += b.weight * Math.hypot(rx, ry)
      total += b.weight
    })
    residual = total > 0 ? sum / total : Infinity
    const moved = Math.max(
      Math.abs(fx.shift),
      Math.abs(fy.shift),
      (Math.abs(fx.slope) * pw * p.scaleX) / 2,
      (Math.abs(fy.slope) * ph * p.scaleY) / 2,
    )
    if (moved < 0.02) break
  }
  return { placement: p, blocks, residual }
}
