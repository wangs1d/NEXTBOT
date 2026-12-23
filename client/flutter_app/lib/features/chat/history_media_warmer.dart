import "../../core/models/chat_models.dart";
import "../../core/utils/link_utils.dart";
import "media_archive.dart";
import "media_disk_cache.dart";

/// 聊天历史媒体预热（手机端 / 桌面端共用唯一实现）。
///
/// 背景：历史消息里的照片/封面全部走 [CachedMediaImage]（磁盘缓存层）。
/// 磁盘未命中时每张图都要现下载，"重开应用后照片一张张慢慢浮出来"就是这么来的。
/// 这里在**历史数据刚恢复到内存、还没渲染**时就把地址批量丢给
/// [MediaDiskCache.warm]，由后台通道（2 路并发、永不挤占前台）提前落盘。
///
/// 采集口径与渲染口径必须一致：mediaCards / pendingMediaCards / renderBlocks
/// 里的媒体块三处都会渲染缩略图，任何一处漏采都会留下"这张图还是慢"的尾巴。
///
/// 2026-12-19：补上**正文内嵌图**（markdown `![名](url)` / 裸图片 URL）。
/// 行程规划成稿就是把每个景点逐条写成 `![景点名](https://…/travel/media/assets/…)`，
/// 这些图既不进 mediaCards 也不进 renderBlocks——不采正文，成稿里的图就永远
/// 是"消息已经发出来了、图还在现下"（用户投诉的正是这个）。采集地址与
/// [MediaThumbnail] 渲染同口径走 [MediaArchive.cardThumbUrl]，预热不白做。
///
/// 返回值 = 本次真正交给预热的地址列表（去重后、与渲染同键），供测试与排查。
List<String> warmChatHistoryMedia(Iterable<ChatMessage> messages, {int cap = 300}) {
  final List<String> urls = <String>[];
  final Set<String> seen = <String>{};

  void collectUrl(String raw) {
    if (urls.length >= cap) return;
    final String resolved = LinkUtils.resolveMediaUrlForHeaders(raw);
    if (resolved.isEmpty || !resolved.startsWith("http")) return;
    final String key = MediaArchive.cardThumbUrl(resolved);
    if (!seen.add(key)) return;
    urls.add(key);
  }

  void collectCard(Map<String, dynamic> card) {
    collectUrl(card["thumbnailUrl"]?.toString().trim() ??
        card["mediaUrl"]?.toString().trim() ??
        "");
  }

  /// 原图口径（不拼 `?w=`）：用户照片的渲染端拉的就是原图（客户端按
  /// cacheWidth 缩放解码），预热必须同键，否则白预热、滑到才现下。
  void collectOriginal(String raw) {
    if (urls.length >= cap) return;
    final String resolved = LinkUtils.resolveMediaUrlForHeaders(raw);
    if (resolved.isEmpty || !resolved.startsWith("http")) return;
    if (!seen.add(resolved)) return;
    urls.add(resolved);
  }

  for (final ChatMessage m in messages) {
    if (urls.length >= cap) break;
    m.mediaCards?.forEach(collectCard);
    m.pendingMediaCards?.forEach(collectCard);
    // 用户自己发的照片（2026-12-21 起独立域 /agent/user-images/）：历史恢复
    // 后走 userImageUrls 渲染，换设备时也要提前拉回并归档。
    for (final String u in m.userImageUrls) {
      if (urls.length >= cap) break;
      collectOriginal(u);
    }
    // 正文 markdown 图（行程成稿的景点实拍）：与卡片同一采集/预热口径。
    collectTextImageUrls(m.text, collectUrl, cap - urls.length);
    final List<Map<String, dynamic>>? blocks = m.renderBlocks;
    if (blocks == null) continue;
    for (final Map<String, dynamic> block in blocks) {
      if (urls.length >= cap) break;
      if ((block["type"]?.toString() ?? "") != "media") continue;
      final List<dynamic>? cards = block["cards"] as List<dynamic>?;
      cards?.whereType<Map<String, dynamic>>().forEach(collectCard);
    }
  }

  if (urls.isEmpty) return urls;
  MediaDiskCache.instance.warm(urls);
  return urls;
}

/// 历史语音条预热归档（2026-12-21，用户口径：语音也要落本地永久保存）。
///
/// 语音此前纯流式播放：重开应用、换设备、或服务端文件异常时，历史里的语音条
/// 就点不动了。历史一恢复到内存就把这些音频交后台通道落永久归档，
/// 之后点播走本地字节（[playVoiceLocalFirst]），离线也能播。
///
/// 采集口径：`messages.voice` 的结构化载荷（`voiceMessage.mediaUrl`），
/// 只收 `/agent/voice/messages/` 下的服务端资产；外链音频不归档。
/// 上限 [cap] 条：语音短小，回填一屏（30 条）里通常只有几条，多设备同步也够用。
void warmHistoryVoiceMedia(Iterable<ChatMessage> messages, {int cap = 12}) {
  final List<String> urls = <String>[];
  final Set<String> seen = <String>{};
  for (final ChatMessage m in messages) {
    if (urls.length >= cap) break;
    for (final MessageAttachment a in m.attachments) {
      if (a.type != MessageAttachmentType.audio) continue;
      final String raw = a.url.trim();
      if (raw.isEmpty) continue;
      final String resolved = LinkUtils.resolveMediaUrlForHeaders(raw);
      if (resolved.isEmpty || !MediaArchive.shouldArchive(resolved)) continue;
      if (!seen.add(resolved)) continue;
      urls.add(resolved);
      break;
    }
  }
  if (urls.isEmpty) return;
  MediaArchive.instance.warm(urls);
}

/// 搜索结果卡到达即预热（2026-12-13）：把 mediaCards / renderBlocks 里的
/// 照片地址在**渲染之前**交后台通道落盘，消除「照片在卡片里加载一下才好」。
///
/// 与冷启动预热的区别：这里是消息实时到达时调用（media_ready / done），
/// URL 是全新的，本地任何缓存都没有——预热越早，卡片挂载时越可能已命中。
/// 采集的是 [MediaArchive.cardThumbUrl]（?w=400），与 [MediaThumbnail] 渲染
/// 完全同一把键；预热原图却渲染缩略图会因 stableUrl 不同而白预热。
void warmIncomingMediaCards(Iterable<Map<String, dynamic>> cards) {
  final Set<String> seen = <String>{};
  for (final Map<String, dynamic> card in cards) {
    final Object? raw = card["thumbnailUrl"] ?? card["mediaUrl"];
    final String resolved = LinkUtils.resolveMediaUrlForHeaders(
      raw?.toString().trim() ?? "",
    );
    final String thumb = MediaArchive.cardThumbUrl(resolved);
    if (thumb.isEmpty || !seen.add(thumb)) continue;
    MediaDiskCache.instance.warm(<String>[thumb]);
  }
}

/// 正文内嵌图到达即预热（2026-12-19，流式/收口两处都调用）。
///
/// 与卡片预热的区别只在采集源：行程成稿是**一段 markdown 正文**，景点实拍图
/// 以 `![名](…)` 形式嵌在文字里。消息一到（流式 chunk / done finalText）就把
/// 已出现的图交给后台通道落盘，用户滚到那一段时图已经在磁盘上——不会出现
/// 「文字发出来了，图一张张慢慢浮/或者干脆加载不出」。
///
/// 去重：同一 URL 只在会话内首次入队（流式几十个 chunk 反复扫正文，
/// 否则每次都要走一遍落盘检查）。进程内静态表，超阈值清空防无限增长。
final Set<String> _textWarmed = <String>{};

void warmIncomingTextMedia(String text, {int cap = 40}) {
  if (text.isEmpty) return;
  // 快速拒绝：正文里既没有 markdown 图也没有行程媒体路径就不必扫。
  if (!text.contains("](") && !text.contains("/travel/media/")) return;
  final List<String> collected = <String>[];
  collectTextImageUrls(
    text,
    (String raw) {
      // 与渲染同口径：相对路径补全 / 缩略图键归一，预热与出图同一把键。
      final String resolved = LinkUtils.resolveMediaUrlForHeaders(raw);
      if (resolved.isEmpty || !resolved.startsWith("http")) return;
      collected.add(MediaArchive.cardThumbUrl(resolved));
    },
    cap,
  );
  if (collected.isEmpty) return;
  if (_textWarmed.length > 2000) _textWarmed.clear(); // 超阈值清空，防无限增长
  final List<String> pending = <String>[];
  for (final String url in collected) {
    if (url.isEmpty || !_textWarmed.add(url)) continue;
    pending.add(url);
  }
  if (pending.isEmpty) return;
  MediaDiskCache.instance.warm(pending);
}

/// markdown 图 `![alt](url)`：url 到第一个右括号为止（URL 里不含空白/括号）。
final RegExp _mdImageRe = RegExp(r"!\[[^\]]*\]\(\s*([^)\s]+)\s*\)");

/// 裸图片 URL（正文里没被 markdown 包裹的直链）。
final RegExp _bareImageRe = RegExp(
  r'https?://[^\s)\]<>"]+\.(?:jpe?g|png|gif|webp|avif|bmp|svg)(?:\?[^\s)\]<>"]*)?',
  caseSensitive: false,
);

/// 服务端资产**相对路径**（`/travel/media/assets/poi-xxxx/yyyy-card.webp`）。
/// 前面不能紧跟域名/字母（前面是 `.com` 的 `p` 之类）——否则会把绝对地址
/// 也切出一段相对路径来重复采集；绝对地址已由上面两条正则覆盖。
final RegExp _relativeAssetsRe = RegExp(
  r'(?<![\w.:/])/travel/media/assets/[^\s)\]<>"]+',
);

/// 从正文抽取内嵌图片地址（逐条回调原文，由调用方归一/预热）。
///
/// 三条来源会互相重叠（markdown 图里的绝对地址同时命中「裸图片 URL」），
/// 这里按原始地址去重，调用方拿到的就是干净的唯一列表。
void collectTextImageUrls(String text, void Function(String) onUrl, int cap) {
  if (cap <= 0 || text.isEmpty) return;
  final Set<String> seen = <String>{};
  int emitted = 0;
  void emit(String raw) {
    if (emitted >= cap) return;
    final String url = raw.trim();
    if (url.isEmpty || !seen.add(url)) return;
    emitted++;
    onUrl(url);
  }

  for (final RegExpMatch m in _mdImageRe.allMatches(text)) {
    if (emitted >= cap) return;
    emit(m.group(1) ?? "");
  }
  for (final RegExpMatch m in _bareImageRe.allMatches(text)) {
    if (emitted >= cap) return;
    emit(m.group(0) ?? "");
  }
  for (final RegExpMatch m in _relativeAssetsRe.allMatches(text)) {
    if (emitted >= cap) return;
    emit(m.group(0) ?? "");
  }
}
