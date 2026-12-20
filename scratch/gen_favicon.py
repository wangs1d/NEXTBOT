from PIL import Image

src = r"E:\ws-project\NextBot\client\flutter_app\brand-src\icon.png"
out_dir = r"E:\ws-project\NextBot\server\public\assets"

im = Image.open(src).convert("RGB")
print("source:", im.size, im.mode)

try:
    RESAMPLE = Image.Resampling.LANCZOS
except AttributeError:
    RESAMPLE = Image.LANCZOS

# name -> size. 保留黑底白标志，契合 NEXTBOT 黑白极简调性。
targets = {
    "favicon.png": 64,          # 浏览器标签主图标
    "favicon-192.png": 192,     # PWA / Android 主屏
    "favicon-512.png": 512,     # PWA 启动图标
    "apple-touch-icon.png": 180,  # iOS 主屏
}

for name, size in targets.items():
    resized = im.resize((size, size), RESAMPLE)
    path = f"{out_dir}\\{name}"
    resized.save(path, optimize=True)
    import os
    print(f"{name}: {size}x{size}, {os.path.getsize(path)} bytes")
