// Masked compositing pipeline: bring ONLY the painted areas of the modified image
// into the source, as invisibly as possible.
//
// 1. Mask shaping — optionally the painted edge is first moved, by at most `snap` px, onto the
//    least visible seam: a minimum cut through the band around the edge, where a pixel of seam
//    costs what the two images differ by there. Then the exact Euclidean distance to the edge,
//    shifted by `grow`. Inside the grown mask the result is fully modified; the feather sits
//    *outside* it, and grow + feather past the paint is the hard limit — nothing beyond it is
//    touched. The feather adapts to stroke thickness so thin strokes still reach full strength.
// 2. Global color match — a robust (IRLS, Cauchy-weighted) 3×4 affine color transform
//    fitted from modified → source on everything outside the mask. Fixes the overall
//    color profile (white balance, saturation, levels) of the modified image.
// 3. Local tone match — the remaining source − modified residual is low-passed with a
//    robust normalized convolution outside the mask, then filled into the mask as a
//    harmonic membrane (Poisson-style seamless cloning with a smoothed boundary, so
//    jittery edges don't bleed streaks into the patch).
// 4. Detail match — optionally rescales the modified image's fine-detail energy to the
//    source's (e.g. when the modified image came out softer).
// 5. Change gate — optionally keeps the source wherever the color-matched modified image
//    differs from it by less than a perceptual threshold (Oklab ΔE), so only real changes
//    (new lips, a reshaped cloud) come through and subtle drifts never do.
// 6. Multi-band blend (Burt–Adelson) — the difference is split into frequency bands;
//    low frequencies cross-fade over the full feather while fine detail stops within a
//    narrow seam of the grown edge, so slightly misaligned edges never show up as ghosted
//    doubles. The bands are low-passed over the transition only, so what was painted
//    doesn't glow into its surroundings.
//
// All float work happens on a padded bounding box around the mask; the rest of the
// output is a byte-exact copy of the source.
//
// The modified image may be a patch: where its alpha is below 255 it has nothing to offer. Paint
// is kept clear of those pixels (so is everything it could reach), and neither the color fit nor
// the tone match reads them.

export interface BlendOptions {
  /** Pixels to dilate (+) or erode (−) the painted shapes. Inside the grown shapes the result is fully modified. */
  grow: number
  /**
   * Width of the soft transition, in px, placed OUTSIDE the grown shapes — so paint means "fully
   * replaced" and nothing has to be padded. Paint + grow + feather is the hard limit of what can change.
   */
  feather: number
  /** Pixels the painted edge may move, either way, to where the two images agree and a seam shows least. 0 = off. */
  snap: number
  /** 0..1 strength of the global affine color match. */
  globalMatch: number
  /** 0..1 strength of the local (membrane) tone match. */
  localMatch: number
  /** Gaussian σ (px) of the local tone field. Small follows local variations, large is smoother. */
  localRadius: number
  /** Residual (0..1) above which a pixel difference counts as a content change, not tone drift. */
  tolerance: number
  /** Width (px) over which fine detail switches from source to modified. ≥ feather = plain cross-fade. */
  detailSeam: number
  /** 0..1 strength of matching the modified image's fine-detail energy to the source's. */
  detailMatch: number
  /** Oklab ΔE (≈ 0..1) below which a modified pixel is ignored and the source kept. 0 disables the gate. */
  changeThreshold: number
  /** Pixels the change gate's matte is spread by, to take in the anti-aliased edges of changed shapes. */
  changeSpread: number
  /** Drift (px) the change gate forgives: a color found this close in the other image isn't a change. */
  changeJitter: number
}

export const DEFAULT_BLEND_OPTIONS: BlendOptions = {
  grow: 0,
  feather: 12,
  snap: 0,
  globalMatch: 1,
  localMatch: 1,
  localRadius: 12,
  tolerance: 0.08,
  detailSeam: 3,
  detailMatch: 0,
  changeThreshold: 0,
  changeSpread: 2,
  changeJitter: 2,
}

export interface Images {
  width: number
  height: number
  /** Source RGBA. */
  source: Uint8ClampedArray
  /**
   * Modified RGBA, already resampled/aligned to the source's size. Alpha below 255 means "no pixel
   * here" — the surroundings of a patch that covers only part of the picture.
   */
  modified: Uint8ClampedArray
}

/** True when the modified image leaves part of the picture uncovered (see `Images.modified`). */
export function hasMissingPixels(modified: Uint8ClampedArray): boolean {
  for (let p = 3; p < modified.length; p += 4) if (modified[p] < 255) return true
  return false
}

/** 1 where the modified image has no pixel to offer, or null when it covers the whole picture. */
function missingPixels(images: Images): Uint8Array | null {
  const { modified } = images
  if (!hasMissingPixels(modified)) return null
  const out = new Uint8Array(images.width * images.height)
  for (let i = 0; i < out.length; i++) if (modified[i * 4 + 3] < 255) out[i] = 1
  return out
}

export interface BlendInput extends Images {
  /** Painted coverage 0..255; ≥ 128 counts as painted. */
  mask: Uint8Array
}

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export interface BlendResult {
  /** Final RGBA at source resolution. */
  output: Uint8ClampedArray
  /** Low-frequency blend weight per pixel (0..255) — what the feathered mask effectively is. */
  coverage: Uint8Array
  /** Padded boxes the blend worked in (one per cluster of strokes). */
  regions: Rect[]
  /** The fitted 3×4 global color transform (row-major, per output channel: r g b bias). */
  colorMatrix: Float64Array
  timings: Record<string, number>
}

const IDENTITY_AFFINE = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0])
const INF = 1e20

// --- Distance transform (Felzenszwalb & Huttenlocher) ---

function edt1d(f: Float64Array, n: number, d: Float64Array, v: Int32Array, z: Float64Array): void {
  let k = 0
  v[0] = 0
  z[0] = -INF
  z[1] = INF
  for (let q = 1; q < n; q++) {
    let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k])
    while (s <= z[k]) {
      k--
      s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k])
    }
    k++
    v[k] = q
    z[k] = s
    z[k + 1] = INF
  }
  k = 0
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++
    const dq = q - v[k]
    d[q] = dq * dq + f[v[k]]
  }
}

/** Squared Euclidean distance from every pixel to the nearest pixel where `target` is set. */
function squaredDistance(target: Uint8Array, w: number, h: number): Float64Array {
  const out = new Float64Array(w * h)
  for (let i = 0; i < w * h; i++) out[i] = target[i] ? 0 : INF
  const n = Math.max(w, h)
  const f = new Float64Array(n)
  const d = new Float64Array(n)
  const v = new Int32Array(n)
  const z = new Float64Array(n + 1)
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = out[y * w + x]
    edt1d(f, h, d, v, z)
    for (let y = 0; y < h; y++) out[y * w + x] = d[y]
  }
  for (let y = 0; y < h; y++) {
    const row = y * w
    for (let x = 0; x < w; x++) f[x] = out[row + x]
    edt1d(f, w, d, v, z)
    for (let x = 0; x < w; x++) out[row + x] = d[x]
  }
  return out
}

// --- Separable filters on a w×h plane ---

/**
 * Box mean with clamped windows (border windows shrink, so every output stays a true
 * local mean). Horizontal src → tmp, vertical tmp → dst; dst may alias src. The vertical
 * pass slides whole rows of column sums so memory is always walked in row order.
 */
function boxMean(src: Float32Array, w: number, h: number, r: number, dst: Float32Array, tmp: Float32Array): void {
  if (r <= 0) {
    if (dst !== src) dst.set(src)
    return
  }
  for (let y = 0; y < h; y++) {
    const row = y * w
    let sum = 0
    const initial = Math.min(r, w - 1)
    for (let x = 0; x <= initial; x++) sum += src[row + x]
    let count = initial + 1
    for (let x = 0; x < w; x++) {
      tmp[row + x] = sum / count
      const add = x + r + 1
      if (add < w) {
        sum += src[row + add]
        count++
      }
      const rem = x - r
      if (rem >= 0) {
        sum -= src[row + rem]
        count--
      }
    }
  }
  const colSum = new Float64Array(w)
  const initial = Math.min(r, h - 1)
  for (let y = 0; y <= initial; y++) {
    const row = y * w
    for (let x = 0; x < w; x++) colSum[x] += tmp[row + x]
  }
  let count = initial + 1
  for (let y = 0; y < h; y++) {
    const row = y * w
    const inv = 1 / count
    for (let x = 0; x < w; x++) dst[row + x] = colSum[x] * inv
    const add = y + r + 1
    if (add < h) {
      const ar = add * w
      for (let x = 0; x < w; x++) colSum[x] += tmp[ar + x]
      count++
    }
    const rem = y - r
    if (rem >= 0) {
      const rr = rem * w
      for (let x = 0; x < w; x++) colSum[x] -= tmp[rr + x]
      count--
    }
  }
}

/** Box radii whose 3-pass cascade approximates a Gaussian of the given σ. */
function gaussBoxRadii(sigma: number): number[] {
  const n = 3
  let wl = Math.floor(Math.sqrt((12 * sigma * sigma) / n + 1))
  if (wl % 2 === 0) wl--
  const wu = wl + 2
  const m = Math.round((12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4))
  const radii: number[] = []
  for (let i = 0; i < n; i++) radii.push(((i < m ? wl : wu) - 1) / 2)
  return radii
}

/** Approximate Gaussian blur (3 box passes). dst may alias src. */
function gaussBlur(src: Float32Array, w: number, h: number, sigma: number, dst: Float32Array, tmp: Float32Array): void {
  if (sigma < 0.5) {
    if (dst !== src) dst.set(src)
    return
  }
  let from = src
  for (const r of gaussBoxRadii(sigma)) {
    boxMean(from, w, h, r, dst, tmp)
    from = dst
  }
}

/** Sliding-window max (radius r) along rows then columns — O(n) via a monotonic deque. */
function maxFilter(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const out = new Float32Array(src.length)
  const n = Math.max(w, h)
  const line = new Float32Array(n)
  const res = new Float32Array(n)
  const dq = new Int32Array(n)
  const run = (len: number) => {
    let head = 0
    let tail = 0
    for (let j = 0; j < len + r; j++) {
      if (j < len) {
        while (tail > head && line[dq[tail - 1]] <= line[j]) tail--
        dq[tail++] = j
      }
      const i = j - r
      if (i >= 0) {
        while (dq[head] < i - r) head++
        res[i] = line[dq[head]]
      }
    }
  }
  for (let y = 0; y < h; y++) {
    const row = y * w
    for (let x = 0; x < w; x++) line[x] = src[row + x]
    run(w)
    for (let x = 0; x < w; x++) out[row + x] = res[x]
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) line[y] = out[y * w + x]
    run(h)
    for (let y = 0; y < h; y++) out[y * w + x] = res[y]
  }
  return out
}

// --- Harmonic membrane fill ---

/**
 * Fill the non-`fixed` pixels of each plane with the harmonic (Laplace) interpolation
 * of the fixed ones — the membrane of Poisson cloning. Solved coarse-to-fine: each
 * level starts from the upsampled coarser solution, then Gauss–Seidel/SOR relaxes it,
 * so cost is a handful of sweeps over the unknown pixels only.
 */
function membraneFill(planes: Float32Array[], fixed: Uint8Array, w: number, h: number): void {
  const unknown: number[] = []
  for (let i = 0; i < w * h; i++) if (!fixed[i]) unknown.push(i)
  if (unknown.length === 0) return
  const idx = Int32Array.from(unknown)

  if (w <= 8 || h <= 8) {
    // Coarsest level: seed with the mean of the fixed pixels, then relax to convergence.
    for (const p of planes) {
      let sum = 0
      let count = 0
      for (let i = 0; i < w * h; i++) {
        if (fixed[i]) {
          sum += p[i]
          count++
        }
      }
      const mean = count > 0 ? sum / count : 0
      for (let k = 0; k < idx.length; k++) p[idx[k]] = mean
    }
    relax(planes, idx, w, h, 400)
    return
  }

  const cw = Math.ceil(w / 2)
  const ch = Math.ceil(h / 2)
  const cFixed = new Uint8Array(cw * ch)
  const cPlanes = planes.map(() => new Float32Array(cw * ch))
  const cCount = new Float32Array(cw * ch)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x
      if (!fixed[i]) continue
      const c = (y >> 1) * cw + (x >> 1)
      cCount[c]++
      for (let p = 0; p < planes.length; p++) cPlanes[p][c] += planes[p][i]
    }
  }
  for (let c = 0; c < cw * ch; c++) {
    if (cCount[c] > 0) {
      cFixed[c] = 1
      for (const cp of cPlanes) cp[c] /= cCount[c]
    }
  }
  membraneFill(cPlanes, cFixed, cw, ch)

  // Bilinear upsample of the coarse solution as the initial guess for the unknowns.
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k]
    const x = i % w
    const y = (i - x) / w
    const fx = Math.min(cw - 1, Math.max(0, (x - 0.5) / 2))
    const fy = Math.min(ch - 1, Math.max(0, (y - 0.5) / 2))
    const x0 = Math.floor(fx)
    const y0 = Math.floor(fy)
    const x1 = Math.min(cw - 1, x0 + 1)
    const y1 = Math.min(ch - 1, y0 + 1)
    const tx = fx - x0
    const ty = fy - y0
    for (let p = 0; p < planes.length; p++) {
      const cp = cPlanes[p]
      const top = cp[y0 * cw + x0] * (1 - tx) + cp[y0 * cw + x1] * tx
      const bot = cp[y1 * cw + x0] * (1 - tx) + cp[y1 * cw + x1] * tx
      planes[p][i] = top * (1 - ty) + bot * ty
    }
  }
  relax(planes, idx, w, h, 6)
}

/** SOR sweeps of the 4-neighbor Laplace equation over the listed pixels (Neumann at the box edges). */
function relax(planes: Float32Array[], idx: Int32Array, w: number, h: number, iterations: number): void {
  const omega = 1.6
  // Precomputed neighbor indices (−1 off the box edge) and 1/neighbor-count.
  const nl = new Int32Array(idx.length)
  const nr = new Int32Array(idx.length)
  const nu = new Int32Array(idx.length)
  const nd = new Int32Array(idx.length)
  const inv = new Float32Array(idx.length)
  for (let k = 0; k < idx.length; k++) {
    const i = idx[k]
    const x = i % w
    const y = (i - x) / w
    nl[k] = x > 0 ? i - 1 : -1
    nr[k] = x < w - 1 ? i + 1 : -1
    nu[k] = y > 0 ? i - w : -1
    nd[k] = y < h - 1 ? i + w : -1
    inv[k] = 1 / (+(x > 0) + +(x < w - 1) + +(y > 0) + +(y < h - 1))
  }
  for (const pl of planes) {
    for (let it = 0; it < iterations; it++) {
      for (let k = 0; k < idx.length; k++) {
        const i = idx[k]
        let s = 0
        if (nl[k] >= 0) s += pl[nl[k]]
        if (nr[k] >= 0) s += pl[nr[k]]
        if (nu[k] >= 0) s += pl[nu[k]]
        if (nd[k] >= 0) s += pl[nd[k]]
        pl[i] += omega * (s * inv[k] - pl[i])
      }
    }
  }
}

// --- Global color transform ---

function solve4(m: Float64Array, b: Float64Array): Float64Array {
  // Gaussian elimination with partial pivoting on a 4×4 system (m is row-major, consumed).
  const x = new Float64Array(4)
  const a = Float64Array.from(m)
  const y = Float64Array.from(b)
  for (let col = 0; col < 4; col++) {
    let piv = col
    for (let r = col + 1; r < 4; r++) if (Math.abs(a[r * 4 + col]) > Math.abs(a[piv * 4 + col])) piv = r
    if (piv !== col) {
      for (let c = 0; c < 4; c++) [a[col * 4 + c], a[piv * 4 + c]] = [a[piv * 4 + c], a[col * 4 + c]]
      ;[y[col], y[piv]] = [y[piv], y[col]]
    }
    const d = a[col * 4 + col]
    if (Math.abs(d) < 1e-12) continue
    for (let r = col + 1; r < 4; r++) {
      const f = a[r * 4 + col] / d
      for (let c = col; c < 4; c++) a[r * 4 + c] -= f * a[col * 4 + c]
      y[r] -= f * y[col]
    }
  }
  for (let r = 3; r >= 0; r--) {
    let s = y[r]
    for (let c = r + 1; c < 4; c++) s -= a[r * 4 + c] * x[c]
    const d = a[r * 4 + r]
    x[r] = Math.abs(d) < 1e-12 ? 0 : s / d
  }
  return x
}

/**
 * Robust affine fit modified → source over the pixels not flagged in `excluded`.
 * IRLS with Cauchy weights downweights content changes; a light ridge pulls toward
 * identity so a colorless scene can't produce a wild transform.
 */
export function fitColorAffine(
  source: Uint8ClampedArray,
  modified: Uint8ClampedArray,
  width: number,
  height: number,
  excluded: Uint8Array,
  tolerance: number,
): Float64Array {
  const stride = Math.max(1, Math.floor(Math.sqrt((width * height) / 120_000)))
  const s: number[] = []
  const m: number[] = []
  for (let y = 0; y < height; y += stride) {
    for (let x = 0; x < width; x += stride) {
      const i = y * width + x
      if (excluded[i]) continue
      const p = i * 4
      s.push(source[p] / 255, source[p + 1] / 255, source[p + 2] / 255)
      m.push(modified[p] / 255, modified[p + 1] / 255, modified[p + 2] / 255)
    }
  }
  const n = s.length / 3
  if (n < 64) return IDENTITY_AFFINE.slice()

  const A = IDENTITY_AFFINE.slice()
  const tol2 = tolerance * tolerance
  for (let it = 0; it < 5; it++) {
    const xtx = new Float64Array(16)
    const xty = new Float64Array(12)
    let wsum = 0
    for (let k = 0; k < n; k++) {
      const mr = m[k * 3]
      const mg = m[k * 3 + 1]
      const mb = m[k * 3 + 2]
      let wgt = 1
      if (it > 0) {
        const er = s[k * 3] - (A[0] * mr + A[1] * mg + A[2] * mb + A[3])
        const eg = s[k * 3 + 1] - (A[4] * mr + A[5] * mg + A[6] * mb + A[7])
        const eb = s[k * 3 + 2] - (A[8] * mr + A[9] * mg + A[10] * mb + A[11])
        wgt = 1 / (1 + (er * er + eg * eg + eb * eb) / tol2)
      }
      wsum += wgt
      const xv = [mr, mg, mb, 1]
      for (let r = 0; r < 4; r++) {
        const wx = wgt * xv[r]
        for (let c = r; c < 4; c++) xtx[r * 4 + c] += wx * xv[c]
        xty[r * 3] += wx * s[k * 3]
        xty[r * 3 + 1] += wx * s[k * 3 + 1]
        xty[r * 3 + 2] += wx * s[k * 3 + 2]
      }
    }
    for (let r = 0; r < 4; r++) for (let c = 0; c < r; c++) xtx[r * 4 + c] = xtx[c * 4 + r]
    const lambda = 0.004 * wsum
    for (let r = 0; r < 4; r++) xtx[r * 4 + r] += lambda
    for (let ch = 0; ch < 3; ch++) {
      const b = new Float64Array(4)
      for (let r = 0; r < 4; r++) b[r] = xty[r * 3 + ch] + lambda * IDENTITY_AFFINE[ch * 4 + r]
      const sol = solve4(xtx, b)
      for (let r = 0; r < 4; r++) A[ch * 4 + r] = sol[r]
    }
  }
  return A
}

// --- Change gate ---

// sRGB → linear lookup over [0, 1]; 4096 steps is far finer than any threshold resolves.
const LINEAR_LUT_SIZE = 4096
const LINEAR_LUT = new Float32Array(LINEAR_LUT_SIZE + 1)
for (let i = 0; i <= LINEAR_LUT_SIZE; i++) {
  const v = i / LINEAR_LUT_SIZE
  LINEAR_LUT[i] = v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
}
const toLinear = (v: number) => LINEAR_LUT[Math.round((v < 0 ? 0 : v > 1 ? 1 : v) * LINEAR_LUT_SIZE)]

/** Oklab (Ottosson) of an sRGB color, written into out[0..2]. */
function oklab(r: number, g: number, b: number, out: Float32Array): void {
  const lr = toLinear(r)
  const lg = toLinear(g)
  const lb = toLinear(b)
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb)
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb)
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb)
  out[0] = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s
  out[1] = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
  out[2] = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
}

/**
 * Soft matte (0..1) of where M really differs from S. A pixel only counts as changed when its
 * color can't be found within `jitter` px in the other image, checked both ways (Oklab ΔE) —
 * so an edge that merely drifted a pixel or two finds its match and stays source, while new
 * content (red lips on skin, a cloud over open sky) doesn't. The difference is ramped over
 * threshold/2..threshold·1.5, spread so the anti-aliased rims of changed shapes come along,
 * and softened.
 */
function changeGate(
  S: Float32Array[],
  M: Float32Array[],
  w: number,
  h: number,
  threshold: number,
  spread: number,
  jitter: number,
  tmp: Float32Array,
): Float32Array {
  const n = w * h
  const lab = (P: Float32Array[]) => {
    const L = [new Float32Array(n), new Float32Array(n), new Float32Array(n)]
    const o = new Float32Array(3)
    for (let k = 0; k < n; k++) {
      oklab(P[0][k], P[1][k], P[2][k], o)
      L[0][k] = o[0]
      L[1][k] = o[1]
      L[2][k] = o[2]
    }
    return L
  }
  const sl = lab(S)
  const ml = lab(M)
  const d = new Float32Array(n)
  const nearest = (a: Float32Array[], b: Float32Array[], x: number, y: number) => {
    const k = y * w + x
    let best = Infinity
    for (let dy = -jitter; dy <= jitter; dy++) {
      const yy = y + dy
      if (yy < 0 || yy >= h) continue
      for (let dx = -jitter; dx <= jitter; dx++) {
        const xx = x + dx
        if (xx < 0 || xx >= w) continue
        const j = yy * w + xx
        const e0 = a[0][k] - b[0][j]
        const e1 = a[1][k] - b[1][j]
        const e2 = a[2][k] - b[2][j]
        const dd = e0 * e0 + e1 * e1 + e2 * e2
        if (dd < best) best = dd
      }
    }
    return Math.sqrt(best)
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) d[y * w + x] = Math.max(nearest(ml, sl, x, y), nearest(sl, ml, x, y))
  }
  gaussBlur(d, w, h, 0.75, d, tmp)
  let g: Float32Array = new Float32Array(n)
  for (let k = 0; k < n; k++) g[k] = smoothstep(threshold * 0.5, threshold * 1.5, d[k])
  if (spread >= 1) g = maxFilter(g, w, h, Math.round(spread))
  gaussBlur(g, w, h, Math.max(0.5, spread / 2), g, tmp)
  return g
}

// --- Regions ---

/**
 * Padded bounding boxes of the painted clusters: connected components, padded, and merged
 * while they overlap — so distant strokes don't drag the whole span between them into the
 * float work.
 */
function clusterRegions(mask: Uint8Array, W: number, H: number, pad: number): Rect[] {
  const seen = new Uint8Array(W * H)
  const boxes: number[][] = []
  const stack: number[] = []
  const visit = (i: number) => {
    if (seen[i] || mask[i] < 128) return
    seen[i] = 1
    stack.push(i)
  }
  for (let start = 0; start < W * H; start++) {
    if (seen[start] || mask[start] < 128) continue
    let x0 = W
    let y0 = H
    let x1 = -1
    let y1 = -1
    visit(start)
    while (stack.length > 0) {
      const i = stack.pop()!
      const x = i % W
      const y = (i - x) / W
      if (x < x0) x0 = x
      if (x > x1) x1 = x
      if (y < y0) y0 = y
      if (y > y1) y1 = y
      if (x > 0) visit(i - 1)
      if (x < W - 1) visit(i + 1)
      if (y > 0) visit(i - W)
      if (y < H - 1) visit(i + W)
    }
    boxes.push([Math.max(0, x0 - pad), Math.max(0, y0 - pad), Math.min(W, x1 + pad + 1), Math.min(H, y1 + pad + 1)])
  }
  // Merge overlapping boxes until stable (a speckled mask collapses into one box early).
  let merged =
    boxes.length > 256
      ? [
          boxes.reduce((a, b) => [
            Math.min(a[0], b[0]),
            Math.min(a[1], b[1]),
            Math.max(a[2], b[2]),
            Math.max(a[3], b[3]),
          ]),
        ]
      : boxes
  for (let changed = true; changed;) {
    changed = false
    const next: number[][] = []
    for (const b of merged) {
      const hit = next.find(a => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3])
      if (hit) {
        hit[0] = Math.min(hit[0], b[0])
        hit[1] = Math.min(hit[1], b[1])
        hit[2] = Math.max(hit[2], b[2])
        hit[3] = Math.max(hit[3], b[3])
        changed = true
      } else next.push([...b])
    }
    merged = next
  }
  return merged.map(([x0, y0, x1, y1]) => ({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }))
}

// --- Seam snap ---

/**
 * How visible a seam would be at each pixel of a region: the RGB difference between the two images
 * (0..1), above a noise floor taken from the unpainted surroundings (so a global tint or the
 * modified image's re-rendering noise doesn't count).
 */
function seamMismatch(images: Images, region: Rect, inside: Uint8Array): Float32Array {
  const { width: W, source, modified } = images
  const { x: rx, y: ry, w: rw, h: rh } = region
  const m = new Float32Array(rw * rh)
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      const p = ((ry + y) * W + rx + x) * 4
      if (modified[p + 3] < 255) {
        m[y * rw + x] = -1 // nothing to compare: out of the noise floor, and no seam may run here
        continue
      }
      const dr = source[p] - modified[p]
      const dg = source[p + 1] - modified[p + 1]
      const db = source[p + 2] - modified[p + 2]
      m[y * rw + x] = (Math.abs(dr) + Math.abs(dg) + Math.abs(db)) / 765
    }
  }
  // Noise floor: twice the median difference over a sample of the pixels outside the paint.
  const sample: number[] = []
  const stride = Math.max(1, Math.floor((rw * rh) / 20000))
  for (let k = 0; k < rw * rh; k += stride) if (!inside[k] && m[k] >= 0) sample.push(m[k])
  sample.sort((a, b) => a - b)
  const floor = sample.length > 0 ? 2 * sample[sample.length >> 1] + 0.01 : 0.01
  for (let k = 0; k < rw * rh; k++) m[k] = m[k] < 0 ? 1 : Math.max(0, m[k] - floor)
  return m
}

/**
 * Max-flow (Dinic) on an 8-connected pixel graph with terminal capacities per node. `nbr` holds each
 * node's neighbors in SEAM_STEP order (−1 = none; arc d and arc d ^ 1 are opposite) and `cap` the
 * residual capacity of those arcs; the capacities are consumed. Returns 1 for the nodes left on the
 * source side of the minimum cut.
 */
function minCut(count: number, nbr: Int32Array, cap: Int32Array, src: Int32Array, snk: Int32Array): Uint8Array {
  const level = new Int32Array(count)
  const arc = new Uint8Array(count)
  const queue = new Int32Array(count)
  const pathNode = new Int32Array(count + 1)
  const bfs = (): boolean => {
    level.fill(-1)
    let tail = 0
    for (let u = 0; u < count; u++) {
      if (src[u] > 0) {
        level[u] = 0
        queue[tail++] = u
      }
    }
    let reached = false
    for (let head = 0; head < tail; head++) {
      const u = queue[head]
      if (snk[u] > 0) reached = true
      for (let d = 0; d < 8; d++) {
        const v = nbr[u * 8 + d]
        if (v >= 0 && cap[u * 8 + d] > 0 && level[v] < 0) {
          level[v] = level[u] + 1
          queue[tail++] = v
        }
      }
    }
    return reached
  }
  /** Pushes one augmenting path from `s` along the level graph; false when `s` has none left. */
  const augment = (s: number): boolean => {
    let depth = 0
    pathNode[0] = s
    for (;;) {
      const u = pathNode[depth]
      if (snk[u] > 0) break
      let advanced = false
      while (arc[u] < 8) {
        const d = arc[u]
        const v = nbr[u * 8 + d]
        if (v >= 0 && cap[u * 8 + d] > 0 && level[v] === level[u] + 1) {
          pathNode[++depth] = v
          advanced = true
          break
        }
        arc[u]++
      }
      if (advanced) continue
      level[u] = -2
      if (depth === 0) return false
      depth--
      arc[pathNode[depth]]++
    }
    let flow = Math.min(src[s], snk[pathNode[depth]])
    for (let k = 0; k < depth; k++) flow = Math.min(flow, cap[pathNode[k] * 8 + arc[pathNode[k]]])
    for (let k = 0; k < depth; k++) {
      const u = pathNode[k]
      const d = arc[u]
      cap[u * 8 + d] -= flow
      cap[pathNode[k + 1] * 8 + (d ^ 1)] += flow
    }
    src[s] -= flow
    snk[pathNode[depth]] -= flow
    return true
  }
  while (bfs()) {
    arc.fill(0)
    for (let s = 0; s < count; s++) {
      if (level[s] !== 0) continue
      while (src[s] > 0 && augment(s)) {
        // keep pushing from this source
      }
    }
  }
  bfs()
  const side = new Uint8Array(count)
  for (let u = 0; u < count; u++) if (level[u] >= 0) side[u] = 1
  return side
}

// Neighbors in opposite pairs (left/right, up/down, the two diagonals). Diagonal arcs weigh 1/√2 of
// the straight ones, which makes a cut's cost follow its Euclidean length instead of stair-stepping.
const SEAM_STEP_X = [-1, 1, 0, 0, -1, 1, 1, -1]
const SEAM_STEP_Y = [0, 0, -1, 1, -1, 1, -1, 1]
// Arc capacity where the images agree (the seam's length cost), and for a full-scale mismatch.
const SEAM_LENGTH_COST = 6
const SEAM_MISMATCH_COST = 1200

/**
 * Move a painted shape's boundary, by at most `radius` px either way, to where it shows least: the
 * band within `radius` of the painted edge is cut along the cheapest closed line between the
 * shape's core and its surroundings, where a pixel of seam costs what the two images differ by
 * there. A shape painted roughly over an object ends up hugging the object's outline from the
 * outside (inside it the images differ, past it they agree again); where the surroundings were
 * redrawn too, the seam takes the path through them that breaks the fewest lines.
 */
function snapSeam(
  inside: Uint8Array,
  dIn: Float64Array,
  dOut: Float64Array,
  mismatch: Float32Array,
  w: number,
  h: number,
  radius: number,
): Uint8Array {
  const n = w * h
  const r2 = radius * radius
  // Thin strokes keep a core along their spine instead of dissolving into the band.
  const depth = new Float32Array(n)
  for (let k = 0; k < n; k++) depth[k] = inside[k] ? Math.sqrt(dIn[k]) : 0
  const thickness = maxFilter(depth, w, h, Math.ceil(radius))
  // Node id of each band pixel; −1 = shape core, −2 = outside.
  const node = new Int32Array(n)
  let count = 0
  for (let k = 0; k < n; k++) {
    if (inside[k]) node[k] = depth[k] > Math.min(radius, 0.75 * thickness[k]) ? -1 : count++
    else node[k] = dOut[k] > r2 ? -2 : count++
  }
  const out = new Uint8Array(n)
  for (let k = 0; k < n; k++) if (node[k] === -1) out[k] = 1
  if (count === 0) return out
  const nbr = new Int32Array(count * 8).fill(-1)
  const cap = new Int32Array(count * 8)
  const src = new Int32Array(count)
  const snk = new Int32Array(count)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x
      const u = node[i]
      if (u < 0) continue
      for (let d = 0; d < 8; d++) {
        const nx = x + SEAM_STEP_X[d]
        const ny = y + SEAM_STEP_Y[d]
        if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue
        const j = ny * w + nx
        const cost = SEAM_LENGTH_COST + SEAM_MISMATCH_COST * 0.5 * (mismatch[i] + mismatch[j])
        const c = Math.max(1, Math.round(d < 4 ? cost : cost * Math.SQRT1_2))
        const v = node[j]
        if (v >= 0) {
          nbr[u * 8 + d] = v
          cap[u * 8 + d] = c
        } else if (v === -1) src[u] += c
        else snk[u] += c
      }
    }
  }
  const side = minCut(count, nbr, cap, src, snk)
  for (let k = 0; k < n; k++) if (node[k] >= 0 && side[node[k]]) out[k] = 1
  return out
}

export interface Shape {
  region: Rect
  /** Signed distance to the hard limit (px, + inside): the shape grown by grow + feather. */
  e: Float32Array
  /** Per-pixel feather width; the result is fully modified where e ≥ fe. */
  fe: Float32Array
}

function shapeRegion(mask: Uint8Array, images: Images, region: Rect, opts: ShapeOptions): Shape {
  const { width: W } = images
  const { x: rx, y: ry, w: rw, h: rh } = region
  const rn = rw * rh
  const feather = Math.max(1, opts.feather)
  let inside: Uint8Array = new Uint8Array(rn)
  const outside = new Uint8Array(rn)
  const split = () => {
    for (let k = 0; k < rn; k++) outside[k] = inside[k] ? 0 : 1
  }
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) if (mask[(ry + y) * W + rx + x] >= 128) inside[y * rw + x] = 1
  }
  split()
  let dIn = squaredDistance(outside, rw, rh)
  let dOut = squaredDistance(inside, rw, rh)
  if (opts.snap >= 1) {
    inside = snapSeam(inside, dIn, dOut, seamMismatch(images, region, inside), rw, rh, opts.snap)
    split()
    dIn = squaredDistance(outside, rw, rh)
    dOut = squaredDistance(inside, rw, rh)
  }
  const e = new Float32Array(rn)
  // The feather sits outside the grown shape, so the limit is grow + feather past the paint.
  const reach = opts.grow + feather
  for (let k = 0; k < rn; k++) {
    e[k] = (inside[k] ? Math.sqrt(dIn[k]) - 0.5 : -(Math.sqrt(dOut[k]) - 0.5)) + reach
  }
  // Adaptive feather: never wider than the local half-thickness of the limit, so a thin stroke
  // that was eroded (negative grow) still reaches full strength along its spine.
  const fe = maxFilter(e, rw, rh, Math.ceil(feather))
  boxMean(fe, rw, rh, Math.ceil(feather / 4), fe, new Float32Array(rn))
  for (let k = 0; k < rn; k++) fe[k] = Math.max(1, Math.min(feather, fe[k]))
  return { region, e, fe }
}

// --- Main entry ---
//
// Three cacheable stages: shapeMask (mask + grow/feather/localRadius, + the images when
// snapping or when the modified image is a patch) → fitColorAffine
// (+ modified image, tolerance) → composite (everything else). `blend` runs all three.

const smoothstep = (lo: number, hi: number, v: number) => {
  if (v <= lo) return 0
  if (v >= hi) return 1
  const t = (v - lo) / (hi - lo)
  return t * t * (3 - 2 * t)
}

type Lap = (name: string) => void

function timer(): { timings: Record<string, number>; lap: Lap } {
  const timings: Record<string, number> = {}
  let t0 = performance.now()
  const lap: Lap = name => {
    const t = performance.now()
    timings[name] = Math.round(((timings[name] ?? 0) + t - t0) * 10) / 10
    t0 = t
  }
  return { timings, lap }
}

export interface MaskShape {
  regions: Rect[]
  shapes: Shape[]
  /** 1 inside the hard limit and where the modified image has no pixel — what the color fit must ignore. */
  excluded: Uint8Array
  timings: Record<string, number>
}

export type ShapeOptions = Pick<BlendOptions, 'grow' | 'feather' | 'localRadius' | 'snap'>

export function shapeMask(mask: Uint8Array, images: Images, opts: ShapeOptions): MaskShape {
  const { timings, lap } = timer()
  const { width: W, height: H } = images
  const feather = Math.max(1, opts.feather)
  // Room around the limit for the snap band, the blurs and the membrane's boundary.
  const reach = Math.max(0, opts.grow + feather) + Math.max(0, opts.snap)
  const pad = Math.ceil(reach + Math.max(3 * opts.localRadius, 2 * feather, 16) + 4)
  // A patch: paint stops short of where the modified image ends, by all it could reach (snap, grow
  // and feather), so the limit never takes in a pixel that isn't there.
  const missing = missingPixels(images)
  let painted = mask
  if (missing) {
    const clear = (reach + 1) ** 2
    const d = squaredDistance(missing, W, H)
    painted = mask.slice()
    for (let i = 0; i < W * H; i++) if (d[i] <= clear) painted[i] = 0
  }
  const regions = clusterRegions(painted, W, H, pad)
  const shapes = regions.map(r => shapeRegion(painted, images, r, opts))
  const excluded = missing ?? new Uint8Array(W * H)
  for (const { region: r, e } of shapes) {
    for (let y = 0; y < r.h; y++) {
      for (let x = 0; x < r.w; x++) if (e[y * r.w + x] > 0) excluded[(r.y + y) * W + r.x + x] = 1
    }
  }
  lap('mask')
  return { regions, shapes, excluded, timings }
}

export function composite(images: Images, shape: MaskShape, fitted: Float64Array, opts: BlendOptions): BlendResult {
  const { timings, lap } = timer()
  const output = new Uint8ClampedArray(images.source)
  const coverage = new Uint8Array(images.width * images.height)
  const A = new Float64Array(12)
  for (let j = 0; j < 12; j++) A[j] = IDENTITY_AFFINE[j] + opts.globalMatch * (fitted[j] - IDENTITY_AFFINE[j])
  for (const s of shape.shapes) blendRegion(images, s, A, opts, output, coverage, lap)
  return { output, coverage, regions: shape.regions, colorMatrix: fitted, timings }
}

export function blend(input: BlendInput, opts: BlendOptions): BlendResult {
  const { width: W, height: H, source, modified, mask } = input
  const shape = shapeMask(mask, input, opts)
  const t = performance.now()
  const fitted = fitColorAffine(source, modified, W, H, shape.excluded, opts.tolerance)
  const global = Math.round((performance.now() - t) * 10) / 10
  const result = composite(input, shape, fitted, opts)
  result.timings = { ...shape.timings, global, ...result.timings }
  return result
}

function blendRegion(
  input: Images,
  shape: Shape,
  A: Float64Array,
  opts: BlendOptions,
  output: Uint8ClampedArray,
  coverage: Uint8Array,
  lap: Lap,
): void {
  const { width: W, source, modified } = input
  const { region, e, fe } = shape
  const { x: rx, y: ry, w: rw, h: rh } = region
  const rn = rw * rh
  const feather = Math.max(1, opts.feather)
  const tmp = new Float32Array(rn)
  const planes = () => [new Float32Array(rn), new Float32Array(rn), new Float32Array(rn)]

  const S = planes()
  const M = planes()
  // Pixels the modified image doesn't have (a patch's surroundings): they read as the source, so
  // nothing differs there, and the tone and detail matches leave them out.
  const gap = new Uint8Array(rn)
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      const k = y * rw + x
      const p = ((ry + y) * W + rx + x) * 4
      S[0][k] = source[p] / 255
      S[1][k] = source[p + 1] / 255
      S[2][k] = source[p + 2] / 255
      if (modified[p + 3] < 255) {
        gap[k] = 1
        M[0][k] = S[0][k]
        M[1][k] = S[1][k]
        M[2][k] = S[2][k]
        continue
      }
      const mr = modified[p] / 255
      const mg = modified[p + 1] / 255
      const mb = modified[p + 2] / 255
      M[0][k] = A[0] * mr + A[1] * mg + A[2] * mb + A[3]
      M[1][k] = A[4] * mr + A[5] * mg + A[6] * mb + A[7]
      M[2][k] = A[8] * mr + A[9] * mg + A[10] * mb + A[11]
    }
  }
  lap('planes')

  // Local tone field: robust normalized blur of the residual outside, harmonic membrane inside.
  if (opts.localMatch > 0) {
    const tol2 = opts.tolerance * opts.tolerance
    const wgt = new Float32Array(rn)
    const D = planes()
    for (let k = 0; k < rn; k++) {
      if (e[k] > 0 || gap[k]) continue
      const dr = S[0][k] - M[0][k]
      const dg = S[1][k] - M[1][k]
      const db = S[2][k] - M[2][k]
      const wk = 1 / (1 + (dr * dr + dg * dg + db * db) / tol2)
      wgt[k] = wk
      D[0][k] = wk * dr
      D[1][k] = wk * dg
      D[2][k] = wk * db
    }
    gaussBlur(wgt, rw, rh, opts.localRadius, wgt, tmp)
    for (const d of D) gaussBlur(d, rw, rh, opts.localRadius, d, tmp)
    const fixed = new Uint8Array(rn)
    for (let k = 0; k < rn; k++) {
      if (e[k] <= 0 && wgt[k] > 1e-3) {
        fixed[k] = 1
        const inv = 1 / wgt[k]
        D[0][k] *= inv
        D[1][k] *= inv
        D[2][k] *= inv
      }
    }
    lap('localField')
    membraneFill(D, fixed, rw, rh)
    for (let c = 0; c < 3; c++) {
      const m = M[c]
      const d = D[c]
      for (let k = 0; k < rn; k++) m[k] += opts.localMatch * d[k]
    }
    lap('membrane')
  }

  // Detail match: rescale the modified image's finest detail (4-neighbor Laplacian) so its
  // energy matches the source's on a ring just outside the mask.
  if (opts.detailMatch > 0) {
    const ring = Math.max(8, feather)
    const hp = (p: Float32Array, k: number, x: number, y: number) => {
      const l = x > 0 ? p[k - 1] : p[k]
      const r = x < rw - 1 ? p[k + 1] : p[k]
      const u = y > 0 ? p[k - rw] : p[k]
      const d = y < rh - 1 ? p[k + rw] : p[k]
      return p[k] - 0.25 * (l + r + u + d)
    }
    let es = 0
    let em = 0
    for (let y = 0; y < rh; y++) {
      for (let x = 0; x < rw; x++) {
        const k = y * rw + x
        if (e[k] > 0 || e[k] < -ring || gap[k]) continue
        for (let c = 0; c < 3; c++) {
          const hs = hp(S[c], k, x, y)
          const hm = hp(M[c], k, x, y)
          es += hs * hs
          em += hm * hm
        }
      }
    }
    if (em > 1e-9 && es > 1e-9) {
      const gain = opts.detailMatch * (Math.min(4, Math.max(0.25, Math.sqrt(es / em))) - 1)
      for (let c = 0; c < 3; c++) {
        const m = M[c]
        const detail = new Float32Array(rn)
        for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) detail[y * rw + x] = hp(m, y * rw + x, x, y)
        for (let k = 0; k < rn; k++) m[k] += gain * detail[k]
      }
    }
    lap('detail')
  }

  const gate =
    opts.changeThreshold > 0
      ? changeGate(S, M, rw, rh, opts.changeThreshold, opts.changeSpread, opts.changeJitter, tmp)
      : null
  if (gate) lap('gate')

  // Multi-band blend of the difference Δ = M − S. Band k (≈ 2^k..2^(k+1) px) fades out over
  // max(detailSeam, 2^(k+1)) px, starting at the full-strength edge and going outward: fine detail
  // stops right at the paint while broad tone eases out over the whole feather. Bands whose widths
  // are equal telescope into one, so a plain cross-fade needs no blur at all.
  //
  // The low-passes only average the transition's own pixels (a normalized convolution over
  // `soft`): what is inside the paint must not leak out, or a shape cut along its outline would
  // glow into its surroundings.
  const delta = planes()
  for (let c = 0; c < 3; c++) for (let k = 0; k < rn; k++) delta[c][k] = M[c][k] - S[c][k]
  const levels = Math.max(0, Math.ceil(Math.log2(feather)) - 1)
  const widths: number[] = []
  for (let k = 0; k < levels; k++) widths.push(Math.min(feather, Math.max(opts.detailSeam, 2 ** (k + 1))))
  widths.push(feather)
  const acc = planes()
  const soft = new Float32Array(rn)
  const softDelta = planes()
  for (let i = 0; i < rn; i++) {
    if (e[i] >= fe[i]) {
      // Full strength: every band at weight 1 sums back to Δ.
      if (!gate) for (let c = 0; c < 3; c++) acc[c][i] = delta[c][i]
      else for (let c = 0; c < 3; c++) acc[c][i] = gate[i] * delta[c][i]
    } else {
      soft[i] = 1
      for (let c = 0; c < 3; c++) softDelta[c][i] = delta[c][i]
    }
  }
  const softBlur = new Float32Array(rn)
  let low = delta
  let next = M // M is no longer needed; reuse it as the low-pass buffer.
  const spare = planes()
  for (let k = 0; k < widths.length;) {
    let j = k
    while (j + 1 < widths.length && widths[j + 1] === widths[k]) j++
    const last = j === widths.length - 1
    if (!last) {
      const sigma = 2 ** (j + 1)
      gaussBlur(soft, rw, rh, sigma, softBlur, tmp)
      for (let c = 0; c < 3; c++) {
        const lp = next[c]
        gaussBlur(softDelta[c], rw, rh, sigma, lp, tmp)
        for (let i = 0; i < rn; i++) lp[i] = softBlur[i] > 1e-4 ? lp[i] / softBlur[i] : 0
      }
    }
    const bandWidth = widths[k]
    for (let i = 0; i < rn; i++) {
      const ei = e[i]
      const f = fe[i]
      if (ei <= 0 || ei >= f) continue
      const wi = smoothstep(f - Math.min(f, bandWidth), f, ei) * (gate ? gate[i] : 1)
      if (wi === 0) continue
      for (let c = 0; c < 3; c++) acc[c][i] += wi * (last ? low[c][i] : low[c][i] - next[c][i])
    }
    if (!last) {
      const old = low === delta ? spare : low
      low = next
      next = old
    }
    k = j + 1
  }
  lap('multiband')

  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      const k = y * rw + x
      if (e[k] <= 0) continue
      const gidx = (ry + y) * W + rx + x
      const p = gidx * 4
      output[p] = Math.round((S[0][k] + acc[0][k]) * 255)
      output[p + 1] = Math.round((S[1][k] + acc[1][k]) * 255)
      output[p + 2] = Math.round((S[2][k] + acc[2][k]) * 255)
      coverage[gidx] = Math.round(smoothstep(0, fe[k], e[k]) * (gate ? gate[k] : 1) * 255)
    }
  }
  lap('composite')
}
