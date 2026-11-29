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
| `apps/web/src/activity/` | shown activity, saved look, mood map |
| `apps/web/src/motionGallery.tsx` | dev gallery: `pnpm dev` then open `#motion` |

## Launch

The overlay plays once, on the first launch, before the name card.
Click or any key skips it. It fades out (380 ms) and unmounts.
Under `prefers-reduced-motion` it shows the final mark, then closes.
A later cold start does not play it. The tray path never mounts it.
The native splash stays a static mark and does not pulse.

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

## Activity

The activity machine picks the shown state. The block maps it:

| state | mood | mark |
|---|---|---|
| idle | idle, then sleeping after a long quiet | sleep mark once asleep |
| connecting | sleeping | wake, once |
| thinking | thinking | three dots |
| tool-running | working | none |
| streaming | listening | none |
| waiting-for-user | alert | bang, and surprise once |
| done | happy | spark, and one hop |
| error | alert | anger mark, and a shake |
| offline | offline | none |
| incompatible | alert | a drop |

A sprite sheet or a still image is a manifest value (`persona-animation/v1`). The name card and the editor can upload either, or return to the generated blocks. A still image and a sheet show a small motion (bob, shake, or dim). They do not draw the block. The mark is a hole in the top-right of the square. The same mask cuts a generated block, a still image, and a sprite sheet. The square does not grow.

## Look

The look is chosen once (`appearance`: seed, hue, eye) and saved with the picture once per persona, on the instance host store (`<host>/store.db`, entity `persona:<id>`, attribute `persona:face`). Every workspace of that instance reads the same value. A value that still sits on a workspace store is copied up on the first read and is left in place. The same attribute stays in the sync domain, and the write is mirrored into the workspace store so another instance can receive it. The relay manifest does not carry it. A re-roll and an upload are on the name card and in the editor. A rename does not change the look. The browser keeps only a cache.

## Where it is used

- Name card, chat header, and the thinking line: the square for the open persona. The mark is a cutout inside that square.
- Session rows: a 1:1 status dot from the same machine. The row does not draw the block or the mark.
- Dev gallery: `#motion`.
