---
name: kinetic-video
description: Make a narrated motion-graphics video (YouTube long form or a vertical short) with the Kinetic studio kit - research, script, voice, storyboard, section-by-section Canvas motion design with sound effects, seamless joins and export. Use when the user asks to make, script, narrate, design, revise or export a video, or mentions Kinetic.
---

# Making a Kinetic video in Claude Code

This runs Kinetic's video pipeline on this computer. Everything happens through one command:

```
kinetic <command> …     (help lists them)
```

If `kinetic` isn't found, use `${CLAUDE_PLUGIN_ROOT}/bin/kinetic` instead. A project lives in
`kinetic/projects/<id>/` under the current folder (ids: lowercase letters and digits).

**First time in a session:** run `kinetic setup`. It checks Node, FFmpeg and Chromium, downloads
Chromium once if needed, and says whether an ElevenLabs key is set. If FFmpeg is missing, show the
user the install command it prints and wait. Never ask for the ElevenLabs key in chat: tell the user
to put `ELEVENLABS_API_KEY=...` in `~/.kinetic/.env` themselves (or use the free fake voice).

You play Kinetic's **producer**: you research, write and direct. Each section's motion design is
done by the **section-designer** subagent, so a long video never fills your context.

## 1. Start
`kinetic new <id> --title "…" [--format vertical]`. Horizontal is 16:9 long form for
YouTube; vertical is a 30–90 s short. Ask only if the user didn't say.

## 2. Research and plan
Read the rules first: `kinetic rules script <id>`. Follow them exactly (research,
the first reply, shaping the plan, length). Record every source in `sources.json`. Report findings
and a proposed structure and length, then wait for the go-ahead. Feedback on the plan is not a
go-ahead.

## 3. Script
Write `script.md` following the same rules (especially "How the narration sounds" and "The
creator's own preferences"; check the draft against them before saving). Then stop for review: the user reads `script.md`. Revise with
Edit until they approve. Never narrate in the same turn as writing the script.

## 4. Voice and style
Set in `project.json` (ask the user, offering defaults):
- `"voice"`: `{ "id": "…", "name": "…" }` from `kinetic voices` (needs their ElevenLabs key; their
  own cloned voices show as [yours]); or `{ "upload": "voiceover.m4a" }` for a recording in the project folder
  (the recording wins: script.md is rewritten to what was said); or `{ "fake": true }` for a free,
  silent test run.
- `"style"`: `{ "colors": { "background": "#0b0b0f", "text": "#f4f4f5", "accent": "#d4ff3a", "secondary"?: "…" }, "font": "<Google Font>", "vibe": "dramatic|energetic|neutral|chill", "notes"?: "…", "sound"?: "off|subtle|punchy", "music"?: "music-calm|music-corporate|music-dark|music-inspiring|music-lofi|music-news|music-tense|music-upbeat" }` (sound defaults to subtle; music is a bed under the whole video, none when left out).
Lasting creative directions go in `directions.md` ("- …", or "- [sec03] …" for one section).

## 5. Narrate
`kinetic narrate <id>`. This calls ElevenLabs (paid, about the script's length in
credits), so say so the first time. Unchanged paragraphs are reused on later runs. It plans the
sections (a ~20 s opening, then ~30–60 s each) and prints them. A vertical short is always one
section (sec01), made in one go.

It also checks every clip's ending for a vocal chop (a pause, then a scrap of sound to the end of
the clip). If it prints a "Check bNN" line, silence that scrap as it says: mute the clip from the
given second to its end with ffmpeg, keeping its length (e.g. `-af "volume=0:enable='gte(t,20.6)'"`,
written back to the same file), then run `kinetic narrate <id>` again (free: every clip is reused)
and re-render the section holding that paragraph. Mention it to the user in a line.

## 6. Storyboard (long form only; a short is one section and skips it)
`kinetic rules storyboard <id>` and follow it: write the outline for every section
and save it with the `storyboard` command. It keeps sections made in parallel from repeating ideas
and lets each one open where the last one ends. Keep it to yourself unless asked.

## 7. Sections
Run the **kinetic:section-designer** subagent with a prompt like:
`Project <id>, section sec01, mode create. Notes: <anything you learned from the user>.`
(mode revise: add `Feedback: <the user's words>` and the paragraph ids if they pointed at one;
mode transition: add `Edges: opening` or `Edges: both`; made at the same time as others: add `Parallel: yes`.)

- **Section 1 alone first**, so the user sees the look early. Show them the render (the subagent
  returns its path; `open <path>` plays it) with 2–4 sentences on the visual idea, and wait.
- **Continue**: when the user says continue, start the next sections, up to 4 subagents at once,
  each with `Parallel: yes`. Afterwards run `kinetic status <id>`: every section that
  opened before its previous one existed shows under "Broken joins". Give each a transition pass
  (`mode transition, Edges: opening`); they can run in parallel.
- **Feedback** on a section → `mode revise` with the user's words. A lasting preference ("calmer
  type", "more data viz") also goes in `directions.md`. If fixing it means changing the
  narration's words, that's a script change: follow step 8 and wait for approval first.
- **After a revision**, `status` shows whether the next section's opening still matches; if not,
  give the next section a transition pass (`Edges: opening`).
- Never start the next section without the user's go-ahead.
- **A short** is one section: once narrated, run one section-designer (`mode create`) for sec01,
  with no storyboard, no "section 1 first" stop and no join fixes. Show the user the result and
  export when they're happy. (A short made before this change may still have several sections;
  treat it as long form.)

## 8. Script changes after narration
Script review is always its own step, as in Kinetic, even once the video is under way:
1. **Edit and stop.** Make the change in `script.md`, then tell the user what changed: quote the
   new wording of each changed paragraph (with its time range if it's in a made section) and any
   judgement calls. Ask if they're happy with it. Do nothing to the video in that turn: no
   `narrate`, no render, no section designer.
2. **Revise until approved.** More feedback on the wording means another edit and another stop.
   Feedback isn't approval; only a clear yes ("looks good", "go ahead", "voice it") is. The user
   may also edit `script.md` themselves: keep their edits.
3. **Then update the video.** Run `narrate` again (only changed paragraphs are re-voiced, so tell
   them it costs a little ElevenLabs credit), then `status`. Sections marked stale need
   re-rendering (`render`, if their visuals still fit the new words) or a revision (if the words
   call for new visuals).

The only exception: the user's own message already says to go ahead with the video too ("change
that line and update the video"). Video feedback that needs new words ("the narration says X but
the graph goes up") counts as a script change: propose the new wording first.

## 9. Export
When `status` says every section is rendered and the joins are clean:
`kinetic export <id>`. The final MP4 lands in the project folder.

## The creator's own clips and images
The creator can drop files into the project folder and ask for them in the video. Images:
`kinetic add-image <id> <file> --subject "…"`, then name the image in that section's notes or
feedback. A recorded voiceover: `"voice": { "upload": "<file>" }` (step 4).
Footage or screen recordings (a product demo, a launch video): cut the parts you need into a JPEG
frame sequence with ffmpeg (30 fps, e.g. `video/assets/clips/<name>/f00001.jpg …`, plus a note of
which source seconds each piece came from), then tell the section designer where the frames are,
so the section draws the frame for each moment. Use it when the narration shows the product working.

## Script style
The script rules end with style preferences (`preferences/script-style.md` in the kit). If the
creator wants a different style, write their preferences to `kinetic/script-style.md` (this
folder's videos) or `~/.kinetic/script-style.md` (all their videos); that file replaces the default.

## Talking to the user
They're the creator of the video. Keep replies short, refer to sections by time range
("0:52–1:41"), describe what they'll see and hear, and make reasonable creative calls yourself.
