"""Flask backend for the Drone Show web application.

Processes uploaded JPG/PNG photos with NumPy + Pillow (EXIF transpose,
border-seeded edge-guarded background removal, Difference-of-Gaussians facial
feature carving, Sobel contour extraction, despeckling, and fractional
hexagonal lattice sampling) so portraits render cleanly as drone formations.
"""

from __future__ import annotations

import argparse
import io
import threading
import webbrowser
from collections import deque
from pathlib import Path

import numpy as np
from flask import Flask, jsonify, request, send_from_directory
from PIL import Image, ImageFilter, ImageOps

BASE_DIR = Path(__file__).resolve().parent
app = Flask(__name__, static_folder=str(BASE_DIR), static_url_path="")


def _compute_bg_mask_small(
    rgb: np.ndarray,
    alpha: np.ndarray,
    grad: np.ndarray,
) -> np.ndarray:
    """Segment smooth outer backgrounds via edge-guarded border flood-fill."""
    h, w = alpha.shape
    bg = np.zeros((h, w), dtype=bool)

    if np.mean(alpha < 40) > 0.04:
        bg[alpha < 40] = True
        return bg

    visited = np.zeros((h, w), dtype=bool)
    seed_rgb = np.zeros((h, w, 3), dtype=np.float32)
    q: deque[tuple[int, int]] = deque()

    def seed(x: int, y: int) -> None:
        if visited[y, x] or alpha[y, x] < 40:
            return
        visited[y, x] = True
        bg[y, x] = True
        seed_rgb[y, x] = rgb[y, x]
        q.append((x, y))

    for x in range(w):
        seed(x, 0)
    side_limit = int(h * 0.90)
    for y in range(side_limit):
        seed(0, y)
        seed(w - 1, y)

    edge_stop = 10.5
    step_limit = 15.0
    seed_limit = 62.0

    while q:
        x, y = q.popleft()
        r0, g0, b0 = rgb[y, x]
        sr, sg, sb = seed_rgb[y, x]

        for nx, ny in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)):
            if nx < 0 or nx >= w or ny < 0 or ny >= h or visited[ny, nx]:
                continue
            if alpha[ny, nx] < 40:
                visited[ny, nx] = True
                bg[ny, nx] = True
                continue
            if grad[ny, nx] > edge_stop:
                continue

            nr, ng, nb = rgb[ny, nx]
            step_dist = abs(nr - r0) + abs(ng - g0) + abs(nb - b0)
            seed_dist = abs(nr - sr) + abs(ng - sg) + abs(nb - sb)
            if step_dist < step_limit and seed_dist < seed_limit:
                visited[ny, nx] = True
                bg[ny, nx] = True
                seed_rgb[ny, nx] = (sr, sg, sb)
                q.append((nx, ny))

    marked_ratio = float(np.mean(bg))
    if marked_ratio > 0.92 or marked_ratio < 0.02:
        bg.fill(False)
    return bg


def _compute_bg_mask(im_rgba: Image.Image, invert: bool) -> np.ndarray:
    """Compute background mask on a fast working thumbnail and upscale."""
    iw, ih = im_rgba.size
    bg_max = 180
    scale = min(bg_max / iw, bg_max / ih, 1.0)
    bw = max(24, int(round(iw * scale)))
    bh = max(24, int(round(ih * scale)))
    small = im_rgba.resize((bw, bh), Image.Resampling.BILINEAR)
    arr = np.asarray(small, dtype=np.float32)
    rgb = 255.0 - arr[..., :3] if invert else arr[..., :3]
    alpha = arr[..., 3]
    lum = 0.299 * rgb[..., 0] + 0.587 * rgb[..., 1] + 0.114 * rgb[..., 2]
    pad = np.pad(lum, 1, mode="edge")
    gx = -pad[:-2, :-2] + pad[:-2, 2:] - 2 * pad[1:-1, :-2] + 2 * pad[1:-1, 2:] - pad[2:, :-2] + pad[2:, 2:]
    gy = -pad[:-2, :-2] - 2 * pad[:-2, 1:-1] - pad[:-2, 2:] + pad[2:, :-2] + 2 * pad[2:, 1:-1] + pad[2:, 2:]
    grad = np.hypot(gx, gy) * 0.26

    small_mask = _compute_bg_mask_small(rgb, alpha, grad)
    if (bw, bh) == (iw, ih):
        return small_mask
    mask_img = Image.fromarray((small_mask.astype(np.uint8) * 255)).resize((iw, ih), Image.Resampling.NEAREST)
    return np.asarray(mask_img) > 127


def _despeckle(mask: np.ndarray, min_neighbors: int = 2) -> np.ndarray:
    """Remove isolated single/tiny noise pixels while preserving lines and planes."""
    p = np.pad(mask.astype(np.uint8), 1, mode="constant")
    nbrs = (
        p[:-2, :-2] + p[:-2, 1:-1] + p[:-2, 2:]
        + p[1:-1, :-2] + p[1:-1, 2:]
        + p[2:, :-2] + p[2:, 1:-1] + p[2:, 2:]
    )
    return mask & (nbrs >= min_neighbors)


def _sample_hex_points(
    mask: np.ndarray,
    colors: np.ndarray,
    alphas: np.ndarray,
    sizes: np.ndarray,
    budget: int,
) -> list[list[float]]:
    """Sample kept pixels onto a crisp fractional hexagonal dot lattice."""
    h, w = mask.shape
    budget = max(50, int(budget))

    def collect(dy: float) -> list[list[float]]:
        dx = max(1.8, dy * 1.12)
        ys = np.round(np.arange(0, h, dy)).astype(int)
        ys = ys[ys < h]
        xs_even = np.round(np.arange(0, w, dx)).astype(int)
        xs_odd = np.round(np.arange(dx * 0.5, w, dx)).astype(int)
        xs_even = xs_even[xs_even < w]
        xs_odd = xs_odd[xs_odd < w]

        pts: list[list[float]] = []
        for row_idx, y in enumerate(ys):
            xs = xs_odd if (row_idx & 1) else xs_even
            if len(xs) == 0:
                continue
            kept_xs = xs[mask[y, xs]]
            for x in kept_xs:
                r, g, b = colors[y, x]
                a = alphas[y, x]
                sz = sizes[y, x]
                pts.append(
                    [
                        round(float(x) / w, 4),
                        round(float(y) / h, 4),
                        int(r),
                        int(g),
                        int(b),
                        round(float(a), 3),
                        round(float(sz), 2),
                    ]
                )
        return pts

    lo, hi = 4.5, 28.0
    finest = collect(lo)
    if len(finest) <= budget:
        return finest

    best_pts = collect(hi)
    if len(best_pts) > budget:
        step = len(best_pts) / budget
        return [best_pts[int(i * step)] for i in range(budget)]

    for _ in range(14):
        mid = (lo + hi) * 0.5
        pts = collect(mid)
        if len(pts) <= budget:
            best_pts = pts
            hi = mid
        else:
            lo = mid
    return best_pts


def process_photo(
    raw_bytes: bytes,
    budget: int = 2400,
    style: str = "sketch",
    detail: int = 72,
    remove_bg: bool = True,
    oval_crop: bool = False,
    invert: bool = False,
) -> dict:
    """Convert uploaded JPG/PNG bytes into normalized drone target points."""
    im = ImageOps.exif_transpose(Image.open(io.BytesIO(raw_bytes))).convert("RGBA")
    max_dim = 520
    scale = min(max_dim / im.width, max_dim / im.height, 1.0)
    iw = max(24, int(round(im.width * scale)))
    ih = max(24, int(round(im.height * scale)))
    if (iw, ih) != im.size:
        im = im.resize((iw, ih), Image.Resampling.LANCZOS)

    rgba = np.asarray(im, dtype=np.float32)
    rgb = 255.0 - rgba[..., :3] if invert else rgba[..., :3]
    alpha = rgba[..., 3]
    lum = 0.299 * rgb[..., 0] + 0.587 * rgb[..., 1] + 0.114 * rgb[..., 2]

    lum_u8 = Image.fromarray(np.clip(lum, 0, 255).astype(np.uint8))
    g_tiny = np.asarray(lum_u8.filter(ImageFilter.GaussianBlur(0.8)), dtype=np.float32)
    g_wide = np.asarray(lum_u8.filter(ImageFilter.GaussianBlur(6.0)), dtype=np.float32)

    pad = np.pad(g_tiny, 1, mode="edge")
    gx = -pad[:-2, :-2] + pad[:-2, 2:] - 2 * pad[1:-1, :-2] + 2 * pad[1:-1, 2:] - pad[2:, :-2] + pad[2:, 2:]
    gy = -pad[:-2, :-2] - 2 * pad[:-2, 1:-1] - pad[:-2, 2:] + pad[2:, :-2] + 2 * pad[2:, 1:-1] + pad[2:, 2:]
    grad = np.hypot(gx, gy) * 0.26

    bg_mask = _compute_bg_mask(im, invert) if remove_bg else np.zeros((ih, iw), dtype=bool)
    fg = (~bg_mask) & (alpha >= 40)

    if oval_crop:
        yy, xx = np.ogrid[:ih, :iw]
        nx = (xx - iw * 0.5) / (iw * 0.44)
        ny = (yy - ih * 0.46) / (ih * 0.46)
        fg = fg & ((nx * nx + ny * ny) <= 1.0)

    if not np.any(fg):
        return {"aspect": round(iw / ih, 4), "points": []}

    # Gentle unsharp enhancement preserves 3D nose/cheek shading while carving eyes/mouth/hair strands
    enhanced = np.clip(g_tiny + 0.65 * (g_tiny - g_wide), 0.0, 255.0)
    fg_vals = enhanced[fg]
    p4, p96 = np.percentile(fg_vals, [4, 96])
    span = max(32.0, float(p96 - p4))
    ln = np.clip((enhanced - p4) / span, 0.0, 1.0)

    out_colors = np.zeros((ih, iw, 3), dtype=np.float32)
    out_alphas = np.ones((ih, iw), dtype=np.float32)
    out_sizes = np.full((ih, iw), 1.45, dtype=np.float32)

    if style == "sketch":
        # Continuous luminance-modulated dot size & warmth (exact halftone depth of the video)
        edge_boost = np.clip((grad - 14.0) / 48.0, 0.0, 1.0) * 0.38
        val = np.clip(np.maximum(ln, edge_boost), 0.0, 1.0)

        cut = float(np.clip(0.28 - (detail - 72.0) / 210.0, 0.05, 0.55))
        keep = _despeckle(fg & (val > cut), min_neighbors=1)

        t = np.clip((val - cut) / max(0.15, 1.0 - cut), 0.0, 1.0)
        out_sizes = 0.72 + np.power(t, 0.88) * 1.38
        out_alphas = 0.44 + np.power(t, 0.72) * 0.54

        # Subtle bottom taper so shoulders/hair fade gently into the sky
        fade_rows = max(8, int(ih * 0.08))
        out_alphas[-fade_rows:, :] *= np.linspace(1.0, 0.45, fade_rows, dtype=np.float32)[:, None]

        # Shadow dots warm amber (240,168,114) -> highlight dots warm ivory (255,232,204)
        out_colors[..., 0] = 240.0 + t * 15.0
        out_colors[..., 1] = 168.0 + t * 64.0
        out_colors[..., 2] = 114.0 + t * 90.0

    elif style == "silhouette":
        tone_cut = max(0.06, min(0.72, 0.56 - detail / 280.0))
        keep = _despeckle(fg & ((ln >= tone_cut) | (grad > 22.0)), min_neighbors=2)
        out_colors[..., 0] = 255
        out_colors[..., 1] = 224
        out_colors[..., 2] = 186
        out_alphas.fill(0.96)

    else:
        min_lum = max(0.0, (90.0 - detail) * 0.35)
        keep = fg & ((lum >= min_lum) | (grad > 20.0))
        floor = np.where(lum < 32.0, (32.0 - lum) * 0.55, 0.0)
        out_colors = np.clip(rgb + floor[..., None], 0.0, 255.0)
        out_alphas = np.clip(alpha / 255.0, 0.45, 1.0)

    points = _sample_hex_points(keep, out_colors, out_alphas, out_sizes, budget)
    return {"aspect": round(iw / ih, 4), "points": points}


@app.route("/")
def index():
    return send_from_directory(str(BASE_DIR), "index.html")


@app.route("/api/health")
def api_health():
    return jsonify({"status": "ok"})


@app.route("/api/process-photo", methods=["POST"])
def api_process_photo():
    file = request.files.get("file")
    if not file:
        return jsonify({"error": "No photo file provided"}), 400

    try:
        raw = file.read()
        budget = int(request.form.get("budget", 2400))
        style = request.form.get("style", "sketch")
        detail = int(request.form.get("detail", 72))
        remove_bg = request.form.get("remove_bg", "1") == "1"
        oval_crop = request.form.get("oval_crop", "0") == "1"
        invert = request.form.get("invert", "0") == "1"
        result = process_photo(
            raw,
            budget=budget,
            style=style,
            detail=detail,
            remove_bg=remove_bg,
            oval_crop=oval_crop,
            invert=invert,
        )
        return jsonify(result)
    except Exception as exc:
        return jsonify({"error": str(exc)}), 400


def main() -> None:
    parser = argparse.ArgumentParser(description="Run the Drone Show web server.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=5000)
    parser.add_argument("--no-open", action="store_true", help="Do not auto-open browser")
    args = parser.parse_args()

    url = f"http://{args.host}:{args.port}"
    print(f"Drone Show running at {url}")
    if not args.no_open:
        threading.Timer(0.7, lambda: webbrowser.open(url)).start()
    app.run(host=args.host, port=args.port, debug=False)


if __name__ == "__main__":
    main()
