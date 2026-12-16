import sys, wave, glob, os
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
    if sr != 16000:
        n = int(len(x) * 16000 / sr)
        x = np.interp(np.linspace(0, len(x) - 1, n), np.arange(len(x)), x).astype(np.float32)
    return x

def make_models():
    ms = {}
    ms["14M"] = sherpa_onnx.OnlineRecognizer.from_transducer(
        tokens=f"{D}/tokens.txt", encoder=f"{D}/encoder-epoch-99-avg-1.int8.onnx",
        decoder=f"{D}/decoder-epoch-99-avg-1.int8.onnx", joiner=f"{D}/joiner-epoch-99-avg-1.int8.onnx",
        num_threads=2, sample_rate=16000, feature_dim=80, decoding_method="greedy_search",
        enable_endpoint_detection=False)
    ms["14M-beam"] = sherpa_onnx.OnlineRecognizer.from_transducer(
        tokens=f"{D}/tokens.txt", encoder=f"{D}/encoder-epoch-99-avg-1.int8.onnx",
        decoder=f"{D}/decoder-epoch-99-avg-1.int8.onnx", joiner=f"{D}/joiner-epoch-99-avg-1.int8.onnx",
        num_threads=2, sample_rate=16000, feature_dim=80, decoding_method="modified_beam_search",
        max_active_paths=4, enable_endpoint_detection=False)
    ms["small-ctc"] = sherpa_onnx.OnlineRecognizer.from_zipformer2_ctc(
        tokens=f"{S}/small-ctc-zh-2025/tokens.txt", model=f"{S}/small-ctc-zh-2025/model.int8.onnx",
        num_threads=2, sample_rate=16000, feature_dim=80, decoding_method="greedy_search",
        enable_endpoint_detection=False)
    ms["multi77M"] = sherpa_onnx.OnlineRecognizer.from_transducer(
        tokens=f"{S}/multi-zh-hans-2023/tokens.txt", encoder=f"{S}/multi-zh-hans-2023/encoder.int8.onnx",
        decoder=f"{S}/multi-zh-hans-2023/decoder.onnx", joiner=f"{S}/multi-zh-hans-2023/joiner.int8.onnx",
        num_threads=2, sample_rate=16000, feature_dim=80, decoding_method="greedy_search",
        enable_endpoint_detection=False)
    ms["large2025"] = sherpa_onnx.OnlineRecognizer.from_transducer(
        tokens=f"{S}/zh-large-2025/tokens.txt", encoder=f"{S}/zh-large-2025/encoder.int8.onnx",
        decoder=f"{S}/zh-large-2025/decoder.onnx", joiner=f"{S}/zh-large-2025/joiner.int8.onnx",
        num_threads=2, sample_rate=16000, feature_dim=80, decoding_method="greedy_search",
        enable_endpoint_detection=False)
    return ms

def run(rec, x, chunk_ms=60):
    s = rec.create_stream()
    n = int(16000 * chunk_ms / 1000)
    for i in range(0, len(x), n):
        s.accept_waveform(16000, x[i:i+n].astype(np.float32))
        while rec.is_ready(s):
            rec.decode_stream(s)
    s.input_finished()
    while rec.is_ready(s):
        rec.decode_stream(s)
    r = rec.get_result(s)
    return (r if isinstance(r, str) else r.text).replace(" ", "")

def lowpass(x, cutoff=3600):
    X = np.fft.rfft(x)
    f = np.fft.rfftfreq(len(x), 1/16000)
    X[f > cutoff] *= 0.05
    return np.fft.irfft(X, len(x)).astype(np.float32)

def add_noise(x, snr_db, seed=0):
    rng = np.random.default_rng(seed)
    n = rng.normal(0, 1, len(x)).astype(np.float32)
    ns = np.sqrt(np.mean(x**2)) / (10 ** (snr_db / 20))
    n2 = np.convolve(n, np.ones(8, dtype=np.float32)/8, mode="same")
    n2 *= ns / (np.sqrt(np.mean(n2**2)) + 1e-9)
    return (x + n2).astype(np.float32)

def reverb(x, rt=0.35, wet=0.35, seed=1):
    rng = np.random.default_rng(seed)
    n = int(16000 * rt)
    rir = rng.normal(0, 1, n).astype(np.float32) * np.exp(-6.9 * np.arange(n) / n)
    rir[0] = 1.0
    rir /= np.sqrt(np.sum(rir**2))
    y = np.convolve(x, rir, mode="full")[:len(x)].astype(np.float32)
    return ((1-wet)*x + wet*y).astype(np.float32)

if __name__ == "__main__":
    files = sorted(glob.glob(f"{S}/para/*.wav")) + [f"{S}/0.wav", f"{S}/1.wav", f"{S}/zh-sensevoice.wav"]
    ms = make_models()
    for p in files:
        x = read_wav(p)
        x = x * (0.3 / (np.max(np.abs(x)) + 1e-9))
        conds = {
            "clean": x,
            "phone20dB": add_noise(reverb(lowpass(x)), 20),
            "phone12dB": add_noise(reverb(lowpass(x)), 12),
        }
        name = os.path.basename(p)
        print("=" * 15, name, "%.1fs" % (len(x)/16000))
        for cname, cx in conds.items():
            print(f" [{cname}]")
            for mname, rec in ms.items():
                out = run(rec, cx)
                print(f"   {mname:11s}| {out}")
