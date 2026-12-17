import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Alignment } from "@/lib/elevenlabs";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../scripts/tts/kokoro_tts.py");

/** A voice id like "local:af_heart@1.15" narrates offline with Kokoro (voice af_heart, speed 1.15). */
export const isLocalVoice = (id: string) => id.startsWith("local:");

/** Offline narration: MP3 plus character timing, the same shape as ElevenLabs' with-timestamps. */
export async function speakLocally(voiceId: string, text: string): Promise<{ audio: Buffer; alignment: Alignment }> {
  const [name, speed = "1.0"] = voiceId.slice("local:".length).split("@");
  const python = process.env.KOKORO_PYTHON ?? "python3";
  const dir = mkdtempSync(path.join(os.tmpdir(), "kokoro-"));
  try {
    const wav = path.join(dir, "out.wav");
    const json = await new Promise<string>((resolve, reject) => {
      const child = execFile(python, [SCRIPT, name, speed, wav], { maxBuffer: 64 << 20 }, (err, stdout, stderr) =>
        err ? reject(new Error(`Local voice failed: ${stderr || err.message}`)) : resolve(stdout),
      );
      child.stdin!.end(text);
    });
    const mp3 = path.join(dir, "out.mp3");
    await new Promise<void>((resolve, reject) =>
      execFile("ffmpeg", ["-y", "-loglevel", "error", "-i", wav, "-ar", "44100", "-b:a", "160k", mp3], (err) => (err ? reject(err) : resolve())),
    );
    return { audio: readFileSync(mp3), alignment: JSON.parse(json.trim().split("\n").pop()!) as Alignment };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
