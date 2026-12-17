/**
 * Burned-in captions for a studio export: short word groups timed to the narration, the word being
 * spoken in the accent colour. Drawn with Canvas in the same headless Chromium the renders use
 * (this FFmpeg build has no text filters), then laid over the video as one image track.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { getBrowser } from "@/video/browser";
import { ffmpeg } from "@/video/ffmpeg";
import { FORMAT_SIZE } from "@/lib/video-format";
import type { Narration, StudioProject } from "./store.mjs";

const MAX_WORDS = 3;
const MAX_CHARS = 18;
/** How long a group stays up after its last word, when nothing follows straight away. */
const HOLD = 0.35;

interface Word { text: string; start: number; end: number }

function groups(narration: Narration): Word[][] {
  const out: Word[][] = [];
  for (const seg of narration.segments) {
    let cur: Word[] = [];
    for (const w of seg.words) {
      const text = w.text.replace(/[.,;:]+$/, "");
      // A citation typed with a bracket missing ("[[s1]") isn't stripped before voicing; it's silent, so never caption it.
      if (!text || /^\[+s\d+\]*$/.test(text)) continue;
      const word = { text, start: seg.start + w.start, end: Math.min(seg.end, seg.start + w.end) };
      const chars = cur.reduce((n, x) => n + x.text.length + 1, 0) + text.length;
      if (cur.length && (cur.length >= MAX_WORDS || chars > MAX_CHARS)) (out.push(cur), (cur = []));
      cur.push(word);
      if (/[.,;:?!]$/.test(w.text)) (out.push(cur), (cur = []));
    }
    if (cur.length) out.push(cur);
  }
  return out;
}

/** Adds captions to `input`, writing `output`. Vertical videos sit them in the lower middle, clear of the platform's buttons. */
export async function burnCaptions(project: StudioProject, narration: Narration, input: string, output: string) {
  const { width, height } = FORMAT_SIZE[project.format];
  const vertical = project.format === "vertical";
  const boxH = Math.round(width * (vertical ? 0.16 : 0.1));
  const fontSize = Math.round(width * (vertical ? 0.064 : 0.034));
  // Vertical: the card's bottom sits ~320px above the frame's bottom, just above where Shorts/Reels/TikTok draw the title and channel,
  // and low enough to stay under the content (designs keep key content above y≈1420).
  const top = vertical ? height - 320 - boxH + Math.round(boxH * 0.15) : Math.round(height * 0.84 - boxH / 2);
  const font = project.style?.font ?? "Inter";
  // The caption card follows the video's background: a light card with dark words on light videos,
  // a dark card with light words on dark ones. The word being spoken sits on an accent-coloured chip.
  const lum = (hex: string) => {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
    if (!m) return 0.5;
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const light = lum(project.style?.colors.background ?? "#000000") > 0.4;
  const accent = project.style?.colors.accent ?? "#26D4C8";
  const text = project.style?.colors.text;
  const ink = text && (light ? lum(text) < 0.2 : lum(text) > 0.5) ? text : light ? "#1b1b18" : "#ffffff";
  const card = light ? "rgba(255,255,255,0.96)" : "rgba(12,12,16,0.82)";
  // Dark or white words on the chip, whichever contrasts more (WCAG ratio). Mid-bright accents like
  // Amazon orange read far better with dark words, which a plain luminance cut-off got wrong.
  const onAccent = (lum(accent) + 0.05) / 0.05 >= 1.05 / (lum(accent) + 0.05) ? "#111111" : "#ffffff";

  // One frame per spoken word, plus blanks for the silences.
  const frames: Array<{ words: string[]; on: number; start: number; end: number }> = [];
  const gs = groups(narration);
  gs.forEach((g, gi) => {
    const next = gs[gi + 1]?.[0].start ?? narration.totalDuration;
    const groupEnd = Math.min(next, g[g.length - 1].end + HOLD);
    g.forEach((w, k) => frames.push({ words: g.map((x) => x.text), on: k, start: w.start, end: k < g.length - 1 ? g[k + 1].start : groupEnd }));
  });

  const dir = mkdtempSync(path.join(os.tmpdir(), "kinetic-captions-"));
  try {
    const browser = await getBrowser();
    const page = await browser.newPage({ viewport: { width, height: boxH }, deviceScaleFactor: 1 });
    const fam = encodeURIComponent(font).replace(/%20/g, "+");
    // Not every family has an 800 weight (Space Grotesk stops at 700); asking for one it lacks fails and drops to a default font.
    let weight = 800;
    for (const w of [800, 700, 600, 400]) {
      const ok = await fetch(`https://fonts.googleapis.com/css2?family=${fam}:wght@${w}&display=block`, { headers: { "User-Agent": "Mozilla/5.0 Chrome/120" } }).then((r) => r.ok, () => false);
      if (ok) { weight = w; break; }
    }
    await page.setContent(`<html><head><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=${fam}:wght@${weight}&display=block"></head><body style="margin:0;background:transparent"><canvas id="c" width="${width}" height="${boxH}"></canvas></body></html>`);
    await page.evaluate(`document.fonts.load('${weight} ${fontSize}px "${font}"').then(() => document.fonts.ready)`);

    const draw = async (words: string[], on: number) =>
      (await page.evaluate(
        ({ words, on, width, boxH, fontSize, font, accent, ink, weight, light, card, onAccent }) => {
          const c = document.getElementById("c") as HTMLCanvasElement;
          const ctx = c.getContext("2d")!;
          ctx.clearRect(0, 0, width, boxH);
          if (!words.length) return c.toDataURL("image/png");
          ctx.font = `${weight} ${fontSize}px "${font}"`;
          ctx.textBaseline = "middle";
          const space = fontSize * 0.28;
          const widths = words.map((w) => ctx.measureText(w).width);
          let x = (width - widths.reduce((a, b) => a + b, 0) - space * (words.length - 1)) / 2;
          const y = boxH / 2;
          const total = widths.reduce((a, b) => a + b, 0) + space * (words.length - 1);
          const padX = fontSize * 0.5, padY = fontSize * 0.4;
          // Card, with a soft shadow so it lifts off busy frames.
          ctx.save();
          ctx.shadowColor = light ? "rgba(40,30,10,0.18)" : "rgba(0,0,0,0.5)";
          ctx.shadowBlur = fontSize * 0.5;
          ctx.shadowOffsetY = fontSize * 0.08;
          ctx.fillStyle = card;
          ctx.beginPath();
          ctx.roundRect(x - padX, y - fontSize / 2 - padY, total + padX * 2, fontSize + padY * 2, fontSize * 0.42);
          ctx.fill();
          ctx.restore();
          words.forEach((w, k) => {
            if (k === on) {
              const cx = fontSize * 0.16, cy = fontSize * 0.14;
              ctx.fillStyle = accent;
              ctx.beginPath();
              ctx.roundRect(x - cx, y - fontSize / 2 - cy, widths[k] + cx * 2, fontSize + cy * 2, fontSize * 0.22);
              ctx.fill();
            }
            ctx.fillStyle = k === on ? onAccent : ink;
            ctx.fillText(w, x, y + fontSize * 0.04);
            x += widths[k] + space;
          });
          return c.toDataURL("image/png");
        },
        { words, on, width, boxH, fontSize, font, accent, ink, weight, light, card, onAccent },
      )) as string;

    const write = (name: string, url: string) => writeFileSync(path.join(dir, name), Buffer.from(url.split(",")[1], "base64"));
    write("blank.png", await draw([], 0));
    const list: string[] = [];
    const entry = (name: string, d: number) => d > 0.001 && list.push(`file '${path.join(dir, name)}'`, `duration ${d.toFixed(3)}`);
    let t = 0;
    for (const [i, f] of frames.entries()) {
      entry("blank.png", f.start - t);
      const name = `w${i}.png`;
      write(name, await draw(f.words, f.on));
      entry(name, f.end - f.start);
      t = f.end;
    }
    entry("blank.png", narration.totalDuration - t + 1);
    list.push(`file '${path.join(dir, "blank.png")}'`);
    await page.close();
    writeFileSync(path.join(dir, "list.txt"), list.join("\n"));

    await ffmpeg([
      "-i", input,
      "-f", "concat", "-safe", "0", "-i", path.join(dir, "list.txt"),
      "-filter_complex", `[1:v]format=rgba,fps=30[cap];[0:v][cap]overlay=0:${top}:eof_action=pass:shortest=0[v]`,
      "-map", "[v]", "-map", "0:a?",
      "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p",
      "-c:a", "copy", "-movflags", "+faststart",
      output,
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
