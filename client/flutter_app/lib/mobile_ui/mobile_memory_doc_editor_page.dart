import "dart:async";

import "package:flutter/material.dart";

import "../core/services/memory_center_api.dart";
import "mobile_glass.dart";
import "mobile_theme.dart";

/// 「记忆」文件 · 编辑页（对齐 Meta Muse 的文件编辑态）：
/// 顶栏 `取消 / 记忆 / 保存`，一句「谨慎修改」，整篇 Markdown 直接改。
/// 保存走 PUT + baseRevision；冲突时保留草稿，可一键重载服务端最新稿。
class MemoryDocEditorPage extends StatefulWidget {
  const MemoryDocEditorPage({
    super.key,
    required this.doc,
    required this.api,
  });

  final MemoryDocData doc;
  final MemoryCenterApi api;

  @override
  State<MemoryDocEditorPage> createState() => _MemoryDocEditorPageState();
}

class _MemoryDocEditorPageState extends State<MemoryDocEditorPage> {
  late final TextEditingController _ctrl;
  late MemoryDocData _base;
  bool _busy = false;
  MemoryDocData? _conflictDoc;

  bool get _changed => _ctrl.text != _base.text;

  @override
  void initState() {
    super.initState();
    _base = widget.doc;
    _ctrl = TextEditingController(text: _base.text);
    _ctrl.addListener(() => setState(() {}));
  }

  @override
  void dispose() {
    _ctrl.dispose();
    super.dispose();
  }

  void _toast(String message) {
    if (!mounted) return;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(
        content: Text(message),
        behavior: SnackBarBehavior.floating,
      ));
  }

  Future<void> _confirmDiscard() async {
    if (!_changed || _busy) {
      Navigator.of(context).pop();
      return;
    }
    final bool? discard = await showDialog<bool>(
      context: context,
      builder: (BuildContext ctx) => AlertDialog(
        title: const Text("放弃修改？"),
        content: const Text("没保存的改动不会留下。"),
        actions: <Widget>[
          TextButton(
              onPressed: () => Navigator.pop(ctx, false),
              child: const Text("继续改")),
          TextButton(
              onPressed: () => Navigator.pop(ctx, true),
              child: const Text("放弃")),
        ],
      ),
    );
    if (discard == true && mounted) Navigator.of(context).pop();
  }

  Future<void> _save() async {
    if (_busy || !_changed) return;
    setState(() => _busy = true);
    final MemoryDocSaveResult res = await widget.api.saveMemoryDoc(
      text: _ctrl.text,
      baseRevision: _base.revision,
    );
    if (!mounted) return;
    setState(() => _busy = false);
    if (res.ok && res.doc != null) {
      Navigator.of(context).pop(res.doc);
      return;
    }
    if (res.conflict) {
      setState(() => _conflictDoc = res.doc);
      return;
    }
    _toast(res.error.isNotEmpty ? res.error : "没保存成功，再试一次");
  }

  void _reloadServerDoc() {
    final MemoryDocData? latest = _conflictDoc;
    if (latest == null) return;
    setState(() {
      _base = latest;
      _conflictDoc = null;
      _ctrl.text = latest.text;
      _ctrl.selection = TextSelection.collapsed(offset: _ctrl.text.length);
    });
    _toast("已载入最新版本");
  }

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final bool canSave = _changed && !_busy;
    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (bool didPop, Object? _) {
        if (didPop) return;
        unawaited(_confirmDiscard());
      },
      child: MobileGlassBackdrop(
        dark: dark,
        child: Scaffold(
          backgroundColor: Colors.transparent,
          body: SafeArea(
            child: Column(
              children: <Widget>[
                Padding(
                  padding: const EdgeInsets.fromLTRB(12, 8, 12, 0),
                  child: SizedBox(
                    height: 44,
                    child: Row(
                      children: <Widget>[
                        TextButton(
                          onPressed: _busy ? null : () => unawaited(_confirmDiscard()),
                          child: Text("取消",
                              style: TextStyle(
                                  fontSize: 15, color: p.textSecondary)),
                        ),
                        Expanded(
                          child: Center(
                            child: Text(
                              "记忆",
                              style: TextStyle(
                                fontSize: 16,
                                fontWeight: FontWeight.w700,
                                color: p.textPrimary,
                              ),
                            ),
                          ),
                        ),
                        GestureDetector(
                          behavior: HitTestBehavior.opaque,
                          onTap: canSave ? () => unawaited(_save()) : null,
                          child: Container(
                            padding: const EdgeInsets.symmetric(
                                horizontal: 14, vertical: 7),
                            decoration: BoxDecoration(
                              color: canSave
                                  ? p.accent
                                  : p.textMuted.withValues(alpha: 0.22),
                              borderRadius: BorderRadius.circular(16),
                            ),
                            child: _busy
                                ? SizedBox(
                                    width: 14,
                                    height: 14,
                                    child: CircularProgressIndicator(
                                      strokeWidth: 1.6,
                                      color: p.onAccent,
                                    ),
                                  )
                                : Text(
                                    "保存",
                                    style: TextStyle(
                                      fontSize: 13,
                                      fontWeight: FontWeight.w600,
                                      color: canSave
                                          ? p.onAccent
                                          : p.textMuted,
                                    ),
                                  ),
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
                Padding(
                  padding: const EdgeInsets.fromLTRB(18, 12, 18, 0),
                  child: Text.rich(
                    TextSpan(
                      children: <InlineSpan>[
                        TextSpan(
                          text: "谨慎修改",
                          style: TextStyle(
                              fontWeight: FontWeight.w700,
                              color: p.textSecondary),
                        ),
                        TextSpan(
                          text: "：这里写的是我和他之间的事；删掉的行，我会忘掉。",
                          style: TextStyle(color: p.textMuted),
                        ),
                      ],
                    ),
                    style: const TextStyle(fontSize: 12, height: 1.6),
                  ),
                ),
                if (_conflictDoc != null)
                  Padding(
                    padding: const EdgeInsets.fromLTRB(18, 10, 18, 0),
                    child: Container(
                      padding: const EdgeInsets.symmetric(
                          horizontal: 12, vertical: 9),
                      decoration: BoxDecoration(
                        color: p.accent.withValues(alpha: 0.12),
                        borderRadius: BorderRadius.circular(12),
                      ),
                      child: Row(
                        children: <Widget>[
                          Expanded(
                            child: Text(
                              "已在别处更新，草稿先留着。",
                              style: TextStyle(
                                  fontSize: 12.5, color: p.textPrimary),
                            ),
                          ),
                          TextButton(
                            onPressed: _reloadServerDoc,
                            child: const Text("重载"),
                          ),
                        ],
                      ),
                    ),
                  ),
                Expanded(
                  child: Padding(
                    padding: const EdgeInsets.fromLTRB(18, 8, 18, 0),
                    child: TextField(
                      controller: _ctrl,
                      autofocus: false,
                      maxLines: null,
                      expands: true,
                      textAlignVertical: TextAlignVertical.top,
                      keyboardType: TextInputType.multiline,
                      style: TextStyle(
                        fontSize: 14,
                        height: 1.75,
                        color: p.textPrimary,
                      ),
                      decoration: InputDecoration(
                        border: InputBorder.none,
                        hintText:
                            "## 我们的约定\n- 每周日晚上，帮他把下周安排过一遍。\n\n## 一起走过的\n- 12.20 …",
                        hintStyle: TextStyle(
                          fontSize: 14,
                          height: 1.75,
                          color: p.textMuted.withValues(alpha: 0.7),
                        ),
                      ),
                    ),
                  ),
                ),
                Padding(
                  padding: const EdgeInsets.fromLTRB(18, 8, 18, 14),
                  child: Text(
                    "只写「我们之间」的事；他是谁、他的偏好不在这里改，去画像。旧版本留在历史里，可随时恢复。",
                    style: TextStyle(
                      fontSize: 11,
                      height: 1.55,
                      color: p.textMuted,
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}