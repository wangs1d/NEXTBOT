import sys, wave
sys.path.insert(0, r"E:/ws-project/NextBot/scratch/asr_probe_deps")
import numpy as np
import sherpa_onnx

BASE = r"E:/ws-project/NextBot"
D = BASE + "/client/flutter_app/assets/asr/zh-14M"
S = BASE + "/scratch/asr_samples"

def read_wav(p):
    with wave.open(p, "rb") as w:
        sr, ch, sw = w.getframerate(), w.getnchannels(), w.getsampwidth()
        data = w.readframes(w.getnframes())
    x = np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768.0
    if ch > 1:
        x = x.reshape(-1, ch).mean(axis=1)
    return x, sr

def make_models():
    ms = {}
    ms["14M-2023(现行)"] = sherpa_onnx.OnlineRecognizer.from_transducer(
        tokens=f"{D}/tokens.txt", encoder=f"{D}/encoder-epoch-99-avg-1.int8.onnx",
        decoder=f"{D}/decoder-epoch-99-avg-1.int8.onnx", joiner=f"{D}/joiner-epoch-99-avg-1.int8.onnx",
        num_threads=2, sample_rate=16000, feature_dim=80, decoding_method="greedy_search",
        enable_endpoint_detection=False)
    ms["small-ctc-2025(26MB)"] = sherpa_onnx.OnlineRecognizer.from_zipformer2_ctc(
        tokens=f"{S}/small-ctc-zh-2025/tokens.txt", model=f"{S}/small-ctc-zh-2025/model.int8.onnx",
        num_threads=2, sample_rate=16000, feature_dim=80, decoding_method="greedy_search",
        enable_endpoint_detection=False)
    ms["multi-zh-hans-2023(77MB)"] = sherpa_onnx.OnlineRecognizer.from_transducer(
        tokens=f"{S}/multi-zh-hans-2023/tokens.txt", encoder=f"{S}/multi-zh-hans-2023/encoder.int8.onnx",
        decoder=f"{S}/multi-zh-hans-2023/decoder.onnx", joiner=f"{S}/multi-zh-hans-2023/joiner.int8.onnx",
        num_threads=2, sample_rate=16000, feature_dim=80, decoding_method="greedy_search",
        enable_endpoint_detection=False)
    return ms

def run(rec, x, sr=16000, chunk_ms=60):
    s = rec.create_stream()
    n = int(sr * chunk_ms / 1000)
    for i in range(0, len(x), n):
        s.accept_waveform(sr, x[i:i+n].astype(np.float32))
        while rec.is_ready(s):
            rec.decode_stream(s)
    s.input_finished()
    while rec.is_ready(s):
        rec.decode_stream(s)
    r = rec.get_result(s)
    return (r if isinstance(r, str) else r.text).replace(" ", "")

def lowpass(x, sr, cutoff=3600):
    X = np.fft.rfft(x)
    f = np.fft.rfftfreq(len(x), 1/sr)
    X[f > cutoff] *= 0.05
    return np.fft.irfft(X, len(x)).astype(np.float32)

def add_noise(x, snr_db, seed=0):
    rng = np.random.default_rng(seed)
    n = rng.normal(0, 1, len(x)).astype(np.float32)
    ns = np.sqrt(np.mean(x**2)) / (10 ** (snr_db / 20))
    # 1/f-ish noise: 低通一次更像环境噪声
    n2 = np.convolve(n, np.ones(8, dtype=np.float32)/8, mode="same")
    n2 *= ns / (np.sqrt(np.mean(n2**2)) + 1e-9)
    return (x + n2).astype(np.float32)

def reverb(x, sr, rt=0.45, wet=0.45, seed=1):
    rng = np.random.default_rng(seed)
    n = int(sr * rt)
    rir = rng.normal(0, 1, n).astype(np.float32) * np.exp(-6.9 * np.arange(n) / n)
    rir[0] = 1.0
    rir /= np.sqrt(np.sum(rir**2))
    y = np.convolve(x, rir, mode="full")[:len(x)].astype(np.float32)
    return ((1-wet)*x + wet*y).astype(np.float32)

def norm(x):
    p = np.max(np.abs(x)) + 1e-9
    return x / p

FILES = ["0.wav", "1.wav", "zh-sensevoice.wav"]

if __name__ == "__main__":
    ms = make_models()
    for fn in FILES:
        x, sr = read_wav(f"{S}/{fn}")
        x = x * (0.3 / (np.max(np.abs(x)) + 1e-9))
        conds = {
            "干净": x,
            "低通3.6k": lowpass(x, sr),
            "低通+噪10dB": add_noise(lowpass(x, sr), 10),
            "低通+噪6dB": add_noise(lowpass(x, sr), 6),
            "低通+混响+噪10dB": add_noise(reverb(lowpass(x, sr), sr), 10),
            "低通+混响+噪6dB": add_noise(reverb(lowpass(x, sr), sr), 6),
        }
        print("=" * 20, fn, "dur=%.1fs" % (len(x)/sr))
        for cname, cx in conds.items():
            print(f"  [{cname}]")
            for mname, rec in ms.items():
                try:
                    out = run(rec, cx)
                except Exception as e:
                    out = f"ERR {e}"
                print(f"    {mname:26s} {out}")
