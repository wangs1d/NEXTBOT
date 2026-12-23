import "dart:async";

import "package:flutter/material.dart";
import "package:flutter/services.dart";

import "../core/config/api_config.dart";
import "../core/services/agent_archive_api.dart";
import "../core/services/memory_center_api.dart";
import "mobile_glass.dart";
import "mobile_memory_import_page.dart";
import "mobile_page_cache.dart";
import "mobile_soul_editor_page.dart";
import "mobile_theme.dart";

/// 档案的三类：人设 / 记忆 / 画像。
enum AgentArchiveKind {
  /// 人设：Muse SOUL 式一份可读、可改的文档（冻结层按句改字 + 处事层可增删）。
  soul,

  /// 记忆：事件 / 承诺 / 长期记忆（语义纠错 + 遗忘，不再直接改原文投影）。
  memory,

  /// 画像：已确认 / 最近学到 / 待确认与历史（三态 + 固定/暂不使用/忘掉）。
  profile,
}

extension AgentArchiveKindX on AgentArchiveKind {
  String get title => switch (this) {
        AgentArchiveKind.soul => "人设",
        AgentArchiveKind.memory => "记忆",
        AgentArchiveKind.profile => "画像",
      };

  String get blurb => switch (this) {
        AgentArchiveKind.soul => "我是什么样的人，都写在这份文档里。",
        AgentArchiveKind.memory => "我和他之间发生过的事，都记在这本小本子里。",
        AgentArchiveKind.profile => "我了解他的：称呼、居住与位置、兴趣与习惯、沟通偏好、备注与边界。",
      };
}

/// 手机端记忆中心：人设 / 记忆 / 画像三页共用。
///
/// 数据来自 `/api/memory-center`（服务端聚合读模型），所有写操作走
/// `/api/memory/claims/:id/*` 与 `/api/memory/settings/learning`。
/// 写成功后以服务端返回的 revision 校验本地缓存：revision 变化即作废旧缓存并重拉。
class MobileAgentArchivePage extends StatefulWidget {
  const MobileAgentArchivePage({
    super.key,
    required this.kind,
    required this.agentName,
    this.previewData,
  });

  final AgentArchiveKind kind;
  final String agentName;

  /// 预览数据（测试/截图注入，跳过网络）。
  final MemoryCenterData? previewData;

  @override
  State<MobileAgentArchivePage> createState() => _MobileAgentArchivePageState();
}

class _MobileAgentArchivePageState extends State<MobileAgentArchivePage> {
  final MemoryCenterApi _api = MemoryCenterApi();
  final AgentArchiveApi _archiveApi = AgentArchiveApi();

  MemoryCenterData? _data;
  bool _loading = true;
  bool _failed = false;
  bool _busy = false;

  /// 写操作返回的 revision 与缓存不一致时：旧缓存已过期，不再展示。
  bool _cacheInvalidated = false;

  /// 展开查看的敏感条目（默认折叠）。
  final Set<String> _revealed = <String>{};

  /// 画像页底部折叠行：history / suppressed / learning。
  final Set<String> _expanded = <String>{};

  // 派生数据缓存：只在数据对象整体替换时重算，避免每次 setState（展开折叠 / 揭晓敏感条目）都重新排序与分组。
  MemoryCenterData? _vmSource;
  List<MapEntry<MemoryCenterMemory, bool>> _vmMemItems =
      const <MapEntry<MemoryCenterMemory, bool>>[];
  List<MemoryCenterItem> _vmConfirmed = const <MemoryCenterItem>[];
  List<MemoryCenterItem> _vmSuppressed = const <MemoryCenterItem>[];
  final Map<String, List<MemoryCenterItem>> _vmGroups =
      <String, List<MemoryCenterItem>>{};

  void _ensureVm(MemoryCenterData data) {
    if (identical(_vmSource, data)) return;
    _vmSource = data;
    _vmMemItems = <MapEntry<MemoryCenterMemory, bool>>[
      for (final MemoryCenterMemory m in data.longTerm)
        MapEntry<MemoryCenterMemory, bool>(m, true),
      for (final MemoryCenterMemory m in data.episodic)
        MapEntry<MemoryCenterMemory, bool>(m, false),
    ]..sort((MapEntry<MemoryCenterMemory, bool> a,
          MapEntry<MemoryCenterMemory, bool> b) {
        final int ta =
            DateTime.tryParse(a.key.meta)?.millisecondsSinceEpoch ?? 0;
        final int tb =
            DateTime.tryParse(b.key.meta)?.millisecondsSinceEpoch ?? 0;
        return tb.compareTo(ta);
      });
    _vmConfirmed = data.confirmed
        .where((MemoryCenterItem e) => !e.suppressed)
        .toList(growable: false);
    _vmSuppressed = data.confirmed
        .where((MemoryCenterItem e) => e.suppressed)
        .toList(growable: false);
    _vmGroups.clear();
    for (final MemoryCenterItem item in _vmConfirmed) {
      // 称呼只在封面展示，不再进档案格。
      final String hay =
          "${item.field} ${item.topic} ${item.section} ${item.sectionTitle}";
      if (hay.contains("称呼") || hay.toLowerCase().contains("alias")) {
        continue;
      }
      _vmGroups
          .putIfAbsent(_categoryOf(item), () => <MemoryCenterItem>[])
          .add(item);
    }
  }

  /// 人设页：正在原地编辑的相处设置 key。
  TextEditingController? _settingCtrl;

  String get _cacheKey => "memory-center-${ApiConfig.effectiveActorId}";

  @override
  void initState() {
    super.initState();
    final MemoryCenterData? preview = widget.previewData;
    if (preview != null) {
      _data = preview;
      _loading = false;
    } else {
      unawaited(_load());
    }
  }

  @override
  void dispose() {
    _settingCtrl?.dispose();
    _locCtrl.dispose();
    super.dispose();
  }

  /// 居住与位置卡片：每页两条，左右滑动或点进卡片看全部。
  final PageController _locCtrl = PageController();
  int _locPage = 0;

  Future<void> _load() async {
    if (widget.previewData != null) return;
    // 1) 缓存先上屏：但若上一轮写操作返回的 revision 已证明缓存过期，则跳过
    if (_data == null && !_cacheInvalidated) {
      final Map<String, dynamic>? cached =
          await MobilePageCache.instance.read(_cacheKey);
      if (cached != null && mounted) {
        final MemoryCenterData cachedData = MemoryCenterData.fromJson(cached);
        if (cachedData.revision.isNotEmpty) {
          setState(() {
            _data = cachedData;
            _loading = false;
          });
        }
      }
    }
    // 2) 拉服务端最新数据（带 revision）
    final MemoryCenterData? fresh = await _api.fetch();
    if (!mounted) return;
    if (fresh == null) {
      setState(() {
        _loading = false;
        // 已有数据（缓存或上次）时不把页面打成错误态
        if (_data == null) _failed = true;
      });
      return;
    }
    final Map<String, dynamic>? raw = _api.lastRaw;
    if (raw != null) {
      MobilePageCache.instance.write(_cacheKey, raw);
    }
    if (!mounted) return;
    setState(() {
      _data = fresh;
      _loading = false;
      _failed = false;
      _cacheInvalidated = false;
    });
  }

  /// 统一执行写操作：成功后用服务端 revision 校验缓存并重拉。
  Future<void> _run(Future<MemoryCenterActionResult> Function() action) async {
    if (_busy) return;
    setState(() => _busy = true);
    final MemoryCenterActionResult res = await action();
    if (!mounted) return;
    setState(() => _busy = false);
    if (!res.ok) {
      _toast(res.error.isNotEmpty ? res.error : "没成功，再试一次");
      return;
    }
    if (isMemoryCenterCacheStale(_data?.revision, res.revision)) {
      _cacheInvalidated = true;
    }
    if (res.affects.isNotEmpty) {
      ScaffoldMessenger.of(context).hideCurrentSnackBar();
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text("已更新：影响 ${res.affects.join('、')}")),
      );
    }
    await _load();
  }

  void _toast(String message) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).hideCurrentSnackBar();
    ScaffoldMessenger.of(context)
        .showSnackBar(SnackBar(content: Text(message)));
  }

  // ── 写操作入口 ──────────────────────────────────────────────

  Future<void> _correct(String id, String current) async {
    final TextEditingController ctrl = TextEditingController(text: current);
    final String? value = await showDialog<String>(
      context: context,
      builder: (BuildContext ctx) => AlertDialog(
        title: const Text("改成什么？"),
        content: TextField(
          controller: ctrl,
          autofocus: true,
          maxLines: 3,
          minLines: 1,
          decoration: const InputDecoration(hintText: "按你希望它记住的样子写"),
        ),
        actions: <Widget>[
          TextButton(
              onPressed: () => Navigator.pop(ctx), child: const Text("取消")),
          TextButton(
              onPressed: () => Navigator.pop(ctx, ctrl.text.trim()),
              child: const Text("保存")),
        ],
      ),
    );
    ctrl.dispose();
    if (value == null || value.isEmpty || value == current) return;
    await _run(() => _api.correctClaim(id, value));
  }

  Future<void> _confirmForget({
    required String what,
    required String id,
    String? text,
    required List<String> impacts,
  }) async {
    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (BuildContext ctx) => AlertDialog(
        title: const Text("忘掉之后会影响"),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text("「$what」",
                style: const TextStyle(fontWeight: FontWeight.w500)),
            const SizedBox(height: 10),
            for (final String impact in impacts)
              Padding(
                padding: const EdgeInsets.only(bottom: 4),
                child: Text("· $impact"),
              ),
            const SizedBox(height: 6),
            const Text("对话原文仍保留，旧值进入历史可追溯。", style: TextStyle(fontSize: 12)),
          ],
        ),
        actions: <Widget>[
          TextButton(
              onPressed: () => Navigator.pop(ctx, false),
              child: const Text("先不")),
          TextButton(
              onPressed: () => Navigator.pop(ctx, true),
              child: const Text("忘掉")),
        ],
      ),
    );
    if (ok != true) return;
    await _run(() => _api.forgetClaim(id, text: text));
  }

  void _showEvidence({
    required String title,
    required String sourceLabel,
    required int evidenceCount,
    String confidenceLabel = "",
    List<String> quotes = const <String>[],
    String reason = "",
  }) {
    showDialog<void>(
      context: context,
      builder: (BuildContext ctx) => AlertDialog(
        title: Text(title),
        content: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              if (sourceLabel.isNotEmpty) Text("来源：$sourceLabel"),
              if (evidenceCount > 0) Text("依据次数：$evidenceCount 次"),
              if (confidenceLabel.isNotEmpty) Text("确定程度：$confidenceLabel"),
              if (reason.isNotEmpty) ...<Widget>[
                const SizedBox(height: 8),
                Text(reason, style: const TextStyle(height: 1.5)),
              ],
              if (quotes.isNotEmpty) ...<Widget>[
                const SizedBox(height: 10),
                const Text("当时的原话",
                    style: TextStyle(fontWeight: FontWeight.w500)),
                const SizedBox(height: 4),
                for (final String q in quotes)
                  Padding(
                      padding: const EdgeInsets.only(bottom: 4),
                      child: Text("“$q”")),
              ] else ...<Widget>[
                const SizedBox(height: 8),
                const Text("这条没有附带原话，可通过「改成」直接纠正。",
                    style: TextStyle(fontSize: 12)),
              ],
            ],
          ),
        ),
        actions: <Widget>[
          TextButton(
              onPressed: () => Navigator.pop(ctx), child: const Text("关闭")),
        ],
      ),
    );
  }

  Future<void> _showItemActions(MemoryCenterItem item) async {
    final String id = item.claimId.isNotEmpty ? item.claimId : item.id;
    await showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (BuildContext ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            ListTile(
              leading: const Icon(Icons.search_rounded),
              title: const Text("查看依据"),
              onTap: () {
                Navigator.pop(ctx);
                _showEvidence(
                  title: item.text,
                  sourceLabel: item.sourceLabel,
                  evidenceCount: item.evidenceCount,
                  confidenceLabel: item.confidenceLabel,
                  quotes: item.quotes,
                );
              },
            ),
            ListTile(
              leading: const Icon(Icons.edit_outlined),
              title: const Text("改成"),
              onTap: () {
                Navigator.pop(ctx);
                unawaited(_correct(id, item.text));
              },
            ),
            if (item.type == "fact" || item.type == "line")
              ListTile(
                leading: Icon(item.pinned
                    ? Icons.lock_open_rounded
                    : Icons.push_pin_outlined),
                title: Text(item.pinned ? "取消固定" : "固定（自动学习不再覆盖）"),
                onTap: () {
                  Navigator.pop(ctx);
                  unawaited(
                      _run(() => _api.pinClaim(id, pinned: !item.pinned)));
                },
              ),
            ListTile(
              leading: const Icon(Icons.visibility_off_outlined),
              title: Text(item.suppressed ? "恢复使用" : "暂不使用"),
              subtitle:
                  Text(item.suppressed ? "重新参与画像与回答" : "软抑制：保留依据，但不再拿来理解你"),
              onTap: () {
                Navigator.pop(ctx);
                unawaited(_run(() =>
                    _api.suppressClaim(id, suppressed: !item.suppressed)));
              },
            ),
            ListTile(
              leading: Icon(Icons.delete_outline_rounded,
                  color: Theme.of(ctx).colorScheme.error),
              title: Text("忘掉",
                  style: TextStyle(color: Theme.of(ctx).colorScheme.error)),
              onTap: () {
                Navigator.pop(ctx);
                unawaited(_confirmForget(
                  what: item.text,
                  id: id,
                  impacts: const <String>[
                    "从画像与下一轮 Prompt 的画像块中移除",
                    "从相关召回索引中失效",
                    "旧值进入历史，可追溯",
                  ],
                ));
              },
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _showPendingActions(MemoryCenterPending item) async {
    await showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (BuildContext ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            ListTile(
              leading: const Icon(Icons.search_rounded),
              title: const Text("查看依据"),
              onTap: () {
                Navigator.pop(ctx);
                _showEvidence(
                  title: item.topic.isNotEmpty ? item.topic : item.text,
                  sourceLabel: item.sourceLabel,
                  evidenceCount: item.evidence.length,
                  quotes: item.evidence,
                  reason: item.reason,
                );
              },
            ),
            ListTile(
              leading: const Icon(Icons.check_rounded),
              title: const Text("确认准确"),
              onTap: () {
                Navigator.pop(ctx);
                unawaited(_run(() => _api.confirmClaim(item.id)));
              },
            ),
            ListTile(
              leading: const Icon(Icons.close_rounded),
              title: const Text("理解错了"),
              onTap: () {
                Navigator.pop(ctx);
                unawaited(
                    _run(() => _api.forgetClaim(item.id, text: item.text)));
              },
            ),
            if (item.kind == "understanding")
              ListTile(
                leading: const Icon(Icons.edit_outlined),
                title: const Text("改成准确的"),
                onTap: () {
                  Navigator.pop(ctx);
                  unawaited(_correct(item.id, item.text));
                },
              ),
          ],
        ),
      ),
    );
  }

// ── 页面构建 ────────────────────────────────────────────────

  static const List<(String, List<String>)> _profileCats =
      <(String, List<String>)>[
    (
      "居住与位置",
      <String>[
        "居住",
        "位置",
        "城市",
        "地址",
        "常驻",
        "常住",
        "所在地",
        "老家",
        "家",
        "上班",
        "上学",
        "常去",
        "地点",
        "定位",
        "通勤",
        "公司",
        "学校"
      ]
    ),
    ("兴趣与习惯", <String>["兴趣", "喜好", "习惯", "爱好", "喜欢"]),
    ("沟通偏好", <String>["沟通", "偏好", "说话", "风格", "语气", "表达"]),
    ("备注与边界", <String>["边界", "备注", "禁忌", "雷区", "底线", "称呼", "别"]),
  ];

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final bool dark = Theme.of(context).brightness == Brightness.dark;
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
              child: _glassCircleButton(
                p,
                tooltip: "返回",
                icon: Icons.arrow_back_ios_new_rounded,
                onTap: () => Navigator.of(context).maybePop(),
              ),
            ),
          ),
          actions: widget.kind == AgentArchiveKind.soul && _data != null
              ? <Widget>[
                  Padding(
                    padding: const EdgeInsets.only(right: 12),
                    child: Center(
                      child: _glassCircleButton(
                        p,
                        tooltip: "编辑人设",
                        icon: Icons.edit_square,
                        onTap: _busy
                            ? null
                            : () => unawaited(_openSoulEditor(_data!)),
                      ),
                    ),
                  ),
                ]
              : widget.kind == AgentArchiveKind.memory
                  ? <Widget>[
                      Padding(
                        padding: const EdgeInsets.only(right: 12),
                        child: Center(
                          child: _glassPillButton(
                            p,
                            label: "导入记忆",
                            icon: Icons.file_upload_outlined,
                            onTap: _busy
                                ? null
                                : () => unawaited(_openImportMemory()),
                          ),
                        ),
                      ),
                    ]
                  : null,
        ),
        body: _buildBody(p),
      ),
    );
  }

  /// 顶栏右上角的小椭圆按钮（记忆页「导入记忆」）。
  Widget _glassPillButton(
    MobilePalette p, {
    required String label,
    required IconData icon,
    VoidCallback? onTap,
  }) {
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onTap,
      child: MobileGlassPanel(
        radius: BorderRadius.circular(17),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Icon(icon, size: 13, color: p.textPrimary),
              const SizedBox(width: 5),
              Text(label,
                  style: TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w500,
                      height: 1.2,
                      color: p.textPrimary)),
            ],
          ),
        ),
      ),
    );
  }

  Widget _glassCircleButton(MobilePalette p,
      {required String tooltip, required IconData icon, VoidCallback? onTap}) {
    return Tooltip(
      message: tooltip,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: onTap,
        child: SizedBox(
          width: 36,
          height: 36,
          child: MobileGlassPanel(
            radius: BorderRadius.circular(18),
            child: Center(child: Icon(icon, size: 15, color: p.textPrimary)),
          ),
        ),
      ),
    );
  }

  Widget _buildBody(MobilePalette p) {
    if (_loading && _data == null) {
      return Center(
        child: SizedBox(
          width: 18,
          height: 18,
          child:
              CircularProgressIndicator(strokeWidth: 1.6, color: p.textMuted),
        ),
      );
    }
    if ((_failed || _data == null) && _data == null) {
      return Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Text("暂时读不到，检查一下网络",
                style: TextStyle(fontSize: 13, color: p.textMuted)),
            const SizedBox(height: 10),
            TextButton(
                onPressed: () => unawaited(_load()), child: const Text("重试")),
          ],
        ),
      );
    }
    final MemoryCenterData data = _data!;
    final List<Widget> children = switch (widget.kind) {
      AgentArchiveKind.profile => _buildProfile(p, data),
      AgentArchiveKind.memory => _buildMemory(p, data),
      AgentArchiveKind.soul => _buildPersona(p, data),
    };
    return RefreshIndicator(
      onRefresh: () => _load(),
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 40),
        children: children,
      ),
    );
  }

  // ── 公共小部件 ─────────────────────────────────────────────

  Color _hair(bool dark) => dark
      ? Colors.white.withValues(alpha: 0.07)
      : Colors.black.withValues(alpha: 0.06);

  Color _tileBg(bool dark) => dark
      ? Colors.white.withValues(alpha: 0.05)
      : Colors.white.withValues(alpha: 0.55);

  Widget _chevron(MobilePalette p) =>
      Icon(Icons.chevron_right_rounded, size: 18, color: p.textMuted);

  Widget _moreDots(MobilePalette p) =>
      Icon(Icons.more_horiz_rounded, size: 20, color: p.textSecondary);

  Widget _pageHead(MobilePalette p, String eyebrow, String title,
      [String? sub]) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(4, 2, 4, 18),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            eyebrow,
            style: TextStyle(
                fontSize: 10.5,
                fontWeight: FontWeight.w600,
                letterSpacing: 1.6,
                color: p.textMuted),
          ),
          const SizedBox(height: 6),
          Text(title,
              style: TextStyle(
                  fontSize: 28,
                  fontWeight: FontWeight.w700,
                  height: 1.2,
                  color: p.textPrimary)),
          if (sub != null && sub.isNotEmpty) ...<Widget>[
            const SizedBox(height: 6),
            Text(sub,
                style: TextStyle(
                    fontSize: 12.5, height: 1.45, color: p.textSecondary)),
          ],
        ],
      ),
    );
  }

  Widget _secHead(
    MobilePalette p,
    String title, {
    int? count,
    String? desc,
    String? meta,
    VoidCallback? onMeta,
  }) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(4, 20, 4, 10),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.end,
        children: <Widget>[
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  crossAxisAlignment: CrossAxisAlignment.baseline,
                  textBaseline: TextBaseline.alphabetic,
                  children: <Widget>[
                    Text(title,
                        style: TextStyle(
                            fontSize: 16,
                            fontWeight: FontWeight.w600,
                            color: p.textPrimary)),
                    if (count != null && count > 0) ...<Widget>[
                      const SizedBox(width: 6),
                      Text("$count",
                          style: TextStyle(
                              fontSize: 11.5,
                              fontWeight: FontWeight.w500,
                              color: p.textMuted)),
                    ],
                  ],
                ),
                if (desc != null && desc.isNotEmpty) ...<Widget>[
                  const SizedBox(height: 3),
                  Text(desc,
                      style: TextStyle(
                          fontSize: 11, height: 1.4, color: p.textMuted)),
                ],
              ],
            ),
          ),
          if (meta != null && meta.isNotEmpty)
            GestureDetector(
              behavior: HitTestBehavior.opaque,
              onTap: onMeta,
              child: Padding(
                padding: const EdgeInsets.only(left: 8, bottom: 2),
                child: Text(meta,
                    style: TextStyle(
                        fontSize: 11.5,
                        color: onMeta == null ? p.textMuted : p.textSecondary)),
              ),
            ),
        ],
      ),
    );
  }

  Widget _emptyCard(MobilePalette p, String text) {
    return MobileGlassPanel(
      radius: BorderRadius.circular(18),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 16, 16, 16),
        child: Text(text,
            style: TextStyle(fontSize: 12.5, height: 1.5, color: p.textMuted)),
      ),
    );
  }

  Widget _pill(MobilePalette p, String text,
      {bool solid = false, bool dark = false}) {
    final Color bg =
        solid ? (dark ? Colors.white : Colors.black) : _tileBg(dark);
    final Color fg =
        solid ? (dark ? Colors.black : Colors.white) : p.textSecondary;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 3),
      decoration:
          BoxDecoration(color: bg, borderRadius: BorderRadius.circular(999)),
      child: Text(text,
          style:
              TextStyle(fontSize: 10, fontWeight: FontWeight.w600, color: fg)),
    );
  }

  Widget _smallAction(MobilePalette p,
      {required String label, VoidCallback? onTap, bool solid = false}) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 5),
        decoration: BoxDecoration(
          color: solid ? (dark ? Colors.white : Colors.black) : _tileBg(dark),
          borderRadius: BorderRadius.circular(999),
        ),
        child: Text(
          label,
          style: TextStyle(
              fontSize: 11.5,
              fontWeight: FontWeight.w500,
              color:
                  solid ? (dark ? Colors.black : Colors.white) : p.textPrimary),
        ),
      ),
    );
  }

// ── 01 人设 · 普通用户：不露底层 SOUL，只有一张整卡，内容就是 Agent 的人设条目 ──

  List<Widget> _buildPersonaUser(MobilePalette p, MemoryCenterData data) {
    final List<Widget> doc = <Widget>[];
    for (final MapEntry<String, String> e in data.settings) {
      doc.add(Padding(
        padding: const EdgeInsets.only(top: 9),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Container(
              width: 3,
              height: 3,
              margin: const EdgeInsets.only(top: 10),
              decoration:
                  BoxDecoration(color: p.textMuted, shape: BoxShape.circle),
            ),
            const SizedBox(width: 8),
            Text(e.key,
                style: TextStyle(
                    fontSize: 12,
                    fontWeight: FontWeight.w600,
                    height: 1.75,
                    color: p.textSecondary)),
            const SizedBox(width: 8),
            Expanded(
              child: Text(e.value,
                  style: TextStyle(
                      fontSize: 13.5, height: 1.62, color: p.textPrimary)),
            ),
          ],
        ),
      ));
    }
    if (data.settings.isEmpty) {
      doc.add(Padding(
        padding: const EdgeInsets.symmetric(vertical: 8),
        child:
            Text("还没有", style: TextStyle(fontSize: 13.5, color: p.textMuted)),
      ));
    }
    return <Widget>[
      _pageHead(p, "人设 · PERSONA", "人设", ""),
      MobileGlassPanel(
        radius: BorderRadius.circular(20),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(18, 16, 18, 19),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: doc,
          ),
        ),
      ),
    ];
  } // ── 01 人设：Muse SOUL 式一份可读、可改的文档（读 → 编辑 → 改动确认）──

  Future<void> _openSoulEditor(MemoryCenterData data) async {
    final bool? saved = await Navigator.of(context).push<bool>(
      MaterialPageRoute<bool>(
        builder: (_) => SoulDocEditorPage(
          core: data.core,
          settings: data.settings,
          api: _archiveApi,
        ),
      ),
    );
    if (!mounted || saved != true) return;
    _cacheInvalidated = true;
    await _load();
    if (mounted) _toast("已保存，下一句就按新的来");
  }

  bool _isDialogLine(String line) =>
      line.startsWith("对方：") ||
      line.startsWith("对方:") ||
      line.startsWith("我：") ||
      line.startsWith("我:");

  Widget _soulDialog(List<String> lines, MobilePalette p, bool dark) {
    final Color hair = dark
        ? Colors.white.withValues(alpha: 0.12)
        : Colors.black.withValues(alpha: 0.1);
    return Container(
      margin: const EdgeInsets.only(top: 8),
      padding: const EdgeInsets.only(left: 10),
      decoration: BoxDecoration(
        border: Border(left: BorderSide(color: hair, width: 1.5)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          for (int i = 0; i < lines.length; i++)
            Padding(
              padding: EdgeInsets.only(top: i == 0 ? 0 : 2),
              child: RichText(
                text: TextSpan(
                  style: TextStyle(
                    fontFamily: "MiSans",
                    fontSize: 12,
                    height: 1.55,
                    color: p.textSecondary,
                  ),
                  children: <InlineSpan>[
                    TextSpan(
                      text: lines[i].startsWith("对方") ? "对方" : "我",
                      style: TextStyle(
                          fontWeight: FontWeight.w600, color: p.textMuted),
                    ),
                    TextSpan(
                      text:
                          " ${lines[i].substring(lines[i].startsWith("对方") ? 3 : 2)}",
                    ),
                  ],
                ),
              ),
            ),
        ],
      ),
    );
  }

  List<Widget> _buildPersona(MobilePalette p, MemoryCenterData data) {
    if (!data.soulDoc) return _buildPersonaUser(p, data);
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final List<Widget> doc = <Widget>[
      Text("SOUL",
          style: TextStyle(
              fontSize: 10,
              fontWeight: FontWeight.w700,
              letterSpacing: 2.6,
              color: p.textMuted)),
    ];

    final List<String> lead = <String>[];
    final List<MemoryCenterCoreSection> sections = <MemoryCenterCoreSection>[];
    for (final MemoryCenterCoreSection sec in data.core) {
      if (sec.lines.isEmpty) continue;
      if (sec.section == "本我" || sec.section.isEmpty) {
        lead.addAll(sec.lines);
      } else {
        sections.add(sec);
      }
    }

    for (int i = 0; i < lead.length; i++) {
      doc.add(Padding(
        padding: const EdgeInsets.only(top: 7),
        child: Text(
          lead[i],
          style: i == 0
              ? TextStyle(
                  fontSize: 20,
                  fontWeight: FontWeight.w700,
                  height: 1.4,
                  letterSpacing: 0.2,
                  color: p.textPrimary)
              : TextStyle(
                  fontSize: 13,
                  height: 1.62,
                  letterSpacing: 0.1,
                  color: p.textSecondary),
        ),
      ));
    }

    for (final MemoryCenterCoreSection sec in sections) {
      doc.add(Padding(
        padding: const EdgeInsets.only(top: 17),
        child: Text(
          sec.section,
          style: TextStyle(
              fontSize: 14,
              fontWeight: FontWeight.w700,
              height: 1.45,
              letterSpacing: 0.4,
              color: p.textPrimary),
        ),
      ));
      int i = 0;
      while (i < sec.lines.length) {
        if (_isDialogLine(sec.lines[i])) {
          final List<String> block = <String>[];
          while (i < sec.lines.length && _isDialogLine(sec.lines[i])) {
            block.add(sec.lines[i]);
            i++;
          }
          doc.add(_soulDialog(block, p, dark));
          continue;
        }
        doc.add(Padding(
          padding: const EdgeInsets.only(top: 7),
          child: Text(
            sec.lines[i],
            style: TextStyle(
                fontSize: 13,
                height: 1.62,
                letterSpacing: 0.1,
                color: p.textSecondary),
          ),
        ));
        i++;
      }
    }

    if (data.settings.isNotEmpty) {
      doc.add(Padding(
        padding: const EdgeInsets.only(top: 17),
        child: Text(
          "处事",
          style: TextStyle(
              fontSize: 14,
              fontWeight: FontWeight.w700,
              height: 1.45,
              letterSpacing: 0.4,
              color: p.textPrimary),
        ),
      ));
      for (final MapEntry<String, String> e in data.settings) {
        doc.add(Padding(
          padding: const EdgeInsets.only(top: 8),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Container(
                width: 3,
                height: 3,
                margin: const EdgeInsets.only(top: 9),
                decoration:
                    BoxDecoration(color: p.textMuted, shape: BoxShape.circle),
              ),
              const SizedBox(width: 8),
              Text(e.key,
                  style: TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w600,
                      height: 1.75,
                      color: p.textSecondary)),
              const SizedBox(width: 8),
              Expanded(
                child: Text(e.value,
                    style: TextStyle(
                        fontSize: 13, height: 1.62, color: p.textPrimary)),
              ),
            ],
          ),
        ));
      }
    }

    final List<Widget> out = <Widget>[
      _pageHead(p, "人设 · PERSONA", "人设", ""),
      MobileGlassPanel(
        radius: BorderRadius.circular(20),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(18, 17, 18, 19),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: doc,
          ),
        ),
      ),
      const SizedBox(height: 14),
    ];

    return out;
  }

  // ── 02 记忆：只记你我之间发生过的事（episodic + longTerm 合并成记忆本）──

  List<Widget> _buildMemory(MobilePalette p, MemoryCenterData data) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    _ensureVm(data);
    final List<MapEntry<MemoryCenterMemory, bool>> items = _vmMemItems;

    final List<Widget> out = <Widget>[
      _pageHead(p, "记忆 · MEMORY", "记忆", "我和他之间发生过的事，都记在这本小本子里"),
      if (data.milestones.isNotEmpty) ...<Widget>[
        _secHead(p, "我记得的第一次",
            desc: "我们之间开始的地方",
            meta: "全部第一次 ›",
            onMeta: () => _showAllMilestones(p, data.milestones)),
        _milestoneStrip(p, data.milestones),
      ],
      _secHead(p, "我记住的事", count: items.length, desc: "点一条可以改、可以看原话，也可以让我忘掉"),
    ];
    if (items.isEmpty) {
      out.add(_emptyCard(p, "还没记下什么。多聊聊，发生的事会自己进来。"));
    } else {
      final List<Widget> rows = <Widget>[];
      String lastMonth = "";
      for (final MapEntry<MemoryCenterMemory, bool> e in items) {
        final MemoryCenterMemory m = e.key;
        final String month = _monthLabel(m.meta);
        if (month != lastMonth) {
          final bool latest = lastMonth.isEmpty;
          lastMonth = month;
          rows.add(
            Padding(
              padding: EdgeInsets.only(top: rows.isEmpty ? 4 : 16, bottom: 6),
              child: Row(
                children: <Widget>[
                  Text(month,
                      style: TextStyle(
                          fontSize: 11.5,
                          fontWeight: FontWeight.w600,
                          color: p.textSecondary)),
                  if (latest) ...<Widget>[
                    const SizedBox(width: 6),
                    _pill(p, "最近", dark: dark)
                  ],
                  const SizedBox(width: 10),
                  Expanded(child: Container(height: 0.6, color: _hair(dark))),
                ],
              ),
            ),
          );
        }
        final bool hidden = m.sensitive && !_revealed.contains("m:${m.id}");
        rows.add(
          InkWell(
            onTap: _busy
                ? null
                : () {
                    if (hidden) {
                      setState(() => _revealed.add("m:${m.id}"));
                      return;
                    }
                    unawaited(_showMemoryV5Actions(m, longTerm: e.value));
                  },
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 8),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Padding(
                    padding: const EdgeInsets.only(top: 7, right: 10),
                    child: Container(
                      width: 5,
                      height: 5,
                      decoration: BoxDecoration(
                          color: p.textMuted, shape: BoxShape.circle),
                    ),
                  ),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Text.rich(
                          TextSpan(
                            children: <InlineSpan>[
                              TextSpan(
                                  text: hidden ? "••••••（敏感内容，点按查看）" : m.text),
                              if (e.value)
                                WidgetSpan(
                                  alignment: PlaceholderAlignment.middle,
                                  child: Padding(
                                    padding: const EdgeInsets.only(left: 6),
                                    child: _pill(p, "一直记着",
                                        solid: true, dark: dark),
                                  ),
                                ),
                            ],
                          ),
                          style: TextStyle(
                              fontSize: 14,
                              height: 1.45,
                              color: hidden ? p.textMuted : p.textPrimary),
                        ),
                        const SizedBox(height: 3),
                        Text(
                          <String>[
                            if (m.sourceLabel.isNotEmpty) m.sourceLabel,
                            if (_dotDate(m.meta).isNotEmpty) _dotDate(m.meta),
                          ].join(" · "),
                          style: TextStyle(
                              fontSize: 10.5, height: 1.35, color: p.textMuted),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(width: 6),
                  Padding(
                      padding: const EdgeInsets.only(top: 2),
                      child: _moreDots(p)),
                ],
              ),
            ),
          ),
        );
      }
      out.add(
        MobileGlassPanel(
          radius: BorderRadius.circular(20),
          child: Padding(
              padding: const EdgeInsets.fromLTRB(14, 12, 10, 14),
              child: Column(children: rows)),
        ),
      );
    }
    out.add(const SizedBox(height: 16));
    out.add(
      Padding(
        padding: const EdgeInsets.symmetric(horizontal: 4),
        child: Text(
          "只记我和他之间发生过的事 · 要办的事在「日程」「目标」",
          textAlign: TextAlign.center,
          style: TextStyle(fontSize: 10.5, height: 1.5, color: p.textMuted),
        ),
      ),
    );
    return out;
  }

  /// 我把对方当时的话说成一句情景（对应设计稿 ms-quote 的写法）。
  String _milestoneLine(MemoryCenterMilestone m) {
    final String q = m.quote.trim();
    if (q.isEmpty) return "";
    switch (m.id) {
      case "first_meet":
        return "他发来第一句「$q」";
      case "first_laugh":
        return "他回「$q」，笑了";
      case "first_praise":
        return "他回了句「$q」，我记到现在";
      case "first_goodnight":
        return "他回了句「$q」";
      case "first_memory":
        return "「$q」";
      default:
        return "「$q」";
    }
  }

  Widget _milestoneStrip(MobilePalette p, List<MemoryCenterMilestone> list) {
    final double screenW = MediaQuery.of(context).size.width;
    return SizedBox(
      height: 108,
      child: OverflowBox(
        minWidth: 0,
        maxWidth: screenW,
        alignment: Alignment.centerLeft,
        child: ListView.separated(
          scrollDirection: Axis.horizontal,
          padding: EdgeInsets.zero,
          itemCount: list.length,
          separatorBuilder: (_, __) => const SizedBox(width: 9),
          itemBuilder: (BuildContext context, int i) {
            final MemoryCenterMilestone m = list[i];
            final String line = _milestoneLine(m);
            return GestureDetector(
              behavior: HitTestBehavior.opaque,
              onTap: () => _showAllMilestones(p, list),
              child: SizedBox(
                width: 152,
                child: MobileGlassPanel(
                  radius: BorderRadius.circular(18),
                  child: Padding(
                    padding: const EdgeInsets.fromLTRB(13, 11, 10, 11),
                    child: Stack(
                      children: <Widget>[
                        Positioned(
                          top: -6,
                          right: -2,
                          child: Text(
                            (i + 1).toString().padLeft(2, "0"),
                            style: TextStyle(
                              fontSize: 44,
                              fontWeight: FontWeight.w800,
                              height: 1,
                              color: p.textPrimary.withValues(alpha: 0.06),
                            ),
                          ),
                        ),
                        Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: <Widget>[
                            Text(_dotDate(m.date),
                                style: TextStyle(
                                    fontSize: 11,
                                    fontWeight: FontWeight.w600,
                                    color: p.textMuted)),
                            const SizedBox(height: 2),
                            Text(m.label,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                    fontSize: 14,
                                    fontWeight: FontWeight.w700,
                                    height: 1.3,
                                    color: p.textPrimary)),
                            const SizedBox(height: 4),
                            Text(line,
                                maxLines: 2,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                    fontSize: 10.5,
                                    height: 1.45,
                                    color: p.textSecondary)),
                          ],
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            );
          },
        ),
      ),
    );
  }

  Future<void> _showAllMilestones(
      MobilePalette p, List<MemoryCenterMilestone> list) async {
    await showModalBottomSheet<void>(
      context: context,
      backgroundColor: Colors.transparent,
      builder: (BuildContext ctx) {
        return SafeArea(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(12, 0, 12, 12),
            child: MobileGlassPanel(
              radius: BorderRadius.circular(22),
              child: Padding(
                padding: const EdgeInsets.fromLTRB(16, 16, 16, 12),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text("我记得的第一次",
                        style: TextStyle(
                            fontSize: 15,
                            fontWeight: FontWeight.w700,
                            color: p.textPrimary)),
                    const SizedBox(height: 2),
                    Text("我们之间开始的地方",
                        style: TextStyle(fontSize: 11, color: p.textMuted)),
                    const SizedBox(height: 10),
                    Flexible(
                      child: ListView.separated(
                        shrinkWrap: true,
                        itemCount: list.length,
                        separatorBuilder: (_, __) =>
                            Divider(height: 14, color: _hair(true)),
                        itemBuilder: (BuildContext c, int i) {
                          final MemoryCenterMilestone m = list[i];
                          final String line = _milestoneLine(m);
                          return Row(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: <Widget>[
                              SizedBox(
                                width: 44,
                                child: Text(_dotDate(m.date),
                                    style: TextStyle(
                                        fontSize: 11.5, color: p.textMuted)),
                              ),
                              const SizedBox(width: 6),
                              Expanded(
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: <Widget>[
                                    Text(m.label,
                                        style: TextStyle(
                                            fontSize: 13,
                                            fontWeight: FontWeight.w600,
                                            color: p.textPrimary)),
                                    if (line.isNotEmpty) ...<Widget>[
                                      const SizedBox(height: 2),
                                      Text(line,
                                          style: TextStyle(
                                              fontSize: 11.5,
                                              height: 1.45,
                                              color: p.textSecondary)),
                                    ],
                                  ],
                                ),
                              ),
                            ],
                          );
                        },
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        );
      },
    );
  }

  Future<void> _openImportMemory() async {
    final bool? wrote = await Navigator.of(context).push<bool>(
      MaterialPageRoute<bool>(
        builder: (_) => MemoryImportPage(api: _api),
      ),
    );
    if (!mounted || wrote != true) return;
    _cacheInvalidated = true;
    await _load();
    if (mounted) _toast("已写进记忆本");
  }

  Future<void> _showMemoryV5Actions(MemoryCenterMemory m,
      {required bool longTerm}) async {
    await showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (BuildContext ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            ListTile(
              leading: const Icon(Icons.search_rounded),
              title: const Text("看原话与依据"),
              onTap: () {
                Navigator.pop(ctx);
                _showEvidence(
                  title: m.text,
                  sourceLabel: m.sourceLabel,
                  evidenceCount: 0,
                  reason: _shortDate(m.meta).isEmpty
                      ? ""
                      : "记于 ${_shortDate(m.meta)}",
                );
              },
            ),
            if (longTerm)
              ListTile(
                leading: const Icon(Icons.edit_outlined),
                title: const Text("改成应该记成的样子"),
                subtitle: const Text("旧版本进入历史，不会直接改原文"),
                onTap: () {
                  Navigator.pop(ctx);
                  unawaited(_correct(m.id, m.text));
                },
              ),
            ListTile(
              leading: Icon(Icons.delete_outline_rounded,
                  color: Theme.of(ctx).colorScheme.error),
              title: Text("忘掉",
                  style: TextStyle(color: Theme.of(ctx).colorScheme.error)),
              onTap: () {
                Navigator.pop(ctx);
                unawaited(_confirmForget(
                  what: m.text,
                  id: longTerm ? m.id : "episodic:${m.id}",
                  text: m.text,
                  impacts: longTerm
                      ? const <String>[
                          "从长期记忆列表和召回索引中移除",
                          "相关的记忆投影入口一并失效",
                          "对话原文仍保留",
                        ]
                      : const <String>["从事件记忆与召回中移除", "相关画像投影不再引用这件事"],
                ));
              },
            ),
          ],
        ),
      ),
    );
  }

  String _monthLabel(String raw) {
    final DateTime? t = DateTime.tryParse(raw)?.toLocal();
    if (t == null) return "更早";
    return "${t.month}月";
  }

  /// 10.02：当年省略年份。
  String _dotDate(String raw) {
    final DateTime? t = DateTime.tryParse(raw)?.toLocal();
    if (t == null) return "";
    final String mm = t.month.toString().padLeft(2, "0");
    final String dd = t.day.toString().padLeft(2, "0");
    if (t.year == DateTime.now().year) return "$mm.$dd";
    return "${(t.year % 100).toString().padLeft(2, "0")}.$mm.$dd";
  }

  // ── 03 画像：封面（我平时叫他 + 人物形象位）+ 档案格 + 新学到 / 待确认 ──

  List<Widget> _buildProfile(MobilePalette p, MemoryCenterData data) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    _ensureVm(data);
    final List<MemoryCenterItem> confirmed = _vmConfirmed;
    final List<MemoryCenterItem> suppressed = _vmSuppressed;

    // 称呼：优先 field/topic 标记为称呼的条目
    String alias = "";
    for (final MemoryCenterItem item in confirmed) {
      final String hay =
          "${item.field} ${item.topic} ${item.section} ${item.sectionTitle}";
      if (hay.contains("称呼") ||
          hay.contains("alias") ||
          hay.toUpperCase().contains("ALIAS")) {
        alias = _aliasOf(item.text);
        if (alias.isNotEmpty) break;
      }
    }
    if (alias.isEmpty) {
      for (final MemoryCenterItem item in confirmed) {
        if (item.text.startsWith("称呼")) {
          alias = _aliasOf(item.text);
          if (alias.isNotEmpty) break;
        }
      }
    }
    // 认识天数：最早一条已确认 / 新学到的 firstSeenAt
    DateTime? first;
    for (final MemoryCenterItem item in <MemoryCenterItem>[
      ...confirmed,
      ...data.recent
    ]) {
      final DateTime? t = DateTime.tryParse(item.firstSeenAt ?? "");
      if (t != null && (first == null || t.isBefore(first))) first = t;
    }
    final int knownCount = confirmed.length;
    final String metaLine = <String>[
      if (first != null && DateTime.now().difference(first).inDays > 0)
        "认识 ${DateTime.now().difference(first).inDays} 天",
      "已了解 $knownCount 条",
    ].join(" · ");

    final List<Widget> out = <Widget>[
      _pageHead(p, "画像 · PROFILE", "画像"),
      // 封面：左侧文字，右侧整列留给人物形象（3D 高斯渲染形象居中放置，不放任何其他元素）
      MobileGlassPanel(
        radius: BorderRadius.circular(22),
        child: SizedBox(
          height: 112,
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: <Widget>[
              Expanded(
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(16, 14, 12, 14),
                  child: Column(
                    mainAxisAlignment: MainAxisAlignment.center,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text("我平时叫他",
                          style: TextStyle(
                              fontSize: 10.5,
                              letterSpacing: 0.3,
                              color: p.textMuted)),
                      const SizedBox(height: 3),
                      Text(
                        alias.isEmpty ? "还没问到" : alias,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                            fontSize: 27,
                            fontWeight: FontWeight.w700,
                            height: 1.2,
                            color: p.textPrimary),
                      ),
                      const SizedBox(height: 6),
                      Text(metaLine,
                          style: TextStyle(
                              fontSize: 11.5, color: p.textSecondary)),
                    ],
                  ),
                ),
              ),
              Container(
                width: 118,
                decoration: BoxDecoration(
                  color: _tileBg(dark),
                  border:
                      Border(left: BorderSide(color: _hair(dark), width: 0.8)),
                ),
                // 人物形象位：之后只在这里居中放一张 3D 高斯渲染的人物形象图。
                child: const SizedBox.shrink(),
              ),
            ],
          ),
        ),
      ),
    ];

    // 分区（分组结果已缓存，见 _ensureVm）
    final Map<String, List<MemoryCenterItem>> grouped = _vmGroups;
    final List<MemoryCenterItem> loc =
        grouped["居住与位置"] ?? const <MemoryCenterItem>[];
    final List<MemoryCenterItem> hobby =
        grouped["兴趣与习惯"] ?? <MemoryCenterItem>[];
    final List<MemoryCenterItem> talk = grouped["沟通偏好"] ?? <MemoryCenterItem>[];
    final List<MemoryCenterItem> edge =
        grouped["备注与边界"] ?? <MemoryCenterItem>[];
    final List<MemoryCenterItem> other = grouped["其他"] ?? <MemoryCenterItem>[];

    out.add(
      _secHead(
        p,
        "我了解他的",
        meta: confirmed.isEmpty ? null : "点格子看全部",
        onMeta: confirmed.isEmpty
            ? null
            : () => _showCategorySheet(p, "我了解他的", confirmed),
      ),
    );

    if (confirmed.isEmpty && data.observations.isEmpty) {
      out.add(_emptyCard(p, "我还不太了解他。多聊聊，或者直接在对话里告诉我。"));
    } else {
      final List<Widget> tiles = <Widget>[];
      if (loc.isNotEmpty || data.observations.isNotEmpty) {
        tiles.add(_wideLocTile(p, loc, data.observations));
        tiles.add(const SizedBox(height: 12));
      }
      if (hobby.isNotEmpty || talk.isNotEmpty) {
        tiles.add(
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Expanded(
                  child: _halfTile(p,
                      title: "兴趣与习惯",
                      icon: Icons.star_border_rounded,
                      items: hobby)),
              const SizedBox(width: 12),
              Expanded(
                  child: _halfTile(p,
                      title: "沟通偏好",
                      icon: Icons.chat_bubble_outline_rounded,
                      items: talk)),
            ],
          ),
        );
        tiles.add(const SizedBox(height: 12));
      }
      if (edge.isNotEmpty) {
        tiles.add(_wideTextTile(p,
            title: "备注与边界", icon: Icons.shield_outlined, items: edge));
        tiles.add(const SizedBox(height: 12));
      }
      if (other.isNotEmpty) {
        tiles.add(_wideTextTile(p,
            title: "其他", icon: Icons.label_outline_rounded, items: other));
      }
      out.addAll(tiles);
    }

    // 最近新学到
    if (data.recent.isNotEmpty) {
      out.add(_secHead(p, "最近新学到",
          count: data.recent.length, desc: "近 7 天听到的，还没固定"));
      for (int i = 0; i < data.recent.length; i++) {
        final MemoryCenterItem item = data.recent[i];
        if (i > 0) out.add(const SizedBox(height: 10));
        out.add(_sproutCard(p, item, dark));
      }
    }

    // 等你确认
    if (data.pending.isNotEmpty) {
      out.add(
          _secHead(p, "等他确认", count: data.pending.length, desc: "他点头才会写进去"));
      for (int i = 0; i < data.pending.length; i++) {
        final MemoryCenterPending item = data.pending[i];
        if (i > 0) out.add(const SizedBox(height: 10));
        out.add(_pendingCard(p, item, dark));
      }
    }

    // 折叠行：历史 / 暂不使用 / 自动学习
    if (data.history.isNotEmpty) {
      final bool open = _expanded.contains("history");
      out.add(const SizedBox(height: 14));
      out.add(_foldRow(p,
          key: "history",
          title: "历史与已遗忘",
          trailing: "${data.history.length} 条",
          open: open));
      if (open) out.add(_historyPanel(p, data.history));
    }
    if (suppressed.isNotEmpty) {
      final bool open = _expanded.contains("suppressed");
      out.add(const SizedBox(height: 4));
      out.add(_foldRow(p,
          key: "suppressed",
          title: "已暂不使用",
          trailing: "${suppressed.length} 条",
          open: open));
      if (open) {
        out.add(
          MobileGlassPanel(
            radius: BorderRadius.circular(18),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 4),
              child: Column(
                children: <Widget>[
                  for (final MemoryCenterItem item in suppressed)
                    _itemRow(p, item, revealKey: "s:${item.id}", dim: true),
                ],
              ),
            ),
          ),
        );
      }
    }
    {
      final bool open = _expanded.contains("learning");
      out.add(const SizedBox(height: 4));
      out.add(
        _foldRow(
          p,
          key: "learning",
          title: "自动学习",
          trailing: data.learningEnabled ? "已开启" : "已暂停",
          open: open,
        ),
      );
      if (open) {
        out.add(
          MobileGlassPanel(
            radius: BorderRadius.circular(18),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(14, 10, 6, 10),
              child: Row(
                children: <Widget>[
                  Expanded(
                    child: Text(
                      data.learningEnabled
                          ? "聊到稳定信息会在后台自动记下；低风险的进「最近新学到」，拿不准的进「等他确认」"
                          : "已暂停：新内容只进「等他确认」，不会自动写入",
                      style: TextStyle(
                          fontSize: 11.5, height: 1.45, color: p.textMuted),
                    ),
                  ),
                  Switch(
                    value: data.learningEnabled,
                    onChanged: _busy
                        ? null
                        : (bool v) =>
                            unawaited(_run(() => _api.setLearningEnabled(v))),
                  ),
                ],
              ),
            ),
          ),
        );
      }
    }

    // 数据管理（第六阶段）：导出画像与记忆 / 按类别清空记忆
    {
      final bool open = _expanded.contains("data");
      out.add(const SizedBox(height: 4));
      out.add(
        _foldRow(
          p,
          key: "data",
          title: "数据管理",
          trailing: "导出 · 清空",
          open: open,
        ),
      );
      if (open) out.add(_dataPanel(p));
    }

    return out;
  }

  Widget _dataPanel(MobilePalette p) {
    void clear(String scope, String label) =>
        unawaited(_confirmClear(scope, label));
    return MobileGlassPanel(
      radius: BorderRadius.circular(18),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 10, 14, 12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text(
              "导出当前画像与记忆留底；或按类别清空记忆。清空只影响你自己，且不可撤销。",
              style:
                  TextStyle(fontSize: 11.5, height: 1.45, color: p.textMuted),
            ),
            const SizedBox(height: 10),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: <Widget>[
                _smallAction(p,
                    label: "导出画像与记忆",
                    solid: true,
                    onTap: _busy
                        ? null
                        : () => unawaited(_exportMemoryMarkdown())),
                _smallAction(p,
                    label: "清空待确认",
                    onTap: _busy ? null : () => clear("pending", "待确认")),
                _smallAction(p,
                    label: "清空事件",
                    onTap: _busy ? null : () => clear("episodic", "事件记忆")),
                _smallAction(p,
                    label: "清空承诺",
                    onTap: _busy ? null : () => clear("commitments", "承诺与跟进")),
                _smallAction(p,
                    label: "清空长期记忆",
                    onTap: _busy ? null : () => clear("long_term", "长期记忆")),
              ],
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _exportMemoryMarkdown() async {
    final String? markdown = await _api.exportMarkdown();
    if (!mounted) return;
    if (markdown == null || markdown.isEmpty) {
      _toast("导出没成功，稍后再试");
      return;
    }
    await Clipboard.setData(ClipboardData(text: markdown));
    if (!mounted) return;
    _toast("已复制画像与记忆（Markdown）");
  }

  Future<void> _confirmClear(String scope, String label) async {
    final bool? confirmed = await showDialog<bool>(
      context: context,
      builder: (BuildContext ctx) => AlertDialog(
        title: Text("清空$label？"),
        content: Text("会清掉你所有的$label记录，且不能撤销。"),
        actions: <Widget>[
          TextButton(
              onPressed: () => Navigator.pop(ctx, false),
              child: const Text("取消")),
          TextButton(
              onPressed: () => Navigator.pop(ctx, true),
              child: const Text("清空")),
        ],
      ),
    );
    if (confirmed != true) return;
    await _run(() => _api.clearScope(scope));
  }

  String _aliasOf(String text) {
    String t = text.trim();
    for (final String sep in <String>["：", ":", "叫", "称呼为"]) {
      final int idx = t.lastIndexOf(sep);
      if (idx >= 0 && idx < t.length - 1) {
        t = t.substring(idx + sep.length).trim();
        break;
      }
    }
    const String trims = "「」“”\"'";
    while (t.isNotEmpty && trims.contains(t[0])) {
      t = t.substring(1);
    }
    while (t.isNotEmpty && trims.contains(t[t.length - 1])) {
      t = t.substring(0, t.length - 1);
    }
    return t.trim();
  }

  String _categoryOf(MemoryCenterItem item) {
    final String hay =
        "${item.section} ${item.sectionTitle} ${item.field} ${item.topic} ${item.text}"
            .toLowerCase();
    for (final (String name, List<String> kws) in _profileCats) {
      for (final String kw in kws) {
        if (hay.contains(kw)) return name;
      }
    }
    return "其他";
  }

  Widget _tileHead(MobilePalette p,
      {required IconData icon,
      required String title,
      required int count,
      bool chevron = false}) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    return Row(
      children: <Widget>[
        Container(
          width: 26,
          height: 26,
          alignment: Alignment.center,
          decoration: BoxDecoration(
              color: _tileBg(dark), borderRadius: BorderRadius.circular(9)),
          child: Icon(icon, size: 14, color: p.textSecondary),
        ),
        const SizedBox(width: 9),
        Expanded(
            child: Text(title,
                style: TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                    color: p.textPrimary))),
        if (count > 0)
          Text("$count", style: TextStyle(fontSize: 11, color: p.textMuted)),
        if (chevron) _chevron(p),
      ],
    );
  }

  /// 位置行的短标签：优先用条目自带的 topic / field，否则归为「常去」。
  String _placeLabelOf(MemoryCenterItem item) {
    for (final String raw in <String>[
      item.topic,
      item.field,
      item.sectionTitle
    ]) {
      final String v = raw.trim();
      if (v.isEmpty || v.length > 4) continue;
      if (const <String>["位置", "居住", "地点", "location", "place", "address"]
          .contains(v.toLowerCase())) {
        continue;
      }
      return v;
    }
    return "常去";
  }

  Widget _wideLocTile(MobilePalette p, List<MemoryCenterItem> items,
      List<MapEntry<String, String>> observations) {
    final int count = items.length + observations.length;
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: items.isEmpty ? null : () => _showCategorySheet(p, "居住与位置", items),
      child: MobileGlassPanel(
        radius: BorderRadius.circular(20),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(14, 12, 12, 12),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              _tileHead(p,
                  icon: Icons.location_on_outlined,
                  title: "居住与位置",
                  count: count,
                  chevron: items.isNotEmpty),
              // 定格页面只放「常住地」一条；其余地点（上班 / 上学 / 常去）左右滑动或点进卡片看全部。
              if (items.isNotEmpty) ...<Widget>[
                const SizedBox(height: 10),
                if (items.length <= 1)
                  _locRows(p, items, 0, 1)
                else
                  SizedBox(
                    height: 46,
                    child: PageView.builder(
                      controller: _locCtrl,
                      itemCount: _locPageCount(items.length),
                      onPageChanged: (int i) => setState(() => _locPage = i),
                      itemBuilder: (_, int page) => Align(
                        alignment: Alignment.topLeft,
                        child: page == 0
                            ? _locRows(p, items, 0, 1)
                            : _locRows(p, items, 1 + (page - 1) * 2,
                                1 + (page - 1) * 2 + 2),
                      ),
                    ),
                  ),
              ],
              for (final MapEntry<String, String> obs
                  in observations) ...<Widget>[
                Padding(
                  padding: const EdgeInsets.only(top: 8),
                  child: Row(
                    children: <Widget>[
                      const SizedBox(width: 4),
                      Container(
                        width: 5,
                        height: 5,
                        decoration: const BoxDecoration(
                            color: Color(0xFF34C759), shape: BoxShape.circle),
                      ),
                      const SizedBox(width: 8),
                      SizedBox(
                          width: 36,
                          child: Text("此刻",
                              style:
                                  TextStyle(fontSize: 11, color: p.textMuted))),
                      Expanded(
                        child: Text(
                          obs.key,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(fontSize: 13, color: p.textPrimary),
                        ),
                      ),
                      Text(
                        obs.value,
                        style: TextStyle(fontSize: 10, color: p.textMuted),
                      ),
                    ],
                  ),
                ),
              ],
              if (items.length > 1)
                Padding(
                  padding: const EdgeInsets.only(top: 10),
                  child: Row(
                    mainAxisAlignment: MainAxisAlignment.center,
                    children: <Widget>[
                      for (int i = 0; i < _locPageCount(items.length); i++)
                        Container(
                          width: 5,
                          height: 5,
                          margin: const EdgeInsets.symmetric(horizontal: 2.5),
                          decoration: BoxDecoration(
                            shape: BoxShape.circle,
                            color: i == _locPage
                                ? p.textPrimary
                                : p.textMuted.withValues(alpha: 0.25),
                          ),
                        ),
                    ],
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }

  /// 第 0 页固定只有常住地，其余每页两条。
  int _locPageCount(int total) {
    if (total <= 1) return 1;
    return 1 + ((total - 1) + 1) ~/ 2;
  }

  Widget _locRows(
      MobilePalette p, List<MemoryCenterItem> items, int start, int endRaw) {
    final int end = endRaw > items.length ? items.length : endRaw;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        for (int i = start; i < end; i++)
          Padding(
            padding: EdgeInsets.only(top: i == start ? 0 : 8),
            child: Row(
              children: <Widget>[
                SizedBox(
                    width: 52,
                    child: Text(i == 0 ? "常住地" : _placeLabelOf(items[i]),
                        style: TextStyle(fontSize: 11, color: p.textMuted))),
                Expanded(
                  child: Text(
                    _tilePreviewText(items[i]),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                        fontSize: 14,
                        fontWeight: FontWeight.w500,
                        color: p.textPrimary),
                  ),
                ),
              ],
            ),
          ),
      ],
    );
  }

  /// 档案格预览：敏感项默认折叠成占位文字（点开格子后在条目上再点才能看原文）。
  String _tilePreviewText(MemoryCenterItem item) =>
      item.isSensitive ? "••••••（敏感内容，点按查看）" : item.text;

  Widget _halfTile(MobilePalette p,
      {required String title,
      required IconData icon,
      required List<MemoryCenterItem> items}) {
    final bool empty = items.isEmpty;
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: empty ? null : () => _showCategorySheet(p, title, items),
      child: MobileGlassPanel(
        radius: BorderRadius.circular(20),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(14, 12, 12, 13),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              _tileHead(p, icon: icon, title: title, count: items.length),
              const SizedBox(height: 10),
              Text(
                empty ? "还没发现" : _tilePreviewText(items.first),
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                    fontSize: 13.5,
                    height: 1.4,
                    fontWeight: FontWeight.w500,
                    color: empty
                        ? p.textMuted
                        : (items.first.isSensitive
                            ? p.textMuted
                            : p.textPrimary)),
              ),
              if (!empty && items.length > 1) ...<Widget>[
                const SizedBox(height: 3),
                Text(
                  _tilePreviewText(items[1]),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: 11, color: p.textMuted),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }

  Widget _wideTextTile(MobilePalette p,
      {required String title,
      required IconData icon,
      required List<MemoryCenterItem> items}) {
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: () => _showCategorySheet(p, title, items),
      child: MobileGlassPanel(
        radius: BorderRadius.circular(20),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(14, 12, 12, 13),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              _tileHead(p,
                  icon: icon, title: title, count: items.length, chevron: true),
              const SizedBox(height: 9),
              Text(
                items
                    .map((MemoryCenterItem e) => _tilePreviewText(e))
                    .take(2)
                    .join("；"),
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                    fontSize: 13.5,
                    height: 1.4,
                    fontWeight: FontWeight.w500,
                    color: p.textPrimary),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Future<void> _showCategorySheet(
      MobilePalette p, String title, List<MemoryCenterItem> items) async {
    await showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      isScrollControlled: true,
      builder: (BuildContext ctx) => StatefulBuilder(
        builder: (BuildContext ctx, StateSetter setSheetState) => SafeArea(
          child: ConstrainedBox(
            constraints: BoxConstraints(
                maxHeight: MediaQuery.of(ctx).size.height * 0.62),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Padding(
                  padding: const EdgeInsets.fromLTRB(20, 0, 20, 6),
                  child: Text("$title · ${items.length}",
                      style: const TextStyle(
                          fontSize: 15, fontWeight: FontWeight.w600)),
                ),
                Flexible(
                  child: ListView(
                    shrinkWrap: true,
                    padding: const EdgeInsets.fromLTRB(12, 0, 8, 12),
                    children: <Widget>[
                      for (final MemoryCenterItem item in items)
                        _itemRow(p, item,
                            revealKey: "c:${item.id}",
                            onAfterReveal: () => setSheetState(() {})),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _sproutCard(MobilePalette p, MemoryCenterItem item, bool dark) {
    final bool hidden = item.isSensitive && !_revealed.contains("r:${item.id}");
    final String when =
        _dotDate(item.lastConfirmedAt ?? item.firstSeenAt ?? "");
    final String src = item.sourceLabel.isEmpty || item.sourceLabel == "来自对话"
        ? "对话里说的"
        : item.sourceLabel;
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: _busy
          ? null
          : () {
              if (hidden) {
                setState(() => _revealed.add("r:${item.id}"));
                return;
              }
              unawaited(_showItemActions(item));
            },
      child: MobileGlassPanel(
        radius: BorderRadius.circular(18),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(14, 12, 12, 13),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Row(
                children: <Widget>[
                  _pill(p, "新", solid: true, dark: dark),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      <String>[if (when.isNotEmpty) when, src].join(" · "),
                      style: TextStyle(fontSize: 10.5, color: p.textMuted),
                    ),
                  ),
                  if (!item.pinned)
                    GestureDetector(
                      behavior: HitTestBehavior.opaque,
                      onTap: _busy
                          ? null
                          : () => unawaited(_run(() => _api.pinClaim(
                              item.claimId.isNotEmpty ? item.claimId : item.id,
                              pinned: true))),
                      child: _pill(p, "固定", dark: dark),
                    )
                  else
                    _pill(p, "已固定", dark: dark),
                ],
              ),
              const SizedBox(height: 8),
              Text(
                hidden ? "••••••（敏感内容，点按查看）" : item.text,
                style: TextStyle(
                    fontSize: 14.5,
                    height: 1.45,
                    fontWeight: FontWeight.w500,
                    color: hidden ? p.textMuted : p.textPrimary),
              ),
              const SizedBox(height: 4),
              Text(
                <String>[
                  if (item.evidenceCount > 0) "依据 ${item.evidenceCount} 次",
                  "点按可改成准确的",
                ].join(" · "),
                style: TextStyle(fontSize: 10.5, color: p.textMuted),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _pendingCard(MobilePalette p, MemoryCenterPending item, bool dark) {
    final bool hidden = item.isSensitive && !_revealed.contains("p:${item.id}");
    final String when = _shortDate(item.at);
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: _busy
          ? null
          : () {
              if (hidden) {
                setState(() => _revealed.add("p:${item.id}"));
                return;
              }
              unawaited(_showPendingActions(item));
            },
      child: MobileGlassPanel(
        radius: BorderRadius.circular(18),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(14, 12, 12, 13),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Row(
                children: <Widget>[
                  Container(
                    width: 6,
                    height: 6,
                    decoration: const BoxDecoration(
                        color: Color(0xFFFFB020), shape: BoxShape.circle),
                  ),
                  const SizedBox(width: 6),
                  Text("待确认",
                      style: TextStyle(
                          fontSize: 10.5,
                          fontWeight: FontWeight.w600,
                          color: p.textSecondary)),
                  const Spacer(),
                  if (when.isNotEmpty)
                    Text(when,
                        style: TextStyle(fontSize: 10.5, color: p.textMuted)),
                ],
              ),
              const SizedBox(height: 8),
              Text(
                hidden ? "••••••（敏感内容，点按查看）" : item.text,
                style: TextStyle(
                    fontSize: 14.5,
                    height: 1.45,
                    fontWeight: FontWeight.w500,
                    color: hidden ? p.textMuted : p.textPrimary),
              ),
              if (!hidden && item.evidence.isNotEmpty) ...<Widget>[
                const SizedBox(height: 4),
                Text(
                  "原话：“${item.evidence.first}”",
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                      fontSize: 11.5, height: 1.4, color: p.textSecondary),
                ),
              ],
              if (!hidden &&
                  (item.confidenceLabel.isNotEmpty ||
                      item.confidenceReasons.isNotEmpty)) ...<Widget>[
                const SizedBox(height: 4),
                Text(
                  item.confidenceReasons.isNotEmpty
                      ? "判断依据：${item.confidenceLabel.isEmpty ? "" : "${item.confidenceLabel} · "}${item.confidenceReasons.join("；")}"
                      : "确定程度：${item.confidenceLabel}",
                  maxLines: 3,
                  overflow: TextOverflow.ellipsis,
                  style:
                      TextStyle(fontSize: 11, height: 1.4, color: p.textMuted),
                ),
              ],
              const SizedBox(height: 10),
              Row(
                children: <Widget>[
                  _smallAction(
                    p,
                    label: "确认准确",
                    solid: true,
                    onTap: _busy
                        ? null
                        : () =>
                            unawaited(_run(() => _api.confirmClaim(item.id))),
                  ),
                  if (item.kind == "understanding") ...<Widget>[
                    const SizedBox(width: 8),
                    _smallAction(
                      p,
                      label: "改一下",
                      onTap: _busy
                          ? null
                          : () => unawaited(_correct(item.id, item.text)),
                    ),
                  ],
                  const SizedBox(width: 8),
                  GestureDetector(
                    behavior: HitTestBehavior.opaque,
                    onTap: _busy
                        ? null
                        : () => unawaited(_run(
                            () => _api.forgetClaim(item.id, text: item.text))),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(
                          horizontal: 6, vertical: 5),
                      child: Text("不用了",
                          style: TextStyle(fontSize: 11.5, color: p.textMuted)),
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _foldRow(MobilePalette p,
      {required String key,
      required String title,
      required String trailing,
      required bool open}) {
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: () => setState(() {
        if (open) {
          _expanded.remove(key);
        } else {
          _expanded.add(key);
        }
      }),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 12),
        child: Row(
          children: <Widget>[
            Container(
              width: 5,
              height: 5,
              decoration:
                  BoxDecoration(color: p.textMuted, shape: BoxShape.circle),
            ),
            const SizedBox(width: 8),
            Expanded(
                child: Text(title,
                    style: TextStyle(fontSize: 12.5, color: p.textSecondary))),
            Text(trailing,
                style: TextStyle(fontSize: 11.5, color: p.textMuted)),
            const SizedBox(width: 2),
            Icon(open ? Icons.expand_more_rounded : Icons.chevron_right_rounded,
                size: 18, color: p.textMuted),
          ],
        ),
      ),
    );
  }

  Widget _historyPanel(MobilePalette p, List<MemoryCenterHistory> history) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    return MobileGlassPanel(
      radius: BorderRadius.circular(18),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 6, 14, 10),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            for (int i = 0; i < history.length; i++) ...<Widget>[
              if (i > 0) Divider(height: 1, color: _hair(dark)),
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 9),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      <String>[
                        history[i].label.isEmpty ? "已更新" : history[i].label,
                        if (_shortDate(history[i].at ?? "").isNotEmpty)
                          _shortDate(history[i].at ?? ""),
                      ].join(" · "),
                      style: TextStyle(fontSize: 10.5, color: p.textMuted),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      history[i].successor != null &&
                              history[i].successor!.isNotEmpty
                          ? "${history[i].text}  →  ${history[i].successor}"
                          : history[i].text,
                      style: TextStyle(
                          fontSize: 13, height: 1.45, color: p.textSecondary),
                    ),
                  ],
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }

  Widget _itemRow(
    MobilePalette p,
    MemoryCenterItem item, {
    required String revealKey,
    bool quickPin = false,
    bool dim = false,
    VoidCallback? onAfterReveal,
  }) {
    final bool hidden = item.isSensitive && !_revealed.contains(revealKey);
    final String trace = <String>[
      if (item.sourceLabel.isNotEmpty) item.sourceLabel,
      if (item.evidenceCount > 0) "依据 ${item.evidenceCount} 次",
      if (item.confidenceLabel.isNotEmpty) item.confidenceLabel,
      if (item.pinned) "已固定",
      if (item.suppressed) "已暂不使用",
    ].join(" · ");
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 7),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Expanded(
            child: GestureDetector(
              behavior: HitTestBehavior.opaque,
              onTap: _busy
                  ? null
                  : () {
                      if (hidden) {
                        setState(() => _revealed.add(revealKey));
                        onAfterReveal?.call();
                        return;
                      }
                      unawaited(_showItemActions(item));
                    },
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    hidden ? "••••••（敏感内容，点按查看）" : item.text,
                    style: TextStyle(
                      fontSize: 14,
                      height: 1.45,
                      color: hidden
                          ? p.textMuted
                          : (dim ? p.textMuted : p.textPrimary),
                    ),
                  ),
                  if (trace.isNotEmpty) ...<Widget>[
                    const SizedBox(height: 3),
                    Text(trace,
                        style: TextStyle(
                            fontSize: 10.5, height: 1.35, color: p.textMuted)),
                  ],
                ],
              ),
            ),
          ),
          if (quickPin && !item.pinned)
            IconButton(
              tooltip: "确认并固定",
              visualDensity: VisualDensity.compact,
              icon: Icon(Icons.push_pin_outlined,
                  size: 18, color: p.textSecondary),
              onPressed: _busy
                  ? null
                  : () => unawaited(_run(() => _api.pinClaim(
                      item.claimId.isNotEmpty ? item.claimId : item.id,
                      pinned: true))),
            ),
          IconButton(
            tooltip: "操作",
            visualDensity: VisualDensity.compact,
            icon: Icon(Icons.more_horiz_rounded,
                size: 20, color: p.textSecondary),
            onPressed: _busy
                ? null
                : () {
                    if (hidden) {
                      setState(() => _revealed.add(revealKey));
                      return;
                    }
                    unawaited(_showItemActions(item));
                  },
          ),
        ],
      ),
    );
  }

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
