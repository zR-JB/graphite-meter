# Browser interface

Graphite Meter has two reading orders. Before a test, confirm the destination, duration and stages,
then start. After a test, read the two transfer rates and the cost of load, then inspect the charts or
edit the next run. Keep the dial and its glow as the visual anchor. The console around it stays quiet.

## Composition

```text
Ready                            Measured
┌───────────┬───────────────┐    ┌───────────┬───────────────┐
│ Estimated │ Latency now   │    │ Selected  │ Latency by    │
│ time      │               │    │ rate      │ stage         │
│ Duration  │ Stages   Start│    │ Down / Up │ Next test  Run│
└───────────┴───────────────┘    ├───────┬───┴───┬───────────┤
                                 │ One card per stage        │
                                 └───────┴───────┴───────────┘
```

- The start screen is the running instrument, larger and without cards. Every part keeps its place when a
  test starts; only the cards arrive. Before a test show what is already true: the plan and the box plot
  of the connection's idle replies, softened because nothing counts yet. Never draw an empty chart or a dash there.
- Several servers read like one: one dial, one latency panel, one set of cards. The dial names how many,
  the panel names whose latency it shows, and each server's figures stay one click away.
- Between stages the dial keeps the finished reading, its scale and its color until the next stage has its own.
  A slow server therefore lengthens a pause; it never blanks the dial.
- The left column has one axis for the ring, readout and selector. The right column has one pair of
  edges for evidence and controls. Share the lower guide across the two columns.
- The wide layout gives the dial one of three equal columns. The stage controls and Run share a
  56 px height. Run takes 22% of the row, bounded at 136 and 176 px, independent of stage count.
  At narrow widths wrap four stages into two pairs before a label collides with its switch.
- The gauge has one tab stop. Arrows move its marker along the shared divider. Each reading is
  one tap target. Size the phone's plot area to its tallest result so changing the reading keeps
  every target in place.
- Independent stage switches change the plan. Only the run
  decides which stages can change. Keep future switches visible during a test. Show elapsed time
  and progress in the active slot and the reading in a completed one. Add the total time when the
  slot has room for both numbers. Preserve the text baseline.
- On a phone keep Stop reachable. Fold the switches behind Next test only after a run ends.
  Keep the action bar separate from the chart. The loaded or added latency reading jumps to
  the breakdown below. Editing the plan preserves previous readings.
- Settings alone introduces Bidirectional. Once available it behaves like its peers. Hiding it
  removes it from the plan. Never hide a measurement already made.
- History owns the selected record, the meter owns any ongoing test. Show the server and time
  context wherever an aggregate and a single source can be confused. Link the whole row to the
  saved result. Reserve disclosure arrows for content that opens in place.

## Roles and geometry

[Tokens](../client/src/styles/tokens.css) define the values in both themes.
[Primitives](../client/src/styles/primitives.css) own reusable surfaces and states.
[Kit](../client/src/ui/kit) owns interaction and accessible names. Choose a role before adding CSS.

| Purpose | Type and alignment |
| --- | --- |
| Sheet, page or dialog | Plex Sans, 18/24 semibold, one title |
| Section or result | 14/20 semibold, aligned with the contents |
| Subgroup or option | 13/18 semibold, short and local |
| Setting or value | 14/20 regular, secondary text 12/16 |
| Control | 12/16 semibold, primary action 14/20 |
| Measurement | Plex Mono medium, 22–26 px for results, 14/20 or 12/16 for rows and controls |
| Axis or metadata | 11 px minimum in ordinary layouts. Reserve 10 px for constrained instrument marks |

Keep units beside their numbers and align numerical columns at the end. Use the same chart
ceiling for a finished trace and its saved plot. Retain the peak before reducing samples for storage.
Use local dates and the local 24-hour clock with seconds (00–23) throughout History.
Show a value once. Put optional explanations in tips and keep blockers and consequences in view.

Use 4 px between a label and its explanation, 8 px between related elements, 12 px inside a list,
16 px around a sheet or between grid columns, 24 px between sections and 32 px at the scroll end.
A 2 px inset belongs to a nested thumb or selection wash. Keep chart coordinates independent of
layout spacing. Align text on common guides, including under translated or long labels.

In a sheet the outer guide is 16 px. The title, group headings, row text and rightmost values
sit 12 px inside it. A leading 18 px check and 12 px gap put the next text guide at 58 px.
Keep the scrollbar gutter on the header, search and body together. Setting rows start at 44 px,
52 px for touch. Wrap controls below labels when the available width runs out.
Align related controls by their outer edges. Let a row grow for explanatory or translated text.

## Surface and color

| Role | Finish |
| --- | --- |
| Workspace | Opaque neutral canvas. Shell and sheets share one solid surface |
| Measurement | 8 px outer corners, a stage rule and restrained wash. Keep plot coordinates square |
| List | Flat rows with subtle internal rules. Reserve the stronger rule for a group boundary |
| Field or button | 8 px corners. Field edges identify entry, the shared key finish identifies action |
| Nested control | 6 px for a selection inset by 2 px. Small checks and switch thumbs use 4 px |
| Mark | 2 px for a small square mark. Keep dots circular and give thin tracks round ends |
| Floating layer | 12 px corners and one elevation. Flush dock edges stay square |
| Primary | Graphite and inverse ink. Use danger color only for a stop or destructive action |

Draw each edge once. Use a native border or outline for a single hairline and reserve shadows for
elevation and light. Check adjoining edges at 100%, 125%, 150% and 200% zoom in both themes.

Use the same stage vocabulary for the dial, schedule, charts and History. Latency uses teal,
Download uses indigo (blue in dark mode), Upload uses amber and Bidirectional uses rose.
Warmup is neutral. Reserve green, warning and danger for status. Use stage ink for small text,
solid color for marks and wash for area.
Always carry meaning through a name, glyph, position or pattern as well. Hover, current selection
and keyboard focus must remain distinguishable. Use one press treatment per action.
Draw icons on the kit's 24-unit grid at 1.9 stroke width. Use 16 px for controls and
13 px for small inline marks. Reserve direction colors for the quantity the icon names.

The [logo](../client/auth/brand.ts) pairs a graphite hexagonal G with an upload-amber slash.
The slash follows the hexagon's 30° and 60° cuts. Keep the 1.6-unit gap to the crossbar open
in one color at 16 px. The toolbar and sign-in use the same 20 px mark and heading style.
Run `bun run build:auth` in `client` to update the favicon and embedded sign-in assets.

## Settings order

Start with the selected servers and compact path summaries. Expand a path to inspect other choices.
Keep Duration, Latency probes and Transfers together. Put units and scale under Display, input
preferences under Interaction, and storage under History. Reset is the last action. Show the reason
for an unavailable setting beside its parent. Search reveals matching controls inside folded
groups. Clearing the search restores the previous folds without changing the preset.

## Review a change

Compare ready, live, stopped and completed states with the same measurements in History. Include
one and multiple servers, missing values, disabled stages, an open dock on each side, four stages
and five History columns. Check the narrowest supported widths and both sides of each layout
transition. Verify text bounds, touch and keyboard use, forced colors and reduced motion. Check
4.5:1 for normal text and 3:1 for required control edges against their actual backgrounds.
Keep the dial glow soft where markers meet. Export the hero in full color. Overlap the desktop
gutter with the phone and keep the readings and Run button clear in both themes.
