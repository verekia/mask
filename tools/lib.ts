// Headless helpers for mask jobs: image I/O through ffmpeg (which must be on the PATH), polygon
// rasterizing, and the gridded views used to trace shapes and inspect seams. No DOM, no deps.

import { spawnSync } from 'node:child_process'

export type Rgba = Uint8ClampedArray
export type Point = [number, number]
export type Polygon = Point[]
/** x, y, width, height in source pixels. */
export type View = [number, number, number, number]

function ffmpeg(args: string[], input?: Uint8Array): Buffer {
  const r = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', ...args], { input, maxBuffer: 2 ** 31 - 1 })
  if (r.error) throw new Error(`ffmpeg could not run (${r.error.message}). It must be installed and on the PATH.`)
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr.toString().trim()}`)
  return r.stdout
}

export function imageSize(path: string): { width: number; height: number } {
  const fields = ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0']
  const r = spawnSync('ffprobe', [...fields, path])
  const [width, height] = r.stdout.toString().trim().split(',').map(Number)
  if (!width || !height) throw new Error(`Could not read the size of ${path}`)
  return { width, height }
}

/** Decodes an image to RGBA, resampled (Lanczos) to width × height. */
export function loadImage(path: string, width: number, height: number): Rgba {
  const out = ffmpeg([
    '-i',
    path,
    '-vf',
    `scale=${width}:${height}:flags=lanczos`,
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgba',
    '-',
  ])
  if (out.length !== width * height * 4) throw new Error(`Unexpected frame size decoding ${path}`)
  return new Uint8ClampedArray(out.buffer, out.byteOffset, out.length).slice()
}

/** Encodes RGBA to the format of the path's extension, through an optional ffmpeg filter chain. */
export function saveImage(
  data: Uint8Array | Rgba,
  width: number,
  height: number,
  path: string,
  filters: string[] = [],
): void {
  const args = ['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${width}x${height}`, '-i', '-']
  if (filters.length > 0) args.push('-vf', filters.join(','))
  if (/\.jpe?g$/i.test(path)) args.push('-q:v', '2')
  ffmpeg([...args, path], new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
}

export function cropImage(data: Rgba, width: number, [x, y, w, h]: View): Rgba {
  const out = new Uint8ClampedArray(w * h * 4)
  for (let j = 0; j < h; j++)
    out.set(data.subarray(((y + j) * width + x) * 4, ((y + j) * width + x + w) * 4), j * w * 4)
  return out
}

/** Keeps a view inside the image. */
export function clampView([x, y, w, h]: View, width: number, height: number): View {
  const x0 = Math.max(0, Math.min(width - 1, Math.round(x)))
  const y0 = Math.max(0, Math.min(height - 1, Math.round(y)))
  return [x0, y0, Math.min(width - x0, Math.round(w)), Math.min(height - y0, Math.round(h))]
}

// --- Masks ---

/** Even-odd scanline fill of polygons (source pixel coordinates) into a 0/255 mask. */
export function fillPolygons(
  polygons: Polygon[],
  width: number,
  height: number,
  into?: Uint8Array,
  value = 255,
): Uint8Array {
  const out = into ?? new Uint8Array(width * height)
  for (const poly of polygons) {
    let top = height
    let bottom = 0
    for (const [, y] of poly) {
      top = Math.min(top, y)
      bottom = Math.max(bottom, y)
    }
    for (let y = Math.max(0, Math.floor(top)); y <= Math.min(height - 1, Math.ceil(bottom)); y++) {
      const yc = y + 0.5
      const xs: number[] = []
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i]
        const b = poly[(i + 1) % poly.length]
        if ((a[1] <= yc && b[1] > yc) || (b[1] <= yc && a[1] > yc)) {
          xs.push(a[0] + ((yc - a[1]) / (b[1] - a[1])) * (b[0] - a[0]))
        }
      }
      xs.sort((u, v) => u - v)
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const x1 = Math.min(width - 1, Math.floor(xs[k + 1] - 0.5))
        for (let x = Math.max(0, Math.ceil(xs[k] - 0.5)); x <= x1; x++) out[y * width + x] = value
      }
    }
  }
  return out
}

/** Reads a mask image the way the app does for a transparent PNG: alpha ≥ 128 is painted. */
export function loadMask(path: string, width: number, height: number): Uint8Array {
  const rgba = loadImage(path, width, height)
  const out = new Uint8Array(width * height)
  for (let i = 0; i < out.length; i++) out[i] = rgba[i * 4 + 3] >= 128 ? 255 : 0
  return out
}

/** Writes a mask as the app's own format: red where painted, alpha = coverage. */
export function saveMask(mask: Uint8Array, width: number, height: number, path: string): void {
  const rgba = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] >= 128) {
      rgba[i * 4] = 255
      rgba[i * 4 + 3] = 255
    }
  }
  saveImage(rgba, width, height, path)
}

export function countPainted(mask: Uint8Array): number {
  let n = 0
  for (let i = 0; i < mask.length; i++) if (mask[i] >= 128) n++
  return n
}

// --- Inspection ---

/** Draws a mask's outline over an image, `thickness` px wide. */
export function drawOutline(
  img: Rgba,
  mask: Uint8Array,
  width: number,
  height: number,
  color: number[],
  thickness = 1,
): void {
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x
      if (mask[i] < 128) continue
      if (mask[i - 1] >= 128 && mask[i + 1] >= 128 && mask[i - width] >= 128 && mask[i + width] >= 128) continue
      for (let dy = 0; dy < thickness; dy++) {
        for (let dx = 0; dx < thickness; dx++) {
          const p = ((y + dy) * width + x + dx) * 4
          if (p + 2 >= img.length) continue
          img[p] = color[0]
          img[p + 1] = color[1]
          img[p + 2] = color[2]
        }
      }
    }
  }
}

/** Where two images differ: black = identical, brighter = more different (×4, clipped). */
export function differenceImage(a: Rgba, b: Rgba): Rgba {
  const out = new Uint8ClampedArray(a.length)
  for (let p = 0; p < a.length; p += 4) {
    const d = (Math.abs(a[p] - b[p]) + Math.abs(a[p + 1] - b[p + 1]) + Math.abs(a[p + 2] - b[p + 2])) / 3
    const v = Math.min(255, d * 4)
    out[p] = v
    out[p + 1] = v
    out[p + 2] = v
    out[p + 3] = 255
  }
  return out
}

export function countChanged(a: Rgba, b: Rgba, threshold = 0): number {
  let n = 0
  for (let p = 0; p < a.length; p += 4) {
    if (Math.abs(a[p] - b[p]) + Math.abs(a[p + 1] - b[p + 1]) + Math.abs(a[p + 2] - b[p + 2]) > threshold) n++
  }
  return n
}

function label(text: string, x: number, y: number, size: number): string {
  const safe = text.replace(/[':\\]/g, ' ')
  return `drawtext=text='${safe}':x=${x}:y=${y}:fontsize=${size}:fontcolor=yellow:box=1:boxcolor=black@0.6:boxborderw=3`
}

/**
 * Saves a view of an image, zoomed, with a coordinate grid in source pixels (a line every 50 px,
 * labelled every 100) — what polygons are traced from and seams are checked on.
 */
export function saveGridView(img: Rgba, width: number, view: View, zoom: number, path: string, title?: string): void {
  const [x, y, w, h] = view
  const filters = [`scale=${Math.round(w * zoom)}:${Math.round(h * zoom)}:flags=lanczos`]
  const step = zoom < 0.5 ? 100 : 50
  const major = zoom < 0.5 ? 500 : zoom < 1 ? 200 : 100
  for (let gx = Math.ceil(x / step) * step; gx < x + w; gx += step) {
    const px = Math.round((gx - x) * zoom)
    const strong = gx % major === 0
    filters.push(`drawbox=x=${px}:y=0:w=1:h=ih:color=${strong ? 'yellow@0.55' : 'yellow@0.2'}:t=fill`)
    if (strong) filters.push(label(String(gx), px + 3, 3, 15))
  }
  for (let gy = Math.ceil(y / step) * step; gy < y + h; gy += step) {
    const py = Math.round((gy - y) * zoom)
    const strong = gy % major === 0
    filters.push(`drawbox=x=0:y=${py}:w=iw:h=1:color=${strong ? 'yellow@0.55' : 'yellow@0.2'}:t=fill`)
    if (strong) filters.push(label(String(gy), 3, py + 3, 15))
  }
  if (title) filters.push(label(title, 60, 26, 18))
  saveImage(cropImage(img, width, view), w, h, path, filters)
}

/** Saves views of several images next to each other, each with a caption. */
export function saveSideBySide(
  images: { data: Rgba; caption: string }[],
  width: number,
  view: View,
  zoom: number,
  path: string,
): void {
  const [, , w, h] = view
  const strip = new Uint8ClampedArray(w * images.length * h * 4)
  images.forEach(({ data }, n) => {
    const crop = cropImage(data, width, view)
    for (let j = 0; j < h; j++)
      strip.set(crop.subarray(j * w * 4, (j + 1) * w * 4), (j * w * images.length + n * w) * 4)
  })
  const zw = Math.round(w * zoom)
  const filters = [`scale=${zw * images.length}:${Math.round(h * zoom)}:flags=lanczos`]
  images.forEach(({ caption }, n) => filters.push(label(caption, n * zw + 14, 12, 24)))
  saveImage(strip, w * images.length, h, path, filters)
}

/** Saves a looping GIF that flips between captioned frames, one second each. */
export function saveFlipGif(
  frames: { data: Rgba; caption: string }[],
  width: number,
  view: View,
  outWidth: number,
  path: string,
): void {
  const [, , w, h] = view
  const outHeight = Math.round((h * outWidth) / w / 2) * 2
  const all = new Uint8ClampedArray(w * h * 4 * frames.length)
  frames.forEach(({ data }, n) => all.set(cropImage(data, width, view), n * w * h * 4))
  const captions = frames.map(({ caption }, n) => `${label(caption, 14, 12, 26)}:enable='eq(n,${n})'`)
  const chain = [`scale=${outWidth}:${outHeight}:flags=lanczos`, ...captions].join(',')
  const graph = `${chain},split[a][b];[a]palettegen=stats_mode=single[p];[b][p]paletteuse=new=1:dither=sierra2_4a`
  const input = ['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-framerate', '1', '-i', '-']
  ffmpeg([...input, '-filter_complex', graph, '-loop', '0', path], new Uint8Array(all.buffer))
}
