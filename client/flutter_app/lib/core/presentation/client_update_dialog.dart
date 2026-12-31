import "dart:async";

import "package:flutter/material.dart";

import "../services/client_update_checker.dart";
import "../services/client_update_installer.dart";
import "client_update_flow_view.dart";

/// 客户端升级弹窗（启动版本检查触发）。
///
/// - 软提醒（forced=false）：「发现新版本」，可暂不更新继续使用。
/// - 强制锁（forced=true）：本地版本低于 minVersion，弹窗不可关闭
///   （点空白/Esc/系统返回均无效），唯一出口是升级到新版本。
///
/// 点「立即升级」就地进入应用内下载流程（进度条 → 「重启完成更新」→
/// 静默覆盖安装并自动拉起新版），全程不跳浏览器；下载流为全局共享单飞
/// （2026-10-28），弹窗关闭不终止后台预下载。侧栏「检查更新」按钮的手动
/// 检查不走弹窗——已是最新走右上角玻璃通知卡、其余结果走更新按钮正上方
/// 浮卡（见 update_result_card.dart）；仅强锁场景经 showClientUpdateDialog
/// 以不可关闭弹窗截停（可选升级启动时已改为后台预下载 + 左下角胶囊，
/// 不再弹模态）。
Future<void> showClientUpdateDialog({
  required BuildContext context,
  required ClientManifest manifest,
  required String localVersion,
  required bool forced,
}) {
  return showDialog<void>(
    context: context,
    barrierDismissible: false,
    barrierColor: Colors.black54,
    builder: (BuildContext ctx) => _ClientUpdateDialogBody(
      manifest: manifest,
      localVersion: localVersion,
      forced: forced,
    ),
  );
}

/// 安装完成后重启应用的「安装完成」提示（安卓）：读取启动时消费的待安装
/// 标记，当前版本已达标即弹打勾动画，约 2.6s 自动关闭（也可点「完成」）。
Future<void> showUpdateCompletedDialog({
  required BuildContext context,
  required String version,
  Duration autoCloseAfter = const Duration(milliseconds: 2600),
}) {
  return showDialog<void>(
    context: context,
    barrierDismissible: true,
    barrierColor: Colors.black54,
    builder: (BuildContext ctx) => _UpdateCompletedDialogBody(
      version: version,
      autoCloseAfter: autoCloseAfter,
    ),
  );
}

class _UpdateCompletedDialogBody extends StatefulWidget {
  const _UpdateCompletedDialogBody({
    required this.version,
    required this.autoCloseAfter,
  });

  final String version;
  final Duration autoCloseAfter;

  @override
  State<_UpdateCompletedDialogBody> createState() =>
      _UpdateCompletedDialogBodyState();
}

class _UpdateCompletedDialogBodyState extends State<_UpdateCompletedDialogBody> {
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    _timer = Timer(widget.autoCloseAfter, () {
      if (mounted) Navigator.of(context).maybePop();
    });
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final ColorScheme cs = Theme.of(context).colorScheme;
    return Dialog(
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(18),
        side: BorderSide(color: cs.outline),
      ),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 320),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(24, 26, 24, 20),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              UpdateSuccessCheck(
                size: 56,
                ink: cs.onSurface,
                checkColor: cs.surface,
              ),
              const SizedBox(height: 12),
              Text(
                "安装完成",
                style: TextStyle(
                  fontSize: 17,
                  height: 1.3,
                  fontWeight: FontWeight.w700,
                  color: cs.onSurface,
                ),
              ),
              const SizedBox(height: 4),
              Text(
                "已更新到 v${widget.version}",
                style: TextStyle(
                  fontSize: 13,
                  height: 1.4,
                  color: cs.onSurfaceVariant,
                ),
              ),
              const SizedBox(height: 16),
              FilledButton(
                onPressed: () => Navigator.of(context).maybePop(),
                style: FilledButton.styleFrom(
                  minimumSize: const Size(96, 34),
                  shape: const StadiumBorder(),
                ),
                child: const Text("完成"),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _ClientUpdateDialogBody extends StatefulWidget {
  const _ClientUpdateDialogBody({
    required this.manifest,
    required this.localVersion,
    required this.forced,
  });

  final ClientManifest manifest;
  final String localVersion;
  final bool forced;

  @override
  State<_ClientUpdateDialogBody> createState() =>
      _ClientUpdateDialogBodyState();
}

class _ClientUpdateDialogBodyState extends State<_ClientUpdateDialogBody> {
  ClientUpdateFlowController? _flow;

  void _startFlow() {
    // 下载流为全局共享单飞（2026-10-28 主流式）：若后台已在预下载
    // （左下角胶囊），这里直接并入同一条流展示进度，不再另起下载
    sharedUpdateFlow(
      downloadUrl: widget.manifest.url,
      version: widget.manifest.latest,
      manifest: widget.manifest,
    );
    ensureSharedUpdateDownloading();
    setState(() => _flow = activeSharedUpdateFlow);
  }

  @override
  void dispose() {
    // 只解绑不取消（2026-10-28 起共享流归全局所有）：弹窗任何路径退出
    // （含点空白/Esc）后台预下载继续，左下角胶囊继续反映进度
    _flow = null;
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final ColorScheme cs = Theme.of(context).colorScheme;
    final List<String> conciseNotes = _conciseNotes(widget.manifest.notes);
    final String fallbackNote = widget.forced
        ? "当前版本 v${widget.localVersion} 已不可用，请升级到 v${widget.manifest.latest} 后继续使用。"
        : "建议升级到最新版本，获得更好的使用体验。";
    final List<String> notes =
        conciseNotes.isEmpty ? <String>[fallbackNote] : conciseNotes;

    return ListenableBuilder(
      listenable: _flow ?? const _NeverNotifies(),
      builder: (BuildContext context, _) {
        final ClientUpdatePhase? phase = _flow?.phase;
        final bool canPop =
            !widget.forced && !(_flow?.blocksDismissal ?? false);
        final String headline = switch (phase) {
          null => widget.forced ? "版本过旧，需要升级" : "发现新版本",
          ClientUpdatePhase.completed => "更新完成",
          ClientUpdatePhase.downloaded => "准备安装",
          ClientUpdatePhase.failed => "更新失败",
          _ => "正在更新",
        };
        return PopScope(
          canPop: canPop,
          child: Dialog(
            insetPadding: const EdgeInsets.symmetric(horizontal: 26),
            backgroundColor: cs.surfaceContainerHigh,
            surfaceTintColor: Colors.transparent,
            elevation: 12,
            shadowColor: Colors.black.withValues(alpha: 0.45),
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(26),
              side: BorderSide(
                color: cs.onSurface.withValues(alpha: 0.07),
              ),
            ),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 380),
              child: AnimatedSize(
                duration: const Duration(milliseconds: 220),
                curve: Curves.easeOutCubic,
                alignment: Alignment.topCenter,
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(24, 24, 24, 18),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: <Widget>[
                      // 头部：品牌小标 + 标题（版本号做成轻量胶囊），不加应用图标
                      Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        mainAxisSize: MainAxisSize.min,
                        children: <Widget>[
                          Text(
                            "NEXTBOT",
                            style: TextStyle(
                              fontSize: 11,
                              height: 1.2,
                              letterSpacing: 0.8,
                              fontWeight: FontWeight.w700,
                              color: cs.onSurfaceVariant
                                  .withValues(alpha: 0.85),
                            ),
                          ),
                          const SizedBox(height: 4),
                          Row(
                            children: <Widget>[
                              Flexible(
                                child: Text(
                                  headline,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(
                                    color: cs.onSurface,
                                    fontSize: 20,
                                    height: 1.25,
                                    fontWeight: FontWeight.w700,
                                  ),
                                ),
                              ),
                              const SizedBox(width: 8),
                              Container(
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 8,
                                  vertical: 3,
                                ),
                                decoration: BoxDecoration(
                                  color: cs.onSurface.withValues(alpha: 0.08),
                                  borderRadius: BorderRadius.circular(999),
                                ),
                                child: Text(
                                  "v${widget.manifest.latest}",
                                  style: TextStyle(
                                    fontSize: 11.5,
                                    height: 1.2,
                                    fontWeight: FontWeight.w700,
                                    color:
                                        cs.onSurface.withValues(alpha: 0.75),
                                    fontFeatures: const <FontFeature>[
                                      FontFeature.tabularFigures(),
                                    ],
                                  ),
                                ),
                              ),
                            ],
                          ),
                        ],
                      ),
                      const SizedBox(height: 20),
                      if (_flow == null) ...<Widget>[
                        for (int i = 0; i < notes.length; i += 1) ...<Widget>[
                          if (i > 0) const SizedBox(height: 8),
                          _NoteLine(text: notes[i], color: cs.onSurfaceVariant),
                        ],
                        const SizedBox(height: 24),
                        // 主按钮整宽胶囊，次操作作为下方文字按钮（主流更新弹窗布局）
                        FilledButton(
                          onPressed: _startFlow,
                          style: FilledButton.styleFrom(
                            minimumSize: const Size.fromHeight(46),
                            shape: const StadiumBorder(),
                          ),
                          child: const Text(
                            "立即升级",
                            style: TextStyle(
                              fontSize: 15,
                              fontWeight: FontWeight.w700,
                            ),
                          ),
                        ),
                        if (!widget.forced) ...<Widget>[
                          const SizedBox(height: 4),
                          TextButton(
                            autofocus: true,
                            onPressed: () => Navigator.pop(context),
                            style: TextButton.styleFrom(
                              foregroundColor: cs.onSurfaceVariant,
                              minimumSize: const Size.fromHeight(40),
                              shape: const StadiumBorder(),
                            ),
                            child: const Text(
                              "暂不更新",
                              style: TextStyle(
                                fontSize: 14,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                          ),
                        ],
                      ] else
                        ClientUpdateFlowView(
                          controller: _flow!,
                          showCancel: !widget.forced,
                          onDismiss: () => Navigator.pop(context),
                        ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        );
      },
    );
  }
}

/// 单条更新说明：小圆点 + 文本，避免「· 」符号在窄卡里显得粗糙
class _NoteLine extends StatelessWidget {
  const _NoteLine({required this.text, required this.color});

  final String text;
  final Color color;

  @override
  Widget build(BuildContext context) {
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Padding(
          padding: const EdgeInsets.only(top: 7),
          child: Container(
            width: 4,
            height: 4,
            decoration: BoxDecoration(
              color: color.withValues(alpha: 0.55),
              shape: BoxShape.circle,
            ),
          ),
        ),
        const SizedBox(width: 10),
        Expanded(
          child: Text(
            text,
            style: TextStyle(
              color: color.withValues(alpha: 0.92),
              fontSize: 13.5,
              height: 1.55,
            ),
          ),
        ),
      ],
    );
  }
}

/// 占位 Listenable（_flow 为 null 时给 ListenableBuilder 用）
class _NeverNotifies implements Listenable {
  const _NeverNotifies();
  @override
  void addListener(VoidCallback listener) {}
  @override
  void removeListener(VoidCallback listener) {}
}

/// 更新说明拆成弹窗短行：清单 notes 里用换行或中英文分号分隔的条目逐条展示
/// （手机端正文只留这些简洁条目，不再铺版本箭头与安装包直链）。
List<String> _conciseNotes(String raw) => raw
    .split(RegExp(r"[\n;；]+"))
    .map((String line) => line.trim())
    .where((String line) => line.isNotEmpty)
    .toList();
