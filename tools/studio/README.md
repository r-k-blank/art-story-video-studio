# Operator kit (`tools/studio`)

Command-line tools for producing a video with Studio through its API, from a durable
workspace, without editing `project.json` by hand. Written for the agent that operates
Studio, usable by anyone. No dependencies beyond Node and the repository.

```powershell
node tools/studio/studio.mjs help
```

All commands print JSON on stdout and progress, warnings and summaries on stderr.

## Workspaces

A workspace is `%USERPROFILE%\Videos\ArtMinds\productions\<slug>\` (override the root
with `ARTMINDS_HOME`), or any directory path:

```
data/      ART_VIDEO_DATA_DIR of the workspace's own Studio (projects, uploads)
src/       downloaded images and sources
proof/     region sheets and proof sheets
notes.md   production notes
server.json / server.log   the running server (pid, port, instance id)
```

```powershell
node tools/studio/studio.mjs start 2026-12-17-bruegel-census   # starts or reuses; copies the installed app's settings once
node tools/studio/studio.mjs stop  2026-12-17-bruegel-census   # stops only this workspace's server
```

`start` copies `%APPDATA%\studio.artstory.video\settings.json` (saved keys, music folder)
into the workspace the first time, read-only. `--no-settings` skips it.

## Calling the API

```powershell
node tools/studio/studio.mjs api    <ws> POST /api/projects '{"artist":"Pieter Bruegel the Elder","artwork_title":"The Census at Bethlehem","requested_seconds":40,"image_rights_confirmed":true,"shorts_preset":true}'
node tools/studio/studio.mjs upload <ws> /api/projects/<id>/image src/census.jpg
node tools/studio/studio.mjs api    <ws> POST "/api/projects/<id>/research?ai_provider=groq"
node tools/studio/studio.mjs render <ws> <id> '{"render_profile":"final"}'
```

- `render` sends what the app's render button sends (`lib/render-options.mjs`): captions burned into the MP4, kinetic for a Shorts project, the project's saved caption settings, 60 fps, music. A bare `POST /render` burns no captions; pass `{"burn_captions":false}` only on purpose.
- Requests have no client timeout (`fetch` cut renders at 300 s).
- Multipart fields keep UTF-8 ("Café", "Rhône").
- In Git Bash, a route argument rewritten to `C:/Program Files/Git/api/...` is recovered.
- Bodies can be inline JSON or `@file.json`.

## Regions

When no vision model answers (rate limits, rejected keys), the editor can write the visual analysis: `POST /api/projects/<id>/research` with body `{"analysis": {visible_subjects, composition, palette_and_light, style_observations, details_to_verify, focal_regions, action_regions, notable_details}}`. It passes the same validator as a model's answer (422 with the issues), the local engine refines the regions, and `analysis.provider` is `"editor"`. Wikipedia research runs as usual.

After approving a script with `PUT /package`, the camera sync mode is `keep_original`; align with `POST /captions {"edit_sync_mode":"hybrid"}` so the narrative camera (search window, whole reveal) is planned.

```powershell
node tools/studio/studio.mjs regions  <ws> <id>                  # list + numbered sheet in proof/regions.jpg
node tools/studio/studio.mjs analysis <ws> <id> changes.json     # dry run: issues and label warnings
node tools/studio/studio.mjs analysis <ws> <id> changes.json --write
```

`changes.json` holds any of the vision fields (`focal_regions`, `action_regions`,
`visible_subjects`, `notable_details`, `composition`, …), merged over the current analysis
(`PUT /api/projects/:id/analysis`). The same validator as a vision model's answer applies.
The engine refines the regions and ids are kept for unambiguous labels. Saving retires the
script and captions built on the old regions (kept in `package_history`).

Warnings point at labels that mislead the camera or the anchor:
- A frequent word that is not a stop word ("was", "looking"): any sentence saying it names the region.
- A path term ("staff", "brush", "rod", also inside "prodigal"): the anchor moves to a path's tip.
- Duplicate labels: ids cannot be kept for them.

## Writing the story yourself

When no AI provider works, or when the text should be written by hand, the brief and the
narration go through `PUT /story/brief` and `PUT /story/script`. These run the same
validators as the AI flow: craft rules, evidence, turn position, length, names, format,
directives and publishing copy. Nothing is saved until every issue is gone; `wish:` lines
are the editor's directives, reported but never blocking.

```powershell
node tools/studio/studio.mjs story <ws> <id> brief  brief.json            # dry run
node tools/studio/studio.mjs story <ws> <id> brief  brief.json --write
node tools/studio/studio.mjs story <ws> <id> script script.json            # words, time, turn, camera per sentence
node tools/studio/studio.mjs story <ws> <id> script script.json --write
```

References can be readable instead of ids:

| Field | Becomes | Matching |
|---|---|---|
| `"region": "Rider's face"` | `opening_region_id` (hook) / `region_id` (beat) | label, exact or unique prefix; `"p2:Label"` for reel painting 2 |
| `"claims": ["The rider turns"]` | `claim_ids` | claim id, or unique prefix of the claim/observation text |
| `"payoff_claims": [...]` | `payoff_claim_ids` | as claims |
| `"quotes": ["exact sentence", {"source": "Title", "quote": "…"}]` | `source_refs` | the source whose text contains it word for word |

The script is the beats' excerpts joined by spaces unless `script` is given. Add
`metadata` (`title`, `title_alternatives` ×2, `description` 45–90 words, `hashtags` 3–5
with the artist) to save publishing copy; without it the copy is provisional.

The script dry run prints, per beat and sentence, the region the camera would move to.
This is an approximation: the hybrid camera splits passages into pieces and never moves
on a passage's first piece. It also prints an estimate of the duration at 2.9 words per
second, the rate measured on the ElevenLabs Joseff takes (`--wps` to change).

### Find It (`spot_it`) episodes

Set the format first: `PUT /api/projects/<id>/story/format` with `{"mode":"fixed","format_id":"spot_it","apply_presentation":true}`. A challenge needs a verified detail: a small region (at most 6% of the image) linked to a reviewed claim (`PUT /evidence`); `GET /story/formats` lists them as `detail_regions`. When the recommended hook is a `viewer_challenge` on that region, the camera holds the whole view for the hook, with the target off centre and no indicator, and moves in on the next passage. Keep the hook at least 2 s long, and let the next passage answer at once ("Look at the bottom right..."). The hook must say what to look for in words from the target's label ("Find the man banging his head against a brick wall."); a vague challenge is refused. With indicators on (Shorts preset), a search timer bar drains under the headline from 1 s until the answer. Put the target in the on-screen headline too (`PUT /presentation`, `shorts.headline` `{mode:"intro", text}`, 2–8 words), since publishing titles are often longer than 8 words.

Optional extras for a series episode, all off unless set:
- **Badge**: `shorts.badge` `{text:"Find it", episode:4}` draws "FIND IT · #4" in the accent colour above the headline (≤3 words, ≤18 characters; only with a headline).
- **Ticks and impact**: with camera sound effects on (`presentation.sound.motion_sfx`), the search window ticks once a second from 1 s and the answer lands with an impact. Listen to the export before delivery.
- **Lantern**: `presentation.visual.dim: "auto"` darkens the frame around a ring, trace or label (renderer only; layer plans keep their hash).
- **Pinned comment**: `GET /publishing` returns `pinned_comment` ("How fast did you find …?"), also in the ZIP as `copy/pinned-comment.txt`. Paste it by hand; never ask for it in the narration.

### Anamorphic beats

A camera beat can show the painting as seen from a grazing angle (Holbein's skull). Put `anamorphic` on a beat of the package's camera plan (`PUT /package`), at least 1.5 s long and never on a `framing: "whole"` beat:

```json
{"start": 13, "end": 22, "x": 0.465, "y": 0.875, "zoom": 1.4,
 "anamorphic": {"angle_deg": -24, "factor": 0.2, "zoom": 2.9}}
```

`x`/`y` is the pivot (the centre of the distorted object), `angle_deg` the axis along which it is stretched in the painting, `factor` how much that axis is compressed (.2 for the skull), `zoom` the camera zoom at the full turn. The view turns over 60% of the beat, holds, and turns back over the last ≤0.5 s. Measure the axis on the image first (the skull: about −23°); a wrong angle gives a skewed blob, not a skull. The uncovered frame is a plain wall; turned frames get no indicators. The reveal works best as a delayed reward: show the smear, let the narration set up the puzzle, then turn.

### Red-channel beats

`"channel_view": "red"` on a beat (at least 1.5 s) shows the photograph's red channel with stretched tones, labelled on screen. Use it for pencil, ink or underdrawing on red paint that is too faint in colour; first show the same place in colour, then switch. It is not an infrared photograph and the narration must not call it one. Export only.

### Geometry diagrams (Blender)

`tools/blender/geometry_diagram.py` renders a schematic insert from a JSON scene (painting plane, floor grid, boxes, figures, sight lines that grow, labels, camera keys):

```powershell
& "C:\Program Files\Blender Foundation\Blender 5.3\blender.exe" --background --factory-startup --python tools/blender/geometry_diagram.py -- scene.json out_dir [--still 150]
ffmpeg -framerate 30 -i out_dir/frame_%04d.png -c:v libx264 -pix_fmt yuv420p -crf 16 diagram.mp4
```

Keep it a diagram (3–8 s, flat colours, wireframe), name the source on screen ("Diagram after Malcolm Park (2000)") and never present it as a reconstruction of the painted room. The Manet scene in `productions/2026-12-18-manet-mirror-geometry/concept/scene.json` is a worked example.

## Checking a render without watching it

```powershell
node tools/studio/studio.mjs proof <ws> <id>      # proof/proof-<render>.png + numbers
```

`POST /api/projects/:id/proof` builds a sheet with the opening every 0.5 s, a motion chart
and the middle frame of every camera beat with its narration. It also reports:
- `first_strong_change_by_seconds`: a cut, travel or flip, i.e. a change of at least 25 against the frame 1 s earlier on the central band; target ≤ 4 s;
- still stretches: change under 2 for at least 1.5 s; warned above 3 s;
- a warning for Shorts over 45 s.

Thresholds were calibrated on delivered videos (slow push < 8; travel, cuts and the
Arcimboldo flip 30–60). They are advisory and never block an export. Captions are burned
into these frames: never build covers from them.

## Ledger and analytics

`%USERPROFILE%\Videos\ArtMinds\ledger.jsonl` has one line per delivered video: slug, date,
kind, title, paintings, format, series, hook, music, duration, words, voice file, output
folder and YouTube id.

```powershell
node tools/studio/studio.mjs ledger check "Bruegel" "The Census at Bethlehem"   # ledger + installed app projects
node tools/studio/studio.mjs ledger music                                       # least recently used track first
node tools/studio/studio.mjs ledger from-project <ws> <id> --slug 2026-12-17-bruegel-census --series find-it --voice "C:/…mp3" --output "C:/Users/…/Downloads/…" --write
node tools/studio/studio.mjs ledger set <slug> youtube_video_id=XXXXXXXXXXX

node tools/studio/studio.mjs analytics import "C:/Users/…/Downloads/Контент 2026-09-17_2026-12-16 Art Minds"
node tools/studio/studio.mjs analytics link --write
node tools/studio/studio.mjs analytics report --by series        # or format, month, duration; --kind long|all; --min-age 7
node tools/studio/studio.mjs analytics set <youtube id> viewed_vs_swiped=62.5 [engaged_views=1200]
```

How the import works:
- The export's CSV files are recognised by their headers, whatever the Studio language names them.
- Snapshots are saved as `analytics/<through>.json` and never overwritten.
- The report compares only videos at least 7 days old and marks groups under 4 videos as not comparable.
- Percentages viewed are derived from watch time; seconds watched per view (`watch s`) is shown beside them, because a longer Short loses percentage without losing viewers.
- The CSV export has no "viewed vs swiped away". Read it per Short in YouTube Studio and store it with `analytics set`; the report shows its median (`swipe%`) and how many videos have it.
- No group is declared a winner.
