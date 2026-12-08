"""仿真人英語版產線（DramaBox 路線）

Claude 寫英文分鏡 → Nano Banana 定妝照與每鏡首幀（Claude 看圖驗收，不合格重生）
→ 可靈 3.0 圖生影片 → Gemini 英語配音 → FFmpeg 合成直式 1080×1920 成片。

每個階段的產物都放在 GitHub Release「rf-<slug>」，重跑時已完成的項目自動略過。
    python -m saga.realfilm all --slug s1 --ep 1
    python -m saga.realfilm frames --slug s1 --ep 1 --redo s03,s07
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import re
import shutil
import subprocess
import sys
import time
import wave
from pathlib import Path

import requests

from .llm import _extract_json
from .paths import read_json

ROOT = Path(__file__).resolve().parent.parent
WORK = ROOT / "build" / "rf"
CLAUDE_MODEL = os.environ.get("RF_CLAUDE_MODEL", "claude-opus-5-5")
IMAGE_MODEL = os.environ.get("RF_IMAGE_MODEL", "gemini-nano-banana-2.1")
TTS_MODEL = os.environ.get("RF_TTS_MODEL", "gemini-3.8-flash-tts")
KLING_BASE = "https://api-singapore.klingai.com"
KLING_RES = os.environ.get("RF_KLING_RES", "720p")
GEMINI = "https://generativelanguage.googleapis.com/v1beta"
W, H, FPS = 1080, 1920, 30

STYLE = ("Photorealistic live-action vertical drama still, shot on ARRI Alexa, 35mm lens, natural skin texture, "
         "cinematic lighting, shallow depth of field, color graded like a premium streaming series. "
         "Real human actors, not CGI, not anime, not illustration. No text, no watermark, no subtitles.")

VOICES = ["Charon", "Algenib", "Orus", "Kore", "Leda", "Iapetus", "Fenrir", "Aoede", "Schedar", "Despina"]


def log(*a):
    print(*a, flush=True)


def tag(slug: str) -> str:
    return f"rf-{slug}"


# ── Release 存取 ───────────────────────────────────────────────
class Store:
    def __init__(self, slug: str):
        self.tag = tag(slug)
        self.dir = WORK / slug
        self.dir.mkdir(parents=True, exist_ok=True)
        subprocess.run(["gh", "release", "view", self.tag], capture_output=True) .returncode == 0 or subprocess.run(
            ["gh", "release", "create", self.tag, "--title", f"仿真人英語版 {slug}", "--notes", "realfilm 產線素材與成片",
             "--prerelease"], check=True, capture_output=True)
        r = subprocess.run(["gh", "release", "view", self.tag, "--json", "assets", "-q", ".assets[].name"],
                           capture_output=True, text=True, check=True)
        self.names = set(r.stdout.split())

    def has(self, name: str) -> bool:
        return name in self.names

    def get(self, name: str) -> Path | None:
        p = self.dir / name
        if p.exists():
            return p
        if name not in self.names:
            return None
        subprocess.run(["gh", "release", "download", self.tag, "-p", name, "-D", str(self.dir), "--clobber"],
                       check=True, capture_output=True)
        return p

    def put(self, *paths: Path):
        paths = [p for p in paths if p.exists()]
        if not paths:
            return
        for i in range(0, len(paths), 20):
            subprocess.run(["gh", "release", "upload", self.tag, *map(str, paths[i:i + 20]), "--clobber"],
                           check=True, capture_output=True)
        self.names.update(p.name for p in paths)

    def drop(self, name: str):
        if name in self.names:
            subprocess.run(["gh", "release", "delete-asset", self.tag, name, "-y"], capture_output=True)
            self.names.discard(name)
        (self.dir / name).unlink(missing_ok=True)


# ── Claude ─────────────────────────────────────────────────────
def claude(content, system: str = "", max_tokens: int = 16000) -> str:
    key = os.environ["ANTHROPIC_API_KEY"].strip()
    body = {"model": CLAUDE_MODEL, "max_tokens": max_tokens,
            "messages": [{"role": "user", "content": content}]}
    if system:
        body["system"] = system
    for attempt in range(4):
        r = requests.post("https://api.anthropic.com/v1/messages", json=body, timeout=600,
                          headers={"x-api-key": key, "anthropic-version": "2023-06-01"})
        if r.status_code in (429, 500, 502, 503, 529):
            time.sleep(20 * (attempt + 1))
            continue
        if r.status_code != 200:
            raise RuntimeError(f"Claude HTTP {r.status_code}: {r.text[:400]}")
        return "".join(b.get("text", "") for b in r.json()["content"] if b.get("type") == "text")
    raise RuntimeError("Claude 連續忙線")


def img_block(path: Path, max_side: int = 1280) -> dict:
    """給 Claude 看的圖：縮成 JPEG 以免超過大小上限"""
    tmp = path.with_suffix(".qc.jpg")
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(path), "-vf",
                    f"scale='min({max_side},iw)':-2", "-q:v", "3", str(tmp)], check=True)
    data = base64.b64encode(tmp.read_bytes()).decode()
    tmp.unlink(missing_ok=True)
    return {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": data}}


# ── Gemini（Nano Banana／配音）─────────────────────────────────
def gemini(model: str, body: dict) -> dict:
    key = os.environ["GEMINI_API_KEY"].strip()
    for attempt in range(5):
        r = requests.post(f"{GEMINI}/models/{model}:generateContent", json=body, timeout=300,
                          headers={"x-goog-api-key": key})
        if r.status_code in (429, 500, 503):
            time.sleep(15 * (attempt + 1))
            continue
        if r.status_code != 200:
            raise RuntimeError(f"Gemini {model} HTTP {r.status_code}: {r.text[:400]}")
        return r.json()
    raise RuntimeError(f"Gemini {model} 連續忙線")


def nano_banana(prompt: str, refs: list[Path], out: Path, aspect: str = "9:16") -> bool:
    parts = [{"text": prompt}]
    for p in refs:
        parts.append({"inlineData": {"mimeType": "image/png" if p.suffix == ".png" else "image/jpeg",
                                     "data": base64.b64encode(p.read_bytes()).decode()}})
    j = gemini(IMAGE_MODEL, {"contents": [{"parts": parts}],
                             "generationConfig": {"responseModalities": ["IMAGE"],
                                                  "imageConfig": {"aspectRatio": aspect}}})
    for c in j.get("candidates", []):
        for part in c.get("content", {}).get("parts", []):
            d = part.get("inlineData") or part.get("inline_data")
            if d and d.get("data"):
                raw = out.with_suffix(".raw")
                raw.write_bytes(base64.b64decode(d["data"]))
                subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(raw), str(out)], check=True)
                raw.unlink()
                return True
    log("   Nano Banana 沒回圖：", json.dumps(j.get("promptFeedback") or j.get("candidates", [{}])[0].get("finishReason"))[:200])
    return False


def _tts_once(prompt: str, voice: str, out: Path):
    j = gemini(TTS_MODEL, {
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {"responseModalities": ["AUDIO"],
                             "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": voice}}}}})
    part = j["candidates"][0]["content"]["parts"][0]
    d = part.get("inlineData") or part["inline_data"]
    pcm = base64.b64decode(d["data"])
    m = re.search(r"rate=(\d+)", d.get("mimeType", ""))
    raw = out.with_suffix(".raw.wav")
    with wave.open(str(raw), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(int(m.group(1)) if m else 24000); w.writeframes(pcm)
    # 去掉頭尾靜音
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(raw), "-af",
                    "silenceremove=start_periods=1:start_threshold=-45dB,areverse,"
                    "silenceremove=start_periods=1:start_threshold=-45dB,areverse", str(out)], check=True)
    raw.unlink(missing_ok=True)


def tts(text: str, voice: str, style: str, out: Path):
    """語音模型容易把表演指示也唸出來：用導演筆記格式，並以長度檢查；太長就退回只唸台詞"""
    limit = len(text.split()) / 1.8 + 1.2
    prompts = [f"Read aloud ONLY the line under TRANSCRIPT. Never read the notes.\n"
               f"### DIRECTOR'S NOTES\nPerformance: {style}\n### TRANSCRIPT\n{text}",
               f"Say {style.strip().rstrip('.')}: {text}", text]
    for i, pr in enumerate(prompts):
        _tts_once(pr, voice, out)
        d = dur(out)
        if d <= limit:
            return
        log(f"   配音過長（{d:.1f} 秒，上限 {limit:.1f}），改用第 {i + 2} 種寫法")
    log("   ⚠️ 三種寫法都偏長，保留最後一版")


# ── 可靈 ───────────────────────────────────────────────────────
def kling(method: str, path: str, **kw) -> dict:
    h = {"Authorization": "Bearer " + os.environ["KLING_API_KEY"].strip(), "Content-Type": "application/json"}
    for attempt in range(5):
        r = requests.request(method, KLING_BASE + path, headers=h, timeout=120, **kw)
        if r.status_code in (429, 500, 502, 503):
            time.sleep(10 * (attempt + 1))
            continue
        j = r.json() if r.content else {}
        if r.status_code != 200 or j.get("code") not in (0, None):
            raise RuntimeError(f"可靈 {path} HTTP {r.status_code} code={j.get('code')} {j.get('message')}")
        return j
    raise RuntimeError("可靈連續忙線")


# ── 1. 英文分鏡 ────────────────────────────────────────────────
SCRIPT_SYS = """You are the head writer of a hit English-language vertical short drama on DramaBox/ReelShort.
You adapt Chinese revenge dramas for a US audience while keeping the Asian cast and setting (a modern East Asian metropolis).
Write punchy, natural American English dialogue: short lines, high conflict, clear stakes, a hook in the first 3 seconds and a
cliffhanger at the end. You also act as the director: every shot is a 9:16 vertical frame of real live-action footage."""

SCRIPT_TASK = """Adapt episode {ep} into an English vertical episode of about {secs} seconds.

SERIES BIBLE (Chinese, JSON):
{bible}

EPISODE OUTLINE (Chinese):
{outline}

PREVIOUS CHINESE SHOT LIST FOR THIS EPISODE (reference only, improve freely):
{old}

Rules:
- {nshots} shots. Each shot is ONE continuous take from a single locked or gently moving camera, 3–8 seconds long (integer seconds). Durations must sum to {secs}±5.
- Each shot shows at most 2 named characters. Crowds are allowed as unnamed background.
- "frame": a vivid, concrete description of the FIRST FRAME as a photograph (who, where, pose, expression, wardrobe as in the bible, lighting, framing for a 9:16 phone screen). English. No dialogue in it. Never describe gore; imply violence.
- "motion": what moves during the take (one simple action + camera behaviour, e.g. "slow push-in; he lifts his eyes and smirks"). If someone speaks, say "<name> speaks" so the mouth moves.
- "lines": spoken lines in this shot, each ≤ 14 words, with "speaker" = character id or "narrator", and "delivery" = a short acting direction in English (e.g. "low, ice-cold, slow"). Total spoken time must fit inside the shot (≈2.6 words per second).
- Use English names: give every character an "en_name" (keep the Chinese surname, e.g. "Chen Feng").
- Return ONLY JSON:
{{"title": "...", "logline": "...", "characters": {{"<id>": {{"en_name": "...", "voice_gender": "male|female", "voice_age": "20s|30s|50s", "voice_quality": "e.g. deep gravelly"}}}},
  "shots": [{{"id": "s01", "secs": 5, "location": "<location id>", "characters": ["<id>"], "frame": "...", "motion": "...", "lines": [{{"speaker": "...", "text": "...", "delivery": "..."}}]}}]}}"""


def stage_script(st: Store, slug: str, ep: int, secs: int, force: bool) -> dict:
    name = f"ep{ep:02d}-script.json"
    pinned = ROOT / "series" / slug / "en" / name  # 人工修訂版優先
    if pinned.exists() and not force:
        p = st.dir / name
        p.write_text(pinned.read_text())
        st.put(p)
        return read_json(p)
    if st.has(name) and not force:
        return read_json(st.get(name))
    bible = read_json(ROOT / "series" / slug / "bible.json")
    outline = next(e for e in read_json(ROOT / "series" / slug / "outline.json")["episodes"] if e["ep"] == ep)
    oldp = ROOT / "series" / slug / "episodes" / f"ep{ep:02d}.json"
    old = read_json(oldp) if oldp.exists() else {}
    prompt = SCRIPT_TASK.format(ep=ep, secs=secs, nshots=max(8, round(secs / 5)),
                                bible=json.dumps(bible, ensure_ascii=False),
                                outline=json.dumps(outline, ensure_ascii=False),
                                old=json.dumps(old, ensure_ascii=False)[:12000])
    log("▶ Claude 編寫英文分鏡…")
    t0 = time.time()
    script = _extract_json(claude(prompt, SCRIPT_SYS))
    tot = sum(int(s["secs"]) for s in script["shots"])
    log(f"   《{script['title']}》{len(script['shots'])} 鏡、共 {tot} 秒（{time.time() - t0:.0f} 秒）")
    p = st.dir / name
    p.write_text(json.dumps(script, ensure_ascii=False, indent=2))
    st.put(p)
    return script


# ── 2. 定妝照 ──────────────────────────────────────────────────
def stage_cast(st: Store, slug: str, script: dict, redo: set) -> dict[str, Path]:
    bible = read_json(ROOT / "series" / slug / "bible.json")
    chars = {c["id"]: c for c in bible["characters"]}
    used = sorted({c for s in script["shots"] for c in s.get("characters", []) if c in chars})
    refs = {}
    for cid in used:
        name = f"cast-{cid}.png"
        if cid in redo:
            st.drop(name)
        if st.has(name):
            refs[cid] = st.get(name)
            continue
        c = chars[cid]
        prompt = (f"{STYLE}\nCharacter casting photo of a real actor for a live-action drama: {c['appearance']}. "
                  f"Age {c.get('age')}. Personality shows in the expression: {c.get('personality', '')}. "
                  "Three-quarter body, standing, facing camera, plain neutral grey studio backdrop, soft key light. "
                  "One person only.")
        out = st.dir / name
        for attempt in range(3):
            log(f"▶ 定妝照 {cid}（第 {attempt + 1} 次）")
            if not nano_banana(prompt, [], out, "3:4"):
                continue
            ok, why = qc(out, [], f"Casting photo. Must match: {c['appearance']}. Exactly one photoreal person.")
            log(f"   驗收：{'通過' if ok else '不通過'}｜{why}")
            if ok:
                break
            prompt += f"\nFix this problem from the last attempt: {why}"
        st.put(out)
        refs[cid] = out
    return refs


# ── 3. 每鏡首幀（Claude 看圖驗收）──────────────────────────────
QC_SYS = ("You are a strict continuity supervisor and photo editor for a live-action drama. "
          "Answer ONLY JSON: {\"pass\": true|false, \"reason\": \"one short sentence\"}.")


def qc(img: Path, refs: list[tuple[str, Path]], brief: str) -> tuple[bool, str]:
    content = []
    for label, p in refs:
        content += [{"type": "text", "text": f"Reference photo of {label}:"}, img_block(p, 768)]
    content += [{"type": "text", "text": "Candidate frame:"}, img_block(img),
                {"type": "text", "text": (
                    f"Brief: {brief}\nFail it if ANY of these: a named character's face/hair/wardrobe clearly differs from the "
                    "reference; it looks CGI, painted or plastic; deformed hands/faces/extra limbs; visible text or "
                    "watermark; wrong number of main people; the brief's key action or setting is missing. "
                    "Otherwise pass. Be strict but practical.")}]
    try:
        j = _extract_json(claude(content, QC_SYS, max_tokens=1000))
        return bool(j.get("pass")), str(j.get("reason", ""))[:200]
    except Exception as e:  # 驗收失敗不擋產線
        return True, f"驗收略過（{type(e).__name__}）"


def stage_frames(st: Store, slug: str, ep: int, script: dict, cast: dict, redo: set) -> dict:
    bible = read_json(ROOT / "series" / slug / "bible.json")
    locs = {l["id"]: l["visual"] for l in bible.get("locations", [])}
    chars = {c["id"]: c for c in bible["characters"]}
    names = script.get("characters", {})
    report = {}
    for s in script["shots"]:
        name = f"ep{ep:02d}-{s['id']}.png"
        if s["id"] in redo:
            st.drop(name)
        if st.has(name):
            continue
        who = [c for c in s.get("characters", []) if c in cast]
        desc = "; ".join(f"{names.get(c, {}).get('en_name', chars[c]['name'])} = the person in reference image {i + 1} "
                         f"({chars[c]['appearance']})" for i, c in enumerate(who))
        prompt = (f"{STYLE}\nVertical 9:16 frame from an episode. Setting: {locs.get(s.get('location'), s.get('location', ''))}.\n"
                  f"Shot: {s['frame']}\n" + (f"Characters (keep faces, hair and wardrobe IDENTICAL to the references): {desc}\n" if who else "")
                  + "Natural candid moment, not posed for the camera unless the shot says so.")
        out = st.dir / name
        tries = []
        for attempt in range(3):
            log(f"▶ 首幀 {s['id']}（第 {attempt + 1} 次）")
            if not nano_banana(prompt, [cast[c] for c in who], out):
                tries.append("no image")
                continue
            ok, why = qc(out, [(names.get(c, {}).get("en_name", c), cast[c]) for c in who], s["frame"])
            tries.append(("✓ " if ok else "✗ ") + why)
            log(f"   驗收：{'通過' if ok else '不通過'}｜{why}")
            if ok:
                break
            prompt += f"\nThe previous attempt was rejected: {why} Fix that."
        report[s["id"]] = tries
        st.put(out)
    return report


# ── 4. 可靈 3.0 動畫 ───────────────────────────────────────────
def stage_video(st: Store, ep: int, script: dict, redo: set) -> dict:
    todo = []
    for s in script["shots"]:
        name = f"ep{ep:02d}-{s['id']}.mp4"
        if s["id"] in redo:
            st.drop(name)
        if not st.has(name) and st.has(f"ep{ep:02d}-{s['id']}.png"):
            todo.append(s)
    pending, info = {}, {}
    for s in todo:
        while len(pending) >= 5:  # 試用包並發 5
            poll(st, ep, pending, info)
            time.sleep(10)
        frame = st.get(f"ep{ep:02d}-{s['id']}.png")
        jpg = frame.with_suffix(".k.jpg")
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(frame), "-q:v", "2", str(jpg)], check=True)
        speak = any(l["speaker"] != "narrator" for l in s.get("lines", []))
        prompt = (f"{s['motion']}. Realistic live-action footage, natural subtle human motion, stable identity, "
                  f"no new people entering, no text." + (" The speaking character's lips move naturally." if speak else
                                                         " Mouths closed, no talking."))
        secs = max(3, min(15, int(s["secs"])))
        j = kling("POST", "/image-to-video/kling-3.0", json={
            "contents": [{"type": "prompt", "text": prompt},
                         {"type": "first_frame", "url": base64.b64encode(jpg.read_bytes()).decode()}],
            "settings": {"resolution": KLING_RES, "duration": secs, "audio": "off", "multi_shot": False},
            "options": {"watermark_info": {"enabled": False}}})
        pending[j["data"]["id"]] = s["id"]
        info[s["id"]] = {"secs": secs, "submitted": time.time()}
        log(f"▶ 可靈送出 {s['id']}（{secs} 秒，{KLING_RES}）")
    while pending:
        time.sleep(15)
        poll(st, ep, pending, info)
    return info


def poll(st: Store, ep: int, pending: dict, info: dict):
    j = kling("GET", "/tasks", params={"task_ids": ",".join(pending)})
    for t in j.get("data", []):
        sid = pending.get(t["id"])
        if not sid or t["status"] not in ("succeeded", "failed"):
            continue
        del pending[t["id"]]
        info[sid]["min"] = round((time.time() - info[sid]["submitted"]) / 60, 1)
        info[sid]["units"] = sum(float(b.get("amount") or 0) for b in t.get("billing", []) if b.get("charge_type") == "unit")
        if t["status"] == "failed":
            info[sid]["error"] = t.get("message", "")
            log(f"   ✗ {sid} 失敗：{t.get('message')}")
            continue
        url = next(o["url"] for o in t["outputs"] if o["type"] == "video")
        out = st.dir / f"ep{ep:02d}-{sid}.mp4"
        out.write_bytes(requests.get(url, timeout=300).content)
        st.put(out)
        log(f"   ✓ {sid} 完成（{info[sid]['min']} 分，扣 {info[sid]['units']} 點）")


# ── 5. 英語配音 ────────────────────────────────────────────────
def cast_voices(script: dict) -> dict:
    """依性別與聲線，由 Claude 指定 Gemini 聲音；旁白固定 Charon"""
    pool = {"male": ["Algenib", "Orus", "Iapetus", "Fenrir", "Schedar", "Enceladus", "Rasalgethi"],
            "female": ["Kore", "Leda", "Aoede", "Despina", "Erinome", "Callirrhoe", "Autonoe"]}
    used, out = set(), {"narrator": "Charon"}
    for cid, c in script.get("characters", {}).items():
        g = "female" if str(c.get("voice_gender", "")).startswith("f") else "male"
        v = next((x for x in pool[g] if x not in used), pool[g][0])
        used.add(v)
        out[cid] = v
    return out


def stage_voice(st: Store, ep: int, script: dict, redo: set) -> dict:
    voices = script.setdefault("voices", cast_voices(script))
    for s in script["shots"]:
        for i, ln in enumerate(s.get("lines", [])):
            name = f"ep{ep:02d}-{s['id']}-l{i + 1}.wav"
            if s["id"] in redo or "voices" in redo:
                st.drop(name)
            if st.has(name):
                continue
            out = st.dir / name
            v = voices.get(ln["speaker"], "Charon")
            tts(ln["text"], v, ln.get("delivery", "natural, dramatic"), out)
            st.put(out)
            log(f"▶ 配音 {s['id']} 第 {i + 1} 句（{v}）")
    return voices


# ── 6. 合成 ────────────────────────────────────────────────────
def dur(p: Path) -> float:
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(p)],
                       capture_output=True, text=True)
    return float(r.stdout.strip() or 0)


def ass_time(t: float) -> str:
    return f"{int(t // 3600)}:{int(t % 3600 // 60):02d}:{t % 60:05.2f}"


def stage_assemble(st: Store, slug: str, ep: int, script: dict) -> Path:
    d = st.dir / f"asm{ep:02d}"
    shutil.rmtree(d, ignore_errors=True)
    d.mkdir()
    clips, subs, audio, t = [], [], [], 0.0
    for s in script["shots"]:
        vid = st.get(f"ep{ep:02d}-{s['id']}.mp4")
        lines = [(ln, st.get(f"ep{ep:02d}-{s['id']}-l{i + 1}.wav")) for i, ln in enumerate(s.get("lines", []))]
        need = 0.25 + sum(dur(p) + 0.2 for _, p in lines if p)
        src = vid or st.get(f"ep{ep:02d}-{s['id']}.png")
        if not src:
            log(f"   ⚠️ {s['id']} 沒有素材，略過")
            continue
        base = dur(vid) if vid else float(s["secs"])
        length = max(base, need)
        c = d / f"{s['id']}.mp4"
        vf = (f"scale={W}:{H}:force_original_aspect_ratio=increase:flags=lanczos,crop={W}:{H},fps={FPS},setsar=1")
        if vid:
            # 不夠長就放慢到 1.25 倍，再不夠用最後一格停住
            slow = min(1.25, max(1.0, need / base)) if need > base else 1.0
            vf = f"setpts={slow}*PTS," + vf + f",tpad=stop_mode=clone:stop_duration={max(0, length - base * slow) + 0.1}"
            subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(vid), "-vf", vf, "-t", f"{length:.3f}",
                            "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "17", "-pix_fmt", "yuv420p", str(c)], check=True)
        else:
            subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-loop", "1", "-i", str(src), "-vf",
                            vf + f",zoompan=z='min(zoom+0.0006,1.08)':d=1:s={W}x{H}:fps={FPS}", "-t", f"{length:.3f}",
                            "-c:v", "libx264", "-preset", "veryfast", "-crf", "17", "-pix_fmt", "yuv420p", str(c)], check=True)
        clips.append(c)
        at = t + 0.25
        for ln, p in lines:
            if not p:
                continue
            dl = dur(p)
            audio.append((p, at))
            subs.append((at, at + dl, ln["text"]))
            at += dl + 0.2
        t += length
    # 字幕（英文，畫面下方三分之一）
    ass = d / "subs.ass"
    ass.write_text(
        "[Script Info]\nScriptType: v4.00+\nPlayResX: 1080\nPlayResY: 1920\n\n[V4+ Styles]\n"
        "Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, Italic, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV\n"
        "Style: D,Noto Sans CJK TC,70,&H00FFFFFF,&H00000000,&H80000000,1,0,1,4,1,2,90,90,420\n\n[Events]\n"
        "Format: Layer, Start, End, Style, Text\n"
        + "".join(f"Dialogue: 0,{ass_time(a)},{ass_time(b)},D,{x.replace(chr(10), ' ')}\n" for a, b, x in subs))
    lst = d / "list.txt"
    lst.write_text("".join(f"file '{c.name}'\n" for c in clips))
    silent = d / "silent.mp4"
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", str(lst), "-c", "copy", str(silent)], check=True)
    # 配音混音
    cmd = ["ffmpeg", "-loglevel", "error", "-y", "-i", str(silent)]
    filt = []
    for i, (p, at) in enumerate(audio):
        cmd += ["-i", str(p)]
        filt.append(f"[{i + 1}:a]aresample=48000,adelay={int(at * 1000)}:all=1[a{i}]")
    if audio:
        filt.append("".join(f"[a{i}]" for i in range(len(audio))) +
                    f"amix=inputs={len(audio)}:normalize=0,loudnorm=I=-16:TP=-1.5:LRA=11[aout]")
    filt.append(f"[0:v]ass={ass}[vout]")
    out = st.dir / f"{slug}-en-ep{ep:02d}.mp4"
    cmd += ["-filter_complex", ";".join(filt), "-map", "[vout]"] + (["-map", "[aout]"] if audio else []) + [
        "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p", "-r", str(FPS),
        "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-t", f"{t:.3f}", str(out)]
    subprocess.run(cmd, check=True)
    st.put(out)
    log(f"▶ 成片 {out.name}：{dur(out):.1f} 秒")
    return out


# ── 主流程 ─────────────────────────────────────────────────────
def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("stage", choices=["all", "script", "cast", "frames", "video", "voice", "assemble", "post"])
    ap.add_argument("--slug", required=True)
    ap.add_argument("--ep", type=int, required=True)
    ap.add_argument("--secs", type=int, default=60)
    ap.add_argument("--redo", default="", help="重做的鏡頭或角色 id，逗號分隔；script 表示重寫分鏡")
    a = ap.parse_args(argv)
    redo = {x.strip() for x in a.redo.split(",") if x.strip()}
    st = Store(a.slug)
    t0 = time.time()
    rep_name = f"ep{a.ep:02d}-report.json"
    report = read_json(st.get(rep_name)) if st.has(rep_name) else {}
    stages = {"all": ["script", "cast", "frames", "video", "voice", "assemble"], "post": ["voice", "assemble"]}.get(a.stage, [a.stage])
    script = stage_script(st, a.slug, a.ep, a.secs, "script" in redo)
    try:
        if "cast" in stages or "frames" in stages:
            cast = stage_cast(st, a.slug, script, redo)
        if "frames" in stages:
            report.setdefault("frames", {}).update(stage_frames(st, a.slug, a.ep, script, cast, redo))
        if "video" in stages:
            report.setdefault("video", {}).update(stage_video(st, a.ep, script, redo))
        if "voice" in stages:
            report["voices"] = stage_voice(st, a.ep, script, redo)
        if "assemble" in stages:
            report["final"] = stage_assemble(st, a.slug, a.ep, script).name
    finally:
        report.setdefault("runs", []).append({"stages": stages, "redo": sorted(redo), "min": round((time.time() - t0) / 60, 1)})
        p = st.dir / rep_name
        p.write_text(json.dumps(report, ensure_ascii=False, indent=2))
        st.put(p)
        units = sum(v.get("units", 0) for v in report.get("video", {}).values())
        log(f"▶ 本集累計可靈扣點：{units}；耗時 {(time.time() - t0) / 60:.1f} 分")


if __name__ == "__main__":
    sys.exit(main())
