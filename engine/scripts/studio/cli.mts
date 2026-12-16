/**
 * The studio kit's commands. Run through `kinetic <command> …` (scripts/studio/studio.mts
 * sets the environment first). `kinetic help` lists them.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import type { Chunk } from "@/db/schema";
import { listVoices } from "@/lib/elevenlabs";
import { captureArticle, prepareImage, readAssetManifest, type PreparedAsset } from "@/video/assets";
import { firstFrame, frameDifference, lastFrame, SEAM_TOLERANCE } from "@/video/handoff";
import { ensureVideoDirs } from "@/video/paths";
import { formatTime } from "@/video/plan";
import { concatFiles, previewWithConfig, renderWithConfig } from "@/video/render";
import { availableLibrary, createProjectSound, listProjectSounds, musicFor, soundLevel, type SoundCue } from "@/video/sfx";
import { buildBrief, handoffFor, sectionConfig, sectionTimeline } from "./brief.mjs";
import { burnCaptions } from "./captions.mjs";
import { collectedImage, collectImages, imagesReport } from "./images.mjs";
import { narrate } from "./narrate.mjs";
import { rules } from "./rules.mjs";
import { setup } from "./setup.mjs";
import {
  fileIn,
  getNarration,
  getProject,
  getScript,
  getSection,
  getSections,
  projectDir,
  saveProject,
  updateSections,
  workspace,
  type Section,
} from "./store.mjs";

const CLI = "kinetic";

type Args = { _: string[]; flags: Record<string, string | true> };
function parse(argv: string[]): Args {
  const out: Args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) out.flags[a.slice(2)] = true;
      else out.flags[a.slice(2)] = argv[++i];
    } else out._.push(a);
  }
  return out;
}
const str = (a: Args, k: string) => (typeof a.flags[k] === "string" ? (a.flags[k] as string) : undefined);
const need = (v: string | undefined, what: string) => {
  if (!v) throw new Error(`Missing ${what}. Run \`${CLI} help\`.`);
  return v;
};
const isChunk = (s: Section) => s as unknown as Chunk;

const HELP = `Kinetic studio kit: make narrated motion-graphics videos from Claude Code. Projects live in ./kinetic/projects/<id>/.

  setup                                                 check and install what the kit needs (run first)
  new <id> --title "…" [--format horizontal|vertical]   start a project
  status <id>                                           where it stands, sections, seams, next step
  rules script|storyboard|motion [<id>]                 Kinetic's rules for that job
  voices [--search text]                                ElevenLabs voices (set one in project.json)
  narrate <id>                                          voice the script (ElevenLabs, paid) and plan sections
  storyboard <id> <file.json>                           save the storyboard for sections
  brief <id> <section> [--mode create|revise|transition] [--notes "…"] [--feedback "…"]
        [--focus b03,b04] [--edges opening|both] [--parallel]
  start <id> <section> [brief options]                  rules, brief, timing, sounds, images and files in one go
  timeline <id> <section>                               word timing for a section
  preview <id> <section> [t1 t2 …]                      render moments to a contact sheet
  render <id> <section>                                 render the section's video with sound
  summary <id> <section> "…"                            save what the section shows
  assets <id> [<section>] [--query "…"]                 images: prepared, the section's sources, and
                                                        pictures collected from the source pages
  collect-images <id>                                   collect the pictures on the source pages (free)
  prepare-image <id> (--asset <iN> | --url <url>) --subject "…" [--kind image|logo|person]
  add-image <id> <file> --subject "…" [--caption "…"]   the creator's own image
  capture <id> --url <url> [--source sN] [--highlight "…"]   screenshot a real article
  sounds <id>                                           sound effects available
  create-sound <id> --name <name> --seconds <n> --description "…"   (ElevenLabs, paid)
  export <id>                                           join every section into the final video
                                                        ("captions": true in project.json burns in captions)`;

export async function main(argv: string[]) {
  const args = parse(argv);
  const [cmd, id, sec] = args._;
  const log = (s: string) => console.log(s);
  switch (cmd) {
    case undefined:
    case "help":
      return log(HELP);
    case "setup":
      return log(await setup());

    case "new": {
      need(id, "project id");
      const dir = projectDir(id);
      if (existsSync(path.join(dir, "project.json"))) throw new Error(`Project "${id}" already exists.`);
      mkdirSync(dir, { recursive: true });
      ensureVideoDirs(id);
      const format = str(args, "format") === "vertical" ? "vertical" : "horizontal";
      saveProject({ id, title: str(args, "title") ?? id, format, voice: null, style: null });
      writeFileSync(fileIn(id, "sources.json"), "[]\n");
      writeFileSync(fileIn(id, "directions.md"), "# Directions\n\nLasting creative directions for the motion design. One per line, \"- …\", or \"- [sec02] …\" for one section.\n");
      return log(`Created ${dir} (${format}).`);
    }

    case "rules":
      return log(rules(need(id, "script, storyboard or motion"), sec));

    case "voices": {
      const q = str(args, "search")?.toLowerCase();
      const voices = (await listVoices({ includeOwn: true })).filter((v) => !q || JSON.stringify(v).toLowerCase().includes(q));
      for (const v of voices) {
        log(`${v.id}  ${v.name} [${v.group}]${[v.gender, v.age, v.accent].filter(Boolean).length ? ` ${[v.gender, v.age, v.accent].filter(Boolean).join(", ")}` : ""}${v.description ? ` — ${v.description}` : ""}${v.tunedForNarration ? "" : " (not tuned for narration)"}`);
      }
      return log(`\n${voices.length} voices. Set one in project.json: "voice": { "id": "<id>", "name": "<name>" }`);
    }

    case "narrate": {
      const { sections } = await narrate(need(id, "project id"), log);
      printSections(id, sections);
      // Like Kinetic's search, gather the pictures on the source pages for the motion design (free).
      const { checked, added } = await collectImages(id);
      if (checked) log(`\nCollected ${added} pictures from ${checked} source pages for the motion design.`);
      return;
    }

    case "collect-images": {
      const { checked, added } = await collectImages(need(id, "project id"));
      return log(checked ? `Collected ${added} pictures from ${checked} source pages.` : "Every source page has been checked already.");
    }

    case "status":
      return status(need(id, "project id"));

    case "storyboard": {
      need(id, "project id");
      const file = need(sec, "storyboard JSON file");
      const items = JSON.parse(readFileSync(path.resolve(file), "utf8")) as Array<{ section: string; idea: string; opensWith: string; endsOn: string }>;
      const saved = await updateSections(id, (sections) =>
        items.filter((it) => {
          const s = sections.find((x) => x.id === it.section);
          if (s && it.idea && it.opensWith && it.endsOn) s.storyboard = { idea: it.idea, opensWith: it.opensWith, endsOn: it.endsOn };
          return !!s;
        }).length,
      );
      return log(`Storyboard saved for ${saved} sections.`);
    }

    case "brief": {
      need(id, "project id");
      need(sec, "section id");
      const mode = (str(args, "mode") ?? "create") as "create" | "revise" | "transition";
      const edges = str(args, "edges") === "opening" ? "opening" : "both";
      const { text } = await buildBrief(id, sec, {
        mode,
        direction: str(args, mode === "revise" ? "feedback" : "notes"),
        focusSegmentIds: str(args, "focus")?.split(",").map((s) => s.trim()),
        edges,
        parallel: args.flags.parallel === true,
      });
      return log(text);
    }

    case "start": {
      // Everything a section designer needs before designing, in one call (fewer agent steps).
      need(id, "project id");
      need(sec, "section id");
      const rest = argv.slice(3);
      log(`${"=".repeat(20)} RULES ${"=".repeat(20)}\n`);
      await main(["rules", "motion", id]);
      log(`\n${"=".repeat(20)} BRIEF ${"=".repeat(20)}\n`);
      await main(["brief", id, sec, ...rest]);
      log(`\n${"=".repeat(20)} WORD TIMING ${"=".repeat(20)}\n`);
      await main(["timeline", id, sec]);
      log(`\n${"=".repeat(20)} SOUNDS ${"=".repeat(20)}\n`);
      await main(["sounds", id]);
      log(`\n${"=".repeat(20)} IMAGES ${"=".repeat(20)}\n`);
      await main(["assets", id, sec]);
      log(`\n${"=".repeat(20)} FILES ${"=".repeat(20)}\n`);
      return log(listCode(id, sec));
    }

    case "timeline": {
      const section = getSection(need(id, "project id"), need(sec, "section id"));
      const tl = sectionTimeline(id, section);
      log(`Duration ${(section.end - section.start).toFixed(3)}s`);
      for (const s of tl.segments) log(`\n[${s.id}] ${s.start.toFixed(2)}–${s.end.toFixed(2)}s\n${s.words.map((w) => `${w.index}:${w.text}@${w.start.toFixed(2)}`).join(" ")}`);
      return;
    }

    case "preview":
      return preview(need(id, "project id"), need(sec, "section id"), args._.slice(3).map(Number).filter((n) => Number.isFinite(n)));

    case "render":
      return render(need(id, "project id"), need(sec, "section id"));

    case "summary": {
      need(id, "project id");
      need(sec, "section id");
      const text = need(args._.slice(3).join(" ").trim() || undefined, "summary text");
      await updateSections(id, (sections) => {
        const s = sections.find((x) => x.id === sec);
        if (!s) throw new Error(`No section "${sec}".`);
        s.summary = text;
      });
      return log(`Saved the summary for ${sec}.`);
    }

    case "assets":
      return log(await imagesReport(need(id, "project id"), sec, str(args, "query")));

    case "prepare-image": {
      need(id, "project id");
      const asset = str(args, "asset");
      const im = asset ? collectedImage(id, asset) : undefined;
      const a = await prepareImage(id, {
        url: im?.url ?? need(str(args, "url"), "--asset or --url"),
        kind: str(args, "kind") ?? im?.kind ?? "image",
        subject: str(args, "subject") ?? im?.alt ?? null,
        caption: im?.title ?? null,
        sourceId: str(args, "source") ?? im?.sourceId ?? null,
      });
      return log(`${a.path} (${a.width}x${a.height}). File: ${path.join(workspace(id), a.path)}`);
    }

    case "add-image":
      return addImage(need(id, "project id"), need(sec, "image file"), str(args, "subject") ?? path.basename(sec), str(args, "caption"));

    case "capture": {
      const a = await captureArticle(need(id, "project id"), { url: need(str(args, "url"), "--url"), highlight: str(args, "highlight"), sourceId: str(args, "source") ?? null });
      return log(JSON.stringify({ ...a, file: path.join(workspace(id), a.path) }, null, 2));
    }

    case "sounds": {
      need(id, "project id");
      log("Library:");
      for (const s of availableLibrary()) log(`  ${s.id} (${s.duration}s): ${s.description}`);
      const own = listProjectSounds(id);
      if (own.length) {
        log("This project's own:");
        for (const s of own) log(`  ${s.id} (${s.duration}s): ${s.description}`);
      }
      return log(`Sound level: ${soundLevel(getProject(id).style)}.`);
    }

    case "create-sound": {
      const s = await createProjectSound(need(id, "project id"), {
        name: need(str(args, "name"), "--name"),
        description: need(str(args, "description"), "--description"),
        duration: Number(need(str(args, "seconds"), "--seconds")),
      });
      return log(`Created sound "${s.id}" (${s.duration}s).`);
    }

    case "export":
      return exportVideo(need(id, "project id"));

    default:
      throw new Error(`Unknown command "${cmd}".\n\n${HELP}`);
  }
}

/** The section's and the shared folder's code files, with line counts and what each exports. */
function listCode(id: string, sectionId: string): string {
  const ws = workspace(id);
  const out: string[] = [];
  for (const [label, rel] of [[`This section (/chunk/)`, `chunks/${sectionId}`], ["Shared (/shared/)", "shared"]] as const) {
    const dir = path.join(ws, rel);
    const files = existsSync(dir) ? (readdirSync(dir, { recursive: true }) as string[]).filter((f) => /\.(m?js)$/.test(f)).sort() : [];
    out.push(`${label}: ${dir}`);
    if (!files.length) out.push("  (no files yet)");
    for (const f of files) {
      const code = readFileSync(path.join(dir, f), "utf8");
      const names = [...code.matchAll(/^export\s+(?:async\s+)?(?:function\*?|const|let|class)\s+([A-Za-z0-9_$]+)/gm)].map((m) => m[1]);
      out.push(`  ${f} (${code.split("\n").length} lines)${names.length ? `: ${names.join(", ")}` : ""}`);
    }
  }
  return out.join("\n");
}

function printSections(id: string, sections: Section[]) {
  for (const s of sections) {
    console.log(
      `${s.id}  ${formatTime(s.start)}–${formatTime(s.end)} (${(s.end - s.start).toFixed(1)}s)  ${s.status}${s.revision ? ` r${s.revision}` : ""}  [${s.segmentIds.join(", ")}]${s.storyboard ? "  storyboarded" : ""}`,
    );
  }
}

async function status(id: string) {
  const project = getProject(id);
  const script = getScript(id);
  const narration = getNarration(id);
  const sections = getSections(id);
  console.log(`${project.title} (${project.format}) — ${projectDir(id)}`);
  console.log(`Voice: ${!project.voice ? "not set" : "fake" in project.voice ? "fake (silent test voice)" : "local" in project.voice ? `local Kokoro voice ${project.voice.local}` : "upload" in project.voice ? `uploaded recording ${project.voice.upload}` : `${project.voice.name} (${project.voice.id})`}`);
  console.log(`Style: ${project.style ? `${project.style.vibe}, ${project.style.font}, sound ${soundLevel(project.style)}` : "not set"}`);
  const beats = script?.segments.filter((s) => s.kind === "narration") ?? [];
  console.log(`Script: ${script ? `"${script.title}", ${beats.length} paragraphs, ${beats.reduce((n, s) => n + s.text.split(/\s+/).length, 0)} words` : "none yet"}`);

  // Narration is stale if the script's paragraphs no longer match it.
  if (narration) {
    const narrated = new Map(narration.segments.map((s) => [s.segmentId, s.spokenText]));
    const { toSpoken } = await import("@/video/spoken");
    const changed = beats.filter((b) => !b.id || narrated.get(b.id) !== toSpoken(b.text).spoken).length;
    const removed = [...narrated.keys()].filter((k) => !beats.some((b) => b.id === k)).length;
    console.log(`Narration: ${formatTime(narration.totalDuration)}${changed || removed ? `, OUT OF DATE (changed or new paragraphs: ${changed}, removed: ${removed}): run narrate` : ", up to date"}`);
  } else console.log("Narration: not made yet");

  if (sections.length) {
    console.log("\nSections:");
    printSections(id, sections);
    const seams: string[] = [];
    for (const s of sections) {
      const prev = sections.find((x) => x.index === s.index - 1);
      if (!prev?.videoPath || !s.videoPath) continue;
      const [end, start] = await Promise.all([lastFrame(id, isChunk(prev)), firstFrame(id, isChunk(s))]);
      if (!end || !start) continue;
      const diff = await frameDifference(start, end.file);
      if (diff > SEAM_TOLERANCE) seams.push(`${s.id} doesn't open on ${prev.id}'s last frame (difference ${(diff * 100).toFixed(1)}%): give it a transition pass (brief --mode transition --edges opening), then render it.`);
    }
    if (seams.length) console.log(`\nBroken joins:\n${seams.map((x) => `- ${x}`).join("\n")}`);
    const next = sections.find((s) => s.status !== "ready");
    if (next) console.log(`\nNext: ${next.id} (${next.status}).`);
    else if (!seams.length) console.log(`\nEvery section is rendered and up to date: ready to export.`);
  }
}

async function preview(id: string, sectionId: string, times: number[]) {
  const sections = getSections(id);
  const section = getSection(id, sectionId);
  if (!existsSync(path.join(workspace(id), "chunks", sectionId, "main.js"))) throw new Error(`No main.js yet in ${path.join(workspace(id), "chunks", sectionId)}.`);
  const config = sectionConfig(id, section);
  const duration = config.duration;
  const ts = times.length ? times : Array.from({ length: 9 }, (_, i) => (duration * (i + 0.5)) / 9);
  const res = await previewWithConfig(id, sectionId, config, ts.slice(0, 12));
  const warnings = [...res.warnings];
  const zero = res.times?.findIndex((t) => t === 0) ?? -1;
  if (zero >= 0 && res.frames?.[zero] && section.index > 0) {
    const handoff = await handoffFor(id, sections.find((c) => c.index === section.index - 1));
    if (handoff) {
      const diff = await frameDifference(res.frames[zero], handoff.file);
      warnings.push(
        diff <= SEAM_TOLERANCE
          ? `Seam OK: frame 0 matches the previous section's last frame (difference ${(diff * 100).toFixed(1)}%).`
          : `SEAM BROKEN: frame 0 differs from the previous section's last frame by ${(diff * 100).toFixed(1)}%. The viewer will see a cut. Draw ${handoff.path} full-screen at t=0.`,
      );
    }
  }
  if (res.sounds?.length) warnings.push(`Sound cues (${res.sounds.length}): ${res.sounds.map((c) => `${c.at.toFixed(2)}s ${c.sound}${c.volume !== 1 ? ` ×${c.volume}` : ""}`).join(", ")}`);

  const dir = fileIn(id, "previews");
  mkdirSync(dir, { recursive: true });
  for (const f of readdirSync(dir)) if (f.startsWith(`${sectionId}-`)) rmSync(path.join(dir, f), { force: true });
  // Always the same name, so a designer can preview and Read the sheet in one step.
  const out = path.join(dir, `${sectionId}-latest.jpg`);
  if (res.image) writeFileSync(out, res.image);
  console.log(
    [
      `Frames at t = ${(res.times ?? ts).map((t) => Math.round(t * 100) / 100).join(", ")}s`,
      res.errors.length ? `RUNTIME ERRORS:\n${res.errors.join("\n")}` : "No runtime errors.",
      ...warnings,
      res.image ? `Contact sheet: ${out}  (Read it and look closely; its labels show the times above.)` : "No image was produced.",
    ].join("\n"),
  );
}

async function render(id: string, sectionId: string) {
  const project = getProject(id);
  const narration = getNarration(id);
  if (!narration) throw new Error("No narration yet: run narrate first.");
  const section = getSection(id, sectionId);
  const ws = workspace(id);
  if (!existsSync(path.join(ws, "chunks", sectionId, "main.js"))) throw new Error(`No main.js yet in ${path.join(ws, "chunks", sectionId)}.`);
  const revision = section.revision + 1;
  const started = Date.now();
  let lastPct = -1;
  const res = await renderWithConfig(id, { id: sectionId, revision, start: section.start }, sectionConfig(id, section), { wavPath: narration.wavPath, level: soundLevel(project.style), music: musicFor(project.style) }, (done, total) => {
    const pct = Math.floor((done / total) * 10) * 10;
    if (pct !== lastPct) console.log(`Rendering ${sectionId}: ${pct}%`);
    lastPct = pct;
  });
  await updateSections(id, (sections) => {
    const s = sections.find((x) => x.id === sectionId)!;
    Object.assign(s, { revision, videoPath: res.videoPath, posterPath: res.posterPath, status: "ready" });
  });
  // Older renders of this section are no longer needed (disk is tight). Old handoff frames stay:
  // the next section's code still draws the one it opened from until it gets a transition pass.
  for (const dir of ["renders", "assets"]) {
    for (const f of readdirSync(path.join(ws, dir))) {
      const m = f.match(new RegExp(`^${dir === "assets" ? "entry-" : ""}${sectionId}-r(\\d+)`));
      if (m && Number(m[1]) < revision) rmSync(path.join(ws, dir, f), { force: true });
    }
  }
  console.log(`Rendered ${sectionId} r${revision} in ${Math.round((Date.now() - started) / 1000)}s: ${path.join(ws, res.videoPath)}`);
  if (res.errors.length) console.log(`RUNTIME ERRORS during render:\n${res.errors.join("\n")}`);
  const next = getSections(id).find((s) => s.index === section.index + 1);
  if (next?.videoPath) console.log(`${next.id} is already rendered: check its opening still matches this ending (${CLI} status ${id}).`);
}

async function addImage(id: string, file: string, subject: string, caption?: string) {
  const abs = path.resolve(file);
  const buf = readFileSync(abs);
  const meta = await sharp(buf).metadata();
  const png = meta.hasAlpha || meta.format === "png" || meta.format === "svg";
  const slug = subject.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "image";
  const name = `creator-${slug}-${createHash("sha1").update(buf).digest("hex").slice(0, 6)}.${png ? "png" : "jpg"}`;
  const dir = path.join(ensureVideoDirs(id), "assets");
  let img = sharp(buf, { density: 300 }).rotate();
  if ((meta.width ?? 0) > 3200 || (meta.height ?? 0) > 3200) img = img.resize(3200, 3200, { fit: "inside" });
  const info = png ? await img.png().toFile(path.join(dir, name)) : await img.jpeg({ quality: 92 }).toFile(path.join(dir, name));
  const asset: PreparedAsset = { path: `/assets/${name}`, width: info.width, height: info.height, kind: "upload", subject, caption: caption ?? null, sourceId: null, sourceUrl: `file:${abs}` };
  const manifest = path.join(dir, "manifest.json");
  const list = readAssetManifest(id).filter((a) => a.path !== asset.path);
  writeFileSync(manifest, JSON.stringify([...list, asset], null, 2));
  console.log(`${asset.path} (${info.width}x${info.height}). File: ${path.join(dir, name)}`);
}

async function exportVideo(id: string) {
  const project = getProject(id);
  const narration = getNarration(id);
  if (!narration) throw new Error("No narration yet.");
  const sections = getSections(id);
  const notReady = sections.filter((s) => s.status !== "ready" || !s.videoPath);
  if (notReady.length) throw new Error(`Not every section is rendered and up to date: ${notReady.map((s) => `${s.id} (${s.status})`).join(", ")}.`);
  const ws = workspace(id);
  const files = sections.map((s) => path.join(ws, s.videoPath!));
  const cues: SoundCue[] = sections.flatMap((s) => {
    const f = path.join(ws, s.videoPath!.replace(/\.mp4$/, ".sounds.json"));
    if (!existsSync(f)) return [];
    return (JSON.parse(readFileSync(f, "utf8")) as SoundCue[]).map((c) => ({ ...c, at: s.start + c.at }));
  });
  const out = await concatFiles(id, files, cues, { wavPath: narration.wavPath, level: soundLevel(project.style), music: musicFor(project.style) });
  const slug = (getScript(id)?.title || project.title).replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-") || id;
  const final = fileIn(id, `${slug}.mp4`);
  if (project.captions) {
    console.log("Adding captions…");
    await burnCaptions(project, narration, path.join(ws, out), final);
    rmSync(path.join(ws, out), { force: true });
  } else renameSync(path.join(ws, out), final);
  console.log(`Exported ${formatTime(narration.totalDuration)}: ${final}`);
}

