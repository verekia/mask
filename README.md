# MASK

**Stabilize image-gen edits with a painted mask.** Image models rarely change only what you asked
for: an edit of a face also nudges colors, shapes and edges everywhere else. Drop the **source**
image and the **modified** one, paint the areas that are allowed to change, and Mask brings _only_
those areas over — color-matched to the source and blended in with an invisible seam. Every pixel
outside the painted area (plus the adjustable **Grow** and **Feather** margins) stays the exact
source pixel, at the source's resolution.

```bash
bun install
bun dev
```

## Workflow

1. **Drop the images** onto their slots (or anywhere — files named `source…`, `modified…` / `edit…`
   and `mask…` are routed automatically). The modified image is resized to the source if needed.
2. **Paint** exactly what should be replaced — or drop a mask image (its alpha, or anything that
   differs from its background color, marks the editable areas). When something moved, paint
   both where it was (over the **Source** view) and where it went (over the **Modified** view).
3. **Compare** — the Result / Source toggle (or `C`) flips the two on top of each other.
4. **Download** the result as a PNG at the source's resolution. `Save mask` exports the mask.

Controls: drag paints, Alt-drag erases (`X` swaps modes), `[` `]` resize the brush, Space-drag or
right-drag pans, ⌘/Ctrl+scroll or pinch zooms, scroll pans, `F` fits, `1` shows actual pixels,
⌘/Ctrl+Z undoes.

## Pipeline

All of it runs in a Web Worker, on padded boxes around each cluster of strokes.

1. **Mask shaping** — exact Euclidean distance to the painted edge, shifted by **Grow**. Inside
   the grown mask the result is fully the modified image; the **Feather** sits outside it, so
   there is no need to paint a margin around what you replace, and Grow + Feather past the paint
   is a hard limit. The feather narrows automatically on thin strokes, so a 6 px stroke over a
   mouth still reaches full strength along its spine.

   **Seam snap** _(optional)_ first lets the painted edge move by up to that many pixels, either
   way, to where the seam shows least: a minimum cut through the band around the edge, where a
   pixel of seam costs what the two images differ by there. Painted roughly over something that
   changed, the edge ends up hugging its outline from the outside; where the model also redrew
   the surroundings, it takes the path through them that breaks the fewest lines. The **Blend**
   overlay shows where it went.

2. **Global color match** — a robust (IRLS, Cauchy-weighted) 3×4 affine color transform fitted from
   modified → source on everything outside the mask, so the patch adopts the source's overall
   color profile: white balance, saturation, levels.
3. **Local tone match** — the remaining source − modified residual is low-passed outside the mask
   (a normalized convolution that ignores differences above **Tolerance** as content changes), then
   filled across the mask as a harmonic membrane — Poisson-style seamless cloning, but with a
   smoothed boundary so jittery edges don't streak into the patch.
4. **Detail match** _(optional)_ — rescales the modified image's finest detail so its energy
   matches the source's around the mask, for when the edit came out softer or noisier.
5. **Change gate** _(optional)_ — inside the mask, only pixels where the color-matched modified
   image still differs strongly from the source (Oklab ΔE above **Threshold**) come through, so
   you can paint loosely: over a mouth, only the new red lips pass and a slightly lighter skin
   stays source; over a sky, a reshaped cloud swaps in while the blue stays put. A color found
   within **Drift** px in the other image counts as the same thing moved, so outlines that merely
   shifted stay source; **Spread** takes in the anti-aliased rims of changed shapes. Best for a
   distinct shape over a background of a different color — leave it off to replace a whole area.
   The **Blend** overlay shows what passes.
6. **Multi-band blend** — the difference is split into frequency bands (Burt–Adelson). Broad tone
   cross-fades over the whole feather while fine detail stops within the narrow **Detail seam** of
   the grown edge, so edges that don't quite line up never show as ghosted doubles.

**Align** shifts the modified image by a sub-pixel offset; **Auto** estimates it by matching
luminance gradients coarse-to-fine, ignoring the painted areas.

## Saving settings

`Save config` writes a `<source>.mask.json` snapshot of every dial. `Load config` — or dropping a
`.json` with the images — restores them.

## Headless jobs

For intricate edits the mask can be traced as polygons and composited from the command line with
the same pipeline (needs `ffmpeg`). A job is a folder with a `job.json` naming the two images, the
polygons and the blend options:

```bash
bun tools/job.ts grid jobs/x --view 400,700,600,600   # source / modified / difference under a pixel grid
bun tools/job.ts blend jobs/x                         # result.png, mask.png, settings.mask.json + seam views
bun tools/job.ts compare jobs/x --view 400,700,600,600
bun tools/job.ts gif jobs/x
```

`mask.png` and `settings.mask.json` load back into the app. An outline that must stay crisp can be
pinned with `exact` / `protect` polygons either side of it. See `tools/job.ts` for the job format.

The modified image can also be a **patch**: a crop that was regenerated on its own, at any scale.
`bun tools/job.ts place jobs/x` finds where it sits in the source and aligns it to a fraction of a
pixel; the blend then treats everything around the patch as "nothing here" and never paints into
it. `modified-placed.png`, written next to the result, is the patch at the source's size with
transparency around it, which the app accepts as the modified image: transparent pixels are never
brought over.

A job can also reshape the modified image before it is blended, with `warps`: handles that say
"what is here goes there" and pins that say "this stays" — a puppet warp, for a part the edit drew
crooked.

## License

[MIT](LICENSE)
