# Drone Show (`drone-shot`)

An interactive 3D night-sky drone swarm simulator built with HTML5 Canvas, vanilla JavaScript, and a Python/Flask + NumPy/Pillow backend. Watch up to 4,500 glowing drones choreograph a rotating 3D sphere, disperse across the night sky, and converge into custom text names and uploaded portraits over a distant city skyline with twinkling stars and optional fireworks.

## Features

- **Choreographed 3-Stage Show**:
  1. **Sphere** — Drones assemble into a rotating 3D Fibonacci-lattice sphere.
  2. **Disperse** — Drones scatter wide across the 3D sky with subtle motion trails.
  3. **Portrait / Name Formation** — Drones converge smoothly into an uploaded photo (with optional name underneath) or standalone text.
- **Image-to-Drone Pipeline (`POST /api/process-photo`)**:
  - Automatic EXIF orientation handling and resizing.
  - Edge-guarded, border-seeded flood-fill background removal.
  - Difference-of-Gaussians facial detail carving, Sobel edge extraction, and despeckling.
  - Fractional hexagonal lattice sampling fitted to the active drone budget.
  - **Three Visual Styles**:
    - **Portrait Glow** (`sketch`) — Luminance-modulated dot sizes, alphas, bottom fade, and warm amber-to-ivory tones.
    - **Full Colour** (`color`) — Original RGB colors with dark-luminance boost.
    - **Silhouette** (`silhouette`) — High-contrast warm ivory tone/edge silhouette.
  - **Options**: Detail threshold (`10–180`), Drone count (`800–4500`), Remove bg, Oval crop, Invert, and Fireworks.
- **Client-Side Fallback**: Works directly in the browser even without the Python backend (e.g., over `file://`), using a Canvas `ImageData` fallback pipeline.
- **Drag-and-Drop & Shortcuts**: Drop any JPG/PNG image onto the window; press `F` for fullscreen and `H` to toggle the UI controls.

## Project Structure

```text
.
├── index.html        # App layout, canvas, and control panel
├── style.css         # Dark night-sky styling and glassmorphic UI
├── app.js            # 3D-projected Canvas renderer, show sequencer, and JS fallback
├── server.py         # Flask server & NumPy/Pillow image-processing API
├── requirements.txt  # Python dependencies
├── netlify.toml      # Netlify static publish & /api/* proxy config
└── render.yaml       # Render Web Service blueprint for server.py
```

## Getting Started

### Prerequisites

- Python 3.10+ (tested with Python 3.14)
- `flask`, `numpy`, and `pillow`

### Installation & Running

```bash
pip install -r requirements.txt
python server.py
```

By default, the server starts at `http://127.0.0.1:5000` and opens your default browser automatically.

Optional CLI flags for `server.py`:

```bash
python server.py --host 127.0.0.1 --port 5000 --no-open
```

## API

### `POST /api/process-photo`

Multipart form-data parameters:

| Field | Default | Description |
| --- | --- | --- |
| `file` | *(required)* | Uploaded JPG/PNG image |
| `budget` | `2400` | Maximum number of drone target points |
| `style` | `sketch` | `sketch`, `color`, or `silhouette` |
| `detail` | `72` | Detail threshold (`10`–`180`) |
| `remove_bg` | `1` | `1` to enable border-seeded background removal, `0` to disable |
| `oval_crop` | `0` | `1` to apply an elliptical crop mask |
| `invert` | `0` | `1` to invert RGB values before processing |

Returns JSON: `{ "aspect": <float>, "points": [[x, y, r, g, b, alpha, size], ...] }` with normalized `[0, 1]` coordinates.

### `GET /api/health`

Returns `{"status": "ok"}` for backend health checks.

## Deployment (Netlify + Render)

1. **Deploy Backend on Render**:
   - Create a new **Web Service** (or **Blueprint** using `render.yaml`) connected to this GitHub repo.
   - Build Command: `pip install -r requirements.txt`
   - Start Command: `gunicorn server:app --bind 0.0.0.0:$PORT --workers 2 --threads 4 --timeout 60`
   - Health Check Path: `/api/health`
   - Copy your live Render URL (e.g., `https://drone-shot-api.onrender.com`).
2. **Point Netlify Proxy to Render**:
   - Update `YOUR-RENDER-SERVICE.onrender.com` in `netlify.toml` with your Render service URL, then commit and push to `main`.
3. **Deploy Frontend on Netlify**:
   - Import this GitHub repo in Netlify (`Publish directory: .`, empty build command).
   - Requests to `/api/*` will be proxied seamlessly to your Render backend.
