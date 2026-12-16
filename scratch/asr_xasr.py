import sys, glob, os
sys.path.insert(0, r"E:/ws-project/NextBot/scratch")
sys.path.insert(0, r"E:/ws-project/NextBot/scratch/asr_probe_deps")
import numpy as np
import sherpa_onnx
from asr_bench import read_wav, run, lowpass, add_noise, reverb, S

def make_xasr():
    return sherpa_onnx.OnlineRecognizer.from_transducer(
        tokens=f"{S}/xasr-480/tokens.txt", encoder=f"{S}/xasr-480/encoder.int8.onnx",
        decoder=f"{S}/xasr-480/decoder.onnx", joiner=f"{S}/xasr-480/joiner.int8.onnx",
        num_threads=2, sample_rate=16000, feature_dim=80, decoding_method="greedy_search",
        enable_endpoint_detection=False)

if __name__ == "__main__":
    rec = make_xasr()
    files = ["para/0.wav", "para/1.wav", "para/2.wav", "para/3.wav", "para/4-tianjin.wav", "para/5-henan.wav", "para/6-zh-en.wav", "para/7-sichuan.wav", "0.wav", "1.wav", "zh-sensevoice.wav"]
    for rel in files:
        x = read_wav(f"{S}/{rel}")
        x = x * (0.3 / (np.max(np.abs(x)) + 1e-9))
        print("=" * 12, rel)
        for cname, cx in {"clean": x, "phone20dB": add_noise(reverb(lowpass(x)), 20), "phone12dB": add_noise(reverb(lowpass(x)), 12)}.items():
            print(f"  [{cname}] {run(rec, cx)}")
