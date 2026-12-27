import "dart:async";
import "dart:io";

import "package:flutter/material.dart";
import "package:flutter/services.dart";
import "package:path_provider/path_provider.dart";
import "package:share_plus/share_plus.dart";

import "../core/config/api_config.dart";
import "../core/services/agent_archive_api.dart";
import "../core/services/memory_center_api.dart";
import "mobile_glass.dart";
import "mobile_memory_doc_editor_page.dart";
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

  /// 画像：我了解他的 / 最近新学到 / 历史（默认学到就记下，可固定/暂不使用/忘掉）。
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
        AgentArchiveKind.memory => "我和他之间的事，都记在这份文件里。",
        AgentArchiveKind.profile => "我了解他的：称呼、居住与位置、兴趣与习惯、沟通偏好、备注与边界。",
      };
}

/// 手机端记忆中心：人设 / 记忆 / 画像三页共用。
///
/// 数据来自 `/api/memory-center`（服务端聚合读模型），所有写操作走
/// `/api/memory/claims/:id/*`。
/// 写成功后以服务端返回的 revision 校验本地缓存：revision 变化即作废旧缓存并重拉。
class MobileAgentArchivePage extends StatefulWidget {
  const MobileAgentArchivePage({
    super.key,
    required this.kind,
    required this.agentName,
    this.previewData,
    this.previewMemoryDoc,
  });

  final AgentArchiveKind kind;
  final String agentName;

  /// 预览数据（测试/截图注入，跳过网络）。
  final MemoryCenterData? previewData;

  /// 预览用的「记忆」文件（测试/截图注入；仅记忆页用）。
  final MemoryDocData? previewMemoryDoc;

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

  /// 画像页底部折叠行：history / suppressed。
  final Set<String> _expanded = <String>{};

  // 派生数据缓存：只在数据对象整体替换时重算，避免每次 setState（展开折叠 / 揭晓敏感条目）都重新排序与分组。
  MemoryCenterData? _vmSource;
  List<MemoryCenterItem> _vmConfirmed = const <MemoryCenterItem>[];
  List<MemoryCenterItem> _vmSprout = const <MemoryCenterItem>[];
  List<MemoryCenterItem> _vmArchived = const <MemoryCenterItem>[];
  List<MemoryCenterItem> _vmSuppressed = const <MemoryCenterItem>[];
  final Map<String, List<MemoryCenterItem>> _vmGroups =
      <String, List<MemoryCenterItem>>{};

  /// 服务端权威落位：缺省（旧缓存/旧服务端）按档案格处理，不做前端猜测。
  static String _slotOf(MemoryCenterItem item) =>
      item.slot.isEmpty ? "profile" : item.slot;

  void _ensureVm(MemoryCenterData data) {
    if (identical(_vmSource, data)) return;
    _vmSource = data;
    // 画像只信服务端统一权威源：slot（落位）与 category（Agent 语义分格）全部后端下发，
    // 前端不再用关键词猜类别、也不再自己判断新学到/过期；一条只出现在一个位置。
    _vmConfirmed = data.confirmed
        .where((MemoryCenterItem e) =>
            !e.suppressed && _slotOf(e) != "suppressed")
        .toList(growable: false);
    _vmSprout = _vmConfirmed
        .where((MemoryCenterItem e) => _slotOf(e) == "sprout")
        .toList(growable: false);
    _vmArchived = _vmConfirmed
        .where((MemoryCenterItem e) => _slotOf(e) == "archived")
        .toList(growable: false);
    _vmSuppressed = data.confirmed
        .where((MemoryCenterItem e) =>
            e.suppressed || _slotOf(e) == "suppressed")
        .toList(growable: false);
    _vmGroups.clear();
    for (final MemoryCenterItem item in _vmConfirmed) {
      // 称呼（alias）只在封面展示；新学到（sprout）/ 较早记录（archived）各有独立区块。
      if (_slotOf(item) != "profile") continue;
      final String category = item.category.isEmpty ? "其他" : item.category;
      _vmGroups.putIfAbsent(category, () => <MemoryCenterItem>[]).add(item);
    }
  }

  /// 人设页：正在原地编辑的相处设置 key。
  TextEditingController? _settingCtrl;

  String get _cacheKey => "memory-center-${ApiConfig.effectiveActorId}";

  @override
  void initState() {
    super.initState();
    final MemoryCenterData? preview = widget.previewData;
    _doc = widget.previewMemoryDoc;
    if (preview != null) {
      _data = preview;
      _loading = false;
      _docLoading = false;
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
    if (widget.kind == AgentArchiveKind.memory) unawaited(_loadDoc());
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

  // ── 页面构建 ────────────────────────────────────────────────

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    return MobileGlassBackdrop(
      dark: dark,
      child: Scaffold(
        // 记忆页：暗色直接用纯黑（设计定稿 v7），其余档案页沿用磨砂底。
        backgroundColor: widget.kind == AgentArchiveKind.memory && dark
            ? Colors.black
            : Colors.transparent,
        appBar: AppBar(
          backgroundColor: Colors.transparent,
          forceMaterialTransparency: true,
          surfaceTintColor: Colors.transparent,
          elevation: 0,
          scrolledUnderElevation: 0,
          toolbarHeight: 60,
          centerTitle: false,
          automaticallyImplyLeading: false,
          titleSpacing: 0,
          title: Padding(
            padding: const EdgeInsets.only(left: 12),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                _glassCircleButton(
                  p,
                  tooltip: "返回",
                  icon: Icons.arrow_back_ios_new_rounded,
                  onTap: () => Navigator.of(context).maybePop(),
                ),
                if (widget.kind == AgentArchiveKind.memory) ...<Widget>[
                  const SizedBox(width: 10),
                  Text(
                    "记忆",
                    style: TextStyle(
                      fontSize: 16,
                      fontWeight: FontWeight.w700,
                      color: p.textPrimary,
                    ),
                  ),
                ],
              ],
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
                      _glassCircleButton(
                        p,
                        tooltip: "编辑记忆",
                        icon: Icons.edit_outlined,
                        onTap: _doc == null || _busy
                            ? null
                            : () => unawaited(_openMemoryDocEditor()),
                      ),
                      const SizedBox(width: 4),
                      _glassCircleButton(
                        p,
                        tooltip: "更多",
                        icon: Icons.more_horiz_rounded,
                        onTap: _doc == null || _busy
                            ? null
                            : () => unawaited(_showMemoryDocMenu()),
                      ),
                      const SizedBox(width: 12),
                    ]
                  : null,
        ),
        body: _buildBody(p),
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

    final List<MemoryCenterCoreSection> sections = <MemoryCenterCoreSection>[
      for (final MemoryCenterCoreSection sec in data.core)
        if (sec.lines.isNotEmpty && sec.section != "样子") sec,
    ];

    for (final MemoryCenterCoreSection sec in sections) {
      final String title =
          (sec.section == "本我" || sec.section.isEmpty) ? "本我" : sec.section;
      doc.add(Padding(
        padding: const EdgeInsets.only(top: 17),
        child: Text(
          title,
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


// ── 02 记忆：一份「记忆」文件，只记我和他之间的事（对齐 Meta Muse 文件页）──
  //    关于他本人的事实 / 偏好归「画像」；这里四节：我们的约定 / 一起走过的 / 只有我们懂的 / 我记得的第一次。

  MemoryDocData? _doc;
  bool _docLoading = false;

  Future<void> _loadDoc() async {
    if (widget.kind != AgentArchiveKind.memory ||
        widget.previewMemoryDoc != null) {
      return;
    }
    if (mounted) setState(() => _docLoading = true);
    final MemoryDocData? fresh = await _api.fetchMemoryDoc();
    if (!mounted) return;
    setState(() {
      _docLoading = false;
      if (fresh != null) {
        _doc = fresh;
      }
    });
  }

/// 记忆页 v7：黑白配色、Muse 式卡片 + 朴素清单。
  /// 不再渲染 Markdown 符号（## / -），只把四节里的条目拉平成「一句话 + 日期」。
  List<_MemRow> _memoryRows(MemoryDocData doc) {
    final List<_MemRow> rows = <_MemRow>[];
    String section = "";
    for (final String rawLine in doc.text.replaceAll("\r\n", "\n").split("\n")) {
      final String line = rawLine.trim();
      if (line.isEmpty) continue;
      final RegExpMatch? heading = RegExp(r"^#{1,6}\s+(.*)$").firstMatch(line) ??
          RegExp(r"^\*\*(.+?)\*\*[：:]?$").firstMatch(line);
      if (heading != null) {
        section = (heading.group(1) ?? "").trim();
        continue;
      }
      if (section.isEmpty) continue;
      String item = line
          .replaceFirst(RegExp(r"^(?:[-*•·]|\d+[.、)])\s+"), "")
          .trim();
      if (item.isEmpty) continue;
      String meta = "";
      final RegExpMatch? dated =
          RegExp(r"^(\d{1,2})[.·](\d{1,2})\s*[·.]?\s*").firstMatch(item);
      if (dated != null) {
        final String mm = (dated.group(1) ?? "").padLeft(2, "0");
        final String dd = (dated.group(2) ?? "").padLeft(2, "0");
        meta = "$mm·$dd";
        final String rest = item.substring(dated.end).trim();
        if (rest.isNotEmpty) item = rest;
      }
      rows.add(_MemRow(text: item, meta: meta, section: section));
    }
    return rows;
  }

  /// 卡片右下角日期：MM.DD.YY。
  String _memoryCardDate(String raw) {
    final DateTime? t = DateTime.tryParse(raw)?.toLocal();
    if (t == null) return "";
    String two(int n) => n.toString().padLeft(2, "0");
    return "${two(t.month)}.${two(t.day)}.${two(t.year % 100)}";
  }

  /// Muse 式「记忆」卡：黑白渐变、内高光、细描边，无彩色。
  Widget _memoryCard(MobilePalette p, MemoryDocData doc) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final String date = _memoryCardDate(doc.updatedAt);
    // 浅色：纯白卡 + 描边/投影/浅灰渐变拉开与页面底的区分；暗色：黑卡 + 冷白高光。
    final Color titleColor = dark ? Colors.white : const Color(0xFF111112);
    final Color enColor = dark
        ? Colors.white.withValues(alpha: 0.62)
        : const Color(0xFF8E8E96);
    final Color dateColor = dark
        ? Colors.white.withValues(alpha: 0.86)
        : const Color(0xFF111112).withValues(alpha: 0.72);
    final Color heartColor = dark
        ? Colors.white.withValues(alpha: 0.62)
        : const Color(0xFF111112).withValues(alpha: 0.26);
    return Container(
      height: 158,
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(26),
        gradient: LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: dark
              ? const <Color>[Color(0xFF232326), Color(0xFF111113), Color(0xFF030304)]
              : const <Color>[Color(0xFFFFFFFF), Color(0xFFF4F4F6), Color(0xFFE3E3E8)],
          stops: const <double>[0.0, 0.55, 1.0],
        ),
        border: Border.all(
          color: dark
              ? Colors.white.withValues(alpha: 0.12)
              : Colors.black.withValues(alpha: 0.10),
          width: 0.5,
        ),
        boxShadow: <BoxShadow>[
          BoxShadow(
            color: Colors.black.withValues(alpha: dark ? 0.55 : 0.13),
            blurRadius: dark ? 28 : 30,
            offset: Offset(0, dark ? 12 : 10),
          ),
        ],
      ),
      child: ClipRRect(
        borderRadius: BorderRadius.circular(26),
        child: Stack(
          children: <Widget>[
            // 左下角一团很淡的冷白高光，做出黑卡面的磨砂层次。
            // 2026-12-28 用户定：右上角那团冷白高光太突兀，已删除，不再加回。
            Positioned(
              left: -56,
              bottom: -96,
              child: Container(
                width: 190,
                height: 190,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  gradient: RadialGradient(
                    colors: <Color>[
                      dark
                          ? Colors.white.withValues(alpha: 0.07)
                          : Colors.black.withValues(alpha: 0.05),
                      Colors.white.withValues(alpha: 0),
                    ],
                    stops: const <double>[0.0, 0.70],
                  ),
                ),
              ),
            ),
            // 顶部内高光：一条从白到透明的细亮边，黑卡不糊成一块死黑。
            Positioned.fill(
              child: IgnorePointer(
                child: Container(
                  decoration: BoxDecoration(
                    borderRadius: BorderRadius.circular(26),
                    gradient: LinearGradient(
                      begin: Alignment.topCenter,
                      end: Alignment.bottomCenter,
                      colors: <Color>[
                        Colors.white.withValues(alpha: dark ? 0.08 : 0.92),
                        Colors.white.withValues(alpha: 0),
                      ],
                      stops: const <double>[0.0, 0.16],
                    ),
                  ),
                ),
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(18, 18, 18, 16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: <Widget>[
                  Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(
                        "记忆",
                        style: TextStyle(
                          fontSize: 21,
                          fontWeight: FontWeight.w700,
                          letterSpacing: 0.6,
                          height: 1.25,
                          color: titleColor,
                        ),
                      ),
                      const SizedBox(height: 3),
                      Text(
                        "MEMORY",
                        style: TextStyle(
                          fontSize: 9.5,
                          fontWeight: FontWeight.w600,
                          letterSpacing: 2.2,
                          color: enColor,
                        ),
                      ),
                    ],
                  ),
                  Row(
                    children: <Widget>[
                      Text(
                        date,
                        style: TextStyle(
                          fontSize: 13,
                          fontWeight: FontWeight.w500,
                          letterSpacing: 0.8,
                          color: dateColor,
                          fontFeatures: const <FontFeature>[
                            FontFeature.tabularFigures(),
                          ],
                        ),
                      ),
                      const Spacer(),
                      Icon(
                        Icons.favorite_rounded,
                        size: 18,
                        color: heartColor,
                      ),
                    ],
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _memoryListPanel(MobilePalette p, List<_MemRow> rows) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final Color hair = dark
        ? Colors.white.withValues(alpha: 0.08)
        : Colors.black.withValues(alpha: 0.06);
    return Container(
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(22),
        color: dark ? const Color(0xFF0E0E10) : Colors.white,
        border: Border.all(
          color: dark
              ? Colors.white.withValues(alpha: 0.10)
              : Colors.black.withValues(alpha: 0.05),
          width: 0.5,
        ),
        boxShadow: dark
            ? null
            : <BoxShadow>[
                BoxShadow(
                  color: Colors.black.withValues(alpha: 0.06),
                  blurRadius: 18,
                  offset: const Offset(0, 8),
                ),
              ],
      ),
      child: ClipRRect(
        borderRadius: BorderRadius.circular(22),
        child: Column(
          children: <Widget>[
            for (int i = 0; i < rows.length; i++) ...<Widget>[
              if (i > 0)
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 16),
                  child: Container(height: 0.5, color: hair),
                ),
              InkWell(
                onTap: () => unawaited(_openMemoryRowSheet(rows[i])),
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 13),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.baseline,
                    textBaseline: TextBaseline.alphabetic,
                    children: <Widget>[
                      Expanded(
                        child: Text(
                          rows[i].text,
                          style: TextStyle(
                            fontSize: 14,
                            height: 1.5,
                            letterSpacing: 0.1,
                            color: p.textPrimary,
                          ),
                        ),
                      ),
                      if (rows[i].meta.isNotEmpty) ...<Widget>[
                        const SizedBox(width: 12),
                        Text(
                          rows[i].meta,
                          style: TextStyle(
                            fontSize: 10.5,
                            color: p.textMuted,
                            fontFeatures: const <FontFeature>[
                              FontFeature.tabularFigures(),
                            ],
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }

  /// 单条记忆底部浮层：日期 / 那句话 / 来源一句 / 改一改 · 忘掉。
  Future<void> _openMemoryRowSheet(_MemRow row) async {
    final MemoryDocData? doc = _doc;
    if (doc == null || _busy) return;
    bool doEdit = false;
    bool doForget = false;
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.transparent,
      builder: (BuildContext ctx) {
        final bool dark = Theme.of(ctx).brightness == Brightness.dark;
        final MobilePalette p = MobileTheme.of(ctx);
        final Color sheet = dark ? const Color(0xFF121214) : Colors.white;
        final Color solidBg = dark ? Colors.white : const Color(0xFF111112);
        final Color solidFg = dark ? const Color(0xFF0A0A0A) : Colors.white;
        return SafeArea(
          top: false,
          child: Container(
            decoration: BoxDecoration(
              color: sheet,
              borderRadius: const BorderRadius.vertical(top: Radius.circular(28)),
              boxShadow: const <BoxShadow>[
                BoxShadow(color: Color(0x52000000), blurRadius: 50, offset: Offset(0, -18)),
              ],
            ),
            padding: const EdgeInsets.fromLTRB(20, 8, 20, 26),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Center(
                  child: Container(
                    width: 34,
                    height: 4,
                    decoration: BoxDecoration(
                      color: dark
                          ? Colors.white.withValues(alpha: 0.14)
                          : Colors.black.withValues(alpha: 0.10),
                      borderRadius: BorderRadius.circular(2),
                    ),
                  ),
                ),
                const SizedBox(height: 16),
                if (row.meta.isNotEmpty)
                  Text(
                    row.meta,
                    style: TextStyle(fontSize: 11, color: p.textMuted),
                  ),
                const SizedBox(height: 8),
                Text(
                  row.text,
                  style: TextStyle(
                    fontSize: 21,
                    fontWeight: FontWeight.w700,
                    height: 1.42,
                    letterSpacing: 0.2,
                    color: p.textPrimary,
                  ),
                ),
                const SizedBox(height: 10),
                Text(
                  row.meta.isNotEmpty ? "记在 ${row.meta.replaceAll("·", "·")} 那天的聊天里" : "记在聊天里",
                  style: TextStyle(fontSize: 11.5, color: p.textMuted),
                ),
                const SizedBox(height: 22),
                Row(
                  children: <Widget>[
                    Expanded(
                      flex: 13,
                      child: GestureDetector(
                        behavior: HitTestBehavior.opaque,
                        onTap: () {
                          doEdit = true;
                          Navigator.pop(ctx);
                        },
                        child: Container(
                          height: 48,
                          decoration: BoxDecoration(
                            color: solidBg,
                            borderRadius: BorderRadius.circular(24),
                          ),
                          child: Row(
                            mainAxisAlignment: MainAxisAlignment.center,
                            children: <Widget>[
                              Icon(Icons.edit_outlined, size: 16, color: solidFg),
                              const SizedBox(width: 6),
                              Text(
                                "改一改",
                                style: TextStyle(
                                  fontSize: 14,
                                  fontWeight: FontWeight.w600,
                                  color: solidFg,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ),
                    const SizedBox(width: 9),
                    Expanded(
                      flex: 10,
                      child: GestureDetector(
                        behavior: HitTestBehavior.opaque,
                        onTap: () {
                          doForget = true;
                          Navigator.pop(ctx);
                        },
                        child: Container(
                          height: 48,
                          decoration: BoxDecoration(
                            borderRadius: BorderRadius.circular(24),
                            border: Border.all(
                              color: dark
                                  ? Colors.white.withValues(alpha: 0.14)
                                  : Colors.black.withValues(alpha: 0.10),
                              width: 0.5,
                            ),
                          ),
                          child: Center(
                            child: Text(
                              "忘掉",
                              style: TextStyle(
                                fontSize: 14,
                                fontWeight: FontWeight.w600,
                                color: p.textSecondary,
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
        );
      },
    );
    if (!mounted) return;
    if (doEdit) {
      unawaited(_openMemoryDocEditor());
    } else if (doForget) {
      unawaited(_forgetMemoryRow(row));
    }
  }

  Future<void> _forgetMemoryRow(_MemRow row) async {
    if (_busy) return;
    setState(() => _busy = true);
    final MemoryDocSaveResult res = await _api.forgetMemoryDocLine(row.text);
    if (!mounted) return;
    setState(() => _busy = false);
    if (!res.ok || res.doc == null) {
      _toast(res.error.isNotEmpty ? res.error : "没忘掉，再试一次");
      return;
    }
    setState(() => _doc = res.doc);
    _toast("忘掉了");
  }

  List<Widget> _buildMemory(MobilePalette p, MemoryCenterData data) {
    final MemoryDocData? doc = _doc;
    if (doc == null) {
      if (_docLoading || _loading) {
        return <Widget>[
          const SizedBox(height: 140),
          Center(
            child: SizedBox(
              width: 18,
              height: 18,
              child: CircularProgressIndicator(
                  strokeWidth: 1.6, color: p.textMuted),
            ),
          ),
        ];
      }
      return <Widget>[
        const SizedBox(height: 120),
        Center(
          child: Text("暂时读不到这份记忆，检查一下网络",
              style: TextStyle(fontSize: 13, color: p.textMuted)),
        ),
        const SizedBox(height: 8),
        Center(
          child: TextButton(
            onPressed: _docLoading ? null : () => unawaited(_loadDoc()),
            child: const Text("重试"),
          ),
        ),
      ];
    }
    final List<_MemRow> rows = _memoryRows(doc);
    final List<Widget> out = <Widget>[
      const SizedBox(height: 4),
      _memoryCard(p, doc),
    ];
    if (rows.isEmpty) {
      out.addAll(<Widget>[
        const SizedBox(height: 22),
        Text(
          "我们之间还没写下什么。多聊聊，值得留下的我会自己写进来。",
          style: TextStyle(fontSize: 14, height: 1.7, color: p.textSecondary),
        ),
        const SizedBox(height: 16),
        Align(
          alignment: Alignment.centerLeft,
          child: GestureDetector(
            behavior: HitTestBehavior.opaque,
            onTap: _busy ? null : () => unawaited(_openImportMemory()),
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 9),
              decoration: BoxDecoration(
                color: _tileBg(Theme.of(context).brightness == Brightness.dark),
                borderRadius: BorderRadius.circular(18),
                border: Border.all(
                    color: _hair(Theme.of(context).brightness == Brightness.dark),
                    width: 0.8),
              ),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Icon(Icons.file_upload_outlined,
                      size: 14, color: p.textPrimary),
                  const SizedBox(width: 6),
                  Text("导入记忆",
                      style: TextStyle(
                          fontSize: 12.5,
                          fontWeight: FontWeight.w500,
                          color: p.textPrimary)),
                ],
              ),
            ),
          ),
        ),
      ]);
    } else {
      out.add(const SizedBox(height: 14));
      out.add(_memoryListPanel(p, rows));
    }
    return out;
  }

  Future<void> _openMemoryDocEditor() async {
    final MemoryDocData? doc = _doc;
    if (doc == null || _busy) return;
    final MemoryDocData? saved = await Navigator.of(context).push<MemoryDocData>(
      MaterialPageRoute<MemoryDocData>(
        builder: (_) => MemoryDocEditorPage(doc: doc, api: _api),
      ),
    );
    if (!mounted) return;
    if (saved != null) {
      setState(() => _doc = saved);
      if (saved.profileHints.isNotEmpty) {
        _toast("已保存。有 ${saved.profileHints.length} 句像关于他本人的事，建议放到「画像」里");
      } else {
        _toast("已保存");
      }
    } else {
      unawaited(_loadDoc());
    }
  }

  Future<void> _showMemoryDocMenu() async {
    final MemoryDocData? doc = _doc;
    if (doc == null || _busy) return;
    final Color err = Theme.of(context).colorScheme.error;
    await showModalBottomSheet<void>(
      context: context,
      backgroundColor: Colors.transparent,
      builder: (BuildContext ctx) {
        final MobilePalette p = MobileTheme.of(ctx);
        Widget row(IconData icon, String label,
            {VoidCallback? onTap, Color? color}) {
          return ListTile(
            dense: true,
            contentPadding: const EdgeInsets.symmetric(horizontal: 20),
            leading: Icon(icon, size: 19, color: color ?? p.textSecondary),
            title: Text(label,
                style: TextStyle(
                    fontSize: 14.5,
                    fontWeight: FontWeight.w500,
                    color: color ?? p.textPrimary)),
            onTap: onTap,
          );
        }

        return SafeArea(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(12, 0, 12, 12),
            child: MobileGlassPanel(
              radius: BorderRadius.circular(22),
              child: Padding(
                padding: const EdgeInsets.symmetric(vertical: 8),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Padding(
                      padding: const EdgeInsets.fromLTRB(20, 6, 20, 4),
                      child: Text("记忆",
                          style: TextStyle(
                              fontSize: 11.5,
                              fontWeight: FontWeight.w600,
                              letterSpacing: 0.3,
                              color: p.textMuted)),
                    ),
                    row(Icons.ios_share_rounded, "分享", onTap: () {
                      Navigator.pop(ctx);
                      unawaited(_shareMemoryDoc(doc));
                    }),
                    row(Icons.copy_rounded, "复制全文", onTap: () {
                      Navigator.pop(ctx);
                      unawaited(_copyMemoryDoc(doc));
                    }),
                    row(Icons.description_outlined, "导出为 Markdown", onTap: () {
                      Navigator.pop(ctx);
                      unawaited(_exportMemoryDoc(doc));
                    }),
                    row(Icons.download_outlined, "下载", onTap: () {
                      Navigator.pop(ctx);
                      unawaited(_downloadMemoryDoc(doc));
                    }),
                    Divider(
                        height: 10, indent: 20, endIndent: 20, color: _hair(true)),
                    row(Icons.delete_outline_rounded, "清空这份记忆",
                        color: err, onTap: () {
                      Navigator.pop(ctx);
                      unawaited(_clearMemoryDoc());
                    }),
                  ],
                ),
              ),
            ),
          ),
        );
      },
    );
  }

  Future<void> _copyMemoryDoc(MemoryDocData doc) async {
    await Clipboard.setData(ClipboardData(text: doc.text));
    _toast("全文已复制");
  }

  Future<void> _shareMemoryDoc(MemoryDocData doc) async {
    if (doc.isEmpty) {
      _toast("还没有可以分享的内容");
      return;
    }
    try {
      await Share.share(doc.text, subject: "记忆");
    } catch (_) {
      _toast("分享没打开，再试一次");
    }
  }

  Future<File?> _writeMemoryDocFile(MemoryDocData doc,
      {required Directory dir}) async {
    final String name = "nextbot-memory.md";
    final File file = File("${dir.path}${Platform.pathSeparator}$name");
    await file.writeAsString(
        doc.text.isEmpty ? "" : "${doc.text}\n", flush: true);
    return file;
  }

  Future<void> _exportMemoryDoc(MemoryDocData doc) async {
    if (doc.isEmpty) {
      _toast("还没有可以导出的内容");
      return;
    }
    try {
      final Directory tmp = await getTemporaryDirectory();
      final File? file = await _writeMemoryDocFile(doc, dir: tmp);
      if (file == null) return;
      await Share.shareXFiles(<XFile>[XFile(file.path)], subject: "记忆");
    } catch (_) {
      _toast("导出没成功，再试一次");
    }
  }

  Future<void> _downloadMemoryDoc(MemoryDocData doc) async {
    if (doc.isEmpty) {
      _toast("还没有可以下载的内容");
      return;
    }
    try {
      final Directory dir = await getApplicationDocumentsDirectory();
      final File? file = await _writeMemoryDocFile(doc, dir: dir);
      if (file == null) return;
      _toast("已下载到 ${file.path}");
    } catch (_) {
      _toast("保存没成功，再试一次");
    }
  }

  Future<void> _clearMemoryDoc() async {
    if (_busy) return;
    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (BuildContext ctx) => AlertDialog(
        title: const Text("清空这份记忆？"),
        content: const Text("文件里的条目会清空；原对话和「画像」都不受影响。旧版本留在历史里。"),
        actions: <Widget>[
          TextButton(
              onPressed: () => Navigator.pop(ctx, false),
              child: const Text("先不")),
          TextButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: Text("清空",
                style: TextStyle(color: Theme.of(ctx).colorScheme.error)),
          ),
        ],
      ),
    );
    if (ok != true || !mounted) return;
    setState(() => _busy = true);
    final MemoryDocSaveResult res = await _api.resetMemoryDoc();
    if (!mounted) return;
    setState(() => _busy = false);
    if (!res.ok || res.doc == null) {
      _toast(res.error.isNotEmpty ? res.error : "没清空成功，再试一次");
      return;
    }
    setState(() => _doc = res.doc);
    _toast("已清空这份记忆");
  }
  Future<void> _openImportMemory() async {
    final bool? wrote = await Navigator.of(context).push<bool>(
      MaterialPageRoute<bool>(
        builder: (_) => MemoryImportPage(api: _api),
      ),
    );
    if (!mounted || wrote != true) return;
    _cacheInvalidated = true;
    await _loadDoc();
    await _load();
    if (mounted) _toast("已写进「记忆」");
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

  /// 相对时间锚：刚刚 / N 分钟前 / N 小时前 / N 天前 / N 个月前 / N 年前。
  String _ageLabel(String raw) {
    final DateTime? t = DateTime.tryParse(raw)?.toLocal();
    if (t == null) return "";
    final Duration d = DateTime.now().difference(t);
    if (d.inMinutes < 1) return "刚刚";
    if (d.inHours < 1) return "${d.inMinutes} 分钟前";
    if (d.inDays < 1) return "${d.inHours} 小时前";
    if (d.inDays < 30) return "${d.inDays} 天前";
    if (d.inDays < 365) return "${d.inDays ~/ 30} 个月前";
    return "${d.inDays ~/ 365} 年前";
  }

  /// 日期 + 相对年龄；是否过期优先按服务端动态衰减分层（活跃习惯几天就降温）。
  String _stampOf(String raw, {String freshness = ""}) {
    final DateTime? t = DateTime.tryParse(raw)?.toLocal();
    if (t == null) return "";
    final String date = _dotDate(raw);
    final String age = _ageLabel(raw);
    if (age.isEmpty) return date;
    String staleNote = "";
    if (freshness == "archive") {
      staleNote = "·久未确认可能已失效";
    } else if (freshness == "cold") {
      staleNote = "·可能已变化";
    } else if (freshness.isEmpty) {
      // 兼容旧服务端：没有动态分层时按时间兜底
      final int days = DateTime.now().difference(t).inDays;
      staleNote = days >= 180
          ? "·久未确认可能已失效"
          : (days >= 90 ? "·可能已变化" : "");
    }
    return "$date（$age$staleNote）";
  }

  // ── 03 画像：封面（我平时叫他 + 人物形象位）+ 档案格 + 新学到（默认记下，无待确认）──

  List<Widget> _buildProfile(MobilePalette p, MemoryCenterData data) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    _ensureVm(data);
    final List<MemoryCenterItem> confirmed = _vmConfirmed;
    final List<MemoryCenterItem> sprout = _vmSprout;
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
      ...sprout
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
    // 系统观察只留真实地名：去掉「当前位置：」前缀，纯坐标串整行不显示。
    final List<MapEntry<String, String>> observations = <MapEntry<String, String>>[
      for (final MapEntry<String, String> e in data.observations)
        if (_observationPlaceOf(e.key).isNotEmpty)
          MapEntry<String, String>(_observationPlaceOf(e.key), e.value),
    ];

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

    if (confirmed.isEmpty && observations.isEmpty) {
      out.add(_emptyCard(p, "我还不太了解他。多聊聊，或者直接在对话里告诉我。"));
    } else {
      final List<Widget> tiles = <Widget>[];
      if (loc.isNotEmpty || observations.isNotEmpty) {
        tiles.add(_wideLocTile(p, loc, observations));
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

    // 较早记录：超过 90 天未再次确认的条目不与现状平铺，折叠展示并保留时间锚；
    // 用户在对话里再次提到会自动刷新确认时间、回到上面的档案格。
    if (_vmArchived.isNotEmpty) {
      final bool open = _expanded.contains("old");
      out.add(const SizedBox(height: 14));
      out.add(_foldRow(p,
          key: "old",
          title: "较早记录",
          trailing: "${_vmArchived.length} 条 · 较久没再提到",
          open: open));
      if (open) {
        out.add(
          MobileGlassPanel(
            radius: BorderRadius.circular(18),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 4),
              child: Column(
                children: <Widget>[
                  for (final MemoryCenterItem item in _vmArchived)
                    _itemRow(p, item, revealKey: "o:${item.id}", dim: true),
                ],
              ),
            ),
          ),
        );
      }
    }

    // 最近新学到（服务端统一权威源 slot=sprout，与档案格互斥、不重复出现）
    if (sprout.isNotEmpty) {
      out.add(_secHead(p, "最近新学到",
          count: sprout.length, desc: "近 7 天听到的，还没固定"));
      for (int i = 0; i < sprout.length; i++) {
        final MemoryCenterItem item = sprout[i];
        if (i > 0) out.add(const SizedBox(height: 10));
        out.add(_sproutCard(p, item, dark));
      }
    }

    // 画像默认学到就记下（没有等待确认板块，也没有学习开关/数据管理入口）。
    // 折叠行：历史 / 暂不使用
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
    return out;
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

  /// 观察文本是否只是客户端兜底的经纬度坐标串（不是地名，不展示）。
  bool _isCoordinateOnlyText(String raw) {
    final String t = raw.trim();
    if (t.isEmpty) return true;
    return RegExp(
            r'^\s*-?\d{1,3}(?:\.\d+)?\s*°?\s*[NnSs]?\s*[,，]\s*-?\d{1,3}(?:\.\d+)?\s*°?\s*[EeWw]?\s*$')
        .hasMatch(t);
  }

  /// 观察行正文：去掉与「此刻」重复的「当前位置：」前缀；纯坐标串返回空串。
  String _observationPlaceOf(String raw) {
    String t = raw.trim();
    for (final String prefix in const <String>["当前位置：", "当前位置:"]) {
      if (t.startsWith(prefix)) {
        t = t.substring(prefix.length).trim();
        break;
      }
    }
    if (t.startsWith("当前位置 ")) t = t.substring("当前位置 ".length).trim();
    if (_isCoordinateOnlyText(t)) return "";
    return t;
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
              for (final MapEntry<String, String> obs in observations) ...<Widget>[
                Padding(
                  padding: const EdgeInsets.only(top: 10),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Row(
                        children: <Widget>[
                          const SizedBox(width: 4),
                          Container(
                            width: 5,
                            height: 5,
                            decoration: const BoxDecoration(
                                color: Color(0xFF34C759),
                                shape: BoxShape.circle),
                          ),
                          const SizedBox(width: 8),
                          SizedBox(
                              width: 36,
                              child: Text("此刻",
                                  style: TextStyle(
                                      fontSize: 11, color: p.textMuted))),
                          Expanded(
                            child: Text(
                              obs.key,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style:
                                  TextStyle(fontSize: 13, color: p.textPrimary),
                            ),
                          ),
                        ],
                      ),
                      // 备注另起一行放在地名下面：和地名同容器、不抢横向空间，避免挤到一起。
                      if (obs.value.trim().isNotEmpty)
                        Padding(
                          padding: const EdgeInsets.only(left: 53, top: 3),
                          child: Text(
                            obs.value.trim(),
                            style: TextStyle(
                                fontSize: 10.5,
                                height: 1.35,
                                color: p.textMuted),
                          ),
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
    final String when = _stampOf(
        item.lastConfirmedAt ?? item.firstSeenAt ?? "",
        freshness: item.freshness);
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
    final String stamp = _stampOf(
        item.lastConfirmedAt ?? item.firstSeenAt ?? "",
        freshness: item.freshness);
    final String timeLabel = stamp.isNotEmpty
        ? stamp
        : (item.type == "line" ? "时间未知" : "");
    final String trace = <String>[
      if (timeLabel.isNotEmpty) timeLabel,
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

/// 记忆清单的一行：一句话 + 可选日期（从「MM.DD · 」前缀拆出）+ 所属节。
class _MemRow {
  const _MemRow({required this.text, required this.meta, required this.section});
  final String text;
  final String meta;
  final String section;
}