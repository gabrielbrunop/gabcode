# Brand icons

The GabCode icon is drawn in code, in `scripts/lib/brand-icon.ts`: a blue book cover with a darker
spine and a cream "g", taken from GabRead's icon. Dev builds add a yellow "DEV" band across the
corner, Nightly builds a violet one.

Run `vp run icons:export` from the repository root to render every tracked icon from it:

- `dev/`, `nightly/`, `prod/`: the macOS icon (Apple's 1024 grid, an 824 body inset 100 with its
  shadow), the iOS icon (full square; iOS rounds it), the Linux and Windows icons, and the web
  favicons and app icons
- `apps/web/public`: copies of the dev web icons, for the browser favicon, manifest and splash
- `apps/mobile/assets/android-*`: Android's adaptive icon layers. Android shows only the middle
  72dp of a 108dp canvas, so the cover is drawn full bleed behind a separate "g".

Run `vp run icons:check` to verify the tracked files match the drawing without changing them. Edit
`brand-icon.ts`, never the generated PNG or ICO files.
