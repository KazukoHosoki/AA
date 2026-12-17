import { MODELS } from "@/mastra/models";

const API = "https://api.elevenlabs.io";

function key() {
  const k = process.env.ELEVENLABS_API_KEY;
  if (!k) throw new Error("ELEVENLABS_API_KEY is not set. Put it in ~/.kinetic/.env (ELEVENLABS_API_KEY=...) or in a .env file in this folder, or use the fake voice.");
  return k;
}

async function call(path: string, init: RequestInit = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    // A FormData body sets its own multipart content-type.
    headers: { "xi-api-key": key(), ...(init.body instanceof FormData ? {} : { "content-type": "application/json" }), ...init.headers },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`ElevenLabs ${res.status}: ${body.slice(0, 300)}`);
  }
  return res;
}

export type VoiceGroup = "yours" | "library" | "default";

export interface Voice {
  id: string;
  name: string;
  /** "yours": created/cloned in this account; "library": added from the voice library or workspace; "default": ElevenLabs premade. */
  group: VoiceGroup;
  category: string | null;
  accent: string | null;
  gender: string | null;
  age: string | null;
  description: string | null;
  useCase: string | null;
  previewUrl: string | null;
  /** Whether the voice is high-quality on the narration model (professional clones are tuned per model). */
  tunedForNarration: boolean;
}

interface ApiVoice {
  voice_id: string;
  name: string;
  category?: string;
  preview_url?: string | null;
  labels?: Record<string, string>;
  description?: string | null;
  is_owner?: boolean;
  high_quality_base_model_ids?: string[];
}

/** All pages of /v2/voices for a query. */
async function allVoices(query: string): Promise<ApiVoice[]> {
  const out: ApiVoice[] = [];
  let token: string | null = null;
  for (let page = 0; page < 20; page++) {
    const q = new URLSearchParams(query);
    q.set("page_size", "100");
    if (token) q.set("next_page_token", token);
    const data = (await (await call(`/v2/voices?${q}`)).json()) as {
      voices: ApiVoice[];
      has_more?: boolean;
      next_page_token?: string | null;
    };
    out.push(...data.voices);
    if (!data.has_more || !data.next_page_token) break;
    token = data.next_page_token;
  }
  return out;
}

const GROUP_ORDER: Record<VoiceGroup, number> = { yours: 0, library: 1, default: 2 };

let voiceCache: { at: number; voices: Voice[] } | undefined;

/**
 * Every voice available to this API key, with the account's own (created or cloned) voices first.
 * Ownership comes from the API (`voice_type=personal`, falling back to `is_owner`), never a name.
 * The account's own voices belong to the Kinetic owner, so they're left out unless `includeOwn`.
 */
export async function listVoices({ includeOwn }: { includeOwn: boolean }): Promise<Voice[]> {
  const voices = await allAccountVoices();
  return includeOwn ? voices : voices.filter((v) => v.group !== "yours");
}

async function allAccountVoices(): Promise<Voice[]> {
  if (voiceCache && Date.now() - voiceCache.at < 5 * 60_000) return voiceCache.voices;
  const [all, personal] = await Promise.all([allVoices(""), allVoices("voice_type=personal").catch(() => [])]);
  const ownedIds = new Set(personal.map((v) => v.voice_id));
  const voices = all
    .map((v): Voice => {
      const owned = ownedIds.has(v.voice_id) || v.is_owner === true;
      const model = owned ? MODELS.ownVoice : MODELS.voice;
      const tuned = v.category === "professional" ? (v.high_quality_base_model_ids ?? []).includes(model) : true;
      return {
        id: v.voice_id,
        name: v.name,
        group: owned ? "yours" : v.category === "premade" ? "default" : "library",
        category: v.category ?? null,
        accent: v.labels?.accent ?? null,
        gender: v.labels?.gender ?? null,
        age: v.labels?.age ?? null,
        description: v.labels?.description ?? v.labels?.descriptive ?? v.description ?? null,
        useCase: v.labels?.use_case ?? null,
        previewUrl: v.preview_url ?? null,
        tunedForNarration: tuned,
      };
    })
    .sort((a, b) => GROUP_ORDER[a.group] - GROUP_ORDER[b.group] || a.name.localeCompare(b.name));
  voiceCache = { at: Date.now(), voices };
  return voices;
}

/** The owner's own voices use their own model; every other voice uses the narration model. */
async function modelFor(voiceId: string): Promise<string> {
  const voices = await allAccountVoices();
  return voices.some((v) => v.id === voiceId && v.group === "yours") ? MODELS.ownVoice : MODELS.voice;
}

export async function speak(voiceId: string, text: string): Promise<ArrayBuffer> {
  const res = await call(`/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`, {
    method: "POST",
    body: JSON.stringify({ text, model_id: await modelFor(voiceId) }),
  });
  return res.arrayBuffer();
}

export interface Alignment {
  characters: string[];
  character_start_times_seconds: number[];
  character_end_times_seconds: number[];
}

/** Models that reject previous_text (seeded with eleven_v3, learned from 400s for others). */
const noStitching = new Set(["eleven_v3"]);

/**
 * Text to speech with per-character timing, which drives video/script synchronisation.
 * Only the previous paragraph is sent as context. Sending the next one (next_text) made the voice
 * sometimes start saying it: a clip would end with a pause and a 0.02-0.1 s scrap of the next
 * paragraph's first word, heard as a vocal chop between beats (about 3% of clips with eleven_v4;
 * in a December 2026 re-voicing test, 4 of 8 such paragraphs did it again with next_text, 0 of 8 without).
 */
export async function speakWithTimestamps(
  voiceId: string,
  text: string,
  context: { previousText?: string } = {},
): Promise<{ audio: Buffer; alignment: Alignment }> {
  const model = await modelFor(voiceId);
  const request = (stitch: boolean) =>
    call(`/v1/text-to-speech/${encodeURIComponent(voiceId)}/with-timestamps?output_format=mp3_44100_128`, {
      method: "POST",
      body: JSON.stringify({
        text,
        model_id: model,
        previous_text: stitch ? context.previousText : undefined,
      }),
    });
  const stitch = !noStitching.has(model) && Boolean(context.previousText);
  const res = await request(stitch).catch((err: Error) => {
    if (!stitch || !/previous_text/.test(err.message)) throw err;
    noStitching.add(model);
    return request(false);
  });
  const data = (await res.json()) as { audio_base64: string; alignment: Alignment | null };
  if (!data.alignment) throw new Error("ElevenLabs returned no timing alignment");
  return { audio: Buffer.from(data.audio_base64, "base64"), alignment: data.alignment };
}

/** A sound effect from a text description, as MP3. Setting the duration is cheaper than letting it choose. */
export async function soundEffect(text: string, durationSeconds: number): Promise<Buffer> {
  const res = await call(`/v1/sound-generation?output_format=mp3_44100_128`, {
    method: "POST",
    body: JSON.stringify({
      text,
      duration_seconds: Math.min(30, Math.max(0.5, durationSeconds)),
      prompt_influence: 0.6,
      model_id: MODELS.soundEffects,
    }),
  });
  return Buffer.from(await res.arrayBuffer());
}

/** One spoken word of a transcript, with its punctuation attached ("projects."), timed in seconds. */
export interface TranscriptWord {
  text: string;
  start: number;
  end: number;
}

/** Whether ElevenLabs accepted `keyterms` (learned from a 4xx that names it). */
let keytermsSupported = true;

/**
 * Speech to text with word timing, for an uploaded voiceover. `keyterms` (names and terms from the
 * script) help it spell those the way the script does.
 */
export async function transcribe(audio: Buffer, filename: string, keyterms: string[] = []): Promise<{ words: TranscriptWord[]; duration: number | null }> {
  const request = (withTerms: boolean) => {
    const form = new FormData();
    form.append("model_id", MODELS.transcription);
    form.append("file", new Blob([new Uint8Array(audio)]), filename);
    form.append("timestamps_granularity", "word");
    form.append("tag_audio_events", "false");
    form.append("diarize", "false");
    if (withTerms) for (const t of keyterms) form.append("keyterms", t);
    return call("/v1/speech-to-text", { method: "POST", body: form });
  };
  const withTerms = keytermsSupported && keyterms.length > 0;
  const res = await request(withTerms).catch((err: Error) => {
    if (!withTerms || !/keyterm/i.test(err.message)) throw err;
    keytermsSupported = false;
    return request(false);
  });
  const data = (await res.json()) as {
    words?: Array<{ text: string; type: string; start?: number | null; end?: number | null }>;
    audio_duration_secs?: number | null;
  };
  const words = (data.words ?? [])
    .filter((w) => w.type === "word" && w.text.trim() && w.start != null && w.end != null)
    .map((w) => ({ text: w.text.trim(), start: w.start!, end: w.end! }));
  return { words, duration: data.audio_duration_secs ?? null };
}
