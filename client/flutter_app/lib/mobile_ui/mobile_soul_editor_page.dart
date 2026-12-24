import "dart:async";

import "package:flutter/material.dart";

import "../core/services/agent_archive_api.dart";
import "../core/services/memory_center_api.dart";
import "mobile_glass.dart";
import "mobile_theme.dart";

/// Muse SOUL 式人设编辑：整份文档一起改 → 确认改动（diff）→ 保存。
///
/// 与后端两份真实文件一一对应：
/// - 冻结层 SOUL.md 的句子 → `POST /api/agent-archive/soul-doc`（按段/行改字，不增删）
/// - 演化层 disposition.md 的 `处事` 条目 → `POST /api/agent-archive/soul` / `soul/delete`

enum SoulOpKind { coreLine, upsertEntry, deleteEntry }

class SoulOp {
  const SoulOp._({
    required this.kind,
    required this.section,
    required this.line,
    required this.key,
    required this.value,
    required this.before,
    required this.after,
  });

  const SoulOp.coreLine({
    required int section,
    required int line,
    required String before,
    required String after,
  }) : this._(
          kind: SoulOpKind.coreLine,
          section: section,
          line: line,
          key: "",
          value: after,
          before: before,
          after: after,
        );

  const SoulOp.upsertEntry({
    required String key,
    required String value,
    String oldValue = "",
  }) : this._(
          kind: SoulOpKind.upsertEntry,
          section: -1,
          line: -1,
          key: key,
          value: value,
          before: oldValue,
          after: value,
        );

  const SoulOp.deleteEntry({required String key, required String oldValue})
      : this._(
          kind: SoulOpKind.deleteEntry,
          section: -1,
          line: -1,
          key: key,
          value: "",
          before: oldValue,
          after: "",
        );

  final SoulOpKind kind;
  final int section;
  final int line;
  final String key;
  final String value;
  final String before;
  final String after;
}

class SoulEditPlan {
  const SoulEditPlan({this.error, this.ops = const <SoulOp>[]});

  final String? error;
  final List<SoulOp> ops;

  List<String> get removedLines => <String>[
        for (final SoulOp op in ops)
          if (op.kind == SoulOpKind.deleteEntry) "- ${op.key}：${op.before}",
        for (final SoulOp op in ops)
          if (op.kind == SoulOpKind.coreLine && op.before != op.after)
            op.before,
        for (final SoulOp op in ops)
          if (op.kind == SoulOpKind.upsertEntry && op.before.isNotEmpty)
            "- ${op.key}：${op.before}",
      ];

  List<String> get addedLines => <String>[
        for (final SoulOp op in ops)
          if (op.kind == SoulOpKind.coreLine && op.before != op.after) op.after,
        for (final SoulOp op in ops)
          if (op.kind == SoulOpKind.upsertEntry) "- ${op.key}：${op.value}",
      ];
}

/// 把一份人设文档拼成纯文本（`# SOUL` + 各段 + `## 处事` 的 `- 键：值`）。
String buildSoulDocText(
  List<MemoryCenterCoreSection> core,
  List<MapEntry<String, String>> settings,
) {
  final bool hasCore =
      core.any((MemoryCenterCoreSection s) => s.lines.isNotEmpty);
  if (!hasCore) {
    // 普通用户只编辑自己的处事条目：直接是一行行 `- 名字：内容`。
    return settings
        .map((MapEntry<String, String> e) => "- ${e.key}：${e.value}")
        .join("\n");
  }
  final StringBuffer b = StringBuffer("# SOUL\n\n");
  for (final MemoryCenterCoreSection sec in core) {
    if (sec.lines.isEmpty) continue;
    final bool isSelf = sec.section == "本我" || sec.section.isEmpty;
    if (isSelf) {
      b.writeln("## 本我");
      for (final String line in sec.lines) {
        b.writeln(line);
      }
      b.writeln();
    } else {
      b.writeln("## ${sec.section}");
      for (final String line in sec.lines) {
        b.writeln(line);
      }
      b.writeln();
    }
  }
  b.writeln("## 处事");
  for (final MapEntry<String, String> e in settings) {
    b.writeln("- ${e.key}：${e.value}");
  }
  return b.toString().trimRight();
}

class _ParsedDoc {
  _ParsedDoc(this.preamble, this.sections);
  final List<String> preamble;
  final Map<String, List<String>> sections;
}

_ParsedDoc _parseDoc(String raw) {
  final List<String> preamble = <String>[];
  final Map<String, List<String>> sections = <String, List<String>>{};
  String? current;
  for (final String rawLine in raw.split("\n")) {
    final String t = rawLine.trim();
    if (t.isEmpty) continue;
    if (t.startsWith("## ")) {
      current = t.substring(3).trim();
      if (current == "本我") {
        // 「本我」是段落前的开场句，解析回 preamble，后端存储格式不变。
        current = null;
      } else {
        sections.putIfAbsent(current, () => <String>[]);
      }
      continue;
    }
    if (t.startsWith("# ")) continue;
    if (current == null) {
      preamble.add(t);
    } else {
      sections[current]!.add(t);
    }
  }
  return _ParsedDoc(preamble, sections);
}

/// 比较编辑后的整份文档与原始数据，产出可执行的改动；有错就只返回 error。
SoulEditPlan planSoulEdit(
  String edited,
  List<MemoryCenterCoreSection> core,
  List<MapEntry<String, String>> settings,
) {
  _ParsedDoc parsed = _parseDoc(edited);
  final bool hasCore =
      core.any((MemoryCenterCoreSection s) => s.lines.isNotEmpty);
  if (!hasCore) {
    // 普通用户：整份就是 `- 名字：内容` 行，不要 `# SOUL` / `##` 标题。
    final List<String> plain = <String>[];
    for (final String rawLine in edited.split("\n")) {
      final String t = rawLine.trim();
      if (t.isEmpty || t.startsWith("#")) continue;
      plain.add(t);
    }
    parsed = _ParsedDoc(const <String>[], <String, List<String>>{
      "处事": plain,
    });
  }
  final List<SoulOp> ops = <SoulOp>[];
  final List<String> lead = <String>[];
  final List<MemoryCenterCoreSection> headings = <MemoryCenterCoreSection>[];

  for (final MemoryCenterCoreSection sec in core) {
    if (sec.lines.isEmpty) continue;
    if (sec.section == "本我" || sec.section.isEmpty) {
      lead.addAll(sec.lines);
    } else {
      headings.add(sec);
    }
  }
  final Set<String> known = <String>{
    for (final MemoryCenterCoreSection s in headings) s.section,
    "处事",
  };
  for (final String h in parsed.sections.keys) {
    if (!known.contains(h)) {
      return SoulEditPlan(error: "不认识「$h」这一段；要加一条就写在「处事」下面，格式是 \"- 名字：内容\"");
    }
  }

  // 本我（段落前的开场句）
  if (lead.isNotEmpty) {
    if (parsed.preamble.length != lead.length) {
      return const SoulEditPlan(error: "开头那句要留着，只能改字，不能删");
    }
    for (int i = 0; i < lead.length; i++) {
      if (parsed.preamble[i] != lead[i]) {
        final int si = core.indexWhere((MemoryCenterCoreSection s) =>
            s.section == "本我" || s.section.isEmpty);
        if (si >= 0) {
          ops.add(SoulOp.coreLine(
            section: si,
            line: i,
            before: lead[i],
            after: parsed.preamble[i],
          ));
        }
      }
    }
  } else if (parsed.preamble.isNotEmpty && headings.isNotEmpty) {
    return const SoulEditPlan(error: "开头不要加句子；要加一条就写在「处事」下面");
  }

  // 冻结层各段：按原段/原行逐句改字，不能增删。
  for (final MemoryCenterCoreSection sec in headings) {
    final int si = core.indexOf(sec);
    final List<String>? lines = parsed.sections[sec.section];
    if (lines == null || lines.length != sec.lines.length) {
      return SoulEditPlan(error: "「${sec.section}」那部分要留着，只能改字，不能删");
    }
    for (int li = 0; li < sec.lines.length; li++) {
      if (lines[li] != sec.lines[li]) {
        ops.add(SoulOp.coreLine(
          section: si,
          line: li,
          before: sec.lines[li],
          after: lines[li],
        ));
      }
    }
  }

  // 处事层：`- 键：值`（普通用户没有冻结层时，正文行直接就是处事条目）
  final Map<String, String> next = <String, String>{};
  final List<String> rawEntries = parsed.sections["处事"] ??
      (headings.isEmpty ? parsed.preamble : const <String>[]);
  for (final String line in rawEntries) {
    final String body = line.startsWith("- ") ? line.substring(2).trim() : line;
    final int split =
        body.contains("：") ? body.indexOf("：") : body.indexOf(":");
    final String key = split > 0 ? body.substring(0, split).trim() : "";
    final String value = split > 0 ? body.substring(split + 1).trim() : "";
    if (key.isEmpty || value.isEmpty || key.length > 12) {
      return const SoulEditPlan(error: "「处事」里每条都要写成 \"- 名字：内容\"，名字不超过 12 个字");
    }
    if (next.containsKey(key)) {
      return SoulEditPlan(error: "「$key」写了两次，留一条就行");
    }
    next[key] = value;
  }

  final Map<String, String> old = <String, String>{
    for (final MapEntry<String, String> e in settings) e.key: e.value,
  };
  for (final MapEntry<String, String> e in settings) {
    if (!next.containsKey(e.key)) {
      ops.add(SoulOp.deleteEntry(key: e.key, oldValue: e.value));
    }
  }
  for (final MapEntry<String, String> e in next.entries) {
    final String? oldValue = old[e.key];
    if (oldValue == null || oldValue != e.value) {
      ops.add(SoulOp.upsertEntry(
          key: e.key, value: e.value, oldValue: oldValue ?? ""));
    }
  }
  return SoulEditPlan(ops: ops);
}

class SoulDocEditorPage extends StatefulWidget {
  const SoulDocEditorPage({
    super.key,
    required this.core,
    required this.settings,
    required this.api,
  });

  final List<MemoryCenterCoreSection> core;
  final List<MapEntry<String, String>> settings;
  final AgentArchiveApi api;

  @override
  State<SoulDocEditorPage> createState() => _SoulDocEditorPageState();
}

class _SoulDocEditorPageState extends State<SoulDocEditorPage> {
  late final TextEditingController _ctrl;
  SoulEditPlan? _plan;
  bool _saving = false;

  @override
  void initState() {
    super.initState();
    _ctrl = TextEditingController(
        text: buildSoulDocText(widget.core, widget.settings));
  }

  @override
  void dispose() {
    _ctrl.dispose();
    super.dispose();
  }

  void _toast(String message) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).hideCurrentSnackBar();
    ScaffoldMessenger.of(context)
        .showSnackBar(SnackBar(content: Text(message)));
  }

  void _preview() {
    final SoulEditPlan plan =
        planSoulEdit(_ctrl.text, widget.core, widget.settings);
    if (plan.error != null) {
      _toast(plan.error!);
      return;
    }
    if (plan.ops.isEmpty) {
      _toast("没改动");
      Navigator.of(context).pop(false);
      return;
    }
    setState(() => _plan = plan);
  }

  Future<void> _save() async {
    final SoulEditPlan? plan = _plan;
    if (plan == null || _saving) return;
    setState(() => _saving = true);
    bool ok = true;
    for (final SoulOp op in plan.ops) {
      switch (op.kind) {
        case SoulOpKind.coreLine:
          ok = await widget.api.saveSoulDocLine(
              section: op.section, line: op.line, text: op.after);
        case SoulOpKind.upsertEntry:
          ok = await widget.api.saveSoul(key: op.key, value: op.value);
        case SoulOpKind.deleteEntry:
          ok = await widget.api.deleteSoul(key: op.key);
      }
      if (!ok) break;
    }
    if (!mounted) return;
    setState(() => _saving = false);
    if (!ok) {
      _toast("没保存成功，再试一次");
      return;
    }
    Navigator.of(context).pop(true);
  }

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final bool diff = _plan != null;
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
          leadingWidth: diff ? 60 : 76,
          leading: diff
              ? Padding(
                  padding: const EdgeInsets.only(left: 12),
                  child: Center(
                    child: _circleButton(
                      p,
                      dark,
                      icon: Icons.arrow_back_ios_new_rounded,
                      onTap:
                          _saving ? null : () => setState(() => _plan = null),
                    ),
                  ),
                )
              : Align(
                  alignment: Alignment.centerLeft,
                  child: Padding(
                    padding: const EdgeInsets.only(left: 10),
                    child: TextButton(
                      onPressed: _saving ? null : () => Navigator.pop(context),
                      child: Text("取消",
                          style: TextStyle(
                              fontSize: 14,
                              fontWeight: FontWeight.w500,
                              color: p.textPrimary)),
                    ),
                  ),
                ),
          actions: diff
              ? null
              : <Widget>[
                  Padding(
                    padding: const EdgeInsets.only(right: 12),
                    child: Center(
                      child: _circleButton(
                        p,
                        dark,
                        solid: true,
                        icon: Icons.check_rounded,
                        onTap: _saving ? null : _preview,
                      ),
                    ),
                  ),
                ],
        ),
        body: diff ? _buildDiff(p, dark, _plan!) : _buildEditor(p, dark),
      ),
    );
  }

  Widget _circleButton(
    MobilePalette p,
    bool dark, {
    required IconData icon,
    VoidCallback? onTap,
    bool solid = false,
  }) {
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onTap,
      child: SizedBox(
        width: 36,
        height: 36,
        child: solid
            ? Container(
                decoration: BoxDecoration(
                  color: dark ? Colors.white : Colors.black,
                  shape: BoxShape.circle,
                ),
                child: Icon(icon,
                    size: 17, color: dark ? Colors.black : Colors.white),
              )
            : MobileGlassPanel(
                radius: BorderRadius.circular(18),
                child:
                    Center(child: Icon(icon, size: 15, color: p.textPrimary)),
              ),
      ),
    );
  }

  Widget _head(MobilePalette p, String eyebrow, String title, String sub) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(4, 2, 4, 16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(eyebrow,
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
          if (sub.isNotEmpty) ...<Widget>[
            const SizedBox(height: 5),
            Text(sub,
                style: TextStyle(
                    fontSize: 12.5, height: 1.45, color: p.textSecondary)),
          ],
        ],
      ),
    );
  }

  Widget _buildEditor(MobilePalette p, bool dark) {
    return ListView(
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 40),
      children: <Widget>[
        _head(p, "人设 · EDIT", "编辑人设", ""),
        MobileGlassPanel(
          radius: BorderRadius.circular(20),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(16, 14, 16, 18),
            child: TextField(
              controller: _ctrl,
              maxLines: null,
              keyboardType: TextInputType.multiline,
              autofocus: false,
              cursorColor: p.textPrimary,
              style: TextStyle(
                fontFamily: "MiSans",
                fontSize: 13,
                height: 1.65,
                color: p.textPrimary,
              ),
              decoration: InputDecoration(
                border: InputBorder.none,
                isDense: true,
                contentPadding: EdgeInsets.zero,
                hintText: "# SOUL",
                hintStyle: TextStyle(color: p.textMuted),
              ),
            ),
          ),
        ),
        const SizedBox(height: 10),
      ],
    );
  }

  Widget _buildDiff(MobilePalette p, bool dark, SoulEditPlan plan) {
    final List<String> removed = plan.removedLines;
    final List<String> added = plan.addedLines;
    final Color hair = dark
        ? Colors.white.withValues(alpha: 0.07)
        : Colors.black.withValues(alpha: 0.06);
    final Color tile = dark
        ? Colors.white.withValues(alpha: 0.05)
        : Colors.white.withValues(alpha: 0.55);
    return ListView(
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 40),
      children: <Widget>[
        _head(p, "人设 · 改动", "改了什么", ""),
        MobileGlassPanel(
          radius: BorderRadius.circular(20),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(15, 4, 15, 10),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: <Widget>[
                if (removed.isNotEmpty) ...<Widget>[
                  Padding(
                    padding: const EdgeInsets.fromLTRB(0, 11, 0, 2),
                    child: Text("去掉 ${removed.length} 处",
                        style: TextStyle(
                            fontSize: 10.5,
                            fontWeight: FontWeight.w700,
                            letterSpacing: 0.6,
                            color: p.textMuted)),
                  ),
                  for (final String line in removed)
                    _diffRow(p, tile, hair, line, false),
                ],
                if (added.isNotEmpty) ...<Widget>[
                  Padding(
                    padding: const EdgeInsets.fromLTRB(0, 11, 0, 2),
                    child: Text("加上 ${added.length} 处",
                        style: TextStyle(
                            fontSize: 10.5,
                            fontWeight: FontWeight.w700,
                            letterSpacing: 0.6,
                            color: p.textMuted)),
                  ),
                  for (final String line in added)
                    _diffRow(p, tile, hair, line, true),
                ],
              ],
            ),
          ),
        ),
        const SizedBox(height: 12),
        Row(
          children: <Widget>[
            Expanded(
              child: _bigButton(
                p,
                dark,
                label: "回去再改",
                onTap: _saving ? null : () => setState(() => _plan = null),
              ),
            ),
            const SizedBox(width: 9),
            Expanded(
              child: _bigButton(
                p,
                dark,
                label: _saving ? "保存中…" : "保存",
                solid: true,
                onTap: _saving ? null : () => unawaited(_save()),
              ),
            ),
          ],
        ),
      ],
    );
  }

  Widget _diffRow(
      MobilePalette p, Color tile, Color hair, String text, bool added) {
    return Container(
      margin: const EdgeInsets.only(top: 6),
      padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 9),
      decoration: BoxDecoration(
        color: tile,
        borderRadius: BorderRadius.circular(12),
        border: added ? Border.all(color: hair, width: 0.6) : null,
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.only(top: 1, right: 8),
            child: Text(added ? "新" : "原",
                style: TextStyle(
                    fontSize: 9.5,
                    fontWeight: FontWeight.w700,
                    color: p.textMuted)),
          ),
          Expanded(
            child: Text(
              text,
              style: TextStyle(
                fontSize: 12.5,
                height: 1.5,
                color: added ? p.textPrimary : p.textSecondary,
                decoration: added ? null : TextDecoration.lineThrough,
                decorationColor: p.textMuted,
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _bigButton(
    MobilePalette p,
    bool dark, {
    required String label,
    VoidCallback? onTap,
    bool solid = false,
  }) {
    final Color fg =
        solid ? (dark ? Colors.black : Colors.white) : p.textPrimary;
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onTap,
      child: Container(
        height: 44,
        alignment: Alignment.center,
        decoration: BoxDecoration(
          color: solid ? (dark ? Colors.white : Colors.black) : null,
          borderRadius: BorderRadius.circular(22),
          border: solid
              ? null
              : Border.all(
                  color: dark
                      ? Colors.white.withValues(alpha: 0.16)
                      : Colors.black.withValues(alpha: 0.07),
                  width: 0.6),
        ),
        child: Text(label,
            style: TextStyle(
                fontSize: 13.5, fontWeight: FontWeight.w600, color: fg)),
      ),
    );
  }
}
