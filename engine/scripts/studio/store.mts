/**
 * The studio kit's project store: plain files in a project folder, in place of Kinetic's database.
 *
 *   kinetic/projects/{id}/
 *     project.json      title, format, voice, style (incl. sound level)
 *     sources.json      research sources [{ id: "s1", title, publisher, date, url, notes, images }]
 *     images.json       pictures collected from the source pages (images.mts)
 *     script.md         "# Title", "## Heading" lines, and narration paragraphs tagged "[b01] …"
 *     directions.md     lasting creative directions ("- …", or "- [sec02] …" for one section)
 *     narration.json    written by `narrate`: word timing for every paragraph
 *     sections.json     written by `narrate`, updated by `render`, `summary`, `storyboard`
 *     previews/         contact sheets from `preview`
 *     video/            the render workspace, same layout as Kinetic (audio, assets, shared, chunks, renders)
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { NarrationWord, StyleSettings, VideoFormat } from "@/db/schema";
import { extractSourceIds } from "@/lib/citations";
import { videoDir } from "@/video/paths";

export const STUDIO_ROOT = process.env.KINETIC_DATA_DIR!;

export function projectDir(id: string) {
  if (!/^[a-z0-9]+$/.test(id)) throw new Error(`Project ids are lowercase letters and digits only (got "${id}").`);
  return path.join(STUDIO_ROOT, "projects", id);
}
export const workspace = videoDir;
export const fileIn = (id: string, name: string) => path.join(projectDir(id), name);

export type Voice =
  | { id: string; name: string }
  | { upload: string }
  | { fake: true }
  /** Kokoro on this computer (see engine/scripts/tts/kokoro_tts.py): a voice name such as "af_heart". */
  | { local: string; speed?: number };

export interface StudioProject {
  id: string;
  title: string;
  format: VideoFormat;
  voice: Voice | null;
  style: StyleSettings | null;
  /** Burn captions of the narration into the export. */
  captions?: boolean;
  /** Short-form pacing for a long video too: small gaps between paragraphs and each clip's silent tail cut. */
  tightPauses?: boolean;
  /** Paragraph ids (e.g. "b20") whose recording ends in a long silence: cut it, keeping the normal gaps. */
  trimTails?: string[];
  /** How the local voice should say a word ("Schlotzsky's": "Slotskee's"). */
  pronounce?: Record<string, string>;
}

export interface Source {
  id: string;
  title: string;
  publisher?: string;
  date?: string;
  url: string;
  notes?: string;
  images?: string[];
}

export interface ScriptSegment {
  id: string;
  kind: "heading" | "narration";
  text: string;
  sourceIds: string[];
}
export interface Script {
  title: string;
  segments: ScriptSegment[];
}

export interface NarratedSegment {
  segmentId: string;
  textHash: string;
  spokenText: string;
  audioPath: string;
  audioDuration: number;
  start: number;
  end: number;
  words: NarrationWord[];
  opensSection: boolean;
}
export interface Narration {
  voiceKey: string;
  totalDuration: number;
  wavPath: string;
  segments: NarratedSegment[];
}

export interface Section {
  id: string;
  index: number;
  segmentIds: string[];
  start: number;
  end: number;
  /** Bumped by every render; 0 = never rendered. */
  revision: number;
  status: "planned" | "ready" | "stale";
  videoPath?: string;
  posterPath?: string;
  summary?: string;
  storyboard?: { idea: string; opensWith: string; endsOn: string };
}

// ---------------------------------------------------------------- json files

function readJson<T>(file: string): T | null {
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8")) as T;
}
function writeJson(file: string, data: unknown) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  renameSync(tmp, file);
}

export function getProject(id: string): StudioProject {
  const p = readJson<StudioProject>(fileIn(id, "project.json"));
  if (!p) throw new Error(`No project "${id}". Create it with: kinetic new ${id} --title "…"`);
  return p;
}
export const saveProject = (p: StudioProject) => writeJson(fileIn(p.id, "project.json"), p);

export const getSources = (id: string) => readJson<Source[]>(fileIn(id, "sources.json")) ?? [];
export const getNarration = (id: string) => readJson<Narration>(fileIn(id, "narration.json"));
export const saveNarration = (id: string, n: Narration) => writeJson(fileIn(id, "narration.json"), n);
export const getSections = (id: string) => readJson<Section[]>(fileIn(id, "sections.json")) ?? [];

/**
 * Change sections.json under a lock, so section designers working in parallel (rendering, saving
 * summaries) don't overwrite each other's updates.
 */
export function updateSections<T>(id: string, fn: (sections: Section[]) => T): Promise<T> {
  return withLock(id, "sections", () => {
    const sections = getSections(id);
    const out = fn(sections);
    writeJson(fileIn(id, "sections.json"), sections);
    return out;
  });
}

/** Run fn while holding a project lock, so parallel section designers take turns. */
export async function withLock<T>(id: string, name: string, fn: () => T | Promise<T>, staleAfterMs = 10_000): Promise<T> {
  const lock = fileIn(id, `.${name}.lock`);
  for (let waited = 0; ; waited += 50) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      if (waited > staleAfterMs) rmSync(lock, { recursive: true, force: true }); // stale lock from a crashed run
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- images.json

/** Images found on source pages (Kinetic saves the same from its search results). */
export interface CollectedImage {
  id: string;
  sourceId: string;
  url: string;
  kind: "image" | "logo";
  /** The picture's own caption or alt text, when the page gave one. */
  alt?: string;
}
export interface CollectedImages {
  /** Source ids whose pages have been looked at (found images or not). */
  done: string[];
  images: CollectedImage[];
}
export const getCollectedImages = (id: string) => readJson<CollectedImages>(fileIn(id, "images.json")) ?? { done: [], images: [] };
export const saveCollectedImages = (id: string, c: CollectedImages) => writeJson(fileIn(id, "images.json"), c);

export function getSection(id: string, sectionId: string): Section {
  const sections = getSections(id);
  const s = sections.find((x) => x.id === sectionId);
  if (!s) throw new Error(`No section "${sectionId}". Sections: ${sections.map((x) => x.id).join(", ") || "none yet (run narrate)"}`);
  return s;
}

// ---------------------------------------------------------------- script.md

const TAG = /^\[(b\d+)\]\s*/;

export function getScript(id: string): Script | null {
  const file = fileIn(id, "script.md");
  if (!existsSync(file)) return null;
  return parseScript(readFileSync(file, "utf8"));
}

/** Paragraphs are narration beats; "## " lines are headings (never spoken). Untagged beats get ids on save. */
export function parseScript(md: string): Script {
  let title = "";
  const segments: ScriptSegment[] = [];
  const blocks = md
    .replace(/<!--[\s\S]*?-->/g, "")
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter(Boolean);
  let h = 0;
  for (const block of blocks) {
    for (const piece of block.split(/\n(?=#)/)) {
      const line = piece.trim();
      if (/^# /.test(line) && !title) title = line.slice(2).trim();
      else if (/^#{2,} /.test(line)) segments.push({ id: `h${++h}`, kind: "heading", text: line.replace(/^#+\s*/, ""), sourceIds: [] });
      else {
        const m = line.match(TAG);
        const text = line.replace(TAG, "").replace(/\s*\n\s*/g, " ").trim();
        if (text) segments.push({ id: m?.[1] ?? "", kind: "narration", text, sourceIds: extractSourceIds(text) });
      }
    }
  }
  return { title, segments };
}

/** Give untagged beats new ids (after the highest used), and write the script back with its tags. */
export function saveScript(id: string, script: Script): Script {
  let next = Math.max(0, ...script.segments.map((s) => Number(s.id.match(/^b(\d+)$/)?.[1] ?? 0))) + 1;
  const seen = new Set<string>();
  for (const s of script.segments) {
    if (s.kind !== "narration") continue;
    if (!/^b\d+$/.test(s.id) || seen.has(s.id)) s.id = `b${String(next++).padStart(2, "0")}`;
    seen.add(s.id);
  }
  const md = [
    `# ${script.title || "Untitled"}`,
    "",
    ...script.segments.flatMap((s) => (s.kind === "heading" ? [`## ${s.text}`, ""] : [`[${s.id}] ${s.text}`, ""])),
  ].join("\n");
  writeFileSync(fileIn(id, "script.md"), md);
  return script;
}

// ---------------------------------------------------------------- directions.md

export function getDirections(id: string): Array<{ sectionId: string | null; note: string }> {
  const file = fileIn(id, "directions.md");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => /^\s*[-*] /.test(l))
    .map((l) => {
      const text = l.replace(/^\s*[-*] /, "").trim();
      const m = text.match(/^\[(sec\d+)\]\s*/);
      return { sectionId: m?.[1] ?? null, note: text.replace(/^\[(sec\d+)\]\s*/, "") };
    })
    .filter((d) => d.note);
}
