import sys, wave, time
sys.path.insert(0, r"E:/ws-project/NextBot/scratch/asr_probe_deps")
import numpy as np, sherpa_onnx

def read_wav(p, target_sr=16000):
    w = wave.open(p); sr = w.getframerate(); ch = w.getnchannels()
    x = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32)/32768
    if ch > 1: x = x[::ch]
    if sr != target_sr:
        from scipy.signal import resample_poly
        from math import gcd
        g = gcd(sr, target_sr); x = resample_poly(x, target_sr//g, sr//g).astype(np.float32)
    return x

rec = sherpa_onnx.OfflineRecognizer.from_sense_voice(
    model=r"E:/ws-project/NextBot/scratch/asr_samples/sensevoice/model.int8.onnx",
    tokens=r"E:/ws-project/NextBot/scratch/asr_samples/sensevoice/tokens.txt",
    num_threads=2, use_itn=True, language="zh")
for p in sys.argv[1:]:
    x = read_wav(p)
    t0=time.time()
    s = rec.create_stream(); s.accept_waveform(16000, x); rec.decode_stream(s)
    print("%-45s dur=%.2fs %.2fs -> %s" % (p.split("/")[-1], len(x)/16000, time.time()-t0, s.result.text))
