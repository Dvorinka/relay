# Relay brand

## Mark

The Relay mark is a rounded, open frame with a single dot passing through
the gap - a message mid-transit through the hub. One idea: Relay is the
place things pass between humans and agents.

| File | Use |
|---|---|
| `relay-mark.svg` | Master mark, ink on light |
| `relay-mark-accent.svg` | Primary brand mark - ink frame, cyan dot |
| `relay-mark-small.svg` | Small-size cut (favicon, 16-24 px). Thicker strokes, larger dot |
| `relay-icon.svg` | App icon - mark on ink tile |
| `relay-lockup.svg` | Horizontal lockup (mark + wordmark). The wordmark is outlined, so it needs no font |
| `kit/` | Exported variants: black, white, mono, square, favicon.ico, web icons, maskable, site.webmanifest |
| `concept-*.svg` | Rejected directions, kept for history. a/b/c: R monograms and transfer bars (round 1). d/e/f: gate, flag, hop (round 2 - d shipped) |
| `renders/` | Raster previews used during review |

## Colour

| Token | Hex | Use |
|---|---|---|
| Relay Ink | `#101318` | Primary mark, dark surfaces, text |
| Relay Cyan | `#06B6D4` | The transit dot, and "your turn" in the product. Nothing else |
| Paper | `#FAFAF8` | Light surfaces |

One colour rule: the mark works in one colour. In the product, cyan means
something is waiting on the person looking at it. Links, focus, selection and
ordinary buttons are ink. Text on cyan is always ink (7.7:1), never white
(2.4:1).

## The mark in the product

The window is the mark: an ink frame surrounds every page, with a gap in its
right edge. The dot in the gap counts what is waiting on you, and the gap
closes at zero. On a phone the frame becomes the bar at the bottom. The same
drawing is the status of any piece of work: dot inside, someone is working;
cyan dot in the gap, your turn; closed with a check, done.

Code: `apps/web/src/frame.css` and `apps/web/src/components/glyphs.tsx`.

## Rules

- Minimum symbol size: 16 px (use `relay-mark-small.svg` below 24 px).
- Clear space: half the frame's stroke width on all sides.
- Dark backgrounds: use the white variant or the app icon tile.
- Do not rotate, outline, add gradients, or recolour outside this palette.
- The transit dot and the frame gap must survive at every size - the gap
  is the mark's identity. If they merge, use the small-size cut.

## Typography

- **Funnel Display** 600 for headings and the wordmark.
- **Funnel Sans** 400 and 600 for everything else.
- **Geist Mono** for code only, never for small labels.

All three are under the SIL Open Font License and ship with the apps
(`apps/web/src/fonts`), so no page asks another server for a font.
