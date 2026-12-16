import sys, wave, glob
sys.path.insert(0, r"E:/ws-project/NextBot/scratch/asr_probe_deps")
import numpy as np
import sherpa_onnx

MODEL_DIR = r"E:/ws-project/NextBot/client/flutter_app/assets/asr/zh-14M"

def make_rec(decoding="greedy_search"):
    return sherpa_onnx.OnlineRecognizer.from_transducer(
        tokens=f"{MODEL_DIR}/tokens.txt",
        encoder=f"{MODEL_DIR}/encoder-epoch-99-avg-1.int8.onnx",
        decoder=f"{MODEL_DIR}/decoder-epoch-99-avg-1.int8.onnx",
        joiner=f"{MODEL_DIR}/joiner-epoch-99-avg-1.int8.onnx",
        num_threads=2,
        sample_rate=16000,
        feature_dim=80,
        decoding_method=decoding,
        enable_endpoint_detection=False,
    )

def read_wav(p):
    with wave.open(p, "rb") as w:
        sr = w.getframerate()
        ch = w.getnchannels()
        sw = w.getsampwidth()
        data = w.readframes(w.getnframes())
    x = np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768.0
    if ch > 1:
        x = x.reshape(-1, ch).mean(axis=1)
    return x, sr

def run(rec, x, sr, chunk_ms=100):
    s = rec.create_stream()
    n = int(sr * chunk_ms / 1000)
    for i in range(0, len(x), n):
        s.accept_waveform(sr, x[i:i+n])
        while rec.is_ready(s):
            rec.decode_stream(s)
    s.input_finished()
    while rec.is_ready(s):
        rec.decode_stream(s)
    return rec.get_result(s)

if __name__ == "__main__":
    paths = sys.argv[1:] or sorted(glob.glob(r"E:/ws-project/NextBot/avatar-talk-service/data/tts/*.wav"))[:6]
    rec = make_rec()
    for p in paths:
        x, sr = read_wav(p)
        txt = run(rec, x, sr)
        # also test 44.1k->pretend 16k mismatch? and lower volume + noise
        x_quiet = x * 0.05
        txt_q = run(rec, x_quiet, sr)
        rng = np.random.default_rng(0)
        x_noise = x + rng.normal(0, 0.01, len(x)).astype(np.float32)
        txt_n = run(rec, x_noise, sr)
        print("FILE", p.split("\\")[-1], "dur=%.2fs" % (len(x)/sr))
        print("  正常 :", txt)
        print("  小声 :", txt_q)
        print("  加噪 :", txt_n)
