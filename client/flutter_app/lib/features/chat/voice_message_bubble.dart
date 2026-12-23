import "dart:async";

import "package:flutter/material.dart";

import "../../core/services/tts_player.dart";
import "../../core/services/voice_playback_queue.dart";
import "voice_local_playback.dart";

/// 微信式可重播语音消息气泡（手机端 / 桌面端共用）。
///
/// 设计要点（对齐微信语音条）：
///   - 左侧（他人）/ 右侧（自己）布局，紧凑圆角气泡，宽度随时长自然伸缩
///   - 喇叭 icon + 时长文字「23″」，不铺长声波条（此前 16 根声波条把气泡拉得又长又怪）
///   - 整泡可点：播放 / 暂停；加载中显示转圈，失败提示并自动展开文字兜底
///   - 转写文字不常显按钮：长按（手机）/ 右键（电脑）菜单里点「转文字」展开 / 收起
///   - 播放中接入真实进度：用播放器实测时长校正服务端时长
class VoiceMessageBubble extends StatefulWidget {
  const VoiceMessageBubble({
    super.key,
    required this.mediaUrl,
    required this.isMe,
    this.messageId,
    this.durationMs = 0,
    this.waveform,
    this.transcript,
    this.isRead = true,
    this.onDelete,
  });

  /// 服务端返回的可访问路径，如 `/agent/voice/messages/.../xxx.mp3`。
  final String mediaUrl;

  /// 是否为自己发的消息（影响左右布局与配色）。
  final bool isMe;

  /// 消息 id：连播协调器据此在语音队列里定位本条。传了才启用「未读连播」；
  /// 不传（如单测里的裸气泡）时退化为点一条播一条、红点走 [isRead] 静态值。
  final String? messageId;

  /// 音频时长（毫秒）。
  final int durationMs;

  /// 波形数据（0.0-1.0），可空（空时按 mediaUrl 生成差异化占位）。
  final List<double>? waveform;

  /// 转写文本备份：默认收起，长按/右键菜单「转文字」展开。
  final String? transcript;

  /// 是否已读（未读时喇叭图标右上角显示小红点）。
  final bool isRead;

  /// 删除回调（长按菜单「删除」）：由宿主接入真实删除链路
  /// （移动端 = controller.removeMessage 落盘；未注入时气泡本地隐藏兜底）。
  final VoidCallback? onDelete;

  @override
  State<VoiceMessageBubble> createState() => _VoiceMessageBubbleState();
}

class _VoiceMessageBubbleState extends State<VoiceMessageBubble> {
  /// 播放归属标识：连播模式下统一从协调器按 messageId 取（这样协调器续播
  /// 下一条时，对应气泡能认出「现在是我」）；裸气泡（无 messageId）仍自带 token。
  Object get _playOwner => widget.messageId == null
      ? _fallbackOwner
      : VoicePlaybackQueue.instance.ownerFor(widget.messageId!);
  final Object _fallbackOwner = Object();

  StreamSubscription<TtsPlaybackState>? _stateSub;
  StreamSubscription<TtsPlaybackProgress>? _progressSub;

  /// 非空 = 当前正在播放的是本气泡（对应 TtsPlayer 代次）。
  int? _activeSeq;

  /// 已点击开播、等待音频就绪（加载态）。
  bool _loading = false;
  bool _loadFailed = false;
  bool _transcriptExpanded = false;
  bool _removedLocally = false;

  /// 播放器实测时长（拿到后优先于服务端 durationMs）。
  Duration? _playerDuration;
  OverlayEntry? _menuEntry;

  bool get _isPlaying => _activeSeq != null;

  bool get _hasTranscript => widget.transcript?.trim().isNotEmpty == true;

  @override
  void initState() {
    super.initState();
    _stateSub = TtsPlayer.instance.onPlaybackState.listen(_onPlaybackState);
    _progressSub = TtsPlayer.instance.onProgress.listen(_onPlaybackProgress);
    // 已读状态变化（本条播完标已读、或外部标已读）→ 刷新喇叭红点。
    VoicePlaybackQueue.instance.changes.addListener(_onReadStateChanged);
  }

  @override
  void dispose() {
    _closeMenu();
    _stateSub?.cancel();
    _progressSub?.cancel();
    VoicePlaybackQueue.instance.changes.removeListener(_onReadStateChanged);
    super.dispose();
  }

  void _onReadStateChanged() {
    if (!mounted) return;
    // 只有本条消息Id对应的已读态变化才需要重绘；revision 是全局自增，
    // 这里无条件 setState 成本极低（气泡数量有限），换取实现简单可靠。
    setState(() {});
  }

  /// 本条是否已读：有 messageId 时以协调器持久化状态为准，否则用静态入参。
  bool get _effectiveIsRead => widget.messageId == null
      ? widget.isRead
      : VoicePlaybackQueue.instance.isRead(widget.messageId!);

  void _resetPlayback() {
    _activeSeq = null;
    _playerDuration = null;
    _loading = false;
  }

  void _onPlaybackState(TtsPlaybackState state) {
    if (!mounted) return;
    if (state.playing && identical(state.owner, _playOwner)) {
      setState(() {
        _activeSeq = state.seq;
        _loading = false;
        _loadFailed = false;
      });
      return;
    }
    // 其他播放者开播 / 当前播放停止 / 被新播放顶替：本气泡都不是播放者
    if (_activeSeq != null) {
      setState(_resetPlayback);
    }
    // 注：_loading 不在这里清除——它由本气泡 playFromUrl 的返回结果收尾，
    // 避免开播前内部 dispose 派发的 playing=false 把加载态闪没。
  }

  void _onPlaybackProgress(TtsPlaybackProgress progress) {
    final int? active = _activeSeq;
    if (active == null || !mounted) return;
    if (progress.seq != null && progress.seq != active) return;
    if (progress.owner != null && !identical(progress.owner, _playOwner)) return;
    setState(() {
      final Duration? d = progress.duration;
      if (d != null && d > Duration.zero) {
        _playerDuration = d;
      }
    });
  }

  Future<void> _togglePlay() async {
    if (_loading) return;

    // 连播模式（两端真实消息）：交给协调器。它负责「未读→连播后续未读、
    // 已读→单条、再点正在播的那条→暂停」，并统一分配 owner。
    if (widget.messageId != null) {
      if (_isPlaying) {
        // 暂停由协调器统一处理（含取消连播游标），本地态随播放停止广播复位。
        setState(_resetPlayback);
      } else {
        setState(() {
          _loading = true;
          _loadFailed = false;
          _playerDuration = null;
        });
      }
      final bool started =
          await VoicePlaybackQueue.instance.toggle(widget.messageId!);
      if (!mounted) return;
      if (_isPlaying) {
        // 开播成功（状态广播可能早于 future 返回）：补齐本地态，去掉加载圈。
        setState(() {
          _activeSeq = TtsPlayer.instance.currentSeq;
          _loading = false;
          _loadFailed = false;
        });
        return;
      }
      if (_loading || !started) {
        // 失败或点到暂停：清掉加载态；started=false 且非暂停时给失败提示。
        final bool wasLoading = _loading;
        setState(() {
          _loading = false;
          _activeSeq = null;
          if (wasLoading && !started) {
            _loadFailed = true;
            if (_hasTranscript) _transcriptExpanded = true;
          }
        });
        if (wasLoading && !started) _toast("语音播放失败，请稍后重试");
      }
      return;
    }

    // 裸气泡兜底（单测 / 未接消息Id的场景）：点一条播一条。
    if (_isPlaying) {
      setState(_resetPlayback);
      await TtsPlayer.instance.stop();
      return;
    }

    setState(() {
      _loading = true;
      _loadFailed = false;
      _playerDuration = null;
    });

    // 本地归档优先（2026-12-21）：命中即零网络播放，未命中先归档再播，
    // 归档不可用才退回流式 URL——语音要能永久回放，不能只靠服务端文件。
    final bool ok = await playVoiceLocalFirst(
      widget.mediaUrl,
      owner: _playOwner,
    );
    if (!mounted) return;
    if (!ok) {
      setState(() {
        _loading = false;
        _activeSeq = null;
        _loadFailed = true;
        if (_hasTranscript) _transcriptExpanded = true;
      });
      _toast("语音播放失败，请稍后重试");
      return;
    }
    // 状态广播可能先于 / 晚于 future 返回：若本气泡已是当前播放者但事件
    // 还没派发到，补齐本地播放态，避免加载圈一直转。
    if (_activeSeq == null &&
        identical(TtsPlayer.instance.currentOwner, _playOwner)) {
      setState(() {
        _activeSeq = TtsPlayer.instance.currentSeq;
        _loading = false;
      });
    }
  }

  // ── 长按 / 右键菜单（微信式深色横排：转文字 / 删除） ──────────────

  void _showMenu(Offset globalPosition) {
    if (_menuEntry != null) {
      _closeMenu();
      return;
    }
    final OverlayState? overlay = Overlay.maybeOf(context, rootOverlay: true);
    if (overlay == null) return;

    _menuEntry = OverlayEntry(
      builder: (BuildContext ctx) => _VoiceMenuOverlay(
        anchor: globalPosition,
        hasTranscript: _hasTranscript,
        onDismiss: _closeMenu,
        onTranscribe: () {
          _closeMenu();
          _toggleTranscript();
        },
        onDelete: () {
          _closeMenu();
          if (widget.onDelete != null) {
            widget.onDelete!();
          } else {
            // 宿主未接删除链路：本地隐藏兜底（桌面端当前无消息删除 API）
            if (!mounted) return;
            setState(() => _removedLocally = true);
          }
        },
      ),
    );
    overlay.insert(_menuEntry!);
  }

  void _toggleTranscript() {
    if (!_hasTranscript) {
      _toast("转写还没好，稍后再试");
      return;
    }
    setState(() => _transcriptExpanded = !_transcriptExpanded);
  }

  void _closeMenu() {
    _menuEntry?.remove();
    _menuEntry = null;
  }

  void _toast(String message) {
    final ScaffoldMessengerState? messenger = ScaffoldMessenger.maybeOf(context);
    if (messenger == null) return;
    messenger
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(message), duration: const Duration(seconds: 1)));
  }

  @override
  Widget build(BuildContext context) {
    if (_removedLocally) {
      return const SizedBox.shrink();
    }
    final theme = Theme.of(context);
    final cs = theme.colorScheme;

    final bool isMe = widget.isMe;
    final Color bg = isMe ? cs.primary : cs.surfaceContainerHighest;
    final Color fg = isMe ? cs.onPrimary : cs.onSurface;

    // 播放器实测时长优先（onDurationChanged），没有时用服务端时长；
    // 与服务端 agent-voice-tools.ts 的 Math.round(durationMs / 1000) 同口径：
    // 旧实现用 ceil（1.2s 会显示 2″）且 clamp 到 99（长语音被截成 99″），
    // 与工具回执的秒数对不上，正是「语音条后面显示时间不准」的直接原因。
    final int effectiveMs =
        (_playerDuration != null && _playerDuration!.inMilliseconds > 0)
            ? _playerDuration!.inMilliseconds
            : widget.durationMs;
    final int totalSeconds = (effectiveMs / 1000).round().clamp(1, 599);
    // 微信式语音条：只显示总时长（播放中不切成「3″/12″」导致宽度跳动）。
    final String durationText = "$totalSeconds″";
    // 气泡宽度随时长自然伸缩（1s 短泡 → 长语音更宽），不再被声波条撑长。
    final double bubbleWidth = (76 + totalSeconds * 3.2).clamp(76.0, 196.0);

    final bool showTranscript = _hasTranscript && _transcriptExpanded;

    return Align(
      alignment: isMe ? Alignment.centerRight : Alignment.centerLeft,
      child: Container(
        constraints: BoxConstraints(
          maxWidth: MediaQuery.of(context).size.width * 0.7,
        ),
        margin: const EdgeInsets.symmetric(vertical: 4, horizontal: 8),
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
        decoration: BoxDecoration(
          color: bg,
          borderRadius: BorderRadius.only(
            topLeft: const Radius.circular(16),
            topRight: const Radius.circular(16),
            bottomLeft: Radius.circular(isMe ? 16 : 4),
            bottomRight: Radius.circular(isMe ? 4 : 16),
          ),
        ),
        // 整泡点击播放/暂停；手机长按 / 电脑右键 → 微信式菜单（转文字/删除）
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTap: _togglePlay,
          onLongPressStart: (LongPressStartDetails d) => _showMenu(d.globalPosition),
          onSecondaryTapUp: (TapUpDetails d) => _showMenu(d.globalPosition),
          child: Column(
            crossAxisAlignment: isMe ? CrossAxisAlignment.end : CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              SizedBox(
                width: bubbleWidth,
                child: Row(
                  mainAxisAlignment: MainAxisAlignment.spaceBetween,
                  children: [
                    if (!isMe) _buildSpeakerIcon(fg),
                    // 时长始终显示总长（微信同款）
                    Text(
                      durationText,
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: fg,
                        fontFeatures: const <FontFeature>[
                          FontFeature.tabularFigures(),
                        ],
                      ),
                    ),
                    if (isMe) _buildSpeakerIcon(fg),
                  ],
                ),
              ),
              // 转写文字：不常显按钮，长按/右键菜单「转文字」展开后在气泡下方展示
              if (showTranscript) ...[
                const SizedBox(height: 6),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                  decoration: BoxDecoration(
                    color: fg.withValues(alpha: 0.08),
                    borderRadius: BorderRadius.circular(6),
                  ),
                  child: Text(
                    widget.transcript!.trim(),
                    style: theme.textTheme.bodySmall?.copyWith(
                      color: fg.withValues(alpha: 0.85),
                      height: 1.4,
                    ),
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildSpeakerIcon(Color color) {
    final Widget icon = _loading
        ? SizedBox(
            width: 20,
            height: 20,
            child: Padding(
              padding: const EdgeInsets.all(2.5),
              child: CircularProgressIndicator(
                strokeWidth: 2,
                valueColor: AlwaysStoppedAnimation<Color>(color),
              ),
            ),
          )
        : Icon(
            _loadFailed
                ? Icons.error_outline
                : (_isPlaying ? Icons.pause_circle_filled : Icons.graphic_eq),
            color: _loadFailed ? color.withValues(alpha: 0.75) : color,
            size: 20,
          );
    if (_effectiveIsRead) return icon;
    return Stack(
      clipBehavior: Clip.none,
      children: [
        icon,
        Positioned(
          right: -2,
          top: -2,
          child: Container(
            key: const ValueKey<String>("voice-unread-dot"),
            width: 7,
            height: 7,
            decoration: const BoxDecoration(
              color: Color(0xFFFA5151),
              shape: BoxShape.circle,
            ),
          ),
        ),
      ],
    );
  }
}

/// 微信式深色横排菜单（转文字 / 删除）。
///
/// 全屏透明屏障负责点外部关闭；菜单条锚定在长按点上方，
/// 靠近顶部时翻转到下方，左右越界自动收进屏内。
class _VoiceMenuOverlay extends StatelessWidget {
  const _VoiceMenuOverlay({
    required this.anchor,
    required this.hasTranscript,
    required this.onDismiss,
    required this.onTranscribe,
    required this.onDelete,
  });

  final Offset anchor;
  final bool hasTranscript;
  final VoidCallback onDismiss;
  final VoidCallback onTranscribe;
  final VoidCallback onDelete;

  static const Color _menuBg = Color(0xE6484848);
  static const Color _menuFg = Color(0xFFE8E8EC);

  @override
  Widget build(BuildContext context) {
    final Size screen = MediaQuery.sizeOf(context);
    const double menuHeight = 58;
    // 两项横排：每项约 68 宽 + 分隔线
    const double menuWidth = 137;

    double left = anchor.dx - menuWidth / 2;
    left = left.clamp(8.0, screen.width - menuWidth - 8.0);

    // 优先出现在手指/光标上方（微信语义），越顶翻到下方
    double top = anchor.dy - menuHeight - 14;
    final bool flipBelow = top < MediaQuery.paddingOf(context).top + 8;
    if (flipBelow) top = anchor.dy + 14;
    top = top.clamp(8.0, screen.height - menuHeight - 8.0);

    Widget item({
      required IconData icon,
      required String label,
      required VoidCallback onTap,
      bool muted = false,
    }) {
      final Color color = muted ? _menuFg.withValues(alpha: 0.45) : _menuFg;
      return GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: onTap,
        child: SizedBox(
          width: (menuWidth - 1) / 2,
          height: menuHeight,
          child: Column(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              Icon(icon, size: 18, color: color),
              const SizedBox(height: 3),
              Text(
                label,
                style: TextStyle(fontSize: 11, color: color, decoration: TextDecoration.none),
              ),
            ],
          ),
        ),
      );
    }

    Widget divider() => Container(width: 1, height: 34, color: Colors.white.withValues(alpha: 0.15));

    return Stack(
      children: [
        // 全屏屏障：点外部关闭
        Positioned.fill(
          child: GestureDetector(
            behavior: HitTestBehavior.opaque,
            onTap: onDismiss,
            onLongPress: onDismiss,
            onSecondaryTap: onDismiss,
          ),
        ),
        Positioned(
          left: left,
          top: top,
          child: Container(
            width: menuWidth,
            height: menuHeight,
            decoration: BoxDecoration(
              color: _menuBg,
              borderRadius: BorderRadius.circular(10),
              boxShadow: const [
                BoxShadow(color: Color(0x66000000), blurRadius: 18, offset: Offset(0, 4)),
              ],
            ),
            child: Row(
              children: [
                item(icon: Icons.notes, label: "转文字", onTap: onTranscribe, muted: !hasTranscript),
                divider(),
                item(icon: Icons.delete_outline, label: "删除", onTap: onDelete),
              ],
            ),
          ),
        ),
      ],
    );
  }
}
