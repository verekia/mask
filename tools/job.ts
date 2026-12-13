// Headless mask jobs: trace shapes against the two images, composite with the app's own pipeline,
// and inspect where the seam ended up — for edits too intricate to paint by hand.
//
//   bun tools/job.ts grid <job> [--view x,y,w,h] [--zoom 1.5] [--name area]
//   bun tools/job.ts blend <job> [--view x,y,w,h] [--zoom 1.5] [--name area]
//   bun tools/job.ts compare <job> --view x,y,w,h [--zoom 1] [--name area]
//   bun tools/job.ts gif <job> [--view x,y,w,h] [--width 1100]
//   bun tools/job.ts save <job> <name>      keep the current result, mask, settings and job.json
//
// <job> is a folder holding job.json (see JobFile below). Everything is written inside it:
// `blend` leaves result.png, plus mask.png and settings.mask.json to carry on in the app.

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { blend, DEFAULT_BLEND_OPTIONS, shapeMask, type BlendOptions } from '../src/blend'
import { buildConfigJson, type MaskSettings } from '../src/config'
import {
  clampView,
  countChanged,
  countPainted,
  differenceImage,
  drawOutline,
  fillPolygons,
  imageSize,
  loadImage,
  loadMask,
  saveFlipGif,
  saveGridView,
  saveImage,
  saveMask,
  saveSideBySide,
  type Polygon,
  type Rgba,
  type View,
} from './lib'

interface JobFile {
  /** Paths, absolute or relative to the job folder. The modified image is resampled to the source's size. */
  source: string
  modified: string
  /** Optional painted mask to start from (the app's "Save mask" PNG). */
  mask?: string
  /** Polygons to paint, in source pixels, keyed by any name. */
  shapes?: Record<string, Polygon>
  /** Polygons to erase afterwards. */
  holes?: Record<string, Polygon>
  /**
   * Pins, applied after the seam snap so it cannot move them: `exact` polygons are always replaced,
   * `protect` polygons always stay source. Two strips either side of an outline hold the seam
   * exactly on it — for an edge that must stay crisp where the snap would find both sides alike.
   * With pins, mask.png is the final snapped mask and settings.mask.json has the snap off.
   */
  exact?: Record<string, Polygon>
  protect?: Record<string, Polygon>
  /** Overrides of the blend defaults (BlendOptions keys: grow, feather, snap, detailSeam, …). */
  options?: Partial<BlendOptions>
  /** Named areas (x, y, w, h) that `blend` renders for inspection. */
  views?: Record<string, View>
}

const PAINTED = [255, 230, 0]
const SEAM = [255, 0, 255]
const EXACT = [0, 230, 90]
const PROTECT = [255, 60, 40]

function parseArgs(argv: string[]): { positional: string[]; flags: Record<string, string> } {
  const positional: string[] = []
  const flags: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) flags[argv[i].slice(2)] = argv[++i] ?? ''
    else positional.push(argv[i])
  }
  return { positional, flags }
}

function loadJob(dir: string) {
  const file = join(dir, 'job.json')
  if (!existsSync(file)) throw new Error(`No job.json in ${dir}`)
  const job = JSON.parse(readFileSync(file, 'utf8')) as JobFile
  const at = (p: string) => (isAbsolute(p) ? p : resolve(dir, p))
  const { width, height } = imageSize(at(job.source))
  const source = loadImage(at(job.source), width, height)
  const modified = loadImage(at(job.modified), width, height)
  const mask = job.mask ? loadMask(at(job.mask), width, height) : new Uint8Array(width * height)
  fillPolygons(Object.values(job.shapes ?? {}), width, height, mask, 255)
  fillPolygons(Object.values(job.holes ?? {}), width, height, mask, 0)
  const opts: BlendOptions = { ...DEFAULT_BLEND_OPTIONS, ...job.options }
  const exact = Object.values(job.exact ?? {})
  const protect = Object.values(job.protect ?? {})
  return { job, width, height, source, modified, mask, opts, exact, protect }
}

function viewFlag(flags: Record<string, string>, width: number, height: number): View | null {
  if (!flags.view) return null
  const v = flags.view.split(',').map(Number)
  if (v.length !== 4 || v.some(Number.isNaN)) throw new Error('--view takes x,y,w,h')
  return clampView(v as View, width, height)
}

/** The job's blend options as the app's own settings (control ids), to load next to mask.png. */
function appSettings(opts: BlendOptions): MaskSettings {
  const settings: MaskSettings = {
    grow: opts.grow,
    feather: opts.feather,
    snap: opts.snap,
    'detail-seam': opts.detailSeam,
    'global-match': Math.round(opts.globalMatch * 100),
    'local-match': Math.round(opts.localMatch * 100),
    'local-radius': opts.localRadius,
    tolerance: Math.round(opts.tolerance * 100),
    'detail-match': Math.round(opts.detailMatch * 100),
    'gate-spread': opts.changeSpread,
    'gate-drift': opts.changeJitter,
    'gate-enabled': opts.changeThreshold > 0 ? 'on' : 'off',
  }
  if (opts.changeThreshold > 0) settings['gate-threshold'] = Math.round(opts.changeThreshold * 100)
  return settings
}

/** The painted shape after the seam snap, as a 0/255 mask. */
function snappedShape(
  mask: Uint8Array,
  images: { width: number; height: number; source: Rgba; modified: Rgba },
  snap: number,
) {
  const shape = shapeMask(mask, images, { grow: 0, feather: 1, localRadius: 1, snap })
  const out = new Uint8Array(images.width * images.height)
  for (const { region: r, e, fe } of shape.shapes) {
    for (let y = 0; y < r.h; y++) {
      for (let x = 0; x < r.w; x++) if (e[y * r.w + x] >= fe[y * r.w + x]) out[(r.y + y) * images.width + r.x + x] = 255
    }
  }
  return out
}

function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2))
  const [command, jobDir] = positional
  if (!command || !jobDir) throw new Error('Usage: bun tools/job.ts <grid|blend|compare|gif|save> <job folder> [flags]')
  const dir = resolve(jobDir)
  if (command === 'save') {
    // A named copy that later blends won't overwrite.
    const name = positional[2]
    if (!name) throw new Error('Usage: bun tools/job.ts save <job folder> <name>')
    const folder = join(dir, 'saved', name)
    mkdirSync(folder, { recursive: true })
    const files = ['result.png', 'mask.png', 'settings.mask.json', 'job.json'].filter(f => existsSync(join(dir, f)))
    for (const f of files) copyFileSync(join(dir, f), join(folder, f))
    console.log(`saved ${files.join(', ')} → ${folder}`)
    return
  }
  const { job, width, height, source, modified, mask, opts, exact, protect } = loadJob(dir)
  const pinned = exact.length + protect.length > 0
  const images = { width, height, source, modified }
  const whole: View = [0, 0, width, height]
  const view = viewFlag(flags, width, height)
  const zoomFor = (v: View) => (flags.zoom ? +flags.zoom : Math.min(2, 1500 / v[2]))
  const out = (sub: string) => {
    mkdirSync(join(dir, sub), { recursive: true })
    return join(dir, sub)
  }

  if (command === 'grid') {
    // Source, modified and their difference under a coordinate grid, with the shapes so far.
    const v = view ?? whole
    const name = flags.name ?? (view ? view.join('-') : 'all')
    const folder = out('grid')
    const withShapes = (img: Rgba) => {
      const copy = img.slice()
      drawOutline(copy, mask, width, height, PAINTED, 2)
      drawOutline(copy, fillPolygons(exact, width, height), width, height, EXACT)
      drawOutline(copy, fillPolygons(protect, width, height), width, height, PROTECT)
      return copy
    }
    saveGridView(withShapes(source), width, v, zoomFor(v), join(folder, `${name}-source.png`), 'source')
    saveGridView(withShapes(modified), width, v, zoomFor(v), join(folder, `${name}-modified.png`), 'modified')
    saveGridView(
      withShapes(differenceImage(source, modified)),
      width,
      v,
      zoomFor(v),
      join(folder, `${name}-diff.png`),
      'difference',
    )
    console.log(`grid → ${folder}/${name}-{source,modified,diff}.png`)
    return
  }

  if (command === 'blend') {
    const t = performance.now()
    // With pins the snap runs first, the pins overrule it, and the blend takes that mask as is.
    let final = mask
    let finalOpts = opts
    if (pinned) {
      final = opts.snap >= 1 ? snappedShape(mask, images, opts.snap) : mask.slice()
      fillPolygons(exact, width, height, final, 255)
      fillPolygons(protect, width, height, final, 0)
      finalOpts = { ...opts, snap: 0 }
    }
    const result = blend({ ...images, mask: final }, finalOpts)
    const ms = Math.round(performance.now() - t)
    saveMask(final, width, height, join(dir, 'mask.png'))
    saveImage(result.output, width, height, join(dir, 'result.png'))
    writeFileSync(join(dir, 'settings.mask.json'), buildConfigJson(appSettings(finalOpts)))
    console.log(
      `blend ${ms} ms · painted ${countPainted(mask)} px · changed ${countChanged(source, result.output)} px · ` +
        `grow ${opts.grow} feather ${opts.feather} snap ${opts.snap} detailSeam ${opts.detailSeam}` +
        (pinned ? ` · ${exact.length} exact, ${protect.length} protect` : ''),
    )
    const seamed = result.output.slice()
    drawOutline(seamed, mask, width, height, PAINTED)
    if (pinned) drawOutline(seamed, final, width, height, SEAM)
    else if (opts.snap >= 1) drawOutline(seamed, snappedShape(mask, images, opts.snap), width, height, SEAM)
    const views: Record<string, View> = view ? { [flags.name ?? view.join('-')]: view } : (job.views ?? {})
    const folder = out('views')
    for (const [name, raw] of Object.entries(views)) {
      const v = clampView(raw, width, height)
      saveGridView(result.output, width, v, zoomFor(v), join(folder, `${name}.png`), 'result')
      saveGridView(seamed, width, v, zoomFor(v), join(folder, `${name}-seam.png`), 'painted = yellow, seam = magenta')
    }
    console.log(
      `result.png, mask.png, settings.mask.json${Object.keys(views).length > 0 ? `, views/{${Object.keys(views).join(',')}}` : ''} → ${dir}`,
    )
    return
  }

  const resultPath = join(dir, 'result.png')
  if (!existsSync(resultPath)) throw new Error('No result.png yet — run `blend` first.')
  const result = loadImage(resultPath, width, height)

  if (command === 'compare') {
    const v = view ?? whole
    const name = flags.name ?? (view ? view.join('-') : 'all')
    const path = join(out('views'), `${name}-compare.png`)
    const zoom = flags.zoom ? +flags.zoom : Math.min(2, 700 / v[2])
    saveSideBySide(
      [
        { data: source, caption: 'Source' },
        { data: result, caption: 'Result' },
        { data: modified, caption: 'Modified' },
      ],
      width,
      v,
      zoom,
      path,
    )
    console.log(`compare → ${path}`)
    return
  }

  if (command === 'gif') {
    const v = view ?? whole
    const path = join(dir, 'source-vs-result.gif')
    saveFlipGif(
      [
        { data: source, caption: 'Source' },
        { data: result, caption: 'Result' },
      ],
      width,
      v,
      +(flags.width ?? 1100),
      path,
    )
    console.log(`gif → ${path}`)
    return
  }

  throw new Error(`Unknown command: ${command}`)
}

main()
