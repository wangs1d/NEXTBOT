/// 手机端输入框布局与「按住说话」回归锁（2026-12-18 SenseVoice 定稿）。
///
/// 锁死语义：
///  1. 胶囊内从左到右：拍照 → 输入框（或「按住 说话」条）→ 语音/键盘模式钮 → 「+」/发送；
///     拍照在最左；
///  2. 点模式钮进入语音模式后，用户按下即开麦、松手出文本**直接发**进对话；
///     上滑过阈值 = 取消，不发送；
///  3. 识别走端侧离线 SenseVoice（sherpa-onnx OfflineRecognizer + 分段伪流式），
///     不依赖系统 ASR；
///  4. 语音 UI：按住条随状态显示「按住 说话 / 松开 发送 / 正在识别… / 松开 取消」
///     （主流反馈保留），但不展示识别文字气泡（用户定稿：反馈中不要识别文字）；
///     错误 SnackBar 保持静默；
///  5. 系统识别服务（RecognitionService）链路已整体下线，Manifest 不再声明。
library;

import "dart:io";

import "package:flutter_test/flutter_test.dart";

void main() {
  final String page =
      File("lib/mobile_ui/mobile_chat_page.dart").readAsStringSync();
  final String voice =
      File("lib/mobile_ui/mobile_voice_input.dart").readAsStringSync();
  final String suppressor =
      File("lib/mobile_ui/voice_noise_suppressor.dart").readAsStringSync();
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
    // 视觉反馈先行：按下这一帧就切「松开 发送」态，不等权限/开麦握手
    final int setStateIdx = page.indexOf("_voiceListening = true;", page.indexOf("_beginVoiceHold"));
    final int permIdx = page.indexOf("Permission.microphone.request()", page.indexOf("_beginVoiceHold"));
    expect(setStateIdx > 0 && permIdx > 0 && setStateIdx < permIdx, isTrue,
        reason: "按住条高亮必须在麦克风权限请求之前更新，否则按下有延迟感");
  });

  test("语音 UI：按住条动态状态文案保留，识别文字气泡移除", () {
    expect(page.contains('"按住 说话"'), isTrue,
        reason: "静止态按住条保留「按住 说话」四个字");
    expect(page.contains('"正在识别…"'), isTrue,
        reason: "松手收尾态显示「正在识别…」");
    expect(page.contains('"松开 发送"'), isTrue,
        reason: "按住收音态显示「松开 发送」");
    expect(page.contains('"松开 取消"'), isTrue,
        reason: "上滑取消态显示「松开 取消」");
    expect(page.contains("_buildVoiceOverlay"), isFalse,
        reason: "识别文字气泡整体移除，不在按住条上方展示识别到的文字");
    expect(page.contains("在听你说"), isFalse,
        reason: "气泡空态提示随气泡一并移除");
    expect(page.contains("正在整理文字"), isFalse,
        reason: "气泡收尾态提示随气泡移除");
    expect(page.contains("_showComposerTip"), isFalse,
        reason: "错误 SnackBar 仍保持静默");
    expect(page.contains('"发消息…"'), isTrue,
        reason: "输入框 placeholder 仍不含语音提示");
    expect(page.contains("发消息或按住说话"), isFalse,
        reason: "placeholder 不得再出现语音字样");
  });

  test("识别走端侧离线 SenseVoice，不再依赖系统 ASR", () {
    expect(voice.contains("package:sherpa_onnx"), isTrue,
        reason: "端侧离线识别（SenseVoice）");
    expect(voice.contains("OfflineRecognizer"), isTrue,
        reason: "SenseVoice 是非自回归离线模型，整段识别");
    expect(voice.contains("OfflineSenseVoiceModelConfig"), isTrue,
        reason: "必须用 SenseVoice 模型配置");
    expect(voice.contains("package:speech_to_text"), isFalse,
        reason: "系统识别链路已下线，输入框不得再引用 speech_to_text");
    expect(voice.contains('modelType: "zipformer2"'), isFalse,
        reason: "不得再走 X-ASR 的 zipformer2 加载器");
    expect(voice.contains("OnlineRecognizer"), isFalse,
        reason: "不得再建流式识别器（X-ASR 是真流式）");
    expect(voice.contains("encoder.int8.onnx"), isFalse,
        reason: "模型文件表不得再含 X-ASR 的 encoder/decoder/joiner");
    expect(voice.contains("assets/asr/sense-voice"), isTrue,
        reason: "识别模型必须是 SenseVoice zh/en/ja/ko/yue int8");
    expect(voice.contains("acceptWaveform"), isTrue,
        reason: "音频分片归一后整段喂进离线识别器");
    expect(voice.contains("r.decode(s)"), isTrue,
        reason: "整段解码取假设");
    expect(voice.contains("segRms < kSilenceRms"), isTrue,
        reason: "静音幻觉门禁：纯静音段不喂生成式模型，杜绝按住不说话误发「yeah」");
    expect(voice.contains("voiceSeen || settledText.isNotEmpty"), isTrue,
        reason: "尾段识别前确认整段说过话，双保险防静音幻觉");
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
    expect(voice.contains('"bytes": bytes'), isTrue,
        reason: "UI 线程只转发原始 PCM 字节，采样率实测/DSP/识别全在识别 isolate");
    expect(voice.contains("unawaited(_writeStatsFile("), isTrue,
        reason: "每句耗时/滞后统计异步落盘 voice_diag，真机慢时直接取证");
    expect(voice.contains("last_voice_stats.txt"), isTrue,
        reason: "统计文件落到 voice_diag，不依赖 logcat");
    // 分段伪流式：VAD 切句 + 每段整段识别 + 文本只追加不改写
    expect(voice.contains("kTailSilenceMs = 600"), isTrue,
        reason: "说过话后连续静音满阈值即提前定稿，不把收尾全堆到松手那一刻");
    expect(voice.contains("kVoiceRms = VoiceFrontEndConfig.voiceRms"), isTrue,
        reason: "VAD 语音门限只引用统一配置，不再写第二份字面量");
    expect(suppressor.contains("voiceRms = 0.010"), isTrue,
        reason: "VAD 语音门限 speech-rms 0.010（唯一来源在 VoiceFrontEndConfig）");
    expect(voice.contains("kSilenceRms = VoiceFrontEndConfig.silenceRms"),
        isTrue,
        reason: "VAD 静音门限只引用统一配置，不再写第二份字面量");
    expect(suppressor.contains("silenceRms = 0.003"), isTrue,
        reason: "VAD 静音门限 low-energy-rms 0.003（唯一来源在 VoiceFrontEndConfig）");
    expect(voice.contains("bool updateVad("), isTrue,
        reason: "逐片算 RMS 推进 VAD 状态，判定在识别 isolate 内完成");
    expect(voice.contains("void settleSegmentNow()"), isTrue,
        reason: "句尾静音达标要把当前段整段识别、定稿文本追加");
    expect(voice.contains("voiceSeen && silenceMs >= kTailSilenceMs"), isTrue,
        reason: "只有说过话、满静音才提前定稿，开头静音不误触发");
    expect(voice.contains("kResumeVoiceMs = 320"), isTrue,
        reason: "提前定稿后又持续开口要开新段续写，避免吞掉后半句");
    expect(voice.contains("postSettleBuf"), isTrue,
        reason: "定稿后的语音要缓存，续说时接上继续识别，不丢字");
    expect(voice.contains("kMaxSegmentMs = 8000"), isTrue,
        reason: "长句强制切段，避免一段过长拖慢识别/掉精度");
    expect(voice.contains('text = settledText;'), isTrue,
        reason: "松手直接取已定稿缓存文本作基线");
    expect(voice.contains("sampleRate: kMobileVoiceSampleRate"), isTrue,
        reason: "模型是 16k 训练分布，采样率必须对齐");
    expect(voice.contains("AudioEncoder.pcm16bits"), isTrue,
        reason: "取裸 PCM16 给识别器，不做容器编码");
    expect(voice.contains("Isolate.spawn"), isTrue,
        reason: "模型加载与识别必须在后台 isolate，不能卡 UI 线程");
    expect(manifest.contains("android.speech.RecognitionService"), isFalse,
        reason: "系统识别服务已不再使用，queries 里不应残留");
  });

  test("嘈杂环境降噪：流式 GTCRN + 自适应 VAD + 识别前 AGC", () {
    expect(voice.contains("voice_noise_suppressor.dart"), isTrue,
        reason: "独立纯 Dart 降噪/AGC/底噪模块，可在识别 isolate 单测");
    expect(voice.contains("OnlineSpeechDenoiser"), isTrue,
        reason: "流式 GTCRN 降噪（sherpa-onnx OnlineSpeechDenoiser），实时压底噪");
    expect(voice.contains("denoise_gtcrn.onnx"), isTrue,
        reason: "GTCRN 模型要进模型文件表并随版本号重抄");
    expect(voice.contains("noiseSuppress: true"), isTrue,
        reason: "系统降噪效果作为第一道（机型支持才生效），不依赖 ROM");
    expect(voice.contains("AndroidAudioSource.voiceRecognition"), isFalse,
        reason: "不得为降噪改回 VOICE_RECOGNITION 音源（部分 ROM 静音）");
    expect(voice.contains("flushDenoise()"), isTrue,
        reason: "收尾要 flush 流式降噪尾部，不丢句尾样本");
    expect(voice.contains("applyVoiceAgc("), isTrue,
        reason: "送 SenseVoice 前做 AGC 放大用户小声、峰值限幅");
    expect(voice.contains("hasSpeechActivity("), isTrue,
        reason: "识别前用降噪后音频做活动时长门禁，纯噪声段不进生成式模型");
    expect(suppressor.contains("AdaptiveNoiseFloor"), isTrue,
        reason: "VAD 门限按原始/降噪两路底噪自适应抬高，安静环境回退原阈值");
    expect(suppressor.contains("rawFloor.voiceThreshold"), isTrue,
        reason: "嘈杂环境底噪高于固定门限时仍能正确判段");
    expect(voice.contains("denoiseBroken"), isTrue,
        reason: "GTCRN 缺失/异常时降级纯 Dart 谱减，不能阻塞语音输入");
    expect(voice.contains("dspSuppressor"), isTrue,
        reason: "纯 Dart 谱减兜底常驻");
    // 统一：阈值/参数只在 VoiceFrontEndConfig 定义一份，监测链路只在
    // VoiceActivityMonitor 组装一份；调用方只调 monitor.process。
    expect(suppressor.contains("class VoiceFrontEndConfig"), isTrue,
        reason: "语音前端参数唯一真源");
    expect(suppressor.contains("class VoiceActivityMonitor"), isTrue,
        reason: "降噪后底噪 + 流式 AGC + VAD 判定统一收在一个监测器");
    expect(voice.contains("VoiceActivityMonitor"), isTrue,
        reason: "识别 isolate 必须复用统一监测器，不得自己拼门限");
    expect(voice.contains("monitor.process(raw: out, clean: clean)"), isTrue,
        reason: "一片样本只调一次 monitor.process 拿 VAD/电平结果");
    expect(suppressor.contains("StreamingVoiceAgc"), isTrue,
        reason: "降噪后、VAD/电平前的流式监听 AGC（只抬小声不抬底噪）");
    expect(
        suppressor.contains("agc.process(clean, noiseFloorRms: cleanFloor.floorRms)"),
        isTrue,
        reason: "流式 AGC 接在降噪之后，噪声天花板吃降噪路底噪");
    expect(suppressor.contains("softVoiceRms = 0.0045"), isTrue,
        reason: "安静房间软语音相对门限，补绝对门限 0.010 漏掉的小声");
    expect(suppressor.contains("agc.speechConfirmed"), isTrue,
        reason: "软语音分支须等 AGC 连续确认真语音，VAD 不对小声音过敏");
    // 调用方不得再散落门限/放大参数的字面量（统一从配置取）。
    expect(voice.contains("0.010"), isFalse,
        reason: "mobile_voice_input 不得再写语音门限字面量");
    expect(voice.contains("0.0045"), isFalse,
        reason: "mobile_voice_input 不得再写软语音门限字面量");
    expect(voice.contains("streamAgc.process"), isFalse,
        reason: "流式 AGC 由统一监测器驱动，调用方不再直接调");
  });
}
