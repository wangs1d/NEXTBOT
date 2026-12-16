/// 手机端输入框布局与「按住说话」回归锁（2026-12-16 用户定稿，对齐参考图）。
///
/// 锁死语义：
///  1. 胶囊内从左到右：拍照 → 输入框（或「按住 说话」条）→ 语音/键盘模式钮 → 「+」/发送；
///     拍照在最左（2026-12-16 第二次定稿：拍照与模式钮换位）；
///  2. 点模式钮进入语音模式后，用户按下即开麦、松手出文本**直接发**进对话；
///     上滑过阈值 = 取消，不发送；
///  3. 识别走端侧离线模型（sherpa-onnx Streaming Zipformer），不依赖系统 ASR；
///  4. 系统识别服务（RecognitionService）链路已整体下线，Manifest 不再声明。
library;

import "dart:io";

import "package:flutter_test/flutter_test.dart";

void main() {
  final String page =
      File("lib/mobile_ui/mobile_chat_page.dart").readAsStringSync();
  final String voice =
      File("lib/mobile_ui/mobile_voice_input.dart").readAsStringSync();
  final String manifest =
      File("android/app/src/main/AndroidManifest.xml").readAsStringSync();

  test("输入胶囊顺序：拍照 → 输入框 → 模式钮 → 发送/「+」", () {
    final int modeBtn = page.indexOf("_buildVoiceModeButton(p, dark: dark)");
    final int field = page.indexOf("controller: _input,");
    final int holdBar = page.indexOf("_buildHoldToTalkBar(p, dark: dark)");
    final int camera = page.indexOf("_buildCameraButton(p),");
    final int rightSlot = page.indexOf("_buildComposerRightSlot(p),");

    expect(camera >= 0, isTrue, reason: "最左必须是拍照");
    expect(modeBtn > camera, isTrue, reason: "模式钮在输入框右侧、拍照之后");
    expect(field > camera, isTrue, reason: "输入框在拍照右侧");
    expect(holdBar > camera, isTrue, reason: "语音模式下中间换成「按住 说话」条");
    expect(rightSlot > modeBtn, isTrue, reason: "模式钮在「+」/发送的左边");
    expect(page.contains("spaceBetween"), isFalse,
        reason: "胶囊内布局不得改成两端对齐，会破坏上述顺序");
  });

  test("按住说话：松手直接发送，上滑取消不发送", () {
    expect(page.contains("unawaited(_beginVoiceHold())"), isTrue,
        reason: "按下即开麦（不等长按手势裁决）");
    expect(page.contains("unawaited(_endVoiceHold())"), isTrue,
        reason: "松手收尾");
    expect(page.contains("_voiceDragDy < -64"), isTrue,
        reason: "上滑过阈值进入取消态");
    expect(page.contains("await _voiceInput.cancel()"), isTrue,
        reason: "取消必须丢弃本次收音，不能发出去");
    expect(page.contains("final bool sent = await _send();"), isTrue,
        reason: "识别完成直接走发送链路");
    expect(page.contains("_input.text = spoken;"), isTrue,
        reason: "发送前把识别文本灌进输入框，落屏与手打一致");
    expect(page.contains("EagerGestureRecognizer"), isTrue,
        reason: "按住说话必须抢占水平手势，防外层整屏抽屉横滑把页面带走");
    expect(page.contains("setState(() => _voiceMode = false);"), isTrue,
        reason: "没发出去要退回打字态，别把话锁在看不见的语音态");
  });

  test("识别走端侧离线模型，不再依赖系统 ASR", () {
    expect(voice.contains("package:sherpa_onnx"), isTrue,
        reason: "端侧流式识别（Streaming Zipformer）");
    expect(voice.contains("package:speech_to_text"), isFalse,
        reason: "系统识别链路已下线，输入框不得再引用 speech_to_text");
    expect(voice.contains("acceptWaveform"), isTrue,
        reason: "录音分片必须逐块喂进识别器，才能边说边出字");
    expect(voice.contains("r.decode(s)"), isTrue,
        reason: "边喂边解，取最新假设");
    expect(voice.contains("assets/asr/x-asr-480"), isTrue,
        reason: "识别模型必须是 X-ASR 480ms 中英+标点版（14M 老模型实测不可用）");
    expect(voice.contains('modelType: "zipformer2"'), isTrue,
        reason: "X-ASR 是 zipformer2 导出，写成 zipformer 会直接加载失败");
    expect(voice.contains("AndroidAudioSource.voiceRecognition"), isFalse,
        reason: "VOICE_RECOGNITION 在部分 ROM 上被系统语音占用/静音，改回默认 MIC");
    expect(voice.contains("voice_diag"), isTrue,
        reason: "识别为空要落盘诊断 wav 与音量统计，能区分没录到声音还是解码失败");
    expect(voice.contains("tryDecideRate(finalize: false)"), isTrue,
        reason: "真机流速率可能翻倍（16k 名义实为 32k），边收边实测采集速率");
    expect(voice.contains("tryDecideRate(finalize: true)"), isTrue,
        reason: "极短按住收尾前也要落定倍率并把暂存音频补喂");
    expect(voice.contains("_Pcm16Decimator"), isTrue,
        reason: "实测 N×16k 时要抽取回 16k 再喂识别器/写诊断 wav");
    expect(voice.contains("recommendedAsrThreads("), isTrue,
        reason: "推理线程数不能写死：要按性能核数动态选 2–4 线程");
    expect(voice.contains("detectPerformanceCores()"), isTrue,
        reason: "读 cpufreq 找性能核；线程超过大核数会被小核拖慢 ORT 同步");
    expect(voice.contains("numThreads: threads"), isTrue,
        reason: "识别器用实测选出的线程数");
    expect(voice.contains("numThreads: 2"), isFalse,
        reason: "不得再写死 2 线程，否则慢机型识别延迟会越积越大");
    expect(voice.contains("if (decoded && !released)"), isTrue,
        reason: "只在真的解了步且还没松手时才 getResult（松手后把时间留给排空积压）");
    expect(voice.contains("\"bytes\": bytes"), isTrue,
        reason: "UI 线程只转发原始 PCM 字节，采样率实测/DSP/解码全在识别 isolate");
    expect(voice.contains("unawaited(_writeStatsFile("), isTrue,
        reason: "每句耗时/滞后统计异步落盘 voice_diag，真机慢时直接取证");
    expect(voice.contains("last_voice_stats.txt"), isTrue,
        reason: "统计文件落到 voice_diag，不依赖 logcat");
    expect(page.contains("ValueListenableBuilder<String>"), isTrue,
        reason: "中间结果只重建字幕气泡，不再每次 partial 整页 setState");
    expect(page.contains("_voicePartial.value = text"), isTrue,
        reason: "_voicePartial 已改成 ValueNotifier，partial 只更新气泡值");
    expect(page.contains("setState(() => _voicePartial ="), isFalse,
        reason: "partial 回来不得整页 setState");
    expect(page.contains("正在整理文字"), isTrue,
        reason: "松手到尾音解完要有明确「正在整理」反馈，不再无声干等");
    expect(voice.contains("s.inputFinished()"), isTrue,
        reason: "松手要通知解码器输入结束，把尾部上下文解完");
    // 句尾静音提前定稿（对齐 X-ASR 官方 tail-probe，解「说完还在慢慢解」）
    expect(voice.contains("kTailSilenceMs = 600"), isTrue,
        reason: "说过话后连续静音满阈值即提前收句，不把收尾全堆到松手那一刻");
    expect(voice.contains("kVoiceRms = 0.010"), isTrue,
        reason: "VAD 语音门限对齐官方 speech-rms 0.010");
    expect(voice.contains("kSilenceRms = 0.003"), isTrue,
        reason: "VAD 静音门限对齐官方 low-energy-rms 0.003，滞回防底噪切碎句");
    expect(voice.contains("bool updateVad("), isTrue,
        reason: "逐片算 RMS 推进 VAD 状态，判定在识别 isolate 内完成");
    expect(voice.contains("void settleTailNow()"), isTrue,
        reason: "句尾静音达标要提前 inputFinished + 排空 + 取定稿文本");
    expect(voice.contains("if (!released && voiceSeen && silenceMs >= kTailSilenceMs)"),
        isTrue,
        reason: "只有说过话、满静音且未松手才提前定稿，开头静音不误触发");
    expect(voice.contains("kResumeVoiceMs = 320"), isTrue,
        reason: "提前定稿后又持续开口要重新开流续写，避免吞掉后半句");
    expect(voice.contains("postSettleBuf"), isTrue,
        reason: "定稿后的语音要缓存，续说时接上继续解，不丢字");
    expect(voice.contains("earlySettled"), isTrue,
        reason: "统计里记录是否命中提前定稿，真机取证用");
    expect(voice.contains('text = settledText;'), isTrue,
        reason: "已定稿时松手直接取缓存文本，不再重复解码");
    expect(voice.contains("sampleRate: kMobileVoiceSampleRate"), isTrue,
        reason: "模型是 16k 训练分布，采样率必须对齐");
    expect(voice.contains("AudioEncoder.pcm16bits"), isTrue,
        reason: "取裸 PCM16 给识别器，不做容器编码");
    expect(voice.contains("Isolate.spawn"), isTrue,
        reason: "160MB 模型加载与逐块解码必须在后台 isolate，不能卡 UI 线程");
    expect(manifest.contains("android.speech.RecognitionService"), isFalse,
        reason: "系统识别服务已不再使用，queries 里不应残留");
  });
}
