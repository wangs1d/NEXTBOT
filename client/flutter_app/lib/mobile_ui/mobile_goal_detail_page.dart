import "dart:async";
import "dart:convert";

import "package:flutter/material.dart";
import "package:http/http.dart" as http;

import "../core/config/api_config.dart";
import "../core/services/nb_http.dart";
import "mobile_page_cache.dart";
import "mobile_theme.dart";

/// 目标详情页（2026-12-12，对齐 Muse Goals 页「可直接操作」）。
///
/// 为什么需要它：目标页此前只能看进度条——步骤的完成/跳过/改法/重排只能由模型
/// 在对话里调 `goal.plan.*` 完成。用户想「这一步我自己办了」「这步换个说法」
/// 就必须开口跟模型说得足够清楚，模型还得愿意调工具。Muse 的 Goals 页把这一步
/// 直接做成可点。
///
/// 操作全部走 `POST /api/proactivity/goals/:id/steps`（与对话里同一份
/// GoalPlanner 实现），每个操作返回改完之后的整份详情，页面原地刷新即可。
///
/// 一条纪律：**页面上改完不会自动跑下一步**。推进是显式动作（底部「继续推进」），
/// 否则用户点一下「跳过」就换来后台立刻开跑下一项，预期会失控。
class MobileGoalDetailPage extends StatefulWidget {
  const MobileGoalDetailPage({
    super.key,
    required this.goalId,
    this.fallbackTitle,
    this.client,
    this.onGoToChat,
  });

  final String goalId;

  /// 列表页已经知道的标题：详情拉到之前先显示，避免标题空一帧。
  final String? fallbackTitle;

  final http.Client? client;

  /// 「去对话确认」：推进撞到外部操作（awaiting_confirm）时，底部主按钮改成
  /// 这一句，点一下回对话 tab 由用户亲口确认——页面不替用户拍板（2026-12-19）。
  final VoidCallback? onGoToChat;

  @override
  State<MobileGoalDetailPage> createState() => _MobileGoalDetailPageState();
}

class _MobileGoalDetailPageState extends State<MobileGoalDetailPage> {
  bool _loading = true;
  String? _error;
  Map<String, dynamic>? _detail;
  /// 正在提交的操作（防连点：同一步同时只能有一个进行中的请求）
  String? _busyOp;

  /// 本次停留里「继续推进」已撞上 awaiting_confirm：底部按钮换成「去对话确认」。
  bool _confirmNeeded = false;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  /// 身份查询串：与目标页同口径，userId + actorId 都带（服务端不同代际接口读不同键）。
  static String _actorQuery() {
    final String a = Uri.encodeQueryComponent(ApiConfig.effectiveActorId);
    return "userId=$a&actorId=$a";
  }

  String get _cacheKey =>
      "goal_detail_${ApiConfig.effectiveActorId}_${widget.goalId}";

  Future<void> _load({bool silent = false}) async {
    if (!silent) {
      final Map<String, dynamic>? cached =
          await MobilePageCache.instance.read(_cacheKey);
      if (cached != null && mounted) {
        setState(() {
          _detail = cached["detail"] as Map<String, dynamic>?;
          _loading = false;
        });
      }
    }
    try {
      final Uri uri = Uri.parse(
          "${ApiConfig.httpBase}/api/proactivity/goals/${Uri.encodeQueryComponent(widget.goalId)}?${_actorQuery()}");
      final http.Response res =
          await (widget.client ?? NbClient()).get(uri).timeout(const Duration(seconds: 20));
      final Map<String, dynamic> body = _decode(res);
      if (res.statusCode != 200 || body["ok"] != true) {
        // 优先用服务端结构化错误：「目标不存在或不属于当前账号」与「路由没接上」
        // 都能定位，只报 HTTP 码则两者一模一样。
        final String detail = body["error"]?.toString().trim() ?? "";
        throw Exception(detail.isNotEmpty ? detail : "HTTP ${res.statusCode}");
      }
      MobilePageCache.instance.write(_cacheKey, body);
      if (!mounted) return;
      setState(() {
        _detail = body["detail"] as Map<String, dynamic>?;
        _loading = false;
        _error = null;
      });
    } catch (e) {
      if (!mounted) return;
      if (_detail != null) {
        // 已有数据：静默失败只提示一下，不清屏
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text("刷新失败：$e")));
        return;
      }
      setState(() {
        _error = e.toString();
        _loading = false;
      });
    }
  }

  /// 宽容解析：错误响应可能不是 JSON，解析失败按空对象处理。
  static Map<String, dynamic> _decode(http.Response res) {
    try {
      final Object? decoded = jsonDecode(utf8.decode(res.bodyBytes));
      return decoded is Map<String, dynamic> ? decoded : <String, dynamic>{};
    } catch (_) {
      return <String, dynamic>{};
    }
  }

  /// 提交一次步骤操作；成功后用返回的详情整页刷新。
  ///
  /// POST 优先走注入的 [widget.client]（测试用假响应），没注入才走 NbHttp
  /// （生产：自动附设备凭据 + 401 静默续期）。
  Future<http.Response> _post(Uri uri, Map<String, dynamic> body) {
    final Map<String, String> headers = <String, String>{
      "Content-Type": "application/json",
    };
    final http.Client? c = widget.client;
    if (c != null) return c.post(uri, headers: headers, body: jsonEncode(body));
    return NbHttp.post(uri, headers: headers, body: jsonEncode(body));
  }

  Future<void> _submit(
    String op, {
    String? stepId,
    String? title,
    List<String>? steps,
    String busyKey = "op",
  }) async {
    if (_busyOp != null) return;
    setState(() => _busyOp = busyKey);
    try {
      final Uri uri = Uri.parse(
          "${ApiConfig.httpBase}/api/proactivity/goals/${Uri.encodeQueryComponent(widget.goalId)}/steps?${_actorQuery()}");
      final http.Response res = await _post(uri, <String, dynamic>{
        "op": op,
        if (stepId != null) "stepId": stepId,
        if (title != null) "title": title,
        if (steps != null) "steps": steps,
      }).timeout(const Duration(seconds: 20));
      final Map<String, dynamic> body = _decode(res);
      if (res.statusCode != 200 || body["ok"] != true) {
        final String detail = body["error"]?.toString().trim() ?? "";
        throw Exception(detail.isNotEmpty ? detail : "HTTP ${res.statusCode}");
      }
      if (!mounted) return;
      setState(() {
        _detail = body["detail"] as Map<String, dynamic>? ?? _detail;
      });
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text("没改成：$e")));
    } finally {
      if (mounted) setState(() => _busyOp = null);
    }
  }

  /// 「继续推进」：交给后台执行下一步（与对话里说「继续」等价）。
  Future<void> _advance() async {
    if (_busyOp != null) return;
    setState(() => _busyOp = "advance");
    try {
      final Uri uri = Uri.parse("${ApiConfig.httpBase}/api/proactivity/goals/advance?${_actorQuery()}");
      final http.Response res =
          await _post(uri, <String, dynamic>{"goalId": widget.goalId})
              .timeout(const Duration(seconds: 20));
      final Map<String, dynamic> body = _decode(res);
      if (!mounted) return;
      if (res.statusCode != 200 || body["ok"] != true) {
        final String detail = body["error"]?.toString().trim() ?? "";
        throw Exception(detail.isNotEmpty ? detail : "HTTP ${res.statusCode}");
      }
      final String outcome = body["outcome"]?.toString() ?? "";
      if (outcome == "awaiting_confirm") {
        setState(() => _confirmNeeded = true);
      }
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(_outcomeText(outcome))),
      );
      await _load(silent: true);
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text("推进失败：$e")));
    } finally {
      if (mounted) setState(() => _busyOp = null);
    }
  }

  static String _outcomeText(String outcome) {
    switch (outcome) {
      case "dispatched":
        return "已经开始办了，好了会在对话里告诉你";
      case "awaiting_confirm":
        return "这一步涉及外部操作，需要在对话里确认后才会执行";
      case "blocked":
        return "暂时推不动，原因见步骤说明";
      case "already_doing":
        return "这一步还在办，等它跑完";
      case "finished":
        return "整个计划已经完成";
      default:
        return "已提交";
    }
  }

  // —— 步骤操作入口 ——

  void _onTapStep(Map<String, dynamic> step) {
    final String status = step["status"]?.toString() ?? "";
    // 勾选语义：未完成 → 完成；已完成/跳过 → 重新打开。
    // 「失败」不通过点击进入（它是结果，不是用户的动作）。
    if (status == "done" || status == "skipped") {
      unawaited(_submit("reopen", stepId: step["id"]?.toString(), busyKey: step["id"]?.toString() ?? "op"));
    } else {
      unawaited(_submit("done", stepId: step["id"]?.toString(), busyKey: step["id"]?.toString() ?? "op"));
    }
  }

  void _showStepActions(Map<String, dynamic> step) {
    final String status = step["status"]?.toString() ?? "";
    final bool doing = status == "doing";
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (BuildContext ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            if (doing)
              const Padding(
                padding: EdgeInsets.fromLTRB(20, 0, 20, 12),
                child: Text(
                  "这一步正在后台执行，等它跑完再改",
                  style: TextStyle(fontSize: 13),
                ),
              ),
            ListTile(
              leading: const Icon(Icons.edit_outlined),
              title: const Text("改一下这一步"),
              enabled: !doing,
              onTap: () {
                Navigator.of(ctx).pop();
                unawaited(_promptEditStep(step));
              },
            ),
            ListTile(
              leading: const Icon(Icons.skip_next_outlined),
              title: const Text("跳过这一步"),
              enabled: !doing,
              onTap: () {
                Navigator.of(ctx).pop();
                unawaited(_submit("skip", stepId: step["id"]?.toString(), busyKey: step["id"]?.toString() ?? "op"));
              },
            ),
            if (status == "done" || status == "skipped")
              ListTile(
                leading: const Icon(Icons.undo),
                title: const Text("重新打开"),
                onTap: () {
                  Navigator.of(ctx).pop();
                  unawaited(_submit("reopen", stepId: step["id"]?.toString(), busyKey: step["id"]?.toString() ?? "op"));
                },
              ),
          ],
        ),
      ),
    );
  }

  Future<void> _promptEditStep(Map<String, dynamic> step) async {
    final TextEditingController ctrl =
        TextEditingController(text: step["title"]?.toString() ?? "");
    final String? next = await showDialog<String>(
      context: context,
      builder: (BuildContext ctx) => AlertDialog(
        title: const Text("改这一步"),
        content: TextField(
          controller: ctrl,
          autofocus: true,
          maxLines: 3,
          minLines: 1,
          decoration: const InputDecoration(hintText: "一句话说清这一步要做什么"),
        ),
        actions: <Widget>[
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: const Text("取消"),
          ),
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(ctrl.text.trim()),
            child: const Text("保存"),
          ),
        ],
      ),
    );
    ctrl.dispose();
    if (next == null || next.isEmpty) return;
    await _submit(
      "edit",
      stepId: step["id"]?.toString(),
      title: next,
      busyKey: step["id"]?.toString() ?? "op",
    );
  }

  /// 重排：把剩余未完成步骤编成多行文本，一次改完（Muse 的「改计划」心智）。
  Future<void> _promptReplan() async {
    final List<Map<String, dynamic>> todoSteps = _todoSteps();
    final TextEditingController ctrl = TextEditingController(
      text: todoSteps.map((s) => s["title"]?.toString() ?? "").join("\n"),
    );
    final String? text = await showDialog<String>(
      context: context,
      builder: (BuildContext ctx) => AlertDialog(
        title: const Text("重排剩余步骤"),
        content: TextField(
          controller: ctrl,
          maxLines: 8,
          minLines: 4,
          decoration: const InputDecoration(
            hintText: "一行一步。已完成的部分会自动保留存档。",
          ),
        ),
        actions: <Widget>[
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: const Text("取消"),
          ),
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(ctrl.text),
            child: const Text("保存"),
          ),
        ],
      ),
    );
    ctrl.dispose();
    if (text == null) return;
    final List<String> steps = text
        .split("\n")
        .map((String s) => s.trim())
        .where((String s) => s.isNotEmpty)
        .toList(growable: false);
    if (steps.isEmpty) return;
    await _submit("replan", steps: steps, busyKey: "replan");
  }

  List<Map<String, dynamic>> _steps() {
    final List<dynamic> raw =
        (_detail?["steps"] as List<dynamic>?) ?? const <dynamic>[];
    return raw.whereType<Map<String, dynamic>>().toList(growable: false);
  }

  List<Map<String, dynamic>> _todoSteps() => _steps()
      .where((s) =>
          s["status"] != "done" && s["status"] != "skipped" && s["status"] != "failed")
      .toList(growable: false);

  // ─────────────────────────── 构建 ───────────────────────────

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final String title =
        _detail?["title"]?.toString() ?? widget.fallbackTitle ?? "目标";
    return Scaffold(
      backgroundColor: p.background,
      appBar: AppBar(
        title: Text(title, maxLines: 1, overflow: TextOverflow.ellipsis),
        actions: <Widget>[
          IconButton(
            tooltip: "刷新",
            icon: const Icon(Icons.refresh, size: 22),
            onPressed: _loading ? null : () => unawaited(_load(silent: true)),
          ),
        ],
      ),
      body: _loading && _detail == null
          ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
          : _error != null && _detail == null
              ? _buildError(p, _error!)
              : _buildBody(p),
      bottomNavigationBar: _detail == null ? null : _buildBottomBar(p),
    );
  }

  Widget _buildError(MobilePalette p, String error) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(32),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(Icons.cloud_off_outlined, size: 40, color: p.textMuted),
            const SizedBox(height: 12),
            Text(
              "打不开这个目标\n$error",
              textAlign: TextAlign.center,
              style: TextStyle(color: p.textSecondary, fontSize: 13, height: 1.5),
            ),
            const SizedBox(height: 16),
            OutlinedButton(
              onPressed: () => unawaited(_load()),
              child: const Text("重试"),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildBody(MobilePalette p) {
    final Map<String, dynamic> d = _detail!;
    final List<Map<String, dynamic>> steps = _steps();
    final String? criteria = d["successCriteria"]?.toString();
    final String progress = d["progress"]?.toString() ?? "";
    final Map<String, dynamic>? lastReport =
        d["lastReport"] as Map<String, dynamic>?;
    final String? replanReason = d["lastReplanReason"]?.toString();
    final String verdict = d["verdict"]?.toString() ?? "";
    final String verdictNote = d["verdictNote"]?.toString() ?? "";

    return RefreshIndicator(
      onRefresh: () => _load(silent: true),
      child: ListView(
        padding: const EdgeInsets.fromLTRB(16, 12, 16, 28),
        children: <Widget>[
          // —— 头部：进度 + 达成判据 ——
          Container(
            padding: const EdgeInsets.all(16),
            decoration: BoxDecoration(
              color: p.surface,
              borderRadius: BorderRadius.circular(16),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    Expanded(
                      child: Text(
                        progress,
                        style: TextStyle(
                          color: p.textPrimary,
                          fontSize: 14,
                          fontWeight: FontWeight.w500,
                        ),
                      ),
                    ),
                    if (verdict.isNotEmpty) _VerdictChip(p: p, verdict: verdict),
                  ],
                ),
                if (criteria != null && criteria.isNotEmpty) ...<Widget>[
                  const SizedBox(height: 8),
                  Text(
                    "达成判据：$criteria",
                    style: TextStyle(color: p.textMuted, fontSize: 12.5, height: 1.45),
                  ),
                ],
                if (verdictNote.isNotEmpty) ...<Widget>[
                  const SizedBox(height: 6),
                  Text(
                    "验收：$verdictNote",
                    style: TextStyle(color: p.textMuted, fontSize: 12.5, height: 1.45),
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(height: 14),
          Row(
            children: <Widget>[
              Text(
                "步骤",
                style: TextStyle(
                  color: p.textPrimary,
                  fontSize: 15,
                  fontWeight: FontWeight.w600,
                ),
              ),
              const Spacer(),
              if (_todoSteps().isNotEmpty)
                GestureDetector(
                  behavior: HitTestBehavior.opaque,
                  onTap: _busyOp == null ? () => unawaited(_promptReplan()) : null,
                  child: Text(
                    "重排",
                    style: TextStyle(color: p.textSecondary, fontSize: 13),
                  ),
                ),
            ],
          ),
          const SizedBox(height: 8),
          Container(
            decoration: BoxDecoration(
              color: p.surface,
              borderRadius: BorderRadius.circular(16),
            ),
            child: Column(
              children: <Widget>[
                for (int i = 0; i < steps.length; i++) ...<Widget>[
                  if (i > 0)
                    Divider(
                      height: 1,
                      thickness: 1,
                      indent: 52,
                      color: p.divider.withValues(alpha: 0.5),
                    ),
                  _StepRow(
                    p: p,
                    step: steps[i],
                    busy: _busyOp == steps[i]["id"]?.toString(),
                    onTap: () => _onTapStep(steps[i]),
                    onLongPress: () => _showStepActions(steps[i]),
                  ),
                ],
              ],
            ),
          ),
          if (replanReason != null && replanReason.isNotEmpty) ...<Widget>[
            const SizedBox(height: 10),
            Text(
              "上次调整：$replanReason",
              style: TextStyle(color: p.textMuted, fontSize: 12, height: 1.4),
            ),
          ],
          // —— 上次汇报（Muse：目标页能回答「它上次跟我说了什么」）——
          if (lastReport != null) ...<Widget>[
            const SizedBox(height: 20),
            Text(
              "上次汇报",
              style: TextStyle(
                color: p.textPrimary,
                fontSize: 15,
                fontWeight: FontWeight.w600,
              ),
            ),
            const SizedBox(height: 8),
            Container(
              padding: const EdgeInsets.all(14),
              decoration: BoxDecoration(
                color: p.innerFieldBackground,
                borderRadius: BorderRadius.circular(14),
              ),
              child: Text(
                lastReport["text"]?.toString() ?? "",
                style: TextStyle(
                  color: p.textSecondary,
                  fontSize: 13,
                  height: 1.6,
                ),
              ),
            ),
          ],
        ],
      ),
    );
  }

  Widget _buildBottomBar(MobilePalette p) {
    final bool finished = _detail?["status"]?.toString() == "done" ||
        _detail?["status"]?.toString() == "ready";
    final String? verdict = _detail?["verdict"]?.toString();
    final bool done = finished || verdict == "met";
    // 有步骤停在「等你拍板 / 等确认」：一步到位改成「去对话确认」，不再让用户
    // 先点一次「继续推进」再吃一个提示。
    final bool awaiting = _confirmNeeded ||
        _steps().any((Map<String, dynamic> s) =>
            s["status"]?.toString() == "awaiting_confirm");
    final bool confirmAction = !done && awaiting && widget.onGoToChat != null;
    return SafeArea(
      top: false,
      minimum: const EdgeInsets.fromLTRB(16, 0, 16, 12),
      child: SizedBox(
        height: 48,
        child: FilledButton(
          onPressed: done || _busyOp != null
              ? null
              : confirmAction
                  ? () {
                      Navigator.of(context).maybePop();
                      widget.onGoToChat?.call();
                    }
                  : () => unawaited(_advance()),
          style: FilledButton.styleFrom(
            backgroundColor: p.textPrimary,
            foregroundColor: p.background,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(999),
            ),
          ),
          child: Text(
            done
                ? "计划已完成"
                : _busyOp == "advance"
                    ? "正在推进…"
                    : confirmAction
                        ? "去对话确认"
                        : "继续推进",
            style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600),
          ),
        ),
      ),
    );
  }
}

/// 单个步骤行：状态圆点（可点勾选）+ 序号/标题 + 备注。
class _StepRow extends StatelessWidget {
  const _StepRow({
    required this.p,
    required this.step,
    required this.busy,
    required this.onTap,
    required this.onLongPress,
  });

  final MobilePalette p;
  final Map<String, dynamic> step;
  final bool busy;
  final VoidCallback onTap;
  final VoidCallback onLongPress;

  @override
  Widget build(BuildContext context) {
    final String status = step["status"]?.toString() ?? "todo";
    final String title = step["title"]?.toString() ?? "";
    final String note = step["note"]?.toString() ?? "";
    final int index = (step["index"] as num?)?.toInt() ?? 0;
    final bool done = status == "done";
    final bool skipped = status == "skipped";
    final bool doing = status == "doing";
    final bool failed = status == "failed";
    final bool awaiting = status == "awaiting_confirm";
    // 外部动作步骤：显示「等你点」的小标（它是被确认闸拦下的，不是卡住了）
    final bool external = step["sensitivity"]?.toString() == "act_external";

    return InkWell(
      onTap: busy ? null : onTap,
      onLongPress: busy ? null : onLongPress,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 13, 14, 13),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            // 圆点必须定宽 + 居中：Counter 是 24×24 定框，不居中时对勾/空心圆
            // 会贴在左边（golden 截图像素级确认过），与标题首行也对不齐。
            Container(
              width: 22,
              height: 22,
              margin: const EdgeInsets.only(top: 1),
              alignment: Alignment.center,
              child: busy
                  ? const SizedBox(
                      width: 15,
                      height: 15,
                      child: CircularProgressIndicator(strokeWidth: 1.8),
                    )
                  : _StatusDot(
                      p: p,
                      done: done,
                      skipped: skipped,
                      doing: doing,
                      failed: failed,
                      awaiting: awaiting,
                    ),
            ),
            const SizedBox(width: 14),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      if (index > 0)
                        Text(
                          "$index. ",
                          style: TextStyle(
                            color: p.textMuted,
                            fontSize: 14,
                            height: 1.45,
                          ),
                        ),
                      Expanded(
                        child: Text(
                          title,
                          style: TextStyle(
                            color: done || skipped ? p.textMuted : p.textPrimary,
                            fontSize: 14,
                            height: 1.45,
                            decoration:
                                done || skipped ? TextDecoration.lineThrough : null,
                            decorationColor: p.textMuted,
                          ),
                        ),
                      ),
                    ],
                  ),
                  if (note.isNotEmpty) ...<Widget>[
                    const SizedBox(height: 4),
                    Text(
                      note,
                      style: TextStyle(
                        color: p.textMuted,
                        fontSize: 12,
                        height: 1.45,
                      ),
                    ),
                  ],
                  if (awaiting || (external && !done && !skipped)) ...<Widget>[
                    const SizedBox(height: 5),
                    _MiniTag(
                      p: p,
                      text: awaiting ? "等你确认" : "外部操作",
                      accent: awaiting,
                    ),
                  ],
                ],
              ),
            ),
            if (doing) ...<Widget>[
              const SizedBox(width: 8),
              Text("进行中", style: TextStyle(color: p.accent, fontSize: 11)),
            ],
          ],
        ),
      ),
    );
  }
}

class _StatusDot extends StatelessWidget {
  const _StatusDot({
    required this.p,
    required this.done,
    required this.skipped,
    required this.doing,
    required this.failed,
    required this.awaiting,
  });

  final MobilePalette p;
  final bool done;
  final bool skipped;
  final bool doing;
  final bool failed;
  final bool awaiting;

  @override
  Widget build(BuildContext context) {
    // 定宽定高圆（18px）：完成态实心 + 对勾，其余空心描边。
    // 不用 Container 自撑尺寸——在 Row 里它会收缩成最小宽度，导致圆心偏左。
    const double d = 18;
    Widget circle({Color? fill, Color? border, IconData? icon}) => Container(
          width: d,
          height: d,
          decoration: BoxDecoration(
            color: fill,
            shape: BoxShape.circle,
            border: border == null ? null : Border.all(color: border, width: 1.6),
          ),
          alignment: Alignment.center,
          child: icon == null ? null : Icon(icon, size: 11, color: p.background),
        );

    if (done) {
      return circle(fill: p.textPrimary, icon: Icons.check_rounded);
    }
    if (failed) {
      return Container(
        width: d,
        height: d,
        decoration: BoxDecoration(
          shape: BoxShape.circle,
          border: Border.all(color: p.accent, width: 1.6),
        ),
        alignment: Alignment.center,
        child: Icon(Icons.close_rounded, size: 11, color: p.accent),
      );
    }
    return circle(
      border: doing || awaiting
          ? p.accent
          : p.textMuted.withValues(alpha: skipped ? 0.25 : 0.5),
    );
  }
}

class _MiniTag extends StatelessWidget {
  const _MiniTag({required this.p, required this.text, required this.accent});

  final MobilePalette p;
  final String text;
  final bool accent;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
      decoration: BoxDecoration(
        color: accent
            ? p.accent.withValues(alpha: 0.12)
            : p.innerFieldBackground,
        borderRadius: BorderRadius.circular(999),
      ),
      child: Text(
        text,
        style: TextStyle(
          color: accent ? p.accent : p.textMuted,
          fontSize: 10.5,
          fontWeight: accent ? FontWeight.w600 : FontWeight.w400,
        ),
      ),
    );
  }
}

class _VerdictChip extends StatelessWidget {
  const _VerdictChip({required this.p, required this.verdict});

  final MobilePalette p;
  final String verdict;

  @override
  Widget build(BuildContext context) {
    final (String label, bool warn) = switch (verdict) {
      "met" => ("已达成", false),
      "partial" => ("部分达成", true),
      "failed" => ("没办成", true),
      _ => ("未验收", false),
    };
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
      decoration: BoxDecoration(
        color: warn ? p.accent.withValues(alpha: 0.12) : p.innerFieldBackground,
        borderRadius: BorderRadius.circular(999),
      ),
      child: Text(
        label,
        style: TextStyle(
          color: warn ? p.accent : p.textSecondary,
          fontSize: 11,
          fontWeight: warn ? FontWeight.w600 : FontWeight.w400,
        ),
      ),
    );
  }
}
