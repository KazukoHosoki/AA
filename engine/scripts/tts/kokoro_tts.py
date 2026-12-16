"""
Local narration with Kokoro (kokoro-onnx), for when there is no ElevenLabs key.

Reads JSON on stdin:
  {"model": ".../kokoro-v1.0.onnx", "voices": ".../voices-v1.0.bin", "voice": "af_heart",
   "speed": 1.0, "say": {"word": "how to say it"}, "items": [{"text": "...", "out": "x.wav"}]}
Writes JSON on stdout: one {"duration": s, "words": [[start, end], ...]} per item, with one
[start, end] per whitespace-separated word of the item's text.

The model must report durations (the model-files-v1.1 export does); each word gets the times of
its own phonemes, found by lining its phonemes up with the spoken stream.
"""
import json
import re
import sys

import soundfile as sf
from kokoro_onnx import Kokoro

req = json.load(sys.stdin)
k = Kokoro(req["model"], req["voices"])
if not k.has_timings:
    sys.exit("This Kokoro model reports no durations: use the model-files-v1.1 export.")
lang = req.get("lang", "en-us")
say = {key.lower(): v for key, v in (req.get("say") or {}).items()}


def tts_form(token: str) -> str:
    core = re.sub(r"^[^\w$]+|[^\w%]+$", "", token)
    lead = token[: token.find(core)] if core else ""
    trail = token[token.find(core) + len(core):] if core else token
    if core.lower() in say:
        return lead + say[core.lower()] + trail
    return token


# Stress marks and punctuation carry no time of a word's own (punctuation holds the pause after it).
STRESS = set("ˈˌ.,;:!?—–-…\"“”()'")


def align(a, b):
    """For each item of a, the index of the item of b it lines up with (or None)."""
    n, m = len(a), len(b)
    INF = 10**9
    # cost table with backtracking; substitutions cost 1, gaps cost 1
    prev = list(range(m + 1))
    back = [[0] * (m + 1) for _ in range(n + 1)]
    for j in range(1, m + 1):
        back[0][j] = 2
    for i in range(1, n + 1):
        cur = [i] + [INF] * m
        back[i][0] = 1
        ai = a[i - 1]
        for j in range(1, m + 1):
            d = prev[j - 1] + (0 if ai == b[j - 1] else 1)
            u = prev[j] + 1
            l = cur[j - 1] + 1
            if d <= u and d <= l:
                cur[j], back[i][j] = d, 0
            elif u <= l:
                cur[j], back[i][j] = u, 1
            else:
                cur[j], back[i][j] = l, 2
        prev = cur
    out = [None] * n
    i, j = n, m
    while i > 0 and j > 0:
        mv = back[i][j]
        if mv == 0:
            out[i - 1] = j - 1
            i, j = i - 1, j - 1
        elif mv == 1:
            i -= 1
        else:
            j -= 1
    return out


out = []
for item in req["items"]:
    tokens = item["text"].split()
    forms = [tts_form(t) for t in tokens]
    text = " ".join(forms)
    audio, sr, timings = k.create_timed(text, voice=req["voice"], speed=req.get("speed", 1.0), lang=lang)
    sf.write(item["out"], audio, sr)
    dur = len(audio) / sr

    # Line each word's own phonemes up with the timed phoneme stream (edit-distance alignment,
    # ignoring spaces and stress marks), so words the model ran together still get their own times.
    stream = [t for t in timings if t.phoneme.strip() and t.phoneme not in STRESS]
    seq_b = [t.phoneme for t in stream]
    seq_a, owner = [], []
    for wi, f in enumerate(forms):
        for ch in k.tokenizer.phonemize(f, lang):
            if ch.strip() and ch not in STRESS:
                seq_a.append(ch)
                owner.append(wi)
    match = align(seq_a, seq_b)
    words = [None] * len(forms)
    for ia, ib in enumerate(match):
        if ib is None:
            continue
        wi = owner[ia]
        a, b = stream[ib].start, stream[ib].end
        words[wi] = [a, b] if words[wi] is None else [min(words[wi][0], a), max(words[wi][1], b)]
    # Words with no matched phonemes sit between their neighbours.
    for wi in range(len(words)):
        if words[wi] is None:
            prev = next((words[j][1] for j in range(wi - 1, -1, -1) if words[j]), 0.0)
            words[wi] = [prev, prev]
    for wi in range(1, len(words)):
        if words[wi][0] < words[wi - 1][1]:
            words[wi][0] = words[wi - 1][1]
            words[wi][1] = max(words[wi][1], words[wi][0])
    out.append({"duration": dur, "words": [[round(a, 3), round(b, 3)] for a, b in words]})

json.dump(out, sys.stdout)
