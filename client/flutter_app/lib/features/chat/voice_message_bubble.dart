import "dart:async";
import "dart:math" as math;

import "package:flutter/material.dart";

import "../../core/config/media_url.dart";
import "../../core/services/tts_player.dart";

/// 微信式可重播语音消息气泡（手机端 / 桌面端共用）。
///
/// 设计要点：
///   - 左侧（他人）/ 右侧（自己）布局，圆角气泡
///   - 喇叭 icon + 声波条（waveform 数组画高度）+ 时长文字「23″」
///   - 整泡可点（含喇叭图标）：播放 / 暂停；加载中显示转圈，失败提示并展开文字兜底
///   - 播放中接入真实进度：声波条按已播比例点亮，右侧显示「当前秒/总秒」
///     （如 `3″/12″`），并用播放器实测时长校正服务端时长
///   - 转写文字：气泡下方常显「转文字」按钮（展开后变「收起」）；
///     长按（手机）/ 右键（电脑）仍保留菜单「转文字 / 删除」
///   - 无 waveform 时按 mediaUrl 生成稳定的差异化占位波形（各条语音不同）
class VoiceMessageBubble extends StatefulWidget {
  const VoiceMessageBubble({
    super.key,
    required this.mediaUrl,
    required this.isMe,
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

  /// 音频时长（毫秒）。
  final int durationMs;

  /// 波形数据（0.0-1.0），可空（空时按 mediaUrl 生成差异化占位）。
  final List<double>? waveform;

  /// 转写文本备份：默认收起，点「转文字」或菜单「转文字」展开。
  final String? transcript;

  /// 是否已读（未读时喇叭图标右上角显示小红点）。
  final bool isRead;

  /// 删除回调（长按菜单「删除」）：由宿主接入真实删除链路
  /// （移动端 = controller.removeMessage 落盘；未注入时气泡本地隐藏兜底）。
  final VoidCallback? onDelete;

  @override
  State<VoiceMessageBubble> createState() => _VoiceMessageBubbleState();
}

class _VoiceMessageBubbleState extends State<VoiceMessageBubble>
    with SingleTickerProviderStateMixin {
  late final AnimationController _pulseController;

  /// 本气泡的播放归属标识：传给 TtsPlayer.playFromUrl(owner:)，
  /// 状态/进度广播回传后据此判断「当前播放者是不是我」。
  final Object _playOwner = Object();

  StreamSubscription<TtsPlaybackState>? _stateSub;
  StreamSubscription<TtsPlaybackProgress>? _progressSub;

  /// 非空 = 当前正在播放的是本气泡（对应 TtsPlayer 代次）。
  int? _activeSeq;

  /// 已点击开播、等待音频就绪（加载态）。
  bool _loading = false;
  bool _loadFailed = false;
  bool _transcriptExpanded = false;
  bool _removedLocally = false;
  Duration _position = Duration.zero;

  /// 播放器实测时长（拿到后优先于服务端 durationMs）。
  Duration? _playerDuration;
  OverlayEntry? _menuEntry;

  bool get _isPlaying => _activeSeq != null;

  bool get _hasTranscript => widget.transcript?.trim().isNotEmpty == true;

  @override
  void initState() {
    super.initState();
    _pulseController = AnimationController(
      duration: const Duration(milliseconds: 650),
      vsync: this,
    );
    _stateSub = TtsPlayer.instance.onPlaybackState.listen(_onPlaybackState);
    _progressSub = TtsPlayer.instance.onProgress.listen(_onPlaybackProgress);
  }

  @override
  void dispose() {
    _closeMenu();
    _stateSub?.cancel();
    _progressSub?.cancel();
    _pulseController.dispose();
    super.dispose();
  }

  void _resetPlayback() {
    _activeSeq = null;
    _position = Duration.zero;
    _playerDuration = null;
    _loading = false;
    _pulseController.stop();
  }

  void _onPlaybackState(TtsPlaybackState state) {
    if (!mounted) return;
    if (state.playing && identical(state.owner, _playOwner)) {
      setState(() {
        _activeSeq = state.seq;
        _position = state.position;
        _loading = false;
        _loadFailed = false;
      });
      if (!_pulseController.isAnimating) {
        _pulseController.repeat(reverse: true);
      }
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
      _position = progress.position;
      final Duration? d = progress.duration;
      if (d != null && d > Duration.zero) {
        _playerDuration = d;
      }
    });
  }

  Future<void> _togglePlay() async {
    if (_loading) return;
    if (_isPlaying) {
      setState(_resetPlayback);
      await TtsPlayer.instance.stop();
      return;
    }

    setState(() {
      _loading = true;
      _loadFailed = false;
      _position = Duration.zero;
      _playerDuration = null;
    });

    final String fullUrl = MediaUrl.resolve(widget.mediaUrl);
    final bool ok =
        await TtsPlayer.instance.playFromUrl(fullUrl, owner: _playOwner);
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
      if (!_pulseController.isAnimating) {
        _pulseController.repeat(reverse: true);
      }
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
    final double progress = effectiveMs > 0
        ? (_position.inMilliseconds / effectiveMs).clamp(0.0, 1.0)
        : 0.0;
    final int elapsedSeconds = effectiveMs > 0
        ? (_position.inMilliseconds / 1000).floor().clamp(0, totalSeconds)
        : 0;
    final String durationText =
        _isPlaying ? "$elapsedSeconds″/$totalSeconds″" : "$totalSeconds″";

    final List<double> wave = widget.waveform ?? _defaultWaveform();
    final int waveCount = wave.length.clamp(3, 32);
    final List<double> bars = wave.take(waveCount).toList();

    final bool showTranscript = _hasTranscript && _transcriptExpanded;

    return Align(
      alignment: isMe ? Alignment.centerRight : Alignment.centerLeft,
      child: Container(
        constraints: BoxConstraints(
          maxWidth: MediaQuery.of(context).size.width * 0.7,
        ),
        margin: const EdgeInsets.symmetric(vertical: 4, horizontal: 8),
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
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
              Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  // 喇叭 icon（左侧/右侧根据 isMe 翻转）
                  if (!isMe) _buildSpeakerIcon(fg),
                  if (!isMe) const SizedBox(width: 8),
                  // 声波条（按播放进度点亮）
                  _buildWaveform(bars, fg, progress),
                  if (isMe) const SizedBox(width: 8),
                  if (isMe) _buildSpeakerIcon(fg),
                  const SizedBox(width: 8),
                  // 时长：空闲显示总长；播放中显示 当前秒/总秒
                  Text(
                    durationText,
                    style: theme.textTheme.bodySmall?.copyWith(
                      color: fg,
                      fontFeatures: const <FontFeature>[FontFeature.tabularFigures()],
                    ),
                  ),
                ],
              ),
              // 常显「转文字」按钮（展开后变「收起」）
              if (_hasTranscript) ...[
                const SizedBox(height: 2),
                Align(
                  alignment: isMe ? Alignment.centerRight : Alignment.centerLeft,
                  child: GestureDetector(
                    behavior: HitTestBehavior.opaque,
                    onTap: _toggleTranscript,
                    child: Padding(
                      padding: const EdgeInsets.symmetric(vertical: 4, horizontal: 2),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Icon(
                            _transcriptExpanded ? Icons.expand_less : Icons.notes,
                            size: 14,
                            color: fg.withValues(alpha: 0.75),
                          ),
                          const SizedBox(width: 3),
                          Text(
                            _transcriptExpanded ? "收起" : "转文字",
                            style: theme.textTheme.bodySmall?.copyWith(
                              color: fg.withValues(alpha: 0.75),
                              fontSize: 11,
                              fontWeight: FontWeight.w500,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
              ],
              // 转写文字：展开时在气泡下方展示
              if (showTranscript) ...[
                const SizedBox(height: 2),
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
            width: 22,
            height: 22,
            child: Padding(
              padding: const EdgeInsets.all(3),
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
            size: 22,
          );
    if (widget.isRead) return icon;
    return Stack(
      clipBehavior: Clip.none,
      children: [
        icon,
        Positioned(
          right: -2,
          top: -2,
          child: Container(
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

  Widget _buildWaveform(List<double> wave, Color color, double progress) {
    // 进度插值做 200ms 线性过渡，避免 onPositionChanged 跳步带来的台阶感；
    // 当前播放位置的那根柱子随 _pulseController 轻微起伏，提示「正在播」。
    return TweenAnimationBuilder<double>(
      tween: Tween<double>(end: progress),
      duration: const Duration(milliseconds: 200),
      curve: Curves.linear,
      builder: (BuildContext context, double value, Widget? child) {
        return AnimatedBuilder(
          animation: _pulseController,
          builder: (BuildContext context, Widget? _) {
            final double playedCount = value * wave.length;
            final int boundary = _isPlaying
                ? playedCount.floor().clamp(0, wave.length - 1)
                : -1;
            final double pulse = _isPlaying ? _pulseController.value : 0;
            return SizedBox(
              height: 24,
              child: Row(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.center,
                children: List<Widget>.generate(wave.length, (int i) {
                  final double t = (playedCount - i).clamp(0.0, 1.0);
                  // 未播段 0.5 透明度，已播段拉到 1.0
                  final double alpha = 0.5 + 0.5 * t;
                  double h = (wave[i] * 22).clamp(2.0, 24.0);
                  if (i == boundary) {
                    h = (h * (1 + 0.2 * pulse)).clamp(2.0, 24.0);
                  }
                  return Container(
                    margin: const EdgeInsets.symmetric(horizontal: 1),
                    width: 3,
                    height: h,
                    decoration: BoxDecoration(
                      color: color.withValues(alpha: alpha),
                      borderRadius: BorderRadius.circular(1.5),
                    ),
                  );
                }),
              ),
            );
          },
        );
      },
    );
  }

  List<double> _defaultWaveform() {
    // 按 mediaUrl 生成稳定且互不相同的 16 段自然语音波形（中间高两端低）。
    // 服务端不生成 waveform，此前所有气泡共用同一组占位、毫无区分度；
    // 用消息路径（含 UUID）做种子后，同一条消息每次重建波形一致，不同消息不同。
    int hash = 0x811c9dc5;
    for (final int c in widget.mediaUrl.codeUnits) {
      hash ^= c;
      hash = (hash * 0x01000193) & 0x7fffffff;
    }
    final math.Random rng = math.Random(hash);
    return List<double>.generate(16, (int i) {
      final double center = 1 - ((i - 7.5).abs() / 8.0);
      final double jitter = 0.55 + rng.nextDouble() * 0.45;
      return (0.32 + center * 0.55 * jitter + rng.nextDouble() * 0.12)
          .clamp(0.25, 1.0);
    });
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
          width: menuWidth / 2,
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
