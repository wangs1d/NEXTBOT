"""Build the boot/onboarding brand mark bitmap from the icon source image.

The icon source (default: the black-hole glyph dropped on the Desktop) is a
white glyph on a near-black, grainy square. Flutter paints the mark as emissive
light, so what ships is a tight crop holding pure white + alpha (grain and
background removed). No halo/ghost is kept below the tail (2026-12-16).

    python make_boot_mark.py [-src <icon.png>]

Output: assets/brand/boot_mark.png  (also prints the landmark pixel
coordinates that boot_animation.dart embeds as constants).
"""

import argparse
import os

from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "assets", "brand", "boot_mark.png")

# Luminance ramp: anything at or below LO is background, HI is the solid glyph.
LO = 0.110
HI = 0.900
PAD = 12


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("-src", default=r"C:\Users\Administrator\Desktop\黑洞的含义-无虚影.png")
    args = ap.parse_args()

    lum = Image.open(args.src).convert("RGB").convert("L")
    lut = [0 if v / 255.0 <= LO else (255 if v / 255.0 >= HI
          else round((v / 255.0 - LO) * 255 / (HI - LO))) for v in range(256)]
    alpha = lum.point(lut)

    # Tight crop on the glyph itself (no halo room).
    x0, y0, x1, y1 = alpha.getbbox()
    x0, y0 = max(0, x0 - PAD), max(0, y0 - PAD)
    x1, y1 = min(lum.width, x1 + PAD), min(lum.height, y1 + PAD)
    a = alpha.crop((x0, y0, x1, y1))

    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    img = Image.new("RGBA", a.size, (255, 255, 255, 0))
    img.putalpha(a)
    img.save(OUT, optimize=True)

    w, h = img.size
    print("source crop box (x0,y0,x1,y1):", (x0, y0, x1, y1))
    print("asset size (w,h):", (w, h), "aspect w/h: %.4f" % (w / h))
    print("bytes:", os.path.getsize(OUT))


if __name__ == "__main__":
    main()
