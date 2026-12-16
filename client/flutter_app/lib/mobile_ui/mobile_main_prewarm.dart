import "dart:async";
import "dart:io" show Platform;

import "package:flutter/foundation.dart" show debugPrint, kIsWeb;
import "package:flutter/widgets.dart" show AssetImage, BuildContext, precacheImage;

import "../core/services/digital_human_avatar_store.dart";
import "../core/services/digital_human_local_matte.dart";
import "mobile_voice_input.dart";

/// 登录页停留期的「主界面预加载」（2026-12-16，对齐主流 App 的做法）。
///
/// 登录成功后不再压纯黑过渡等预加载，所以把主壳首屏需要的基础设施挪到
/// 登录页空档期提前做掉（账号无关的部分）：
///  1. 主壳数字人头像的兜底图（assets/agent_avatars/muse.png）预热进图片
///     缓存——进主壳第一帧就能直接画出来，不再首帧解码；
///  2. [DigitalHumanAvatarStore] 就绪（目录扫描）；
///  3. 端侧语音识别模型资源从 APK 落到应用目录（~169MB，首次一次性拷贝；
///     Android 原生独立 IO 线程分块拷贝，已就绪秒过）——进主壳后首次
///     「按住说话」只付建识别器的成本；
///  4. 端上抠图模型预热（当前 actor 没有待抠头像时内部直接跳过）。
///
/// 账号相关的数据（对话历史、头像、Agent 档案、资料库）登录前拿不到，
/// 仍然在登录成功/进主壳后后台拉取；主壳首屏先渲染本地已有内容。
///
/// 幂等：整个进程只跑一次；所有步骤静默容错，失败不影响登录页。
class MobileMainPrewarm {
  MobileMainPrewarm._();

  static bool _started = false;

  /// 兜底数字人形象（主壳/聊天页在数字人视图未就绪时显示的那张）。
  static const String fallbackAgentAsset = "assets/agent_avatars/muse.png";

  /// 登录页首帧画出后调用：先把兜底图预热进缓存，再在后台跑重 I/O。
  static void schedule(BuildContext context) {
    if (_started) return;
    _started = true;
    if (kIsWeb) return;
    if (!(Platform.isAndroid || Platform.isIOS)) return;
    if (Platform.environment.containsKey("FLUTTER_TEST")) return;
    try {
      unawaited(precacheImage(
        const AssetImage(fallbackAgentAsset),
        context,
      ).catchError((Object _) {}));
    } catch (_) {}
    unawaited(_run());
  }

  static Future<void> _run() async {
    // 让登录页首帧先彻底画完、留一点输入响应余量，再做重 I/O。
    await Future<void>.delayed(const Duration(milliseconds: 400));
    try {
      await DigitalHumanAvatarStore.instance.ready;
    } catch (e) {
      debugPrint("[MainPrewarm] avatar store ready ignored: $e");
    }
    await MobileVoiceInput.prewarmModelFiles();
    try {
      unawaited(DigitalHumanLocalMatte.preload());
    } catch (_) {}
  }
}