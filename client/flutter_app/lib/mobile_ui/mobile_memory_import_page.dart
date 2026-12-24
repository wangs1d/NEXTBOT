import "dart:async";
import "dart:convert";

import "package:file_picker/file_picker.dart";
import "package:flutter/material.dart";
import "package:flutter/services.dart";

import "../core/services/memory_center_api.dart";
import "mobile_glass.dart";
import "mobile_theme.dart";

/// 导入记忆的迁移提示词（对齐 Meta Muse / Claude / Gemini 的做法）：
/// 复制去别的 AI 整理「我们之间」的事，再粘贴回来写进「记忆」文件。
/// 关于他本人的档案（身份、偏好、作息等）归「画像」，不在这里导。
const String kMemoryImportPrompt = '''你正在帮我将记忆从一个 AI 助手迁移到另一个 AI 助手。请只整理我和他之间的事，不要整理关于他本人的档案（身份、偏好、作息等）。

输出规则：
- 用 Markdown 分节：## 我们的约定 / ## 一起走过的 / ## 只有我们懂的 / ## 我记得的第一次
- 没把握的章节省略，别编造，也别写占位符
- 每条写一个过去式事实句，用第三人称「他」，不要对话口吻''';

/// 记忆 · 导入记忆（对齐 Meta Muse 整页版式）：
/// 提示词块（右下角复制）→ 把回复粘贴到这里 → 「添加记忆」→ 脚注。
class MemoryImportPage extends StatefulWidget {
  const MemoryImportPage({super.key, required this.api});

  final MemoryCenterApi api;

  @override
  State<MemoryImportPage> createState() => _MemoryImportPageState();
}

class _MemoryImportPageState extends State<MemoryImportPage> {
  final TextEditingController _ctrl = TextEditingController();
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    _ctrl.addListener(() => setState(() {}));
  }

  @override
  void dispose() {
    _ctrl.dispose();
    super.dispose();
  }

  void _toast(String text) {
    if (!mounted) return;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(
        content: Text(text),
        behavior: SnackBarBehavior.floating,
      ));
  }

  Future<void> _copyPrompt() async {
    await Clipboard.setData(const ClipboardData(text: kMemoryImportPrompt));
    _toast("提示词已复制，去别的 AI 聊天里粘贴");
  }

  Future<void> _pickChatExport() async {
    try {
      final FilePickerResult? picked = await FilePicker.platform.pickFiles(
        type: FileType.custom,
        allowedExtensions: <String>["txt", "md", "markdown", "json"],
        withData: true,
      );
      if (picked == null || picked.files.isEmpty) return;
      final PlatformFile file = picked.files.first;
      final List<int>? bytes = file.bytes;
      if (bytes == null) {
        _toast("读不到这个文件，换一个再试");
        return;
      }
      String text = utf8.decode(bytes, allowMalformed: true).trim();
      if (text.isEmpty) {
        _toast("这个文件是空的");
        return;
      }
      if (text.length > 60000) text = text.substring(0, 60000);
      _ctrl.text = text;
      _ctrl.selection = TextSelection.collapsed(offset: _ctrl.text.length);
      _toast("已读入文件，整理好后点「添加记忆」");
    } catch (_) {
      _toast("读不到这个文件，换一个再试");
    }
  }

  Future<void> _submit() async {
    final String text = _ctrl.text.trim();
    if (_busy || text.isEmpty) return;
    setState(() => _busy = true);
    final MemoryDocSaveResult res = await widget.api.importMemoryDoc(text);
    if (!mounted) return;
    setState(() => _busy = false);
    if (!res.ok) {
      _toast(res.error.isNotEmpty ? res.error : "没读出「我们之间」的事");
      return;
    }
    final List<String> notes = <String>[];
    if (res.added > 0) notes.add("新增 ${res.added} 条");
    if (res.skippedDuplicate > 0) notes.add("已记过 ${res.skippedDuplicate} 条");
    if (res.skippedProfile > 0) notes.add("${res.skippedProfile} 条像关于他本人，去画像补");
    if (res.skippedSensitive > 0) notes.add("略过敏感 ${res.skippedSensitive} 条");
    if (res.added == 0) {
      _toast(notes.isEmpty ? "没有可写入的新内容" : notes.join("；"));
      return;
    }
    _toast("已写进「记忆」：${notes.join('；')}");
    Navigator.of(context).pop(true);
  }

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final bool ctaOn = _ctrl.text.trim().isNotEmpty && !_busy;
    final Color tile = dark
        ? Colors.white.withValues(alpha: 0.06)
        : Colors.white.withValues(alpha: 0.62);
    final Color hair = dark
        ? Colors.white.withValues(alpha: 0.08)
        : Colors.black.withValues(alpha: 0.06);
    return MobileGlassBackdrop(
      dark: dark,
      child: Scaffold(
        backgroundColor: Colors.transparent,
        appBar: AppBar(
          backgroundColor: Colors.transparent,
          forceMaterialTransparency: true,
          surfaceTintColor: Colors.transparent,
          elevation: 0,
          scrolledUnderElevation: 0,
          toolbarHeight: 60,
          automaticallyImplyLeading: false,
          titleSpacing: 0,
          title: Padding(
            padding: const EdgeInsets.only(left: 12),
            child: Align(
              alignment: Alignment.centerLeft,
              child: GestureDetector(
                behavior: HitTestBehavior.opaque,
                onTap: () => Navigator.of(context).maybePop(),
                child: SizedBox(
                  width: 36,
                  height: 36,
                  child: MobileGlassPanel(
                    radius: BorderRadius.circular(18),
                    child: Center(
                      child: Icon(Icons.arrow_back_ios_new_rounded,
                          size: 15, color: p.textPrimary),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
        body: ListView(
          padding: const EdgeInsets.fromLTRB(18, 0, 18, 32),
          children: <Widget>[
            Text(
              "导入记忆",
              style: TextStyle(
                fontSize: 23,
                fontWeight: FontWeight.w700,
                height: 1.25,
                color: p.textPrimary,
              ),
            ),
            const SizedBox(height: 8),
            Text(
              "把这个提示词复制到别的 AI 的聊天里，然后在下方粘贴回复。只整理「我和他之间」的事，关于他本人的档案不在这里。",
              style: TextStyle(
                fontSize: 12.5,
                height: 1.65,
                color: p.textSecondary,
              ),
            ),
            const SizedBox(height: 18),
            Text(
              "提示词",
              style: TextStyle(
                fontSize: 11.5,
                fontWeight: FontWeight.w600,
                letterSpacing: 0.3,
                color: p.textMuted,
              ),
            ),
            const SizedBox(height: 6),
            Container(
              padding: const EdgeInsets.fromLTRB(13, 12, 9, 8),
              decoration: BoxDecoration(
                color: tile,
                borderRadius: BorderRadius.circular(16),
                border: Border.all(color: hair, width: 0.8),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    kMemoryImportPrompt,
                    style: TextStyle(
                      fontSize: 12.5,
                      height: 1.7,
                      color: p.textPrimary,
                    ),
                  ),
                  Align(
                    alignment: Alignment.centerRight,
                    child: GestureDetector(
                      behavior: HitTestBehavior.opaque,
                      onTap: () => unawaited(_copyPrompt()),
                      child: Padding(
                        padding: const EdgeInsets.fromLTRB(10, 8, 4, 4),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: <Widget>[
                            Icon(Icons.copy_rounded,
                                size: 12, color: p.textSecondary),
                            const SizedBox(width: 4),
                            Text(
                              "复制",
                              style: TextStyle(
                                fontSize: 12,
                                fontWeight: FontWeight.w600,
                                color: p.textSecondary,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(height: 18),
            Text(
              "把回复粘贴到这里",
              style: TextStyle(
                fontSize: 11.5,
                fontWeight: FontWeight.w600,
                letterSpacing: 0.3,
                color: p.textMuted,
              ),
            ),
            const SizedBox(height: 6),
            Container(
              decoration: BoxDecoration(
                color: tile,
                borderRadius: BorderRadius.circular(16),
                border: Border.all(color: hair, width: 0.8),
              ),
              child: TextField(
                controller: _ctrl,
                minLines: 7,
                maxLines: 12,
                keyboardType: TextInputType.multiline,
                style: TextStyle(
                  fontSize: 13,
                  height: 1.65,
                  color: p.textPrimary,
                ),
                decoration: InputDecoration(
                  contentPadding: const EdgeInsets.all(13),
                  border: InputBorder.none,
                  hintText: "将你的信息粘贴到这里…",
                  hintStyle: TextStyle(
                    fontSize: 13,
                    color: p.textMuted.withValues(alpha: 0.75),
                  ),
                ),
              ),
            ),
            const SizedBox(height: 16),
            GestureDetector(
              behavior: HitTestBehavior.opaque,
              onTap: ctaOn ? () => unawaited(_submit()) : null,
              child: Container(
                height: 48,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: ctaOn
                      ? p.accent
                      : p.textMuted.withValues(alpha: 0.22),
                  borderRadius: BorderRadius.circular(24),
                ),
                child: _busy
                    ? SizedBox(
                        width: 16,
                        height: 16,
                        child: CircularProgressIndicator(
                          strokeWidth: 1.8,
                          color: p.onAccent,
                        ),
                      )
                    : Text(
                        "添加记忆",
                        style: TextStyle(
                          fontSize: 15,
                          fontWeight: FontWeight.w600,
                          color: ctaOn ? p.onAccent : p.textMuted,
                        ),
                      ),
              ),
            ),
            const SizedBox(height: 12),
            Text(
              "我会读一遍，只留下「我们之间」的事写进「记忆」——不是逐字照搬；关于他是谁的档案请去「画像」补。",
              textAlign: TextAlign.center,
              style: TextStyle(
                fontSize: 11.5,
                height: 1.6,
                color: p.textMuted,
              ),
            ),
            const SizedBox(height: 18),
            GestureDetector(
              behavior: HitTestBehavior.opaque,
              onTap: () => unawaited(_pickChatExport()),
              child: Container(
                padding: const EdgeInsets.fromLTRB(13, 12, 10, 12),
                decoration: BoxDecoration(
                  color: tile,
                  borderRadius: BorderRadius.circular(16),
                  border: Border.all(color: hair, width: 0.8),
                ),
                child: Row(
                  children: <Widget>[
                    Icon(Icons.description_outlined,
                        size: 18, color: p.textSecondary),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: <Widget>[
                          Text(
                            "或从导出的聊天记录导入",
                            style: TextStyle(
                              fontSize: 13,
                              fontWeight: FontWeight.w600,
                              color: p.textPrimary,
                            ),
                          ),
                          const SizedBox(height: 2),
                          Text(
                            "ChatGPT · Claude · Gemini · Meta AI 的导出文件",
                            style: TextStyle(
                              fontSize: 11,
                              color: p.textMuted,
                            ),
                          ),
                        ],
                      ),
                    ),
                    Icon(Icons.chevron_right_rounded,
                        size: 18, color: p.textMuted),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}