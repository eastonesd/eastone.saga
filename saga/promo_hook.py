"""帶貨片「爆文版」：商品實拍影片／圖片快剪 ＋ 頂部情境大字 ＋ 底部短字幕 → 直式短片（1080×1920，純 CPU）。

參考 Threads 上 219 萬瀏覽的帶貨串文：畫面一看就懂、開頭就有讓人好奇的一句話、沒有型錄式的規格輪播。
Threads 影片預設靜音播放，所以重點放在畫面和字，聲音是加分項。

畫面一律用商品頁的原圖／原影片，不讓 AI 生成，避免把商品畫錯。
規格 promo/<slug>/spec.json，加上 "style": "hook"：

{
  "style": "hook",
  "name": "商品名稱",
  "hook": "男友已經玩了三個小時還不睡？",        # 頂部大字，整支片都在（也是 Threads 主文）
  "hook_secs": 0,                               # 選填：頂部大字只顯示前幾秒；0＝全程
  "audio": "clip",                              # clip＝保留實拍原音；mute＝靜音；有 assets/bgm/*.mp3 時另外墊配樂
  "shots": [
    {"video": "https://…mp4 或 repo 內路徑", "start": 0, "dur": 3.5, "cap": "底部短字幕（選填）"},
    {"img": "https://…jpg", "dur": 1.6, "cap": "…"}
  ]
}

用法：python -m saga.promo <slug>（spec 有 "style": "hook" 時自動走這裡）
"""
from __future__ import annotations

import hashlib
import json
import re
import subprocess
from pathlib import Path

import requests
from PIL import Image, ImageDraw, ImageFilter

from saga.promo import BG, FPS, GOLD, H, INK, ROOT, W, _duration, _ff, _font, _load, _wrap

# 中文字型沒有彩色表情符號，疊字時拿掉，避免變成方框
EMOJI = re.compile("[\U0001F000-\U0001FAFF☀-➿️‍]+")
MAX_SECS = 20.0


def clean(text: str) -> str:
    return EMOJI.sub("", text or "").strip()


def _fetch(src: str, base: Path, out: Path) -> Path:
    """影片來源：網址就下載，否則當成 repo 內路徑"""
    if not src.startswith("http"):
        p = Path(src)
        return p if p.is_absolute() else base / p
    if not out.exists():
        r = requests.get(src, timeout=120, headers={"User-Agent": "Mozilla/5.0"})
        r.raise_for_status()
        out.write_bytes(r.content)
    return out


def _has_audio(path: Path) -> bool:
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=index",
                        "-of", "csv=p=0", str(path)], capture_output=True, text=True)
    return bool(r.stdout.strip())


def balanced(d: ImageDraw.ImageDraw, text: str, font, width: int, max_lines: int) -> list[str]:
    """換行但讓每行長度接近，避免「……還／不睡？」這種最後一行只剩幾個字"""
    lines = _wrap(d, text, font, width)
    if len(lines) < 2 or "｜" in text:
        return lines[:max_lines]
    n = min(len(lines), max_lines)
    per = -(-len(text) // n)
    out = [text[i:i + per] for i in range(0, len(text), per)]
    return out[:max_lines] if all(d.textlength(x, font=font) <= width for x in out) else lines[:max_lines]


def overlay(hook: str, cap: str) -> Image.Image:
    """透明字卡：頂部情境大字（白字黑底條）＋ 底部短字幕（金字黑邊）"""
    im = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    hook, cap = clean(hook), clean(cap)
    if hook:
        f = _font(76)
        lines = balanced(d, hook, f, W - 180, 3)
        h = len(lines) * 100 + 56
        y0 = 150
        d.rounded_rectangle((60, y0, W - 60, y0 + h), radius=34, fill=(0, 0, 0, 175))
        y = y0 + 28
        for ln in lines:
            tw = d.textlength(ln, font=f)
            d.text(((W - tw) / 2, y), ln, font=f, fill=INK)
            y += 100
    if cap:
        f = _font(66)
        lines = balanced(d, cap, f, W - 160, 2)
        y = 1560 if len(lines) == 1 else 1490
        for ln in lines:
            tw = d.textlength(ln, font=f)
            d.text(((W - tw) / 2, y), ln, font=f, fill=GOLD, stroke_width=6, stroke_fill=(0, 0, 0))
            y += 88
    return im


def _still(img: Image.Image) -> Image.Image:
    """圖片版面：模糊鋪底 → 原圖等比置中（不裁切、不變形）"""
    bg = img.resize((W, int(W * img.height / img.width))).resize((W, H)).filter(ImageFilter.GaussianBlur(48))
    bg = Image.blend(bg, Image.new("RGB", (W, H), BG), 0.6)
    s = min(W / img.width, (H - 520) / img.height)
    pic = img.resize((int(img.width * s), int(img.height * s)), Image.LANCZOS)
    bg.paste(pic, ((W - pic.width) // 2, (H - pic.height) // 2 + 40))
    return bg


# 影片版面：直式素材直接鋪滿；橫式或方形素材用模糊鋪底、原片置中，不裁掉商品
FIT = (f"split[a][b];[a]scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},boxblur=30:3,"
       f"eq=brightness=-0.18[bg];[b]scale={W}:{H}:force_original_aspect_ratio=decrease[fg];"
       f"[bg][fg]overlay=(W-w)/2:(H-h)/2")


def _shot(i: int, sc: dict, hook: str, base: Path, out: Path, keep_audio: bool) -> tuple[Path, float]:
    dur = float(sc.get("dur", 2.0))
    ov = out / f"o{i}.png"
    overlay(hook, sc.get("cap", "")).save(ov)
    clip = out / f"s{i}.mp4"
    audio_args: list[str]
    if sc.get("video"):
        src = _fetch(sc["video"], base, out / f"src{i}{Path(sc['video']).suffix or '.mp4'}")
        start = float(sc.get("start", 0))
        has_a = keep_audio and _has_audio(src)
        a_in = "[0:a]aresample=44100,aformat=channel_layouts=stereo[a]" if has_a else \
               "anullsrc=r=44100:cl=stereo[a]"
        _ff("-ss", f"{start:.2f}", "-t", f"{dur:.2f}", "-i", str(src), "-i", str(ov),
            "-filter_complex", f"[0:v]{FIT},fps={FPS}[v0];[v0][1:v]overlay=0:0,format=yuv420p[v];{a_in}",
            "-map", "[v]", "-map", "[a]", "-t", f"{dur:.2f}",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-c:a", "aac", "-b:a", "128k", str(clip))
    else:
        still = out / f"p{i}.png"
        _still(_load(sc["img"], base)).save(still)
        n = round(dur * FPS)
        # 圖片快速推近 8%，比舊版的 4% 更有動感
        _ff("-loop", "1", "-i", str(still), "-i", str(ov), "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo",
            "-filter_complex",
            f"[0:v]scale={W * 2}:{H * 2},zoompan=z='1+0.08*on/{n}':x='(iw-iw/zoom)/2':y='(ih-ih/zoom)/2'"
            f":d={n}:s={W}x{H}:fps={FPS}[v0];[v0][1:v]overlay=0:0,format=yuv420p[v]",
            "-map", "[v]", "-map", "2:a", "-frames:v", str(n), "-t", f"{dur:.2f}",
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-c:a", "aac", "-b:a", "128k", str(clip))
    return clip, dur


def build(slug: str, spec: dict) -> Path:
    base = ROOT / "promo" / slug
    out = base / "out"
    out.mkdir(parents=True, exist_ok=True)
    shots = spec["shots"]
    if not shots:
        raise ValueError("spec.shots 是空的")
    total = sum(float(s.get("dur", 2.0)) for s in shots)
    if total > MAX_SECS:
        raise ValueError(f"總長 {total:.1f} 秒，超過 {MAX_SECS:.0f} 秒；爆文版要短")
    hook = spec.get("hook", "")
    hook_secs = float(spec.get("hook_secs", 0))
    keep_audio = spec.get("audio", "clip") == "clip"

    clips, t = [], 0.0
    for i, sc in enumerate(shots):
        shown = hook if (not hook_secs or t < hook_secs) else ""
        print(f"・第 {i + 1} 鏡：{sc.get('cap') or ('影片' if sc.get('video') else '圖片')}（{sc.get('dur', 2.0)} 秒）", flush=True)
        clip, d = _shot(i, sc, shown, base, out, keep_audio)
        clips.append(clip)
        t += d

    (out / "list.txt").write_text("".join(f"file '{c.name}'\n" for c in clips))
    joined = out / "joined.mp4"
    _ff("-f", "concat", "-safe", "0", "-i", str(out / "list.txt"), "-c:v", "copy", "-c:a", "aac", str(joined))

    final = out / f"{slug}.mp4"
    bgms = sorted((ROOT / "assets" / "bgm").glob("*.mp3"))
    fade = max(t - 0.8, 0)
    if bgms:
        pick = bgms[int(hashlib.md5(slug.encode()).hexdigest(), 16) % len(bgms)]
        print(f"・配樂：{pick.name}", flush=True)
        _ff("-i", str(joined), "-stream_loop", "-1", "-i", str(pick), "-filter_complex",
            f"[1:a]volume=0.5,afade=t=out:st={fade:.2f}:d=0.8[m];[0:a][m]amix=inputs=2:duration=first:normalize=0[a]",
            "-map", "0:v", "-map", "[a]", "-c:v", "copy", "-c:a", "aac", "-b:a", "160k",
            "-t", f"{t:.2f}", "-movflags", "+faststart", str(final))
    else:
        _ff("-i", str(joined), "-c", "copy", "-movflags", "+faststart", str(final))

    # 封面：第一鏡的第一格（已含頂部大字）
    _ff("-i", str(clips[0]), "-frames:v", "1", "-q:v", "2", str(out / "cover.jpg"))
    print(f"✓ 完成 {final}（{_duration(final):.1f} 秒）", flush=True)
    return final


def load_spec(slug: str) -> dict:
    return json.loads((ROOT / "promo" / slug / "spec.json").read_text(encoding="utf-8"))
