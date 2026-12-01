# xLight VNC — logo

Original mark, hand-written 2026-11-30. It is **not** a copy of the
noVNC or KasmVNC logos.

## Concept

A light beam shining through a remote screen:

- a rounded monitor (the remote desktop) in deep navy;
- a diagonal amber beam of light cutting across the screen, with a
  thin white highlight and a white spark — "light" + "screen";
- three short amber rays above the screen, like light breaking out;
- a plain navy stand and base so the silhouette reads as a monitor.
- a soft glass gloss across the top of the screen and gradient
  fills (navy screen, amber beam) for the 2026-11-30 glassy refresh;
  the silhouette and geometry are unchanged, so the mark still reads
  at favicon size.

There is **no text in the mark**. Text at favicon size would be
illegible, so the wordmark ("xLight VNC") lives as HTML text next to
the mark in the header / connect dialog, not inside the image.

## Colours

| Role | Hex | Use |
| --- | --- | --- |
| Screen / ink | `#0F2A44` | monitor body, stand, base |
| Beam | `#FFB020` | diagonal beam, rays |
| Highlight | `#FFFFFF` | thin stripe + spark inside the beam |

Screen fill is a navy gradient (`#1B3A5C` → `#0F2A44`), the beam a
gradient (`#FFC53D` → `#FFB020` → `#FF8A00`), plus a white gloss at
low opacity. Transparent background, so the mark works on a light
header and on white. It is light-theme friendly because the navy
body gives strong contrast on light backgrounds; do not place it on
a dark-navy background without a light backing shape.

## Files (verified)

| File | Size | Verified |
| --- | --- | --- |
| `xlight-logo.svg` | 512×512 viewBox, 3,000 bytes | source of truth, hand-written |
| `xlight-logo-32.png` | 32×32 RGBA, 1,135 bytes | favicon |
| `xlight-logo-192.png` | 192×192 RGBA, 7,893 bytes | PWA / Android icon size |
| `xlight-logo-512.png` | 512×512 RGBA, 25,279 bytes | large / store icon |

PNGs were converted from the SVG with cairosvg 2.9.1 (not drawn
separately), so the PNGs match the SVG exactly. The iOS touch icons
(`xlight-ios-*.png` in `../noVNC/app/images/icons/`) are the same
mark composited onto a solid navy `#0F2A44` square (opaque, as iOS
requires), and `xlight.ico` is rebuilt from exact 16/24/32/48/64 px
renders of the SVG. All regenerated 2026-11-30 with the glassy
refresh.

Reproduce the conversion:

```sh
cd ~/workspace/xlight-vnc/logo
PYTHONPATH=/home/hatch/.local/lib/python3.12/site-packages python3 -c "
import cairosvg
for s in (32, 192, 512):
    cairosvg.svg2png(url='xlight-logo.svg',
                     write_to=f'xlight-logo-{s}.png',
                     output_width=s, output_height=s)
"
```

(cairosvg was installed with
`pip3 install --user --break-system-packages cairosvg`; the system
Python does not pick up `~/.local` on its path, hence `PYTHONPATH`.
No `rsvg-convert`, ImageMagick or Inkscape binary exists on this VM.)

## At small sizes

- 32 px: screen + amber beam still read clearly; rays are thin but
  decorative, the mark does not depend on them.
- 16 px (browser-downscaled from the 32 px PNG): the screen
  silhouette + beam survive; the stand becomes a small nub. That is
  acceptable for a favicon. Do not add text or thin detail to the
  mark to "help" at 16 px — it makes it worse.

## Where each file wires in (see `../rebrand.md` for line numbers)

- `xlight-logo.svg` → header logo in `xlight.html`
  (`app/images/icons/novnc-icon-35x21.svg` today), and the source for
  regenerating the icon set in `app/images/icons/Makefile`.
- `xlight-logo-32.png` → favicon. That is now
  `app/images/icons/xlight.ico` (an ICO built from 16/24/32/48/64 px
  PNGs of this mark), plus an SVG favicon link alongside it.
- `xlight-logo-192.png` → 192 px Android / PWA icon slot in the
  icons Makefile (`ANDROID_SIZES` includes 192).
- `xlight-logo-512.png` → large icon / store / README use.
- Apple touch icons are DONE (2026-11-30): `xlight-ios-*.png` in
  `../noVNC/app/images/icons/` are this mark composited onto a solid
  navy `#0F2A44` square (opaque, as iOS home-screen icons require).
