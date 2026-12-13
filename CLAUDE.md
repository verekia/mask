# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Mask is a single-page, client-only tool that **stabilizes image-gen edits**. The user drops a source
image and a modified version (an edit that also drifted slightly everywhere), paints the areas that
are allowed to change, and Mask composites only those areas into the source — color-matched and
seamlessly blended. Past the mask's hard limit the output is byte-exact source pixels; the output
always has the source's resolution (the modified image is resampled to it).

## Development Commands

```bash
bun install
bun dev            # portless mask next dev (Next 16, Turbopack)
bun run build      # static export (output: 'export')
bun run all        # format:check + lint + typecheck + warden — run before considering work done
bun run typecheck  # bun check
bun run lint       # oxlint .
bun run format     # bun fmt (auto-fix)
```

## Architecture

Next.js Pages Router, but it's really a vanilla-TS app: `pages/index.tsx` dynamically imports
`MainView` with `ssr: false`, and almost all logic lives in `src/`.

- **`src/blend.ts`** — the CPU compositing pipeline (pure, no DOM), in three cacheable stages:
  `shapeMask` (clusters → padded regions, optional seam snap, signed distance + adaptive feather) → `fitColorAffine`
  (robust global 3×4 color transform outside the mask) → `composite` (local tone membrane, detail
  match, change gate, multi-band blend per region). `blend()` runs all three. The change gate is a
  drift-tolerant Oklab difference matte that multiplies the blend weights, so it can only narrow
  what the mask lets through.
- **`src/blend.worker.ts`** — runs the pipeline off the main thread and caches the shape and color
  fit between requests. Every `blend` request gets exactly one reply (`result` / `skipped` /
  `error`); the main thread keeps one request in flight and coalesces the rest (latest wins).
- **`src/align.ts`** — sub-pixel `shiftImage` and the gradient-matching `estimateOffset` (Auto).
- **`src/editor.ts`** — the viewport: zoom/pan transform over the stacked full-resolution canvases,
  the brush (mask = red canvas, alpha = coverage), undo/redo.
- **`src/config.ts`** — `.mask.json` (de)serialization for save/load.
- **`src/main-init.ts`** — the glue. Owns a **control registry** (`sliders` / `radios` / `switches`) that drives
  DOM binding, value-label formatting, AND config save/load from one source of truth. Handles slot
  loading and drop routing, the worker, views and keyboard shortcuts.
- **`src/MainView.tsx`** — static JSX markup only (controls, canvases). Control `id`s here must match
  the registry in `main-init.ts`.
- **`global.css`** — Tailwind v4 + component styles.

Data flow: files → source canvas + resized/shifted modified → worker (`images`) → mask from the
editor → worker (`blend`) → result + coverage canvases.

## Headless jobs (`tools/`)

For edits too intricate to paint by hand (something moved in front of detailed surroundings), the
mask is traced as polygons and composited with the same pipeline from the command line. Needs
`ffmpeg` on the PATH. A job is a folder under `jobs/` (gitignored — it holds the user's images)
with a `job.json`: `source`, `modified`, optional `mask` (a saved mask PNG to start from), `shapes`
and `holes` (named polygons in source pixels), `exact` and `protect` (pins, see step 5), `options`
(`BlendOptions` overrides) and `views` (named `[x, y, w, h]` areas to render). See the `JobFile`
type in `tools/job.ts`.

```bash
bun tools/job.ts grid jobs/x --view 400,700,600,600 --zoom 1.5 --name arm   # source / modified / diff under a pixel grid
bun tools/job.ts blend jobs/x                                               # result.png, mask.png, settings.mask.json, views/
bun tools/job.ts compare jobs/x --view 400,700,600,600 --name arm           # source | result | modified
bun tools/job.ts gif jobs/x --view 0,230,2540,1880                          # source ↔ result flip
bun tools/job.ts save jobs/x whole-leg                                      # snapshot result, mask, settings, job.json → saved/
bun tools/job.ts place jobs/x --near 60                                     # position a patch → placement.json
```

How to work a job:

1. `grid` the areas involved and read coordinates off the grid. The **diff** view is the guide:
   black is where the two images agree, so a seam there is invisible; white is where they differ.
2. Trace what must be replaced: the thing where it was (on the source) and where it is now (on the
   modified image), as separate shapes — they are unioned. Stay within ~10 px of the outlines.
3. Whatever the moved thing used to cover is the model's invention and rarely lines up with the
   source around it (tears, slivers). Don't fight that with a tighter mask: take the whole
   neighbouring part from the modified image, and run its edge through the diff's black areas —
   flat surfaces, blurred foreground, the far side of an outline both images share.
4. `blend` with a small feather (4), detail seam 2 and `snap` ≈ 20, then read the `views/*-seam.png`
   renders (painted edge yellow, seam after the snap magenta) and zoom (`--view … --zoom 4`) on
   every place the seam crosses a line. Adjust the polygons and repeat.
5. Where an outline must stay crisp (a limb in front of a body of the same colour: the snap sees
   both sides alike and wanders off the line), pin the seam: an `exact` polygon on the limb's side
   of the outline and a `protect` polygon on the other, sharing the outline as their common edge.
   They are applied after the snap. Put that edge 2–3 px inside the black line, so the feather ends
   with the line and the outline lands whole in the result.
6. `mask.png` and `settings.mask.json` load straight into the app to carry on by hand. With pins,
   `mask.png` is the final snapped mask and the settings have the snap off, so the app reproduces
   the result.

`tools/lib.ts` has the pieces (ffmpeg image I/O, polygon fill, outlines, grid views, GIF).

### Patches

A patch is a modified image that only covers part of the source at its own scale — typically a
crop regenerated on its own, larger than it sits in the picture. Point `modified` at it and run
`place`: it finds the patch from scratch (scale and position, correlation on reduced copies), then
matches small blocks against the source and fits each axis' scale and offset to them, to a
fraction of a pixel (`tools/place.ts`). The answer goes to `placement.json` (a `placement` key in
`job.json` overrides it); every other command then loads the patch through it. Around the patch the
modified image is transparent, shown as the dimmed source in the views.

- Run `place` again once the shapes are traced, with `--near 60`: the painted area is left out of
  the matching (it is what differs) and blocks count less the further they are from it, so the fit
  is tightest where the seam will run. `--fresh` (last on the line) searches from scratch again.
- It prints what is left over after the fit. A regenerated crop drifts unevenly: 0.3 px on average
  is typical, and a limb can sit 1–2 px off while everything around it agrees. Don't cut across
  such a limb: stop the paint at the next thing that hides the jog (a cuff, a belt), with a
  `protect` polygon on the limb and an `exact` one over the cuff.
- `blend` also writes `modified-placed.png`: the patch at the source's size, transparent around.
  The app takes it as the modified image, with `mask.png` and `settings.mask.json`.
- A patch is usually sharper than the source can show (it is shrunk to the source's size), so use
  a small feather (3) and snap (8) at this scale.

### Warps

`warps` in `job.json` reshapes the modified image before anything else sees it (`tools/warp.ts`): a
puppet warp, for a part that came out crooked. Each warp has `handles` (`[fromX, fromY, toX, toY]`
in source pixels: what is at `from` ends up at `to`), `pins` (points that stay) and `reach` (past
that distance from the nearest moved handle nothing moves, default 30). In between, the picture
follows as rigidly as it can (moving least squares). A patch is warped at its own resolution.

- Deform, never rebuild: no cutting the part out, filling in behind it or redrawing an outline.
  If a move would uncover something (a tip leaving the outline it pokes past), pick another move.
- Measure before moving anything, in the part's own frame (along it and across it): the direction
  of each drawn line (PCA of each coloured mark) and how far the marks and the tip sit from the
  axis of the end that is held. A part can have every line parallel and still read as bent,
  because its marks drift to one side along it. Straight means the marks and the tip sit on that
  axis: draw it on the before and the after to check.
- Unbend at a hinge that hides it — a ring, since a turned ring is the same ring: turn everything
  past it about its centre, with the angle ramped linearly across it. Then turn the whole part
  back about the grip by what brings the far tip home (angle × hinge-to-tip ÷ grip-to-tip), so
  neither end moves and the largest move is in the middle (a 9° bend came to 5 px).
- Generate the handles from that field with a script, on a grid (9 px in the patch) over the part
  and 14 px past its edge, so the edge moves as one; ring it with pins about 50 px out. Sparse
  handles that stop at the edge make it wobble.
- A blend ramp that is linear keeps straight lines straight; a smoothstep bends them into an S.
- `blend` prints the largest shift and the area ratio of the map, and says so if it folds over.
- The paint must already cover everything that moves, with room to spare.

## Conventions & gotchas

- **Warden** (`@verekia/warden`, run by `bun run all`) enforces shared config/versions across the
  user's repos. Keep `next`/`react`/`typescript`/`oxlint`/etc. at their pinned versions and
  keep the `format`/`lint`/`warden` scripts intact. **Avoid adding npm dependencies** — everything is
  doable with `react` + vanilla TS.
- **Formatting/lint**: `bun fmt` (no semicolons, single quotes, 120 cols, trailing commas) + oxlint.
  `tsconfig` has `noUnusedLocals`/`noUnusedParameters`, so no unused imports/vars.
- **Adding a control**: add the markup (with a unique `id`) in `MainView.tsx`, then one entry to the
  matching registry array in `main-init.ts`. That auto-wires the event handler, value label, and
  config save/load — don't hand-wire listeners. Blend options also live in `BlendOptions`; a new one
  that affects `shapeMask` or the color fit must be added to the worker's cache keys.
- **Strictness is the contract**: nothing past the hard limit may change. The limit is the painted
  shape (moved by at most `snap` px when the seam snap is on) grown by `grow + feather`; inside
  the shape grown by `grow` alone the result is fully modified, and the feather is the ring between
  the two. Every blend weight is 0 at `e ≤ 0` (signed distance to the limit) and only `e > 0`
  pixels are written.
- **Seam snap** (`snapSeam` in `blend.ts`): a min-cut (Dinic, 8-connected, integer capacities) over
  the band within `snap` px of the painted edge, between the shape's core and its surroundings.
  A cut arc costs a length term plus the source/modified mismatch at its two pixels, so the seam
  settles where the images agree. It reads both images, so the worker's shape cache key includes
  the image version whenever `snap ≥ 1`.
- **Patches (transparent modified image)**: a modified pixel with alpha below 255 means "nothing
  here". `shapeMask` clears the paint within reach (`snap + grow + feather + 1` px) of such pixels,
  so the limit never takes one in; they are excluded from the color fit, the tone field and the
  detail match, and count as maximal mismatch for the seam snap. The worker keys its shape cache on
  the modified image whenever it has any. Nothing changes for an opaque image.
- **Config versions**: `.mask.json` version 1 had the feather inside the grown mask; `config.ts`
  converts it on load (`grow -= feather`).
- **Thin strokes**: keep blend weights evaluated per pixel at full resolution. A downsampled
  Laplacian pyramid would average a thin stroke's low frequencies away (washed-out patch).
- **Hot loops** belong in small functions: JS engines optimize those far better than loops inline
  in one big function.
- **Worker bundling**: Turbopack bundles `new Worker(new URL('./blend.worker.ts', import.meta.url))`
  properly, but also copies the raw `.ts` into `out/_next/static/media/`. That's why `tsconfig`
  excludes `out` (otherwise the next `next build` type-checks the stray copy and fails). Import the
  message types from `worker-protocol.ts`, never from the worker module.
- **JSX text**: in this toolchain the leading space of a multi-line JSX text node that follows an
  inline element (`<b>x</b> more text…`) gets dropped, and bun fmt rewrites `{' '}` back to a plain
  space. Use `&nbsp;` there.
