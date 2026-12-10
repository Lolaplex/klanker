# Motion

Live SVG. There is no animation runtime. The math is in
`apps/web/src/klanker/`. Two components draw it.

| file | job |
|---|---|
| `apps/web/src/klanker/geometry.ts` | block geometry (measured from the mark), eye-hole path |
| `apps/web/src/klanker/intro.ts` | launch timeline, `sampleIntro(t)` → SVG transforms and paths |
| `apps/web/src/klanker/behavior.ts` | single-block engine: moods, ambient clips, action queue |
| `apps/web/src/klanker/ticker.ts` | one shared `requestAnimationFrame` loop |
| `apps/web/src/klanker/ease.ts` | easing used by the timeline and the clips |
| `apps/web/src/components/KlankerIntro.tsx` | `<KlankerIntro>`, `<LaunchOverlay>` |
| `apps/web/src/components/Klanker.tsx` | `<Klanker>` one block in place of an icon |
| `apps/web/src/components/PolygonFace.tsx` | polygon base, eyes, and the mark |
| `apps/web/src/activity/` | shown activity, saved look, layers, mood marks |
| `apps/web/src/motionGallery.tsx` | dev gallery: `pnpm dev` then open `#motion` |

## Launch

Decision: Fabian, chat, 2026-11-30.

Desktop cold start always paints the static mark in the native splash.
The mark does not pulse. A tray open is instant: it does not build the
splash and it does not start the intro. Web and the installed PWA have
no native splash.

The intro is step 1 of the first-launch flow, not a separate browser
flag. The flow runs once per user. The done flag and the resume step
live on the host store (`user:<id>`, attribute `user:onboarding`) and
are mirrored into each workspace store so another device can adopt
them. Only the intro step plays the SVG. Click or any key skips it.
Under `prefers-reduced-motion` it shows the final mark, then closes.
A later launch resumes the last step and does not replay the intro
unless that step is still the intro. Settings can restart the flow
from the first step.

The frame is one centred card on a dark scrim. Back is hidden on the
first step. The setup page carries a step rail (Fabian, chat,
2026-12-08). The model row is required: the user chooses a provider.
The model name and the key can stay empty. The key is not stored on
the user record. The host row is optional. A switch chooses Local or
Remote, and Skip leaves that choice empty. Continue stays off until
the provider has text. A later launch resumes the last unanswered
setup page. The choices sit on the same user record.

The questionnaire is four pages in that same card (Fabian, chat,
2026-11-30). Each page is one question, with short chips for Name,
Work, Interests, and Goal. Back is hidden on the name page. The name
is required, and Continue stays off until it has text. Submitting the
name mints a did:key through the existing key tool and stores the name
and the public did on the user record. Vocation and interests are
multi-select chips plus a free-text field. The last page asks what the
first klanker should do. Those three pages can be skipped. Answers and
the open page are on the same `user:onboarding` record, so a later
launch resumes the last unanswered page. A temporary visitor is not
part of this flow: do not mint a key for a visitor, and do not write a
visitor record.

```tsx
<KlankerIntro size={360} onDone={…} speed={1.5} />
<KlankerIntro size={360} at={4.2} />
```

## Single block

```tsx
const block = useRef<BlockHandle>(null);
<Klanker ref={block} size={16} mood="working" followPointer />
await block.current?.play("lookLeft", "blink", "lookRight", "hop");
```

Moods: `idle` (blinks, random glances) · `listening` (wide eyes, breathing, nods) · `thinking` (eyes up, drifting) · `working` (reading scan) · `happy` (hops) · `alert` (wide eyes, shakes, darting looks) · `sleeping` (shut eyes, slow breathing) · `offline` (solid, dim).

There is no talking mood. A stream uses `listening`.

Actions: `blink doubleBlink winkLeft winkRight lookLeft lookRight lookUp lookDown lookCenter glance hop shake nod squish surprise wake`, plus `{ look: [x, y], hold }` and `{ wait: s }`. Queued actions pre-empt the mood's ambient behaviour and run in order. Waking from `sleeping` or `offline` plays `wake`. Entering `alert` plays `surprise`. The activity view turns those entry clips off and plays the mapped action once, so a wait is one surprise and an error is a shake.

`animate={false}` renders the still mood pose. Colour is `currentColor`. Eyes are holes.

## Layers

The activity avatar is three layers inside a 1:1 box. The box does not grow.

1. Base. A polygon, a still image, or a sprite sheet.
2. Eyes. Only for a polygon. They blink and look. Each outline has its own eye position. A squeezed shut turns the left eye into `>` and the right eye into `<`. A picture or a sprite sheet keeps that pose as a mark.
3. Mood marks. Drawn on the upper right of that base's silhouette, and allowed to leave the box. A halo in the background colour keeps the mark readable. The mark is not a hole in the square. The anger vein is four separate arcs around an empty centre. The body box stays 1:1, so a row of avatars still lines up. A hop is not clipped.

Motion moves the body. A hop, a bob, or a shake also moves the mark by the same translation. The mark does not take the body's squash, stretch, or scale. Each mark then plays its own short loop: the dots rise in a wave, the anger vein throbs, the Zzz letters drift up, the sweat drop slides down, the sparkle twinkles, and the other marks float, flicker, or rock. `prefers-reduced-motion` holds every mark still. An image or a sprite sheet uses the same bob, shake, or hop on the stack, as translation only. A sprite sheet with `motion: false` does not move the stack, and the mark loop still plays. The picture has no fill behind it, and it is drawn a little larger than its clip so the edge does not show a line. A sprite sheet plays one row per state. `tracks` names the row, the frame count, and the rate. A state with no track uses row 0. It may set `motion: false` when its frames already squash and stretch. The cells still play.

`persona-animation/v1` records the layers:

```ts
{
  type: "persona-animation/v1",
  renderer: "blocks", // or "image" or "sprite"
  layers: { base: "polygon", eyes: true, marks: true, motion: true },
  blocks: { seed, hue, eye, body: { v: 1, n: 5, depth: 80, round: 170, turn: 0, aspect: 128, wobble: 0 } },
}
```

A sheet that already moves:

```ts
layers: { base: "sprite", eyes: false, marks: true, motion: false }
sprite: { src, cols, rows, tracks: { idle: { row: 0, frames: 4, fps: 6 }, error: { row: 5, frames: 4, fps: 8 } }, motion: false }
```

## Polygon body

The base is a versioned integer record, not a path. Schema 1 fields are `v`, `n` (3..8 corners), `depth` (0..255, point depth), `round` (0..255, corner radius), `turn` (0..255), `aspect` (64..192), and `wobble` (0..255). The same numbers draw the same outline on every instance. Values outside the range are clamped. An unknown `v` is rejected.

A square with `round` at 255 is a circle. The default is the flat rounded square (`turn` 32, `round` 158), the same family as the logo block. Presets cover a circle, a tilted square, a triangle, a pentagon, a hexagon, soft 4-, 5-, 6-, and 8-point stars, a clover, a pill, a blob, and a bean. An old `shape` name becomes the matching preset. `star` becomes the 5-point star. A look with no body draws as the rounded square. A rename does not change the body.

Eyes are small dark vertical ovals. Asleep closes them into a flat arc. Happy closes them into an upward arc. A squeezed shut replaces the left eye with `>` and the right eye with `<`. A picture cannot change its eyes, so it draws that pose as a mark. Every preset is fitted to the same box, so a rounded square and a circle have the same width and height.

## Activity

The activity machine picks the shown state. The avatar maps it:

| state | mood | mark |
|---|---|---|
| idle | idle, then sleeping after a long quiet | Zzz once asleep |
| connecting | sleeping | none, and wake once |
| thinking | thinking | ellipsis dots |
| tool-running | working | squeezed eyes (`>` and `<`) |
| streaming | listening | none |
| waiting-for-user | alert | exclamation, and surprise once |
| done | happy | sparkle, and one hop |
| error | alert | anger vein, and a shake |
| offline | offline | none |
| incompatible | alert | sweat drop |

The full mark catalog stays available for a later map. The gallery draws every mark. The names are: joy lines, sparkle, hearts, dollar sign, flame, closed eyes, anger vein, steam, shock lines, sweat drop, panic lines, blush lines, attention lines, light bulb, scribble cloud, gloom lines, ghost, Zzz, question mark, exclamation, ellipsis dots.

A sprite sheet or a still image is part of the same face record as the look. The record holds the body parameters, the hue, the eye size, the motion flag, the frame grid, the per-state row map, and the picture bytes. Another instance can draw the face from that record alone. The relay does not see it. The name card and the editor can upload a picture, or return to the generated polygon. They do not draw the polygon. The mark sits above the picture. The body box stays 1:1.

## Look

The look is chosen once (`appearance`: seed, hue, eye, and `body` when one was chosen) and saved with the picture once per persona, on the instance host store (`<host>/store.db`, entity `persona:<id>`, attribute `persona:face`). Every workspace of that instance reads the same value. A value that still sits on a workspace store is copied up on the first read and is left in place. The same attribute stays in the sync domain, and the write is mirrored into the workspace store so another instance can receive it. The relay manifest does not carry it. A re-roll and an upload are on the name card and in the editor. A rename does not change the look. The browser keeps only a cache.

## Where it is used

- Name card, chat header, and the thinking line: the 1:1 body for the open persona. The mark may sit above that body.
- Session rows: a 1:1 status dot from the same machine. The row does not draw the polygon or the mark.
- Dev gallery: `#motion`. Each row is one base. Each column is one state. A size ladder shows 14, 16, 28, 48, and 96 px.
