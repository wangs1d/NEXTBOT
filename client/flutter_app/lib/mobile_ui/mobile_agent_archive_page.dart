import "package:flutter/material.dart";

import "../core/services/agent_archive_api.dart";
import "mobile_glass.dart";
import "mobile_page_cache.dart";
import "mobile_theme.dart";

/// 档案的三类：人设 / 记忆 / 画像。
enum AgentArchiveKind {
  /// 人设：SOUL.md（根设定，分层只读可改）+ 处事层默契。
  soul,

  /// 对话里记下的记忆条目（mem0）。
  memory,

  /// 它眼里的你（画像行）。
  profile,
}

extension AgentArchiveKindX on AgentArchiveKind {
  String get title => switch (this) {
        AgentArchiveKind.soul => "人设",
        AgentArchiveKind.memory => "记忆",
        AgentArchiveKind.profile => "画像",
      };

  String get blurb => switch (this) {
        AgentArchiveKind.soul => "根设定写在 SOUL 文件里，处事层是你们处出来的默契。",
        AgentArchiveKind.memory => "从你们聊天里记下的事，按时间分层。改了立刻生效，删了就是真忘。",
        AgentArchiveKind.profile =>
          "它对你的理解，按分区归档。改了下一次就这么认；不用一次设完，平时聊天它会自己学。",
      };

  bool get canDelete => this != AgentArchiveKind.soul;
  bool get canAdd => this == AgentArchiveKind.profile;
}

/// 档案编辑页：分层列表，**点行直接改**（2026-12-02 用户定：不要叉按钮、
/// 不要弹窗，也不要取消/完成按钮——点哪行哪行原地变成输入框，点输入框
/// 以外的任何地方即保存；人设单行也可以直接按键盘「完成」）。
///
/// 删除走滑动手势：记忆/画像的行往左一划露出删除，划了就删（无确认弹窗）。
/// 人设不可删。画像每个分区尾部有「+ 新增一行」，点它原地出现空输入框。
/// 三个来源都用 [AgentArchiveGroup] 渲染——组标题 + 组内一张玻璃卡 + 行间
/// 细线。差异只在「保存调哪个接口」和「能不能删/加」。
class MobileAgentArchivePage extends StatefulWidget {
  const MobileAgentArchivePage({
    super.key,
    required this.kind,
    required this.agentName,
    this.previewGroups,
  });

  final AgentArchiveKind kind;
  final String agentName;

  /// 预览分组：截图/测试注入，跳过网络（生产传 null 走接口）。
  final List<AgentArchiveGroup>? previewGroups;

  @override
  State<MobileAgentArchivePage> createState() => _MobileAgentArchivePageState();
}

class _MobileAgentArchivePageState extends State<MobileAgentArchivePage> {
  final AgentArchiveApi _api = AgentArchiveApi();
  List<AgentArchiveGroup> _groups = const <AgentArchiveGroup>[];
  bool _loading = true;
  bool _busy = false;

  /// 正在原地编辑的行（AgentArchiveEntry.rowKey；画像新增 = `add:<section>`）。
  /// null = 没有行处于编辑态。同一时刻只允许一行编辑。
  String? _editingKey;
  TextEditingController? _editCtrl;

  @override
  void initState() {
    super.initState();
    final List<AgentArchiveGroup>? preview = widget.previewGroups;
    if (preview != null) {
      _groups = preview;
      _loading = false;
    } else {
      _load();
    }
  }

  @override
  void dispose() {
    _editCtrl?.dispose();
    super.dispose();
  }

  /// [trustEmpty]：改/删后的重拉传 true——api 对失败和真空都返回空列表，
  /// 只有变更触发的重拉可以信任「空 = 真的没了」，此时清缓存落空态；
  /// 进入页面时的首拉不信任空，网络失败时保留缓存展示。
  Future<void> _load({bool trustEmpty = false}) async {
    // 缓存先上屏（stale-while-revalidate）：档案是高频回看页，上次成功响应
    // 直接秒显，网络后台静默刷新覆盖；改/删后都会走本方法重拉，缓存自愈。
    final Map<String, dynamic>? cached =
        await MobilePageCache.instance.read("agent-archive-${widget.kind.name}");
    if (!mounted) return;
    final List<dynamic>? cachedRaw = cached?["groups"] as List<dynamic>?;
    if (cachedRaw != null) {
      final List<AgentArchiveGroup> cachedGroups = _decodeGroups(cachedRaw);
      if (cachedGroups.isNotEmpty && _groups.isEmpty) {
        setState(() {
          _groups = cachedGroups;
          _loading = false;
        });
      }
    }
    final List<AgentArchiveGroup> list = switch (widget.kind) {
      AgentArchiveKind.soul =>
        await _api.soulGroups(agentName: widget.agentName),
      AgentArchiveKind.memory => await _api.memoryGroups(),
      AgentArchiveKind.profile => await _api.profileGroups(),
    };
    if (!mounted) return;
    if (list.isEmpty) {
      if (!trustEmpty && _groups.isNotEmpty) return;
      MobilePageCache.instance
          .write("agent-archive-${widget.kind.name}", <String, dynamic>{
        "groups": const <dynamic>[],
      });
      setState(() {
        _groups = list;
        _loading = false;
      });
      return;
    }
    MobilePageCache.instance
        .write("agent-archive-${widget.kind.name}", <String, dynamic>{
      "groups": _encodeGroups(list),
    });
    setState(() {
      _groups = list;
      _loading = false;
    });
  }

  /// 档案分组 ↔ JSON（MobilePageCache 只存 Map，这里做编解码）。
  List<Map<String, dynamic>> _encodeGroups(List<AgentArchiveGroup> groups) =>
      <Map<String, dynamic>>[
        for (final AgentArchiveGroup g in groups)
          <String, dynamic>{
            "title": g.title,
            "hint": g.hint,
            "sectionKey": g.sectionKey,
            "entries": <Map<String, dynamic>>[
              for (final AgentArchiveEntry e in g.entries)
                <String, dynamic>{
                  "id": e.id,
                  "label": e.label,
                  "text": e.text,
                  "section": e.section,
                  "meta": e.meta,
                  "docSection": e.docSection,
                  "docLine": e.docLine,
                  "readOnly": e.readOnly,
                  "sourceBadge": e.sourceBadge,
                  "traceNote": e.traceNote,
                },
            ],
          },
      ];

  List<AgentArchiveGroup> _decodeGroups(List<dynamic> raw) =>
      <AgentArchiveGroup>[
        for (final dynamic g in raw.whereType<Map<String, dynamic>>())
            AgentArchiveGroup(
              title: g["title"]?.toString() ?? "",
              hint: g["hint"]?.toString() ?? "",
              sectionKey: g["sectionKey"]?.toString() ?? "",
              entries: <AgentArchiveEntry>[
                for (final dynamic e
                    in ((g["entries"] as List<dynamic>?) ?? const <dynamic>[])
                        .whereType<Map<String, dynamic>>())
                  AgentArchiveEntry(
                    id: e["id"]?.toString() ?? "",
                    label: e["label"]?.toString() ?? "",
                    text: e["text"]?.toString() ?? "",
                    section: e["section"]?.toString() ?? "",
                    meta: e["meta"]?.toString() ?? "",
                    docSection: (e["docSection"] as num?)?.toInt() ?? -1,
                    docLine: (e["docLine"] as num?)?.toInt() ?? -1,
                    readOnly: e["readOnly"] == true,
                    sourceBadge: e["sourceBadge"]?.toString() ?? "",
                    traceNote: e["traceNote"]?.toString() ?? "",
                  ),
              ],
            ),
      ];

  void _toast(String text) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
  }

  // ── 原地编辑 ─────────────────────────────────────────────────────

  void _startEdit(AgentArchiveEntry e) {
    if (_busy || e.readOnly) return;
    _cancelEdit();
    setState(() {
      _editingKey = e.rowKey;
      _editCtrl = TextEditingController(text: e.text);
    });
  }

  void _startAdd(String section) {
    if (_busy) return;
    _cancelEdit();
    setState(() {
      _editingKey = "add:$section";
      _editCtrl = TextEditingController(text: "");
    });
  }

  void _cancelEdit() {
    if (_editingKey == null) return;
    _editCtrl?.dispose();
    _editCtrl = null;
    if (mounted) setState(() => _editingKey = null);
  }

  bool get _isAdding => _editingKey?.startsWith("add:") ?? false;

  /// 提交当前编辑（[entry] 传 null 表示画像新增）。编辑框立即收起；
  /// 保存失败时提示，行内容等下次重拉自愈。
  Future<void> _commitEdit({AgentArchiveEntry? entry}) async {
    if (_busy) return;
    final String? key = _editingKey;
    final TextEditingController? ctrl = _editCtrl;
    if (key == null || ctrl == null) return;
    final String next = ctrl.text.trim();
    _editCtrl = null;
    _editingKey = null;
    ctrl.dispose();
    setState(() {});
    if (next.isEmpty) return;
    setState(() => _busy = true);
    bool ok = false;
    if (entry == null && key.startsWith("add:")) {
      ok = await _api.mutateProfileLine(
        op: "ADD",
        section: key.substring(4),
        line: next,
      );
    } else if (entry != null) {
      final bool isDoc = widget.kind == AgentArchiveKind.soul && entry.isSoulDoc;
      ok = switch (widget.kind) {
        AgentArchiveKind.soul => isDoc
            ? await _api.saveSoulDocLine(
                section: entry.docSection,
                line: entry.docLine,
                text: next,
              )
            : await _api.saveSoul(key: entry.label, value: next),
        AgentArchiveKind.memory => await _api.updateMemory(id: entry.id, content: next),
        AgentArchiveKind.profile => await _api.mutateProfileLine(
            op: "UPDATE",
            section: entry.section,
            line: next,
            match: entry.text,
          ),
      };
    }
    if (!mounted) return;
    setState(() => _busy = false);
    if (!ok) {
      _toast("没保存成功，再试一次");
      return;
    }
    await _load(trustEmpty: true);
  }

  /// 左划删除：划了就删（无确认弹窗），结果用 SnackBar 回一句。
  Future<void> _deleteEntry(AgentArchiveEntry e) async {
    if (_busy || e.readOnly) return;
    setState(() => _busy = true);
    final bool ok = widget.kind == AgentArchiveKind.memory
        ? await _api.deleteMemory(e.id)
        : await _api.mutateProfileLine(
            op: "DELETE",
            section: e.section,
            match: e.text,
          );
    if (!mounted) return;
    setState(() => _busy = false);
    if (!ok) {
      _toast("没删掉，再试一次");
      return;
    }
    ScaffoldMessenger.of(context).hideCurrentSnackBar();
    ScaffoldMessenger.of(context).showSnackBar(
      const SnackBar(content: Text("已删除")),
    );
    await _load(trustEmpty: true);
  }

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    // 与首页同款：底色从屏幕最顶端铺到底，Scaffold 自身透明——顶栏和列表
    // 落在同一块底色里，不会出现"顶栏是另一条"的横向分界。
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
          toolbarHeight: 64,
          centerTitle: true,
          leading: Padding(
            padding: const EdgeInsets.only(left: 6, top: 4),
            child: IconButton(
              tooltip: "返回",
              onPressed: () => Navigator.of(context).maybePop(),
              icon: Icon(Icons.arrow_back_rounded, color: p.textPrimary),
            ),
          ),
          title: Text(
            "${widget.kind.title} · ${widget.agentName}",
            style: TextStyle(
              fontSize: 15,
              fontWeight: FontWeight.w500,
              color: p.textPrimary,
            ),
          ),
        ),
        body: _buildBody(p, dark),
      ),
    );
  }

  Widget _buildBody(MobilePalette p, bool dark) {
    if (_loading) {
      return Center(
        child: SizedBox(
          width: 18,
          height: 18,
          child: CircularProgressIndicator(
            strokeWidth: 1.6,
            color: p.textMuted,
          ),
        ),
      );
    }
    if (_groups.isEmpty) return _empty(p);
    return ListView.builder(
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 32),
      itemCount: _groups.length + 1,
      itemBuilder: (BuildContext ctx, int i) {
        if (i == 0) {
          return Padding(
            padding: const EdgeInsets.fromLTRB(4, 0, 4, 18),
            child: Text(
              widget.kind.blurb,
              style: TextStyle(
                fontSize: 12,
                height: 1.5,
                color: p.textMuted,
              ),
            ),
          );
        }
        return _groupBlock(p, _groups[i - 1], dark: dark);
      },
    );
  }

  Widget _empty(MobilePalette p) {
    return Center(
      child: Text(
        "还没有内容",
        style: TextStyle(fontSize: 13, color: p.textMuted),
      ),
    );
  }

  /// 一组：分组标题 + 一句说明 + 一张装着全部行的玻璃卡。
  ///
  /// 组内用「一张卡 + 细线」而不是「一行一张卡」——分层之后行数会到几十条，
  /// 每行一块玻璃会变成一堵砖墙，扫读时反而找不到层在哪。
  Widget _groupBlock(
    MobilePalette p,
    AgentArchiveGroup g, {
    required bool dark,
  }) {
    // 空分区也要能加：优先用 group 自带的 sectionKey（空分区没有 entries 可推导）。
    final String? addSection = widget.kind.canAdd
        ? (g.sectionKey.isNotEmpty
            ? g.sectionKey
            : (g.entries.where((AgentArchiveEntry e) => !e.readOnly).isNotEmpty
                ? g.entries.firstWhere((AgentArchiveEntry e) => !e.readOnly).section
                : null))
        : null;
    // 分区计数（ChatGPT Manage Memory / Muse 同款）：让一眼看出这块记了多少。
    final int count = g.entries.where((AgentArchiveEntry e) => !e.readOnly).length;
    return Padding(
      padding: const EdgeInsets.only(bottom: 22),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Padding(
            padding: EdgeInsets.only(left: 6, bottom: g.hint.isEmpty ? 8 : 3),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.baseline,
              textBaseline: TextBaseline.alphabetic,
              children: <Widget>[
                Text(
                  g.title,
                  style: TextStyle(
                    fontSize: 12,
                    fontWeight: FontWeight.w500,
                    letterSpacing: 0.4,
                    color: p.textSecondary,
                  ),
                ),
                if (count > 0) ...<Widget>[
                  const SizedBox(width: 6),
                  Text(
                    "$count 条",
                    style: TextStyle(fontSize: 11, color: p.textMuted),
                  ),
                ],
              ],
            ),
          ),
          if (g.hint.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(left: 6, right: 6, bottom: 8),
              child: Text(
                g.hint,
                style: TextStyle(
                  fontSize: 11,
                  height: 1.45,
                  color: p.textMuted,
                ),
              ),
            ),
          // 板块内部不画分隔线（2026-12-01 用户定）：一组的条目本来就属于同一
          // 件事，横线把它切成一条条，反而比不用线更碎。板块之间的层级靠组
          // 标题 + 卡与卡之间的间距表达，够清楚了。
          MobileGlassPanel(
            radius: BorderRadius.circular(16),
            child: Column(
              children: <Widget>[
                for (final AgentArchiveEntry e in g.entries)
                  _rowOrEditor(p, e),
                if (addSection != null) _addRow(p, addSection),
              ],
            ),
          ),
        ],
      ),
    );
  }

  /// 行入口：编辑中的行换成输入框，其余按只读/可编辑渲染。
  Widget _rowOrEditor(MobilePalette p, AgentArchiveEntry e) {
    if (!e.readOnly && _editingKey == e.rowKey) {
      return _editorRow(p);
    }
    return _row(p, e);
  }

  /// 原地编辑器：只有一个输入框，没有按钮（2026-12-02 用户定）。
  /// 提交 = 点输入框以外的任何地方（onTapOutside），人设单行也可按键盘
  /// 「完成」。空内容提交 = 什么都不存，编辑框收起，等效取消。
  Widget _editorRow(MobilePalette p) {
    final TextEditingController ctrl = _editCtrl!;
    final bool singleLine = widget.kind == AgentArchiveKind.soul;
    return Padding(
      padding: const EdgeInsets.fromLTRB(14, 10, 14, 10),
      child: TextField(
        controller: ctrl,
        autofocus: true,
        maxLines: singleLine ? 1 : null,
        minLines: singleLine ? 1 : 2,
        // 人设行是单句，键盘「完成」即提交；记忆/画像可换行，点外面提交。
        textInputAction: singleLine ? TextInputAction.done : TextInputAction.newline,
        onSubmitted: singleLine ? (_) => _commitEdit(entry: _editingEntry()) : null,
        onTapOutside: (_) => _commitEdit(entry: _editingEntry()),
        style: TextStyle(fontSize: 14, height: 1.45, color: p.textPrimary),
        decoration: InputDecoration(
          isDense: true,
          border: InputBorder.none,
          hintText: _isAdding ? "写一条新内容" : null,
          hintStyle: TextStyle(fontSize: 14, color: p.textMuted),
        ),
      ),
    );
  }

  /// 当前编辑对应的原行（新增时为 null）。
  AgentArchiveEntry? _editingEntry() {
    final String? key = _editingKey;
    if (key == null || key.startsWith("add:")) return null;
    for (final AgentArchiveGroup g in _groups) {
      for (final AgentArchiveEntry e in g.entries) {
        if (e.rowKey == key) return e;
      }
    }
    return null;
  }

  /// 画像分区尾部的「+ 新增一行」：点它原地出现空输入框，不再弹任何窗。
  Widget _addRow(MobilePalette p, String section) {
    if (_editingKey == "add:$section") return _editorRow(p);
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: _busy ? null : () => _startAdd(section),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
        child: Row(
          children: <Widget>[
            Icon(Icons.add_rounded, size: 16, color: p.textMuted),
            const SizedBox(width: 6),
            Text(
              "新增一行",
              style: TextStyle(fontSize: 13, color: p.textMuted),
            ),
          ],
        ),
      ),
    );
  }

  Widget _row(MobilePalette p, AgentArchiveEntry e) {
    final bool editable = !e.readOnly;
    final Widget content = GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: editable && !_busy ? () => _startEdit(e) : null,
      child: Padding(
        padding: EdgeInsets.fromLTRB(14, 13, 14, 13),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  if (e.label.isNotEmpty) ...<Widget>[
                    Text(
                      e.label,
                      style: TextStyle(
                        fontSize: 11,
                        color: p.textMuted,
                        letterSpacing: 0.2,
                      ),
                    ),
                    const SizedBox(height: 3),
                  ],
                  Text(
                    e.text,
                    style: TextStyle(
                      fontSize: 14,
                      height: 1.45,
                      color: p.textPrimary,
                    ),
                  ),
                  // 来源 + 溯源小字（ChatGPT Memory Sources 同款）：对话里记下的 /
                  // 你补充的 · 聊到过几次 · 最后确认时间。黑底上一行 11px 灰字，
                  // 不抢正文。
                  if (widget.kind == AgentArchiveKind.profile &&
                      (e.sourceBadge.isNotEmpty || e.traceNote.isNotEmpty)) ...<Widget>[
                    const SizedBox(height: 4),
                    Text(
                      <String>[
                        if (e.sourceBadge.isNotEmpty) e.sourceBadge,
                        if (e.traceNote.isNotEmpty) e.traceNote,
                      ].join(" · "),
                      style: TextStyle(fontSize: 11, height: 1.4, color: p.textMuted),
                    ),
                  ],
                ],
              ),
            ),
            if (e.meta.isNotEmpty && widget.kind == AgentArchiveKind.memory)
              Padding(
                padding: const EdgeInsets.only(left: 10, top: 2),
                child: Text(
                  _shortDate(e.meta),
                  style: TextStyle(fontSize: 11, color: p.textMuted),
                ),
              ),
          ],
        ),
      ),
    );
    // 叉按钮退场（2026-12-02 用户定）：删除走左划；只读行（位置/围栏）
    // 和不可删的人设不包 Dismissible。
    if (!widget.kind.canDelete || e.readOnly) return content;
    return Dismissible(
      key: ValueKey<String>(e.rowKey),
      direction: _busy || _editingKey != null
          ? DismissDirection.none
          : DismissDirection.endToStart,
      background: Container(
        alignment: Alignment.centerRight,
        padding: const EdgeInsets.only(right: 16),
        decoration: BoxDecoration(
          color: const Color(0xFFE5484D).withValues(alpha: 0.14),
          borderRadius: BorderRadius.circular(10),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(Icons.delete_outline_rounded,
                size: 16, color: const Color(0xFFE5484D)),
            const SizedBox(width: 5),
            Text(
              "删除",
              style: TextStyle(
                fontSize: 12,
                color: const Color(0xFFE5484D),
              ),
            ),
          ],
        ),
      ),
      onDismissed: (_) => _deleteEntry(e),
      child: content,
    );
  }

  /// 记忆行右侧的日期：同年只给 `MM-dd`，跨年补 `yy-MM-dd`。
  String _shortDate(String raw) {
    final DateTime? t = DateTime.tryParse(raw)?.toLocal();
    if (t == null) return "";
    final String mm = t.month.toString().padLeft(2, "0");
    final String dd = t.day.toString().padLeft(2, "0");
    if (t.year == DateTime.now().year) return "$mm-$dd";
    final String yy = (t.year % 100).toString().padLeft(2, "0");
    return "$yy-$mm-$dd";
  }
}
