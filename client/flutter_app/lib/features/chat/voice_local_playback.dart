import "dart:io";

import "package:flutter/foundation.dart";

import "../../core/config/media_url.dart";
import "../../core/services/tts_player.dart";
import "media_archive.dart";

/// 语音条播放：**本地归档优先**（2026-12-21 用户定调）。
///
/// 口径（与 `sent_media/`、`media_archive/` 同一套：永久、不参与 LRU 淘汰、
/// 卸载才清）：
///   1. 命中本地归档 → 直接播本地字节，零网络、离线可播；
///   2. 未命中 → 先下载落归档再播；下载失败才退回旧行为（流式 URL）。
///
/// 为什么必须这样：语音文件此前只在服务端有一份，手机端纯按 URL 流式播放。
/// 换设备 / 服务端文件异常 / 网络差时，历史里的语音条就成了「点不动的死泡」，
/// 而用户要求的是「所有媒体、语音都保存本地，永远能回放」。
///
/// 失败兜底绝不静默：归档失败仍会尝试流式播放，能播就不影响体验；
/// 两路都失败才返回 false（调用方负责提示与复位播放态）。
Future<bool> playVoiceLocalFirst(String mediaUrl, {Object? owner}) async {
  final String fullUrl = MediaUrl.resolve(mediaUrl);
  if (fullUrl.isEmpty) return false;

  File? local = MediaArchive.instance.peek(fullUrl);
  local ??= await MediaArchive.instance.fileFor(fullUrl);
  if (local != null) {
    try {
      final List<int> bytes = await local.readAsBytes();
      if (bytes.isNotEmpty) {
        final bool ok = await TtsPlayer.instance.playFromBytes(
          Uint8List.fromList(bytes),
          format: voiceFormatOf(fullUrl),
          owner: owner,
        );
        if (ok) return true;
      }
    } catch (e) {
      debugPrint("[VoiceLocalPlayback] 本地归档播放失败，退回流式: $e");
    }
  }
  return TtsPlayer.instance.playFromUrl(fullUrl, owner: owner);
}

/// 语音文件格式（交给播放器落临时文件时用）。
///
/// 服务端只收 mp3，但历史里的旧行可能是 m4a / aac / wav；按扩展名给，
/// 认不出来按 mp3 处理（播放器能靠字节头自识别）。
String voiceFormatOf(String url) {
  final Uri? uri = Uri.tryParse(url);
  final String path = (uri?.path ?? url).toLowerCase();
  for (final String ext in const <String>["mp3", "m4a", "aac", "wav", "ogg"]) {
    if (path.endsWith(".$ext")) return ext;
  }
  return "mp3";
}
