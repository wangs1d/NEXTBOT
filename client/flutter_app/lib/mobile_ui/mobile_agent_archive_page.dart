import "dart:async";

import "package:flutter/material.dart";

import "../core/config/api_config.dart";
import "../core/services/agent_archive_api.dart";
import "../core/services/memory_center_api.dart";
import "mobile_glass.dart";
import "mobile_page_cache.dart";
import "mobile_theme.dart";

/// 档案的三类：人设 / 记忆 / 画像。
enum AgentArchiveKind {
  /// 人设：核心人格（只读）+ 相处设置（可编辑）。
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
        AgentArchiveKind.soul =>
          "核心人格是根设定，只看不改；称呼、回复长短、主动提醒边界放在「相处设置」里。",
        AgentArchiveKind.memory =>
          "从你们聊天里记下的事。按类型分开看，改成应该记成的样子或让它忘掉，原文仍留着可追溯。",
        AgentArchiveKind.profile =>
          "它对你的理解。能看见已确认的、最近新学到的、待确认和历史；确认、固定、暂不使用或忘掉都由你决定。",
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

  /// 人设页：正在原地编辑的相处设置 key。
  String? _editingSettingKey;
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
    super.dispose();
  }

  bool get _hasAnyContent {
    final MemoryCenterData? d = _data;
    if (d == null) return false;
    return d.confirmed.isNotEmpty ||
        d.recent.isNotEmpty ||
        d.pending.isNotEmpty ||
        d.history.isNotEmpty ||
        d.core.isNotEmpty ||
        d.settings.isNotEmpty ||
        d.episodic.isNotEmpty ||
        d.commitments.isNotEmpty ||
        d.longTerm.isNotEmpty;
  }

  Future<void> _load() async {
    if (widget.previewData != null) return;
    // 1) 缓存先上屏：但若上一轮写操作返回的 revision 已证明缓存过期，则跳过
    if (_data == null && !_cacheInvalidated) {
      final Map<String, dynamic>? cached = await MobilePageCache.instance.read(_cacheKey);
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
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(message)));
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
          TextButton(onPressed: () => Navigator.pop(ctx), child: const Text("取消")),
          TextButton(onPressed: () => Navigator.pop(ctx, ctrl.text.trim()), child: const Text("保存")),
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
            Text("「$what」", style: const TextStyle(fontWeight: FontWeight.w500)),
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
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text("先不")),
          TextButton(onPressed: () => Navigator.pop(ctx, true), child: const Text("忘掉")),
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
                const Text("当时的原话", style: TextStyle(fontWeight: FontWeight.w500)),
                const SizedBox(height: 4),
                for (final String q in quotes) Padding(padding: const EdgeInsets.only(bottom: 4), child: Text("“$q”")),
              ] else ...<Widget>[
                const SizedBox(height: 8),
                const Text("这条没有附带原话，可通过「改成」直接纠正。", style: TextStyle(fontSize: 12)),
              ],
            ],
          ),
        ),
        actions: <Widget>[
          TextButton(onPressed: () => Navigator.pop(ctx), child: const Text("关闭")),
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
                leading: Icon(item.pinned ? Icons.lock_open_rounded : Icons.push_pin_outlined),
                title: Text(item.pinned ? "取消固定" : "固定（自动学习不再覆盖）"),
                onTap: () {
                  Navigator.pop(ctx);
                  unawaited(_run(() => _api.pinClaim(id, pinned: !item.pinned)));
                },
              ),
            ListTile(
              leading: const Icon(Icons.visibility_off_outlined),
              title: Text(item.suppressed ? "恢复使用" : "暂不使用"),
              subtitle: Text(item.suppressed ? "重新参与画像与回答" : "软抑制：保留依据，但不再拿来理解你"),
              onTap: () {
                Navigator.pop(ctx);
                unawaited(_run(() => _api.suppressClaim(id, suppressed: !item.suppressed)));
              },
            ),
            ListTile(
              leading: Icon(Icons.delete_outline_rounded, color: Theme.of(ctx).colorScheme.error),
              title: Text("忘掉", style: TextStyle(color: Theme.of(ctx).colorScheme.error)),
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
                unawaited(_run(() => _api.forgetClaim(item.id, text: item.text)));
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
            style: TextStyle(fontSize: 15, fontWeight: FontWeight.w500, color: p.textPrimary),
          ),
        ),
        body: _buildBody(p),
      ),
    );
  }

  Widget _buildBody(MobilePalette p) {
    if (_loading && _data == null) {
      return Center(
        child: SizedBox(
          width: 18,
          height: 18,
          child: CircularProgressIndicator(strokeWidth: 1.6, color: p.textMuted),
        ),
      );
    }
    if ((_failed || _data == null) && _data == null) {
      return Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Text("暂时读不到，检查一下网络", style: TextStyle(fontSize: 13, color: p.textMuted)),
            const SizedBox(height: 10),
            TextButton(onPressed: () => unawaited(_load()), child: const Text("重试")),
          ],
        ),
      );
    }
    final MemoryCenterData data = _data!;
    if (!_hasAnyContent && widget.kind != AgentArchiveKind.profile && widget.kind != AgentArchiveKind.soul) {
      return Center(child: Text("还没有内容", style: TextStyle(fontSize: 13, color: p.textMuted)));
    }
    final List<Widget> children = switch (widget.kind) {
      AgentArchiveKind.profile => _buildProfile(p, data),
      AgentArchiveKind.memory => _buildMemory(p, data),
      AgentArchiveKind.soul => _buildPersona(p, data),
    };
    return RefreshIndicator(
      onRefresh: () => _load(),
      child: ListView(
        padding: const EdgeInsets.fromLTRB(16, 0, 16, 36),
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.fromLTRB(4, 0, 4, 16),
            child: Text(
              widget.kind.blurb,
              style: TextStyle(fontSize: 12, height: 1.5, color: p.textMuted),
            ),
          ),
          ...children,
        ],
      ),
    );
  }

  // ── 画像页：三态 + 暂停学习 + 敏感折叠 ─────────────────────

  List<Widget> _buildProfile(MobilePalette p, MemoryCenterData data) {
    final List<MemoryCenterItem> confirmed = data.confirmed
        .where((MemoryCenterItem e) => !e.suppressed)
        .toList();
    final List<MemoryCenterItem> suppressed = data.confirmed
        .where((MemoryCenterItem e) => e.suppressed)
        .toList();

    return <Widget>[
      // 自动学习开关
      _card(
        p,
        child: Row(
          children: <Widget>[
            Icon(Icons.auto_awesome_outlined, size: 20, color: p.textSecondary),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text("自动学习", style: TextStyle(fontSize: 14, fontWeight: FontWeight.w500, color: p.textPrimary)),
                  const SizedBox(height: 2),
                  Text(
                    data.learningEnabled
                        ? "开启时：聊到稳定信息会在后台自动记下"
                        : "已暂停：新内容只进待确认，不会自动写入",
                    style: TextStyle(fontSize: 11.5, height: 1.4, color: p.textMuted),
                  ),
                ],
              ),
            ),
            Switch(
              value: data.learningEnabled,
              onChanged: _busy ? null : (bool v) => unawaited(_run(() => _api.setLearningEnabled(v))),
            ),
          ],
        ),
      ),
      const SizedBox(height: 22),

      _section(
        p,
        title: "已确认",
        subtitle: "当前会用在回答里的稳定信息",
        count: confirmed.length,
        children: confirmed.isEmpty
            ? <Widget>[_emptyHint(p, "还没有确认过的信息。多聊聊会自动长出来，也可以直接在对话里说。")]
            : <Widget>[
                for (final MemoryCenterItem item in confirmed) _itemRow(p, item, revealKey: "c:${item.id}"),
                if (suppressed.isNotEmpty) ...<Widget>[
                  const SizedBox(height: 6),
                  Text(
                    "已暂不使用 ${suppressed.length} 条（可在条目菜单里恢复）",
                    style: TextStyle(fontSize: 11, color: p.textMuted),
                  ),
                  for (final MemoryCenterItem item in suppressed) _itemRow(p, item, revealKey: "s:${item.id}", dim: true),
                ],
              ],
      ),

      _section(
        p,
        title: "最近学到",
        subtitle: "近 7 天后台新学到的低风险内容，尚未由你固定",
        count: data.recent.length,
        children: data.recent.isEmpty
            ? <Widget>[_emptyHint(p, "最近没有新学到的内容。")]
            : <Widget>[
                for (final MemoryCenterItem item in data.recent) _itemRow(p, item, revealKey: "r:${item.id}", quickPin: true),
              ],
      ),

      _section(
        p,
        title: "待确认",
        subtitle: "需要你点头才会写入，或自动学习暂停时排队的候选",
        count: data.pending.length,
        children: data.pending.isEmpty
            ? <Widget>[_emptyHint(p, "没有等待确认的内容。")]
            : <Widget>[for (final MemoryCenterPending item in data.pending) _pendingRow(p, item)],
      ),

      if (data.history.isNotEmpty)
        _section(
          p,
          title: "历史",
          subtitle: "被替代或已遗忘的旧值，回答时不再使用",
          count: data.history.length,
          children: <Widget>[
            for (final MemoryCenterHistory item in data.history)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 5),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      item.label.isEmpty ? "已更新" : item.label,
                      style: TextStyle(fontSize: 11, color: p.textMuted),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      item.successor != null && item.successor!.isNotEmpty
                          ? "${item.text}  →  ${item.successor}"
                          : item.text,
                      style: TextStyle(fontSize: 13, height: 1.45, color: p.textSecondary),
                    ),
                  ],
                ),
              ),
          ],
        ),

      if (data.observations.isNotEmpty)
        _section(
          p,
          title: "观察",
          subtitle: "系统自动感知，只读，不写进画像",
          count: data.observations.length,
          children: <Widget>[
            for (final MapEntry<String, String> obs in data.observations)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 4),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Expanded(
                      child: Text(obs.key, style: TextStyle(fontSize: 13, height: 1.4, color: p.textPrimary)),
                    ),
                    if (obs.value.isNotEmpty)
                      Padding(
                        padding: const EdgeInsets.only(left: 8, top: 1),
                        child: Text(obs.value, style: TextStyle(fontSize: 11, color: p.textMuted)),
                      ),
                  ],
                ),
              ),
          ],
        ),
    ];
  }

  Widget _itemRow(
    MobilePalette p,
    MemoryCenterItem item, {
    required String revealKey,
    bool quickPin = false,
    bool dim = false,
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
                        return;
                      }
                      unawaited(_showItemActions(item));
                    },
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  if (item.sectionTitle.isNotEmpty && item.type == "line")
                  Padding(
                    padding: const EdgeInsets.only(bottom: 2),
                    child: Text(item.sectionTitle, style: TextStyle(fontSize: 10.5, color: p.textMuted)),
                  ),
                Text(
                  hidden ? "••••••（敏感内容，点按查看）" : item.text,
                  style: TextStyle(
                    fontSize: 14,
                    height: 1.45,
                    color: hidden ? p.textMuted : (dim ? p.textMuted : p.textPrimary),
                  ),
                ),
                if (trace.isNotEmpty) ...<Widget>[
                  const SizedBox(height: 3),
                  Text(trace, style: TextStyle(fontSize: 11, height: 1.35, color: p.textMuted)),
                ],
              ],
              ),
            ),
          ),
          if (quickPin && !item.pinned)
            IconButton(
              tooltip: "确认并固定",
              visualDensity: VisualDensity.compact,
              icon: Icon(Icons.push_pin_outlined, size: 18, color: p.textSecondary),
              onPressed: _busy ? null : () => unawaited(_run(() => _api.pinClaim(item.claimId.isNotEmpty ? item.claimId : item.id, pinned: true))),
            ),
          IconButton(
            tooltip: "操作",
            visualDensity: VisualDensity.compact,
            icon: Icon(Icons.more_horiz_rounded, size: 20, color: p.textSecondary),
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

  Widget _pendingRow(MobilePalette p, MemoryCenterPending item) {
    final bool hidden = item.isSensitive && !_revealed.contains("p:${item.id}");
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 7),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: Text(
                  hidden ? "••••••（敏感内容，点按查看）" : item.text,
                  style: TextStyle(fontSize: 14, height: 1.45, color: hidden ? p.textMuted : p.textPrimary),
                ),
              ),
              IconButton(
                tooltip: "查看或改",
                visualDensity: VisualDensity.compact,
                icon: Icon(Icons.more_horiz_rounded, size: 20, color: p.textSecondary),
                onPressed: _busy
                    ? null
                    : () {
                        if (hidden) {
                          setState(() => _revealed.add("p:${item.id}"));
                          return;
                        }
                        unawaited(_showPendingActions(item));
                      },
              ),
            ],
          ),
          if (item.sourceLabel.isNotEmpty || item.reason.isNotEmpty) ...<Widget>[
            const SizedBox(height: 2),
            Text(
              <String>[
                if (item.sourceLabel.isNotEmpty) item.sourceLabel,
                if (item.reason.isNotEmpty) item.reason,
              ].join(" · "),
              style: TextStyle(fontSize: 11, height: 1.4, color: p.textMuted),
            ),
          ],
          if (!hidden && item.evidence.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Text(
                "原话：“${item.evidence.first}”",
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(fontSize: 11.5, height: 1.4, color: p.textSecondary),
              ),
            ),
          const SizedBox(height: 6),
          Row(
            children: <Widget>[
              _smallAction(
                p,
                label: "确认准确",
                onTap: _busy ? null : () => unawaited(_run(() => _api.confirmClaim(item.id))),
              ),
              if (item.kind == "understanding") ...<Widget>[
                const SizedBox(width: 8),
                _smallAction(
                  p,
                  label: "改成",
                  onTap: _busy ? null : () => unawaited(_correct(item.id, item.text)),
                ),
              ],
              const SizedBox(width: 8),
              _smallAction(
                p,
                label: "不用了",
                onTap: _busy ? null : () => unawaited(_run(() => _api.forgetClaim(item.id, text: item.text))),
              ),
            ],
          ),
        ],
      ),
    );
  }

  // ── 记忆页：事件 / 承诺 / 长期记忆（语义纠错 + 遗忘影响预览）──

  List<Widget> _buildMemory(MobilePalette p, MemoryCenterData data) {
    return <Widget>[
      _section(
        p,
        title: "事件",
        subtitle: "最近发生的事；会随有效期自然淡出",
        count: data.episodic.length,
        children: data.episodic.isEmpty
            ? <Widget>[_emptyHint(p, "最近没有记下事件。")]
            : <Widget>[
                for (final MemoryCenterMemory m in data.episodic)
                  _memoryRow(p, m, onTap: _busy ? null : () => _showMemoryActions(m, kind: "episodic")),
              ],
      ),
      _section(
        p,
        title: "承诺与跟进",
        subtitle: "你提过的将来事项，到点会提醒你",
        count: data.commitments.length,
        children: data.commitments.isEmpty
            ? <Widget>[_emptyHint(p, "没有进行中的跟进。")]
            : <Widget>[
                for (final MemoryCenterMemory m in data.commitments)
                  _memoryRow(p, m, statusText: m.status, onTap: _busy ? null : () => _showMemoryActions(m, kind: "commitment")),
              ],
      ),
      _section(
        p,
        title: "长期记忆",
        subtitle: "从对话里固化下来的回忆；改成你希望记成的样子",
        count: data.longTerm.length,
        children: data.longTerm.isEmpty
            ? <Widget>[_emptyHint(p, "还没有长期记忆。")]
            : <Widget>[
                for (final MemoryCenterMemory m in data.longTerm)
                  _memoryRow(p, m, onTap: _busy ? null : () => _showMemoryActions(m, kind: "longTerm")),
              ],
      ),
    ];
  }

  Widget _memoryRow(MobilePalette p, MemoryCenterMemory m, {String statusText = "", VoidCallback? onTap}) {
    final bool hidden = m.sensitive && !_revealed.contains("m:${m.id}");
    return InkWell(
      onTap: () {
        if (hidden) {
          setState(() => _revealed.add("m:${m.id}"));
        } else {
          onTap?.call();
        }
      },
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 8),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    hidden ? "••••••（敏感内容，点按查看）" : m.text,
                    style: TextStyle(fontSize: 14, height: 1.45, color: hidden ? p.textMuted : p.textPrimary),
                  ),
                  const SizedBox(height: 3),
                  Text(
                    <String>[
                      if (m.sourceLabel.isNotEmpty) m.sourceLabel,
                      if (statusText.isNotEmpty) statusText,
                      if (_shortDate(m.meta).isNotEmpty) _shortDate(m.meta),
                    ].join(" · "),
                    style: TextStyle(fontSize: 11, color: p.textMuted),
                  ),
                ],
              ),
            ),
            if (onTap != null && !hidden)
              Padding(
                padding: const EdgeInsets.only(left: 6),
                child: Icon(Icons.more_horiz_rounded, size: 20, color: p.textSecondary),
              ),
          ],
        ),
      ),
    );
  }

  Future<void> _showMemoryActions(MemoryCenterMemory m, {required String kind}) async {
    if (kind == "longTerm") {
      await showModalBottomSheet<void>(
        context: context,
        showDragHandle: true,
        builder: (BuildContext ctx) => SafeArea(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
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
                leading: Icon(Icons.delete_outline_rounded, color: Theme.of(ctx).colorScheme.error),
                title: Text("忘掉", style: TextStyle(color: Theme.of(ctx).colorScheme.error)),
                onTap: () {
                  Navigator.pop(ctx);
                  unawaited(_confirmForget(
                    what: m.text,
                    id: m.id,
                    impacts: const <String>[
                      "从长期记忆列表和召回索引中移除",
                      "相关的记忆投影入口一并失效",
                      "对话原文仍保留",
                    ],
                  ));
                },
              ),
            ],
          ),
        ),
      );
      return;
    }
    await _confirmForget(
      what: m.text,
      id: kind == "episodic" ? "episodic:${m.id}" : "commitment:${m.id}",
      text: m.text,
      impacts: kind == "episodic"
          ? const <String>["从事件记忆与召回中移除", "相关画像投影不再引用这件事"]
          : const <String>["取消这条跟进承诺，不再提醒", "相关记忆与召回一并移除"],
    );
  }

  // ── 人设页：核心人格只读 + 相处设置可编辑 ─────────────────

  List<Widget> _buildPersona(MobilePalette p, MemoryCenterData data) {
    return <Widget>[
      _section(
        p,
        title: "核心人格",
        subtitle: "根设定，只读；不会因为聊天被自动改写",
        count: data.core.length,
        children: data.core.isEmpty
            ? <Widget>[_emptyHint(p, "没读到核心人格设定。")]
            : <Widget>[
                for (final MemoryCenterCoreSection section in data.core) ...<Widget>[
                  Padding(
                    padding: const EdgeInsets.only(top: 8, bottom: 4),
                    child: Text(
                      section.section,
                      style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: p.textSecondary),
                    ),
                  ),
                  for (final String line in section.lines)
                    Padding(
                      padding: const EdgeInsets.symmetric(vertical: 3),
                      child: Text(line, style: TextStyle(fontSize: 13.5, height: 1.45, color: p.textPrimary)),
                    ),
                ],
              ],
      ),
      _section(
        p,
        title: "相处设置",
        subtitle: "称呼、回复长短、主动提醒边界——由你决定，改完立刻生效",
        count: data.settings.length,
        children: <Widget>[
          if (data.settings.isEmpty) _emptyHint(p, "还没有相处设置。点下面新增一条。"),
          for (final MapEntry<String, String> entry in data.settings) _settingRow(p, entry),
          _addSettingRow(p),
        ],
      ),
      Padding(
        padding: const EdgeInsets.only(left: 4, top: 2),
        child: Text(
          "画像学习管的是「它了解你什么」；这里管的是「它怎么跟你相处」，两者分开。",
          style: TextStyle(fontSize: 11.5, height: 1.5, color: p.textMuted),
        ),
      ),
    ];
  }

  Widget _settingRow(MobilePalette p, MapEntry<String, String> entry) {
    if (_editingSettingKey == entry.key) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 4),
        child: Row(
          children: <Widget>[
            Text("${entry.key}：", style: TextStyle(fontSize: 13, color: p.textSecondary)),
            Expanded(
              child: TextField(
                controller: _settingCtrl,
                autofocus: true,
                style: TextStyle(fontSize: 13.5, color: p.textPrimary),
                decoration: const InputDecoration(isDense: true, border: InputBorder.none),
                onSubmitted: (String v) => unawaited(_saveSetting(entry.key, v)),
                onTapOutside: (_) => unawaited(_saveSetting(entry.key, _settingCtrl?.text ?? "")),
              ),
            ),
          ],
        ),
      );
    }
    return InkWell(
      onTap: _busy ? null : () => _startSettingEdit(entry.key, entry.value),
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 9),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text("${entry.key}：", style: TextStyle(fontSize: 13.5, color: p.textSecondary)),
            Expanded(
              child: Text(entry.value, style: TextStyle(fontSize: 13.5, height: 1.45, color: p.textPrimary)),
            ),
            Icon(Icons.edit_outlined, size: 15, color: p.textMuted),
          ],
        ),
      ),
    );
  }

  void _startSettingEdit(String key, String value) {
    _settingCtrl?.dispose();
    setState(() {
      _editingSettingKey = key;
      _settingCtrl = TextEditingController(text: value);
    });
  }

  Future<void> _saveSetting(String key, String raw) async {
    final String value = raw.trim();
    _settingCtrl?.dispose();
    _settingCtrl = null;
    if (!mounted) return;
    setState(() => _editingSettingKey = null);
    if (value.isEmpty) return;
    await _run(() async {
      final bool ok = await _archiveApi.saveSoul(key: key, value: value);
      return MemoryCenterActionResult(ok: ok, error: ok ? "" : "没保存成功，再试一次");
    });
  }

  Widget _addSettingRow(MobilePalette p) {
    return InkWell(
      onTap: _busy ? null : () => unawaited(_addSetting()),
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 10),
        child: Row(
          children: <Widget>[
            Icon(Icons.add_rounded, size: 16, color: p.textMuted),
            const SizedBox(width: 6),
            Text("新增一条相处设置", style: TextStyle(fontSize: 13, color: p.textMuted)),
          ],
        ),
      ),
    );
  }

  Future<void> _addSetting() async {
    final TextEditingController keyCtrl = TextEditingController();
    final TextEditingController valCtrl = TextEditingController();
    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (BuildContext ctx) => AlertDialog(
        title: const Text("新增相处设置"),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            TextField(controller: keyCtrl, autofocus: true, decoration: const InputDecoration(labelText: "项目（如：称呼你 / 回复长短）")),
            TextField(controller: valCtrl, decoration: const InputDecoration(labelText: "怎么相处（如：叫我老王 / 先给结论）")),
          ],
        ),
        actions: <Widget>[
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text("取消")),
          TextButton(onPressed: () => Navigator.pop(ctx, true), child: const Text("添加")),
        ],
      ),
    );
    final String key = keyCtrl.text.trim();
    final String value = valCtrl.text.trim();
    keyCtrl.dispose();
    valCtrl.dispose();
    if (ok != true || key.isEmpty || value.isEmpty) return;
    await _run(() async {
      final bool saved = await _archiveApi.saveSoul(key: key, value: value);
      return MemoryCenterActionResult(ok: saved, error: saved ? "" : "没保存成功（名称或内容太长）");
    });
  }

  // ── 公共小部件 ─────────────────────────────────────────────

  Widget _section(
    MobilePalette p, {
    required String title,
    required String subtitle,
    required int count,
    required List<Widget> children,
  }) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 22),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.only(left: 4, bottom: 2),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.baseline,
              textBaseline: TextBaseline.alphabetic,
              children: <Widget>[
                Text(
                  title,
                  style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, letterSpacing: 0.4, color: p.textSecondary),
                ),
                if (count > 0) ...<Widget>[
                  const SizedBox(width: 6),
                  Text("$count 条", style: TextStyle(fontSize: 11, color: p.textMuted)),
                ],
              ],
            ),
          ),
          Padding(
            padding: const EdgeInsets.only(left: 4, right: 4, bottom: 8),
            child: Text(subtitle, style: TextStyle(fontSize: 11, height: 1.45, color: p.textMuted)),
          ),
          MobileGlassPanel(
            radius: BorderRadius.circular(16),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(14, 6, 8, 8),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  for (int i = 0; i < children.length; i++) ...<Widget>[
                    if (i > 0) Divider(height: 1, color: p.divider.withValues(alpha: 0.5)),
                    children[i],
                  ],
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _card(MobilePalette p, {required Widget child}) {
    return MobileGlassPanel(
      radius: BorderRadius.circular(16),
      child: Padding(padding: const EdgeInsets.fromLTRB(14, 12, 10, 12), child: child),
    );
  }

  Widget _emptyHint(MobilePalette p, String text) => Padding(
        padding: const EdgeInsets.symmetric(vertical: 10),
        child: Text(text, style: TextStyle(fontSize: 12.5, height: 1.45, color: p.textMuted)),
      );

  Widget _smallAction(MobilePalette p, {required String label, VoidCallback? onTap}) {
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
        decoration: BoxDecoration(
          color: p.textMuted.withValues(alpha: 0.08),
          borderRadius: BorderRadius.circular(14),
        ),
        child: Text(label, style: TextStyle(fontSize: 12, color: p.textPrimary)),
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
