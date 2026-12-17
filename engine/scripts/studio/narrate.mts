/**
 * Narration for a studio project: the same voicing, timing and section planning Kinetic uses
 * (src/video/narration.ts, src/video/plan.ts), reading and writing files instead of the database.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { speakWithTimestamps, transcribe, type TranscriptWord } from "@/lib/elevenlabs";
import { ffmpeg, probeDuration } from "@/video/ffmpeg";
import { hashOf, wordsFromAlignment } from "@/video/narration";
import { ensureVideoDirs } from "@/video/paths";
import { chunkBounds, formatTime, GAP_BEFORE_SECTION, GAP_BETWEEN_BEATS, LEAD_IN, planChunks, round, TAIL, type TimedSegment } from "@/video/plan";
import { toSpoken } from "@/video/spoken";
import { alignVoiceover, MAX_VOICEOVER_SECONDS, MIN_VOICEOVER_SECONDS, scriptKeyterms } from "@/video/voiceover";
import {
  getNarration,
  getProject,
  getScript,
  projectDir,
  saveNarration,
  saveScript,
  updateSections,
  type NarratedSegment,
  type Narration,
  type Script,
  type Section,
} from "./store.mjs";

const WAV = "audio/narration.wav";
/** The fake voice's pace, as in scripts/smoke-video.mts. */
const FAKE_WPS = 2.6;
/** Short-form pacing (vertical): small gaps, since a pause is where viewers scroll away. */
const SHORT_LEAD_IN = 0.15;
const SHORT_GAP_BETWEEN_BEATS = 0.15;
const SHORT_GAP_BEFORE_SECTION = 0.25;
const SHORT_TAIL = 0.8;

/** When a recording's speech ends: the start of any trailing silence, plus a breath. */
async function speechEnd(file: string, duration: number, closeCut = false): Promise<number> {
  const { spawn } = await import("node:child_process");
  const { FFMPEG } = await import("@/video/paths");
  const log = await new Promise<string>((resolve) => {
    let err = "";
    const child = spawn(FFMPEG, ["-hide_banner", "-i", file, "-af", `silencedetect=noise=${closeCut ? -34 : -40}dB:d=0.15`, "-f", "null", "-"], { stdio: ["ignore", "ignore", "pipe"] });
    child.stderr.on("data", (d) => (err += d));
    child.on("close", () => resolve(err));
  });
  const starts = [...log.matchAll(/silence_start: ([\d.]+)/g)].map((m) => Number(m[1]));
  const ends = [...log.matchAll(/silence_end: ([\d.]+)/g)].map((m) => Number(m[1]));
  const last = starts.at(-1);
  // Trailing silence: the last silence never ends, or ends at the file's end.
  if (last !== undefined && (ends.length < starts.length || ends.at(-1)! >= duration - 0.02)) return round(Math.min(duration, last + (closeCut ? 0.12 : 0.08)));
  return duration;
}

/**
 * A stray scrap of sound at the very end of a voice clip: a pause, then under half a second of sound
 * that runs to the end of the file (usually the first syllable of the next paragraph, heard as a
 * vocal chop between beats). Returns where it starts in the clip, or null for a clean ending.
 */
export async function endingScrap(file: string, duration: number): Promise<{ at: number; length: number; level: number } | null> {
  const { spawn } = await import("node:child_process");
  const { FFMPEG } = await import("@/video/paths");
  const run = (args: string[]) =>
    new Promise<string>((resolve) => {
      let err = "";
      const child = spawn(FFMPEG, ["-hide_banner", ...args, "-f", "null", "-"], { stdio: ["ignore", "ignore", "pipe"] });
      child.stderr.on("data", (d) => (err += d));
      child.on("close", () => resolve(err));
    });
  const log = await run(["-i", file, "-af", "silencedetect=noise=-40dB:d=0.2"]);
  const starts = [...log.matchAll(/silence_start: ([\d.]+)/g)].map((m) => Number(m[1]));
  const ends = [...log.matchAll(/silence_end: ([\d.]+)/g)].map((m) => Number(m[1]));
  const last = ends.at(-1);
  // The last pause has to end before the file does, with only a short burst after it.
  if (last === undefined || ends.length < starts.length || last >= duration - 0.02 || duration - last > 0.45) return null;
  const stats = await run(["-ss", String(last), "-i", file, "-af", "astats=measure_perchannel=none"]);
  const level = Number(stats.match(/RMS level dB: (-?[\d.]+)/)?.[1] ?? -Infinity);
  if (!(level > -45)) return null; // breath or hiss, not a syllable
  return { at: round(last), length: round(duration - last), level: Math.round(level) };
}

export async function narrate(id: string, log: (s: string) => void) {
  const project = getProject(id);
  if (!project.voice) throw new Error('Choose a voice first: set "voice" in project.json (see `studio voices`).');
  let script = getScript(id);
  const voice = project.voice;
  const root = ensureVideoDirs(id);
  const previous = getNarration(id);

  let segments: NarratedSegment[];
  let total: number;
  let voiceKey: string;

  if ("upload" in voice) {
    ({ segments, total, voiceKey, script } = await fromUpload(id, voice.upload, script, project.format, log));
  } else {
    if (!script?.segments.some((s) => s.kind === "narration")) throw new Error("script.md has no narration paragraphs yet.");
    script = saveScript(id, script); // tag new paragraphs with ids
    voiceKey = "fake" in voice ? "fake" : voice.id;
    const prior = new Map(previous?.segments.map((s) => [s.segmentId, s]) ?? []);
    const beats = script.segments
      .map((seg, i) => ({ seg, i, ...toSpoken(seg.text) }))
      .filter((b) => b.seg.kind === "narration" && b.spoken);
    const voiced: Array<Omit<NarratedSegment, "start" | "end">> = [];
    let revoiced = 0;
    for (const [k, b] of beats.entries()) {
      const textHash = hashOf(voiceKey, b.spoken);
      const opensSection = b.i > 0 && script.segments[b.i - 1].kind === "heading";
      const old = prior.get(b.seg.id);
      if (old && old.textHash === textHash && ("fake" in voice || existsSync(path.join(root, old.audioPath)))) {
        voiced.push({ ...old, opensSection });
        continue;
      }
      if ("fake" in voice) {
        const words = b.spoken.split(/\s+/).filter(Boolean).length;
        const dur = words / FAKE_WPS;
        const per = dur / b.spoken.length;
        const chars = [...b.spoken];
        const alignment = {
          characters: chars,
          character_start_times_seconds: chars.map((_, n) => n * per),
          character_end_times_seconds: chars.map((_, n) => (n + 0.9) * per),
        };
        voiced.push({ segmentId: b.seg.id, textHash, spokenText: b.spoken, audioPath: "", audioDuration: round(dur), words: wordsFromAlignment(b.spoken, b.map, alignment), opensSection });
      } else {
        log(`Voicing paragraph ${k + 1} of ${beats.length} (${b.seg.id})`);
        const { audio, alignment } = await speakWithTimestamps(voice.id, b.spoken, { previousText: beats[k - 1]?.spoken });
        const audioPath = `audio/${b.seg.id}-${textHash}.mp3`;
        writeFileSync(path.join(root, audioPath), audio);
        voiced.push({
          segmentId: b.seg.id,
          textHash,
          spokenText: b.spoken,
          audioPath,
          audioDuration: round(await probeDuration(path.join(root, audioPath))),
          words: wordsFromAlignment(b.spoken, b.map, alignment),
          opensSection,
        });
      }
      revoiced++;
    }
    log(`${revoiced} of ${beats.length} paragraphs voiced${revoiced < beats.length ? " (the rest were unchanged and reused)" : ""}.`);

    // Lay the beats end to end on one timeline, as Kinetic does. Shorts are paced tighter: each
    // recording's trailing silence is cut and the gaps are small, so viewers don't scroll away.
    const tight = (project.format === "vertical" || project.tightPauses === true) && !("fake" in voice);
    // A long video opted in with tightPauses keeps its normal lead-in and tail, and cuts the tails more closely (a voice clip ends in a faint hiss).
    const closeCut = project.format !== "vertical";
    const trim = new Set(project.trimTails ?? []);
    const spoken = await Promise.all(
      voiced.map((v) => (tight || trim.has(v.segmentId) ? speechEnd(path.join(root, v.audioPath), v.audioDuration, closeCut) : v.audioDuration)),
    );
    let t = tight && !closeCut ? SHORT_LEAD_IN : LEAD_IN;
    segments = voiced.map((v, k) => {
      if (k > 0) t += tight ? (v.opensSection ? SHORT_GAP_BEFORE_SECTION : SHORT_GAP_BETWEEN_BEATS) : v.opensSection ? GAP_BEFORE_SECTION : GAP_BETWEEN_BEATS;
      const start = round(t);
      t += spoken[k];
      return { ...v, start, end: round(t) };
    });
    total = round(t + (tight && !closeCut ? SHORT_TAIL : TAIL));

    if ("fake" in voice) {
      await ffmpeg(["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-t", String(total), path.join(root, WAV)]);
    } else {
      const inputs = segments.flatMap((s) => ["-i", path.join(root, s.audioPath)]);
      const delays = segments.map((s, k) => `[${k}:a]atrim=0:${round(s.end - s.start)},adelay=${Math.round(s.start * 1000)}:all=1[a${k}]`).join(";");
      const mix = `${segments.map((_, k) => `[a${k}]`).join("")}amix=inputs=${segments.length}:normalize=0:dropout_transition=0,apad[out]`;
      await ffmpeg([...inputs, "-filter_complex", `${delays};${mix}`, "-map", "[out]", "-t", String(total), "-ar", "48000", "-ac", "2", path.join(root, WAV)]);
    }
  }

  const narration: Narration = { voiceKey, totalDuration: total, wavPath: WAV, segments };
  saveNarration(id, narration);
  const sections = await retime(id, narration, previous);
  log(`Narration: ${formatTime(total)} (${segments.length} paragraphs).`);
  // Voiced clips only: an uploaded recording is one take, and the fake voice is silent.
  for (const seg of "upload" in voice || "fake" in voice ? [] : segments) {
    if (!seg.audioPath) continue;
    const scrap = await endingScrap(path.join(root, seg.audioPath), seg.audioDuration);
    if (scrap)
      log(
        `Check ${seg.segmentId}: its clip ends with a ${scrap.length}s scrap of sound after a pause, at ${formatTime(seg.start + scrap.at)} (${scrap.level} dB), likely a stray syllable. ` +
          `Silence it: mute ${seg.audioPath} from ${scrap.at}s to its end (keep its length), then narrate again (free).`,
      );
  }
  return { narration, sections };
}

/**
 * Plan sections on first narration (a short ~20s opening, then ~30–60s each, preferring headings;
 * a vertical short is one section, designed in one go with no joins),
 * or keep the existing grouping and re-time it, marking rendered sections whose audio moved or
 * changed as stale. If nothing has been rendered yet, sections are planned afresh.
 */
async function retime(id: string, narration: Narration, previous: Narration | null): Promise<Section[]> {
  const timeline: TimedSegment[] = narration.segments.map((s) => ({ segmentId: s.segmentId, start: s.start, end: s.end, opensSection: s.opensSection }));
  const total = narration.totalDuration;
  const prevHash = new Map(previous?.segments.map((s) => [s.segmentId, s.textHash]) ?? []);
  const nowHash = new Map(narration.segments.map((s) => [s.segmentId, s.textHash]));
  const short = getProject(id).format === "vertical";
  return updateSections(id, (sections) => {
    if (!sections.some((s) => s.revision > 0)) {
      const keepBoards = sections.length > 0;
      const groups = short ? [timeline.map((t) => t.segmentId)] : planChunks(timeline, { opening: true });
      const planned = groups.map((ids, index): Section => ({
        id: `sec${String(index + 1).padStart(2, "0")}`,
        index,
        segmentIds: ids,
        ...chunkBounds(timeline, ids, total)!,
        revision: 0,
        status: "planned",
      }));
      // Keep a storyboard written for the same paragraphs.
      if (keepBoards) for (const p of planned) {
        const old = sections.find((s) => s.segmentIds.join() === p.segmentIds.join());
        if (old?.storyboard) p.storyboard = old.storyboard;
      }
      sections.splice(0, sections.length, ...planned);
      return sections;
    }
    // Keep the grouping. Paragraphs new to the script join the section of the paragraph before them.
    const owner = new Map(sections.flatMap((s) => s.segmentIds.map((g) => [g, s] as const)));
    let last: Section = sections[0];
    for (const seg of timeline) {
      const o = owner.get(seg.segmentId);
      if (o) last = o;
      else {
        last.segmentIds.push(seg.segmentId);
        owner.set(seg.segmentId, last);
      }
    }
    for (const s of sections) {
      s.segmentIds = timeline.map((t) => t.segmentId).filter((g) => owner.get(g) === s);
      const bounds = s.segmentIds.length ? chunkBounds(timeline, s.segmentIds, total) : null;
      if (!bounds) {
        s.status = s.revision > 0 ? "stale" : "planned";
        continue;
      }
      const changed =
        Math.abs(bounds.start - s.start) > 0.02 ||
        Math.abs(bounds.end - s.end) > 0.02 ||
        s.segmentIds.some((g) => prevHash.get(g) !== nowHash.get(g));
      Object.assign(s, bounds);
      if (changed && s.status === "ready") s.status = "stale";
    }
    const empty = sections.filter((s) => !s.segmentIds.length);
    if (empty.length) sections.splice(0, sections.length, ...sections.filter((s) => s.segmentIds.length).map((s, index) => ({ ...s, index })));
    return sections;
  });
}

/** Narration from the creator's own recording: transcribe it, line the script up with it, and the recording wins. */
async function fromUpload(id: string, file: string, script: Script | null, format: "horizontal" | "vertical", log: (s: string) => void) {
  const abs = path.resolve(projectDir(id), file);
  if (!existsSync(abs)) throw new Error(`Voiceover file not found: ${abs}`);
  const duration = await probeDuration(abs);
  if (duration < MIN_VOICEOVER_SECONDS) throw new Error(`The voiceover is only ${Math.round(duration)} seconds long.`);
  if (duration > MAX_VOICEOVER_SECONDS[format]) throw new Error(`The voiceover runs ${formatTime(duration)}, longer than the ${formatTime(MAX_VOICEOVER_SECONDS[format])} this format allows.`);
  const root = ensureVideoDirs(id);
  const fileHash = createHash("sha1").update(readFileSync(abs)).digest("hex").slice(0, 12);
  const voiceKey = `upload:${fileHash}`;
  const segs = script?.segments ?? [];

  const cached = path.join(root, "audio", `upload-${fileHash}.transcript.json`);
  let words: TranscriptWord[];
  if (existsSync(cached)) words = (JSON.parse(readFileSync(cached, "utf8")) as { words: TranscriptWord[] }).words;
  else {
    log("Transcribing the voiceover with word timing (ElevenLabs Scribe)…");
    const speech = path.join(root, "audio", `tmp-${fileHash}.mp3`);
    try {
      await ffmpeg(["-i", abs, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "48k", speech]);
      ({ words } = await transcribe(readFileSync(speech), "voiceover.mp3", scriptKeyterms(segs)));
    } finally {
      rmSync(speech, { force: true });
    }
    writeFileSync(cached, JSON.stringify({ words }));
  }

  const aligned = alignVoiceover({ segments: segs.map((s) => ({ id: s.id, kind: s.kind, text: s.text })), words, format });
  const newScript: Script = {
    title: script?.title || "My voiceover",
    segments: aligned.segments.map((s, k) => ({ id: s.kind === "heading" ? `h${k}` : (s.id ?? ""), kind: s.kind as "heading" | "narration", text: s.text, sourceIds: [] })),
  };
  saveScript(id, newScript);
  log(
    aligned.rebuilt
      ? "The recording didn't match the script, so script.md was rebuilt from what was said."
      : `script.md now follows the recording (${aligned.rewritten} paragraphs rewritten, ${aligned.removed} removed).`,
  );

  const narrated = aligned.segments.map((s, k) => ({ s, k, id: newScript.segments[k].id })).filter(({ s }) => s.kind === "narration");
  const total = round(Math.max(duration, narrated.at(-1)!.s.end! + 0.5));
  await ffmpeg(["-i", abs, "-vn", "-af", "loudnorm=I=-16:TP=-1.5:LRA=11,apad", "-t", String(total), "-ar", "48000", "-ac", "2", path.join(root, WAV)]);
  const segments: NarratedSegment[] = narrated.map(({ s, k, id: segId }) => {
    const spoken = toSpoken(s.text).spoken;
    return {
      segmentId: segId,
      textHash: hashOf(voiceKey, spoken),
      spokenText: spoken,
      audioPath: WAV,
      audioDuration: round(s.end! - s.start!),
      start: s.start!,
      end: s.end!,
      words: s.words,
      opensSection: k > 0 && aligned.segments[k - 1].kind === "heading",
    };
  });
  return { segments, total, voiceKey, script: newScript };
}

