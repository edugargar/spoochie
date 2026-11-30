"""The spoochie logo, a pixel sprite of the real dog: a scruffy cream coat, ginger ears
out to the sides with the tips dropping, a big speckled pink-brown nose, the tip of the
tongue out, and the sunglasses. Drawn at 64x64 and lit in 3D (key light top left, a
teal rim light bounced off the tile, occlusion where muzzle and ears meet the head),
quantized to short colour ramps with ordered dithering. Deterministic: same seed, same
pixels. From the repository root:

    python3 docs/media/logo.py            writes docs/spoochie.png (512x512) and docs/spoochie.svg
    python3 docs/media/logo.py eyes       the variant with his own eyes, to /tmp

Needs numpy and Pillow.
"""
import math, sys
import numpy as np
from PIL import Image

N, SCALE = 64, 8
import os
MODE = sys.argv[1] if len(sys.argv) > 1 else "glasses"
DOCS = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
BASE = os.path.join(DOCS, "spoochie") if MODE == "glasses" else "/tmp/spoochie-eyes"

def hexes(*h): return [tuple(int(x[i:i + 2], 16) for i in (1, 3, 5)) for x in h]

RAMP = {
    "bg":     hexes("#082f2a", "#0c3f38", "#105046", "#156255", "#1b7566", "#218a78", "#2ba08b", "#4cc0a8"),
    "fur":    hexes("#4a3320", "#6e4f32", "#93714c", "#b69369", "#cfb084", "#e2c89d", "#efdcb8", "#f8ecd2", "#fffaee"),
    "ear":    hexes("#3a1a0b", "#5e2d14", "#86441f", "#ab5d2c", "#c9783d", "#dd9455", "#ebb174"),
    "muzzle": hexes("#7d6450", "#a08770", "#c2aa90", "#dccab0", "#ede1cb", "#f8f1e3", "#fffdf6"),
    "nose":   hexes("#1e0e0e", "#3a1d1c", "#5c302d", "#7e4842", "#9d6258", "#bb8274", "#d9a69a"),
    "lip":    hexes("#120909", "#22120f", "#3a221c"),
    "frame":  hexes("#040508", "#0b0d13", "#161a23", "#232936", "#363e50", "#56607a"),
    "lens":   hexes("#05070c", "#0b1020", "#121c36", "#1a2d52", "#24456f", "#2f6688", "#4a93a8", "#8fd0d6", "#e8fbff"),
    "tongue": hexes("#6a1f30", "#9a3249", "#c44d65", "#e47185", "#f99aab", "#ffc6cf"),
    "eye":    hexes("#0a0605", "#2a1407", "#55290c", "#814313", "#a8621f", "#c98436", "#fff8ea"),
}

BAYER = np.array([[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]]) / 16.0 - 0.5
L = np.array([-0.55, -0.65, 0.52]); L /= np.linalg.norm(L)
RIM = np.array([0.7, 0.45, 0.25]); RIM /= np.linalg.norm(RIM)

rng = np.random.default_rng(11)
def smooth_noise(axis_bias):
    a = rng.normal(0, 1, (N, N))
    for _ in range(2):
        a = (a + np.roll(a, 1, axis_bias) + np.roll(a, -1, axis_bias)) / 3
    return a / a.std()
strand = smooth_noise(0)          # hair running down
wire = rng.normal(0, 1, (N, N))   # wiry coat: per pixel, unsmoothed
fluff = smooth_noise(1) * 0.6 + rng.normal(0, 1, (N, N)) * 0.4

ys, xs = np.mgrid[0:N, 0:N] + 0.5
mat = np.full((N, N), "", dtype=object)
val = np.zeros((N, N))
rim_px = np.zeros((N, N), bool)

def ellipse(cx, cy, rx, ry, rot=0.0, fuzz=0.0):
    c, s = math.cos(rot), math.sin(rot)
    dx, dy = xs - cx, ys - cy
    u = (dx * c + dy * s) / rx
    v = (-dx * s + dy * c) / ry
    d2 = u * u + v * v
    nz = np.sqrt(np.clip(1 - d2, 0, 1))
    n = np.stack([u * c - v * s, u * s + v * c, nz * 1.15], -1)
    n /= np.linalg.norm(n, axis=-1, keepdims=True) + 1e-9
    return d2 + fuzz * fluff <= 1, n, d2, u, v

def rrect(x0, y0, x1, y1, r):
    cx = np.clip(xs, x0 + r, x1 - r); cy = np.clip(ys, y0 + r, y1 - r)
    return (xs - cx) ** 2 + (ys - cy) ** 2 <= r * r

def shade(n, amb=0.2):
    lam = np.clip((n * L).sum(-1), 0, 1)
    spec = np.clip((n * np.array([-0.3, -0.5, 0.81])).sum(-1), 0, 1) ** 18
    r = np.clip(1 - n[..., 2], 0, 1) ** 2.2 * np.clip((n * RIM).sum(-1), 0, 1)
    return amb + 0.82 * lam, spec, r

def put(mask, m, v):
    mat[mask] = m
    val[mask] = v[mask] if hasattr(v, "shape") else v

# --- tile ---
tile = rrect(2, 2, 61.99, 61.99, 11)
vt = 0.78 - (ys - 2) / 60 * 0.55 + 0.22 * np.exp(-(((xs - 32) / 22) ** 2 + ((ys - 30) / 20) ** 2))
edge = tile & ~rrect(3, 3, 60.99, 60.99, 10)
vt = np.where(edge, 0.45 + 0.6 * np.clip(((64 - xs) + (64 - ys)) / 64 - 0.5, -1, 1), vt)
put(tile, "bg", vt)
sh = ellipse(32.5, 52, 19, 6.5)[0]
val[sh & tile] -= 0.22

# --- ears: on the sides, pointing out, the tips dropping forward ---
for side in (-1, 1):
    m, n, d2, u, v = ellipse(32 + side * 16.0, 20.5, 4.8, 7.4, rot=side * 0.82, fuzz=0.05)
    s_, sp, r = shade(n, amb=0.26)
    ev = s_ * 0.9 + 0.08 * strand + r * 0.25
    ev = np.where((v > 0.15), ev - 0.2, ev)            # the underside, in shadow
    put(m, "ear", ev)
    tm_, tn_, *_ = ellipse(32 + side * 21.6, 19.6, 2.8, 3.0, rot=side * 0.4)
    s_, sp, r = shade(tn_, amb=0.16)
    put(tm_, "ear", s_ * 0.75 + 0.06 * strand)          # the flopped tip
    crease = ellipse(32 + side * 20.0, 17.8, 2.2, 0.9, rot=side * 0.9)[0] & m
    val[crease] += 0.3
# --- head: wide, scruffy cheeks ---
hm, hn, hd2, hu, hv = ellipse(32, 31.5, 16.8, 14.0, fuzz=0.06)
s, sp, r = shade(hn)
vh = s * 0.88 + 0.1 + 0.08 * strand + 0.04 * wire + r * 0.3
put(hm, "fur", vh)
rim_px |= hm & (r > 0.2)
# cheek flares: wiry tufts sticking out at the sides
for side in (-1, 1):
    cm, cn, *_ = ellipse(32 + side * 10.5, 38.0, 9.0, 8.0, fuzz=0.14)
    s, sp, r = shade(cn, amb=0.25)
    put(cm & ~hm, "fur", s * 0.85 + 0.08 + 0.05 * wire + 0.06 * strand + r * 0.3)
    hm |= cm

# --- muzzle and beard ---
mm, mn, md2, mu, mv = ellipse(32, 41.0, 11.0, 7.4, fuzz=0.06)
s, sp, r = shade(mn, amb=0.32)
put(mm, "muzzle", s * 0.92 + 0.08 * wire + r * 0.3)
ring = hm & ~mm & ellipse(32, 41.0, 12.2, 8.6)[0]
val[ring] -= 0.2
beard = ellipse(32, 47.2, 10.5, 3.4, fuzz=0.3)[0] & ~mm
put(beard & tile, "muzzle", 0.5 + 0.08 * wire)

# --- eyebrows: scruffy tufts over the eyes ---
for side in (-1, 1):
    bm = ellipse(32 + side * 7.0, 23.2, 4.2, 1.6, rot=side * -0.25, fuzz=0.5)[0]
    put(bm & hm, "fur", 0.92 + 0.06 * wire)

# --- nose: big, speckled pink-brown, glossy ---
nm, nn, *_ = ellipse(32, 38.0, 5.6, 3.8)
s, sp, r = shade(nn, amb=0.25)
nv = s * 0.75 + sp * 1.8
speck = (rng.random((N, N)) < 0.22) & nm
nv = np.where(speck, nv - 0.35, nv)
put(nm, "nose", nv)
for x in (30, 33):                          # nostrils
    mat[39, x] = "nose"; val[39, x] = 0.0
mat[39, 31] = "nose"; val[39, 31] = 0.12
mat[40:43, 32] = "lip"; val[40:43, 32] = 0.4

# --- mouth: dark lips, the tongue tip out ---
for x in range(27, 38):
    d = abs(x - 32)
    y = 43.2 + (0.0 if d < 3 else -(d - 3) * 0.35) + (0.6 if d < 2 else 0)
    mat[int(round(y)), x] = "lip"; val[int(round(y)), x] = 0.3
tm, tn, *_ = ellipse(32, 44.6, 2.7, 2.4)
tm &= ys > 43.6
s, sp, r = shade(tn, amb=0.4)
put(tm, "tongue", s + sp)

# --- eyes or sunglasses ---
if MODE == "eyes":
    for side in (-1, 1):
        cx = 32 + side * 6.8
        em, en, ed2, eu, ev_ = ellipse(cx, 28.2, 2.9, 2.5)
        iris = 0.55 - 0.35 * np.clip(ev_, -1, 1) - 0.25 * ed2
        put(em, "eye", iris)
        pm = ellipse(cx + 0.2, 28.4, 1.3, 1.3)[0]
        put(pm, "eye", 0.0)
        mat[27, int(cx) - 1] = "eye"; val[27, int(cx) - 1] = 0.99   # catchlight
        # dark rim and a soft shadow under the brow
        rimm = ellipse(cx, 28.2, 3.6, 3.2)[0] & ~em & hm
        val[rimm] -= 0.25
else:
    for x0 in (16.5, 33.5):
        outer = rrect(x0, 22.8, x0 + 14.0, 33.0, 3.6)
        lens = rrect(x0 + 1.6, 24.4, x0 + 12.4, 31.6, 2.4)
        fv = 0.55 - (ys - 23) / 10 * 0.45
        fv = np.where(ys < 23.9, 0.95, fv)
        put(outer, "frame", fv)
        t = (ys - 24.4) / 7.2
        lv = 0.12 + 0.62 * np.clip(1 - t * 1.35, 0, 1) ** 1.3
        lv += 0.30 * np.exp(-((t - 0.70) / 0.08) ** 2)
        diag = (xs - x0) - (ys - 24.4) * 0.8
        lv = np.where((diag > 2.0) & (diag < 3.6) & (t < 0.75), 0.97, lv)
        lv = np.where((diag > 5.0) & (diag < 5.9) & (t < 0.55), 0.86, lv)
        lv -= 0.10 * ((xs - x0) / 14)
        put(lens, "lens", lv)
    put(rrect(29.5, 24.2, 34.5, 26.0, 0.6), "frame", 0.5)
    for x0, x1 in ((13.0, 17.0), (47.0, 51.0)):
        put(rrect(x0, 24.4, x1, 26.4, 0.6), "frame", 0.45)

# --- clean specks the fuzz left on the tile ---
for _ in range(2):
    for y in range(1, N - 1):
        for x in range(1, N - 1):
            m = mat[y, x]
            if m not in ("fur", "ear", "muzzle"): continue
            same = sum(mat[y + dy, x + dx] in ("fur", "ear", "muzzle") for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)))
            if same < 2:
                mat[y, x] = "bg"; val[y, x] = vt[y, x]

# --- outline in each object's own hue ---
obj = (mat != "") & (mat != "bg")
out = np.zeros((N, N), bool)
for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
    out |= obj & ~np.roll(np.roll(obj, dy, 0), dx, 1)

# --- flyaway hairs: a few pale wisps past the outline, as in the photos ---
wisps = []
for (y0, x0, dy, dx) in ((19, 21, -1, -1), (17, 42, -1, 1), (34, 15, 0, -1), (40, 15, 1, -1),
                         (36, 49, 0, 1), (42, 49, 1, 1), (50, 28, 1, 0), (51, 36, 1, 0), (16, 30, -1, 0)):
    for k in range(1, 3):
        y, x = y0 + dy * k, x0 + dx * k
        pass

# --- quantize ---
rgb = np.zeros((N, N, 4), np.uint8)
for y in range(N):
    for x in range(N):
        m = mat[y, x]
        if not m: continue
        ramp = RAMP[m]; v = val[y, x]
        if out[y, x]:
            v = min(v, 0.1) if m not in ("lens", "frame", "lip", "nose", "eye") else min(v, 0.05)
        k = len(ramp)
        f = np.clip(v, 0, 0.999) * k + BAYER[y % 4, x % 4] * (0.45 if m == "bg" else 0.75)
        c = ramp[int(np.clip(math.floor(f), 0, k - 1))]
        if rim_px[y, x] and not out[y, x] and m == "fur":
            c = tuple(int(a * 0.82 + b * 0.18) for a, b in zip(c, RAMP["bg"][6]))  # rim
        rgb[y, x] = (*c, 255)
for (y, x, k) in wisps:
    c = RAMP["fur"][6 if k == 1 else 5]
    base = rgb[y, x, :3].astype(float)
    rgb[y, x, :3] = (base * (0.35 if k == 1 else 0.6) + np.array(c) * (0.65 if k == 1 else 0.4)).astype(np.uint8)

im = Image.fromarray(rgb, "RGBA")
im.resize((N * SCALE, N * SCALE), Image.Resampling.NEAREST).save(BASE + ".png", optimize=True)

# The SVG is the same 64x64 grid as rectangles, one per run of a colour along a row,
# so it stays sharp at any size (the promo video draws it at 300 px).
rects = []
for y in range(N):
    x = 0
    while x < N:
        if rgb[y, x, 3] == 0:
            x += 1; continue
        c = tuple(rgb[y, x, :3]); x1 = x
        while x1 + 1 < N and rgb[y, x1 + 1, 3] and tuple(rgb[y, x1 + 1, :3]) == c:
            x1 += 1
        rects.append(f'<rect x="{x}" y="{y}" width="{x1 - x + 1}" height="1" fill="#{c[0]:02x}{c[1]:02x}{c[2]:02x}"/>')
        x = x1 + 1
with open(BASE + ".svg", "w") as f:
    f.write('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="512" height="512" shape-rendering="crispEdges">\n')
    f.write("  <!-- spoochie: the real dog, in sunglasses, as a pixel sprite. Generated by docs/media/logo.py; edit that, not this. -->\n")
    f.write("\n".join(rects) + "\n</svg>\n")
print(BASE + ".png", BASE + ".svg", len(rects), "rects")
