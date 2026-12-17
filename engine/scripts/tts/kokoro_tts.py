"""Local narration with Kokoro (offline), in ElevenLabs' with-timestamps shape.

Usage: python kokoro_tts.py <voice> <speed> <out.wav>   (text on stdin)
Prints {"characters": [...], "character_start_times_seconds": [...], "character_end_times_seconds": [...]}.

The text is cut into clauses at punctuation; each clause is voiced on its own, so clause timing is
exact, and within a clause each word gets time in proportion to its phoneme count.
Model files: KOKORO_MODEL (kokoro-v1.0.onnx) and KOKORO_VOICES (voices-v1.0.bin).
"""
import json, os, re, sys
import numpy as np
import soundfile as sf
from kokoro_onnx import Kokoro

voice, speed, out = sys.argv[1], float(sys.argv[2]), sys.argv[3]
text = sys.stdin.read()
k = Kokoro(os.environ["KOKORO_MODEL"], os.environ["KOKORO_VOICES"])
SR = 24000
SENTENCE_PAUSE, CLAUSE_PAUSE = 0.22, 0.08

# Clauses: runs of text ending in punctuation (keeps every character, so offsets stay exact).
clauses = [(m.start(), m.end()) for m in re.finditer(r"[^.,;:!?\u2014\u2026]+(?:[.,;:!?\u2014\u2026\"'\u201d\u2019)]+|$)", text)]
audio = []
t = 0.0
starts = [None] * len(text)
ends = [None] * len(text)
for ci, (a, b) in enumerate(clauses):
    chunk = text[a:b]
    if not re.search(r"[A-Za-z0-9]", chunk):
        continue
    samples, _ = k.create(chunk.strip(), voice=voice, speed=speed, lang="en-us")
    dur = len(samples) / SR
    words = [(m.start() + a, m.end() + a) for m in re.finditer(r"\S+", chunk)]
    weights = []
    for (ws, we) in words:
        w = re.sub(r"[^A-Za-z0-9']", "", text[ws:we])
        ph = k.tokenizer.phonemize(w, "en-us") if w else ""
        weights.append(max(len(ph.strip()), 1) if w else 0.3)
    total = sum(weights) or 1
    lead = 0.03 * dur
    span = dur - 2 * lead
    wt = t + lead
    for (ws, we), w in zip(words, weights):
        wd = span * w / total
        n = we - ws
        for i in range(ws, we):
            starts[i] = wt + wd * (i - ws) / n
            ends[i] = wt + wd * (i - ws + 1) / n
        wt += wd
    audio.append(samples)
    t += dur
    last = chunk.rstrip()[-1:] if chunk.strip() else ""
    if ci < len(clauses) - 1:
        pause = SENTENCE_PAUSE if last in ".!?\u2026\"'\u201d" else CLAUSE_PAUSE
        audio.append(np.zeros(int(pause * SR), dtype=samples.dtype))
        t += pause

# Fill characters with no timing (spaces, punctuation) from their neighbours.
prev = 0.0
for i in range(len(text)):
    if starts[i] is None:
        starts[i] = prev
        ends[i] = prev
    prev = ends[i]
sf.write(out, np.concatenate(audio), SR)
print(json.dumps({"characters": list(text), "character_start_times_seconds": starts, "character_end_times_seconds": ends}))
