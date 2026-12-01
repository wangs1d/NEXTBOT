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
        AgentArchiveKind.profile => "它对你的理解，按分区归档。改了它下次就这么认。",
      };

  bool get canDelete => this != AgentArchiveKind.soul;
  bool get canAdd => this == AgentArchiveKind.profile;
}

/// 档案编辑页：分层列表，点行改写（记忆/画像还能删）。
///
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

  /// 画像新增时可选的分区（key → 标题），从已有行里归纳。
  final Map<String, String> _sections = <String, String>{};

  @override
  void initState() {
    super.initState();
    final List<AgentArchiveGroup>? preview = widget.previewGroups;
    if (preview != null) {
      _groups = preview;
      _indexSections(preview);
      _loading = false;
    } else {
      _load();
    }
  }

  void _indexSections(List<AgentArchiveGroup> groups) {
    _sections.clear();
    for (final AgentArchiveGroup g in groups) {
      for (final AgentArchiveEntry e in g.entries) {
        if (e.section.isNotEmpty) _sections[e.section] = g.title;
      }
    }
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
          _indexSections(cachedGroups);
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
        _indexSections(list);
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
      _indexSections(list);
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
                ),
            ],
          ),
      ];

  void _toast(String text) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));
  }

  /// 弹一个输入框，返回用户填的新值（null = 取消/没改）。
  Future<String?> _prompt({
    required String title,
    required String initial,
    int maxLength = 120,
    bool multiline = false,
  }) async {
    final TextEditingController ctrl = TextEditingController(text: initial);
    final String? result = await showDialog<String>(
      context: context,
      builder: (BuildContext ctx) {
        final MobilePalette p = MobileTheme.of(ctx);
        return AlertDialog(
          backgroundColor: p.surface,
          title: Text(title, style: TextStyle(fontSize: 16, color: p.textPrimary)),
          content: TextField(
            controller: ctrl,
            autofocus: true,
            maxLength: maxLength,
            maxLines: multiline ? 4 : 1,
            minLines: 1,
            style: TextStyle(fontSize: 14, color: p.textPrimary),
            decoration: InputDecoration(
              counterStyle: TextStyle(color: p.textMuted, fontSize: 11),
              hintStyle: TextStyle(color: p.textMuted),
            ),
          ),
          actions: <Widget>[
            TextButton(
              onPressed: () => Navigator.of(ctx).pop(),
              child: Text("取消", style: TextStyle(color: p.textSecondary)),
            ),
            TextButton(
              onPressed: () => Navigator.of(ctx).pop(ctrl.text.trim()),
              child: Text(
                "保存",
                style: TextStyle(
                  color: p.textPrimary,
                  fontWeight: FontWeight.w500,
                ),
              ),
            ),
          ],
        );
      },
    );
    ctrl.dispose();
    if (result == null || result.isEmpty) return null;
    if (result == initial.trim()) return null;
    return result;
  }

  Future<void> _editEntry(AgentArchiveEntry e) async {
    if (_busy) return;
    final bool isDoc = widget.kind == AgentArchiveKind.soul && e.isSoulDoc;
    final String? next = await _prompt(
      title: isDoc ? "改写这句" : (e.label.isEmpty ? "改写" : e.label),
      initial: e.text,
      maxLength: isDoc ? 200 : (widget.kind == AgentArchiveKind.soul ? 60 : 160),
      multiline: !isDoc && widget.kind != AgentArchiveKind.soul,
    );
    if (next == null) return;
    setState(() => _busy = true);
    final bool ok = switch (widget.kind) {
      AgentArchiveKind.soul => isDoc
          ? await _api.saveSoulDocLine(
              section: e.docSection,
              line: e.docLine,
              text: next,
            )
          : await _api.saveSoul(key: e.label, value: next),
      AgentArchiveKind.memory => await _api.updateMemory(id: e.id, content: next),
      AgentArchiveKind.profile => await _api.mutateProfileLine(
          op: "UPDATE",
          section: e.section,
          line: next,
          match: e.text,
        ),
    };
    if (!mounted) return;
    setState(() => _busy = false);
    if (!ok) {
      _toast("没保存成功，再试一次");
      return;
    }
    await _load(trustEmpty: true);
  }

  Future<void> _deleteEntry(AgentArchiveEntry e) async {
    if (_busy) return;
    final bool? yes = await showDialog<bool>(
      context: context,
      builder: (BuildContext ctx) {
        final MobilePalette p = MobileTheme.of(ctx);
        return AlertDialog(
          backgroundColor: p.surface,
          content: Text(
            "删掉这条？删了它就真不记得了。",
            style: TextStyle(fontSize: 14, color: p.textPrimary),
          ),
          actions: <Widget>[
            TextButton(
              onPressed: () => Navigator.of(ctx).pop(false),
              child: Text("算了", style: TextStyle(color: p.textSecondary)),
            ),
            TextButton(
              onPressed: () => Navigator.of(ctx).pop(true),
              child: Text(
                "删掉",
                style: TextStyle(
                  color: const Color(0xFFE5484D),
                  fontWeight: FontWeight.w500,
                ),
              ),
            ),
          ],
        );
      },
    );
    if (yes != true) return;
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
    await _load(trustEmpty: true);
  }

  Future<void> _addEntry() async {
    if (_busy || _sections.isEmpty) {
      _toast("还没有可写入的分区");
      return;
    }
    final String? section = _sections.length == 1
        ? _sections.keys.first
        : await showModalBottomSheet<String>(
            context: context,
            backgroundColor: Colors.transparent,
            builder: (BuildContext ctx) {
              final MobilePalette p = MobileTheme.of(ctx);
              return SafeArea(
                child: Container(
                  margin: const EdgeInsets.all(12),
                  decoration: BoxDecoration(
                    color: p.surface,
                    borderRadius: BorderRadius.circular(18),
                  ),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      for (final MapEntry<String, String> e in _sections.entries)
                        ListTile(
                          title: Text(
                            e.value,
                            style: TextStyle(fontSize: 14, color: p.textPrimary),
                          ),
                          onTap: () => Navigator.of(ctx).pop(e.key),
                        ),
                    ],
                  ),
                ),
              );
            },
          );
    if (section == null) return;
    final String? line = await _prompt(title: "新增一条", initial: "");
    if (line == null) return;
    setState(() => _busy = true);
    final bool ok = await _api.mutateProfileLine(
      op: "ADD",
      section: section,
      line: line,
    );
    if (!mounted) return;
    setState(() => _busy = false);
    if (!ok) {
      _toast("没加上，再试一次");
      return;
    }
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
          actions: <Widget>[
            if (widget.kind.canAdd)
              TextButton(
                onPressed: _busy ? null : _addEntry,
                child: Text("新增", style: TextStyle(color: p.textPrimary)),
              ),
          ],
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
    return Padding(
      padding: const EdgeInsets.only(bottom: 22),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Padding(
            padding: EdgeInsets.only(left: 6, bottom: g.hint.isEmpty ? 8 : 3),
            child: Text(
              g.title,
              style: TextStyle(
                fontSize: 12,
                fontWeight: FontWeight.w500,
                letterSpacing: 0.4,
                color: p.textSecondary,
              ),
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
                for (final AgentArchiveEntry e in g.entries) _row(p, e),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _row(MobilePalette p, AgentArchiveEntry e) {
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: _busy ? null : () => _editEntry(e),
      child: Padding(
        padding: EdgeInsets.fromLTRB(14, 13, widget.kind.canDelete ? 4 : 14, 13),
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
            if (widget.kind.canDelete)
              IconButton(
                tooltip: "删除",
                onPressed: _busy ? null : () => _deleteEntry(e),
                icon: Icon(
                  Icons.close_rounded,
                  size: 16,
                  color: p.textMuted,
                ),
                visualDensity: VisualDensity.compact,
              ),
          ],
        ),
      ),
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
