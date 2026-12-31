from PIL import Image
import glob, os
src = r"E:\ws-project\NextBot\scratch\hemu-debug\images"
dst = r"E:\ws-project\NextBot\scratch\hemu-debug\images_png"
os.makedirs(dst, exist_ok=True)
for p in sorted(glob.glob(os.path.join(src, "*"))):
    stem = os.path.splitext(os.path.basename(p))[0]
    im = Image.open(p).convert("RGB")
    w, h = im.size
    if w > 1200:
        im = im.resize((1200, int(h * 1200 / w)))
    out = os.path.join(dst, stem + ".png")
    im.save(out, "PNG", optimize=True)
    print(stem, im.size, os.path.getsize(out))
