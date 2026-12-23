import "dart:async";

import "package:flutter/material.dart";
import "package:flutter/services.dart";

import "../core/services/memory_center_api.dart";
import "mobile_glass.dart";
import "mobile_theme.dart";

/// 导入记忆的迁移提示词（对齐 Claude / Gemini / Muse 主流做法）：
/// 复制去别的 AI 整理便携式记忆快照，再粘贴回来。
const String kMemoryImportPrompt = '''你正在帮助我将背景信息从一个 AI 助手迁移到另一个 AI 助手。请基于我们过往的对话，整理一份关于我的便携式记忆快照，只写你确切知道的事。
输出规则：
- 用 Markdown 章节标题分组，每条写成一个要点，只写一个基于事实的句子
- 一律用第三人称「用户」或「他」
- 不要编造，拿不准的在句末标「推断」
- 不要收录健康、财务、心理这类敏感信息，除非我明确要求''';

/// 记忆 · 导入记忆（第一步/第二步）：① 复制提示词 → ② 粘贴回复 → 「提取记忆」。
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

  Future<void> _copyPrompt() async {
    await Clipboard.setData(const ClipboardData(text: kMemoryImportPrompt));
    if (!mounted) return;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(const SnackBar(
        content: Text("提示词已复制，去别的 AI 聊天里粘贴"),
        behavior: SnackBarBehavior.floating,
      ));
  }

  Future<void> _paste() async {
    final ClipboardData? data = await Clipboard.getData(Clipboard.kTextPlain);
    final String text = (data?.text ?? "").trim();
    if (!mounted) return;
    if (text.isEmpty) {
      _toast("剪贴板里没有文字");
      return;
    }
    _ctrl.text = text;
    _ctrl.selection =
        TextSelection.collapsed(offset: _ctrl.text.length);
  }

  Future<void> _submit() async {
    final String text = _ctrl.text.trim();
    if (_busy || text.isEmpty) return;
    setState(() => _busy = true);
    final MemoryImportPreview preview =
        await widget.api.previewMemoryImport(text);
    if (!mounted) return;
    setState(() => _busy = false);
    if (!preview.ok) {
      _toast(preview.error.isNotEmpty ? preview.error : "没读出能长期记住的事");
      return;
    }
    final bool? wrote = await Navigator.of(context).push<bool>(
      MaterialPageRoute<bool>(
        builder: (_) => MemoryImportReviewPage(
          preview: preview,
          api: widget.api,
        ),
      ),
    );
    if (!mounted) return;
    if (wrote == true) Navigator.of(context).pop(true);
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

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final String text = _ctrl.text.trim();
    final bool ctaOn = text.isNotEmpty && !_busy;
    return MobileGlassBackdrop(
      dark: dark,
      child: Scaffold(
        backgroundColor: Colors.transparent,
        appBar: _ImportAppBar(p),
        body: ListView(
          padding: const EdgeInsets.fromLTRB(16, 4, 16, 28),
          children: <Widget>[
            const _ImportHead(
              title: "导入记忆",
              sub: "把别的 AI 对你的了解，搬进这本记忆本",
            ),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                _StepNum(p, "1"),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text("先复制这段提示词，发给别的 AI",
                          style: TextStyle(
                              fontSize: 13.5,
                              fontWeight: FontWeight.w600,
                              height: 22 / 13.5,
                              color: p.textPrimary)),
                      const SizedBox(height: 1),
                      Text("ChatGPT、Claude、Gemini… 任何记得你的 AI 都行",
                          style: TextStyle(
                              fontSize: 10.5,
                              height: 1.42,
                              color: p.textMuted)),
                      const SizedBox(height: 9),
                      MobileGlassPanel(
                        radius: BorderRadius.circular(16),
                        child: Padding(
                          padding: const EdgeInsets.fromLTRB(13, 12, 13, 10),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.stretch,
                            children: <Widget>[
                              Text(
                                kMemoryImportPrompt,
                                style: TextStyle(
                                    fontSize: 11,
                                    height: 1.55,
                                    color: p.textSecondary),
                              ),
                              const SizedBox(height: 10),
                              Row(
                                children: <Widget>[
                                  Expanded(
                                    child: Text("约 160 字 · 复制后直接发给它",
                                        style: TextStyle(
                                            fontSize: 10,
                                            color: p.textMuted)),
                                  ),
                                  const SizedBox(width: 8),
                                  GestureDetector(
                                    behavior: HitTestBehavior.opaque,
                                    onTap: () => unawaited(_copyPrompt()),
                                    child: Container(
                                      height: 28,
                                      padding: const EdgeInsets.symmetric(
                                          horizontal: 12),
                                      decoration: BoxDecoration(
                                        color: dark
                                            ? Colors.white
                                            : Colors.black,
                                        borderRadius:
                                            BorderRadius.circular(14),
                                      ),
                                      child: Row(
                                        mainAxisSize: MainAxisSize.min,
                                        children: <Widget>[
                                          Icon(Icons.copy_rounded,
                                              size: 12,
                                              color: dark
                                                  ? Colors.black
                                                  : Colors.white),
                                          const SizedBox(width: 5),
                                          Text("复制提示词",
                                              style: TextStyle(
                                                  fontSize: 11,
                                                  fontWeight: FontWeight.w600,
                                                  color: dark
                                                      ? Colors.black
                                                      : Colors.white)),
                                        ],
                                      ),
                                    ),
                                  ),
                                ],
                              ),
                            ],
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
            const SizedBox(height: 18),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                _StepNum(p, "2"),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Row(
                        children: <Widget>[
                          Expanded(
                            child: Text("把它的回复粘贴到下面",
                                style: TextStyle(
                                    fontSize: 13.5,
                                    fontWeight: FontWeight.w600,
                                    height: 22 / 13.5,
                                    color: p.textPrimary)),
                          ),
                          GestureDetector(
                            behavior: HitTestBehavior.opaque,
                            onTap: () => unawaited(_paste()),
                            child: MobileGlassPanel(
                              radius: BorderRadius.circular(13),
                              child: Padding(
                                padding: const EdgeInsets.symmetric(
                                    horizontal: 10, vertical: 4),
                                child: Row(
                                  mainAxisSize: MainAxisSize.min,
                                  children: <Widget>[
                                    Icon(Icons.content_paste_rounded,
                                        size: 12, color: p.textPrimary),
                                    const SizedBox(width: 4),
                                    Text("粘贴",
                                        style: TextStyle(
                                            fontSize: 11,
                                            fontWeight: FontWeight.w500,
                                            color: p.textPrimary)),
                                  ],
                                ),
                              ),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 9),
                      MobileGlassPanel(
                        radius: BorderRadius.circular(16),
                        child: Padding(
                          padding: const EdgeInsets.fromLTRB(13, 6, 13, 8),
                          child: TextField(
                            controller: _ctrl,
                            minLines: 5,
                            maxLines: 10,
                            keyboardType: TextInputType.multiline,
                            cursorColor: p.textPrimary,
                            style: TextStyle(
                              fontFamily: "MiSans",
                              fontSize: 12.5,
                              height: 1.52,
                              color: p.textPrimary,
                            ),
                            decoration: InputDecoration(
                              border: InputBorder.none,
                              isDense: true,
                              contentPadding: EdgeInsets.zero,
                              hintText: "把整段回复粘贴到这里…",
                              hintStyle: TextStyle(
                                  color: p.textMuted, fontSize: 12.5),
                            ),
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
            const SizedBox(height: 22),
            _SolidCta(
              label: "提取记忆",
              onTap: ctaOn ? () => unawaited(_submit()) : null,
              busy: _busy,
              dark: dark,
            ),
            const SizedBox(height: 12),
            Text(
              "只提炼能长久记住的事，先给你过目；不会逐字保存原文，健康 / 财务 / 心理等敏感内容自动跳过。",
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 10.5, height: 1.5, color: p.textMuted),
            ),
          ],
        ),
      ),
    );
  }
}

/// 导入预览：勾选要留下的条目，确认后写进记忆本。
class MemoryImportReviewPage extends StatefulWidget {
  const MemoryImportReviewPage({
    super.key,
    required this.preview,
    required this.api,
  });

  final MemoryImportPreview preview;
  final MemoryCenterApi api;

  @override
  State<MemoryImportReviewPage> createState() => _MemoryImportReviewPageState();
}

class _MemoryImportReviewPageState extends State<MemoryImportReviewPage> {
  /// 已勾选的条目下标（「已记过」默认不勾、也不允许再写）。
  final Set<int> _checked = <int>{};
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    for (int i = 0; i < widget.preview.facts.length; i++) {
      if (!widget.preview.facts[i].duplicate) _checked.add(i);
    }
  }

  int get _freshCount => widget.preview.freshCount;

  void _toggleAll() {
    setState(() {
      if (_checked.length == _freshCount) {
        _checked.clear();
      } else {
        _checked
          ..clear()
          ..addAll(<int>[
            for (int i = 0; i < widget.preview.facts.length; i++)
              if (!widget.preview.facts[i].duplicate) i,
          ]);
      }
    });
  }

  Future<void> _write() async {
    final List<String> facts = <String>[
      for (final int i in _checked.toList()..sort())
        widget.preview.facts[i].text,
    ];
    if (_busy || facts.isEmpty) return;
    setState(() => _busy = true);
    final MemoryCenterActionResult res = await widget.api.confirmMemoryImport(
      facts,
      idempotencyKey: DateTime.now().microsecondsSinceEpoch.toString(),
    );
    if (!mounted) return;
    setState(() => _busy = false);
    if (!res.ok) {
      ScaffoldMessenger.of(context)
        ..hideCurrentSnackBar()
        ..showSnackBar(SnackBar(
          content: Text(res.error.isNotEmpty ? res.error : "没写进去，再试一次"),
          behavior: SnackBarBehavior.floating,
        ));
      return;
    }
    Navigator.of(context).pop(true);
  }

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final List<MemoryImportFact> facts = widget.preview.facts;
    final int dupCount = facts.length - _freshCount;
    final bool allOn = _freshCount > 0 && _checked.length == _freshCount;
    return MobileGlassBackdrop(
      dark: dark,
      child: Scaffold(
        backgroundColor: Colors.transparent,
        appBar: _ImportAppBar(p),
        body: Column(
          children: <Widget>[
            Expanded(
              child: ListView(
                padding: const EdgeInsets.fromLTRB(16, 4, 16, 12),
                children: <Widget>[
                  const _ImportHead(
                    title: "读出这些",
                    sub: "勾选要留下的，确认后写进记忆本",
                  ),
                  Padding(
                    padding: const EdgeInsets.fromLTRB(4, 0, 4, 8),
                    child: Row(
                      children: <Widget>[
                        Expanded(
                          child: Text(
                            "共 ${facts.length} 条 · 可写入 $_freshCount 条"
                            "${dupCount > 0 ? " · 已记过 $dupCount 条" : ""}",
                            style: TextStyle(
                                fontSize: 10.5, color: p.textMuted),
                          ),
                        ),
                        GestureDetector(
                          behavior: HitTestBehavior.opaque,
                          onTap: _freshCount == 0 ? null : _toggleAll,
                          child: Text(allOn ? "取消全选" : "全选",
                              style: TextStyle(
                                  fontSize: 10.5,
                                  fontWeight: FontWeight.w600,
                                  color: _freshCount == 0
                                      ? p.textMuted
                                      : p.textPrimary)),
                        ),
                      ],
                    ),
                  ),
                  MobileGlassPanel(
                    radius: BorderRadius.circular(18),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 14),
                      child: Column(
                        children: <Widget>[
                          for (int i = 0; i < facts.length; i++) ...<Widget>[
                            if (i > 0)
                              Container(height: 0.6, color: _hair(dark)),
                            _row(p, dark, i, facts[i]),
                          ],
                        ],
                      ),
                    ),
                  ),
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 14),
              child: Column(
                children: <Widget>[
                  _SolidCta(
                    label: _checked.isEmpty
                        ? "先勾选要留下的"
                        : "写进记忆本（${_checked.length}）",
                    onTap: (_checked.isEmpty || _busy)
                        ? null
                        : () => unawaited(_write()),
                    busy: _busy,
                    dark: dark,
                  ),
                  const SizedBox(height: 12),
                  Text(
                    <String>[
                      if (widget.preview.skippedSensitive > 0)
                        "已跳过 ${widget.preview.skippedSensitive} 条敏感内容",
                      "写进去以后随时可以改，也可以让我忘掉",
                    ].join(" · "),
                    textAlign: TextAlign.center,
                    style: TextStyle(
                        fontSize: 10.5, height: 1.5, color: p.textMuted),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _row(MobilePalette p, bool dark, int i, MemoryImportFact f) {
    final bool on = _checked.contains(i);
    final bool disabled = f.duplicate;
    final double checkSize = 17;
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: disabled
          ? null
          : () => setState(() {
                if (on) {
                  _checked.remove(i);
                } else {
                  _checked.add(i);
                }
              }),
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 10),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Container(
              width: checkSize,
              height: checkSize,
              margin: const EdgeInsets.only(top: 2),
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: on ? (dark ? Colors.white : Colors.black) : null,
                border: on
                    ? null
                    : Border.all(
                        color: dark
                            ? Colors.white.withValues(alpha: 0.2)
                            : Colors.black.withValues(alpha: 0.12),
                        width: 1),
              ),
              child: on
                  ? Icon(Icons.check_rounded,
                      size: 11, color: dark ? Colors.black : Colors.white)
                  : null,
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Text(
                f.text,
                style: TextStyle(
                    fontSize: 12.5,
                    height: 1.6,
                    color: disabled ? p.textMuted : p.textPrimary),
              ),
            ),
            if (disabled) ...<Widget>[
              const SizedBox(width: 8),
              Container(
                margin: const EdgeInsets.only(top: 2),
                padding:
                    const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
                decoration: BoxDecoration(
                  borderRadius: BorderRadius.circular(6),
                  border: Border.all(color: _hair(dark).withValues(alpha: 0.3),
                      width: 0.6),
                ),
                child: Text("已记过",
                    style: TextStyle(fontSize: 9.5, color: p.textSecondary)),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

Color _hair(bool dark) => dark
    ? Colors.white.withValues(alpha: 0.075)
    : Colors.black.withValues(alpha: 0.07);

class _ImportAppBar extends StatelessWidget implements PreferredSizeWidget {
  const _ImportAppBar(this.p);

  final MobilePalette p;

  @override
  Size get preferredSize => const Size.fromHeight(60);

  @override
  Widget build(BuildContext context) {
    return AppBar(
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
    );
  }
}

class _ImportHead extends StatelessWidget {
  const _ImportHead({required this.title, required this.sub});

  final String title;
  final String sub;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(4, 2, 4, 16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text("记忆 · IMPORT",
              style: TextStyle(
                  fontSize: 10.5,
                  fontWeight: FontWeight.w600,
                  letterSpacing: 1.6,
                  color: p.textMuted)),
          const SizedBox(height: 6),
          Text(title,
              style: TextStyle(
                  fontSize: 24,
                  fontWeight: FontWeight.w700,
                  height: 1.25,
                  color: p.textPrimary)),
          const SizedBox(height: 5),
          Text(sub,
              style: TextStyle(
                  fontSize: 12.5, height: 1.45, color: p.textSecondary)),
        ],
      ),
    );
  }
}

class _StepNum extends StatelessWidget {
  const _StepNum(this.p, this.n);

  final MobilePalette p;
  final String n;

  @override
  Widget build(BuildContext context) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    return Container(
      width: 20,
      height: 20,
      margin: const EdgeInsets.only(top: 1),
      alignment: Alignment.center,
      decoration: BoxDecoration(
        shape: BoxShape.circle,
        color: dark
            ? Colors.white.withValues(alpha: 0.06)
            : Colors.black.withValues(alpha: 0.035),
        border: Border.all(color: _hair(dark).withValues(alpha: 0.3), width: 0.6),
      ),
      child: Text(n,
          style: TextStyle(
              fontSize: 11,
              fontWeight: FontWeight.w700,
              height: 1,
              color: p.textPrimary)),
    );
  }
}

class _SolidCta extends StatelessWidget {
  const _SolidCta({
    required this.label,
    required this.onTap,
    required this.busy,
    required this.dark,
  });

  final String label;
  final VoidCallback? onTap;
  final bool busy;
  final bool dark;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final Color fg = dark ? Colors.black : Colors.white;
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onTap,
      child: Container(
        height: 46,
        alignment: Alignment.center,
        decoration: BoxDecoration(
          color: onTap == null
              ? p.textMuted.withValues(alpha: 0.35)
              : (dark ? Colors.white : Colors.black),
          borderRadius: BorderRadius.circular(23),
        ),
        child: busy
            ? SizedBox(
                width: 18,
                height: 18,
                child: CircularProgressIndicator(strokeWidth: 1.8, color: fg),
              )
            : Text(label,
                style: TextStyle(
                    fontSize: 14, fontWeight: FontWeight.w600, color: fg)),
      ),
    );
  }
}