"""Build the boot/onboarding brand mark bitmap from the icon source image.

The icon source (default: the Ws.png dropped on the Desktop) is a white glyph
on a near-black, grainy square. Flutter paints the mark as emissive light, so
what ships is a tight crop holding pure white + alpha (grain and background
removed, soft singularity halo preserved).

    python make_boot_mark.py [-src <icon.png>]

Output: assets/brand/boot_mark.png  (also prints the landmark pixel
coordinates that boot_animation.dart embeds as constants).
"""

import argparse
import os

import numpy as np
from PIL import Image, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "assets", "brand", "boot_mark.png")

# Luminance ramp: anything at or below LO is background, HI is the solid glyph.
LO = 0.060
HI = 0.960
ALPHA_FLOOR = 0.012
PAD = 12
HALO_PAD = 80


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("-src", default=r"C:\Users\Administrator\Desktop\Ws.png")
    args = ap.parse_args()

    rgb = np.asarray(Image.open(args.src).convert("RGB")).astype(np.float32) / 255.0
    lum = rgb.max(axis=2)
    alpha = np.clip((lum - LO) / (HI - LO), 0.0, 1.0)
    alpha[alpha < ALPHA_FLOOR] = 0.0
    # Background edge specks: keep only what sits next to the glyph or its
    # faint singularity halo (15px dilation of the non-zero mask). Luminance
    # grain never passes LO, so it is already gone.
    strong = Image.fromarray(np.where(alpha > 0.02, 255, 0).astype(np.uint8))
    near = np.asarray(strong.filter(ImageFilter.MaxFilter(15))) > 0
    alpha *= near

    # Crop on the solid glyph, then leave room for the faint halo below it.
    ys, xs = np.nonzero(alpha > 0.10)
    x0, x1 = max(0, xs.min() - PAD), min(rgb.shape[1], xs.max() + 1 + PAD)
    y0, y1 = max(0, ys.min() - PAD), min(rgb.shape[0], ys.max() + 1 + HALO_PAD)
    a = (alpha[y0:y1, x0:x1] * 255.0 + 0.5).astype(np.uint8)

    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    img = Image.fromarray(np.dstack([np.full_like(a, 255)] * 3 + [a]), "RGBA")
    img.save(OUT, optimize=True)

    w, h = img.size
    print("source crop box (x0,y0,x1,y1):", (int(x0), int(y0), int(x1), int(y1)))
    print("asset size (w,h):", (w, h), "aspect w/h: %.4f" % (w / h))
    print("bytes:", os.path.getsize(OUT))
    print("-- landmarks in ASSET pixels (subtract crop origin) --")
    for name, (px, py) in {
        "singularity (tail tip, flow origin)": (782, 1185),
        "swirl centre (flare origin)": (772, 1140),
        "funnel mouth (wing flow centre)": (768, 590),
        "left wing tip": (113, 356),
        "right wing tip": (1424, 356),
        "tail/wing split line y": (768, 600),
    }.items():
        print("  %-40s (%d, %d) -> (%d, %d)" % (name, px, py, px - x0, py - y0))
    print("  wing max radius: %.1f" % max(
        ((113 - 768) ** 2 + (356 - 590) ** 2) ** 0.5,
        ((1424 - 768) ** 2 + (356 - 590) ** 2) ** 0.5))


if __name__ == "__main__":
    main()
