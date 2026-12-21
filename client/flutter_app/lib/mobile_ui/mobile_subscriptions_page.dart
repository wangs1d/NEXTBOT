import "dart:async";
import "dart:convert";
import "dart:ui" show ImageFilter;

import "package:flutter/material.dart";
import "package:http/http.dart" as http;

import "../core/config/api_config.dart";
import "../core/services/nb_http.dart";
import "mobile_glass.dart";
import "mobile_page_cache.dart";
import "mobile_theme.dart";

/// 订阅管理页（动态页订阅卡点入）。
///
/// 2026-12-18 用户定调：添加订阅暂不做——右下角「添加订阅」加号按钮及其弹层
/// （跟助手说一句 / 截图识别 / 导入支付宝微信账单）已整体删除，页面只保留
/// 已有订阅的查看与管理。等服务端与交互方案定稿后再恢复添加入口。
///
/// - 简洁：顶部一块玻璃汇总卡，年 / 月 / 周三档折算切换（年付折算进月成本）；
/// - 详细：每条订阅带周期、扣款日、来源徽标、下次扣款日；行内可改续费日、
///   退订、标记误识别；按下次扣款时间近 → 远排；最近导入批次支持整批撤销。
///
/// 黑白配色：复用 [MobilePalette] 双主题，组件底走 [MobileGlassPanel] 磨砂。
class MobileSubscriptionsPage extends StatefulWidget {
  const MobileSubscriptionsPage({super.key, this.client});

  /// 注入 http client（测试用）。
  final http.Client? client;

  @override
  State<MobileSubscriptionsPage> createState() => _MobileSubscriptionsPageState();
}

/// 汇总口径三档：周 / 月 / 年——三个统计窗口的「真实扣款」（2026-12-12 口径改版）。
/// 不再是对月成本的线性折算：每条订阅按续费日 + 周期落进对应窗口累加实扣金额，
/// 年付扣款月不再被摊平吃掉；摊平值（折算平均 ¥/月）降级为比较用辅助行。
enum _PeriodView { weekly, monthly, annual }

class _MobileSubscriptionsPageState extends State<MobileSubscriptionsPage> {
  bool _loading = true;
  String? _error;
  Map<String, dynamic> _sub = const <String, dynamic>{};
  _PeriodView _view = _PeriodView.monthly;
  bool _busy = false;

  /// 当前滑开的订阅 id（左滑露删除钮时记下；同一时刻只开一张）。
  String? _openSwipeId;

  /// 正在删除的订阅 id：确认后到请求返回之间把它藏起来，避免重复点击。
  String? _deletingId;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  /// 订阅缓存按账号分桶：同一台手机换号后绝不能先上屏上一账号的订阅摘要。
  static String _cacheKeyFor(String actor) => "dynamics-subscriptions_$actor";

  Future<void> _load() async {
    final String actor = ApiConfig.effectiveActorId;
    // 缓存先上屏（与目标/资料库页同一套 stale-while-revalidate）：订阅摘要
    // 是高频回看页，上次成功响应直接秒显，网络在后台静默刷新（2026-12-01）。
    final Map<String, dynamic>? cached =
        await MobilePageCache.instance.read(_cacheKeyFor(actor));
    if (!mounted || actor != ApiConfig.effectiveActorId) return;
    if (cached != null && cached["ok"] == true) {
      setState(() {
        _sub = (cached["subscriptions"] as Map<String, dynamic>?) ??
            const <String, dynamic>{};
        _loading = false;
      });
    } else {
      setState(() {
        _loading = _sub.isEmpty;
        _error = null;
      });
    }
    try {
      final Uri uri = Uri.parse(
          "${ApiConfig.httpBase}/api/dynamics/subscriptions?userId=${Uri.encodeQueryComponent(actor)}");
      final http.Response res = await (widget.client ?? NbClient())
          .get(uri)
          .timeout(const Duration(seconds: 20));
      if (res.statusCode != 200) {
        throw Exception("服务端返回 ${res.statusCode}");
      }
      final Map<String, dynamic> body =
          jsonDecode(res.body) as Map<String, dynamic>;
      if (body["ok"] != true) {
        throw Exception(body["error"]?.toString() ?? "未知错误");
      }
      if (!mounted || actor != ApiConfig.effectiveActorId) return;
      MobilePageCache.instance.write(_cacheKeyFor(actor), body);
      setState(() {
        _sub = (body["subscriptions"] as Map<String, dynamic>?) ??
            const <String, dynamic>{};
        _loading = false;
      });
    } catch (e) {
      if (!mounted || actor != ApiConfig.effectiveActorId) return;
      // 已有内容（缓存/上次数据）就保留展示不打断；完全没内容才落错误态
      if (_sub.isEmpty) {
        setState(() {
          _error = e.toString();
          _loading = false;
        });
      }
    }
  }

  List<Map<String, dynamic>> get _items {
    final List<dynamic> raw = (_sub["items"] as List<dynamic>?) ?? const <dynamic>[];
    return raw
        .whereType<Map<String, dynamic>>()
        // 正在删的那条先从列表里摘掉：确认后请求在途时它不该再被点一次
        .where((Map<String, dynamic> it) =>
            _deletingId == null || it["id"]?.toString() != _deletingId)
        .toList(growable: false);
  }

  num get _monthlyTotal => (_sub["monthlyTotal"] as num?) ?? 0;

  /// 当前档对应的服务端窗口 key（week / month / year）。
  String get _windowKey => switch (_view) {
        _PeriodView.weekly => "week",
        _PeriodView.monthly => "month",
        _PeriodView.annual => "year",
      };

  /// 服务端算好的实际扣款窗口（旧服务端没有时为 null，客户端回退折算口径）。
  Map<String, dynamic>? get _windowData {
    final Map<String, dynamic> windows =
        (_sub["windows"] as Map<String, dynamic>?) ?? const <String, dynamic>{};
    return windows[_windowKey] as Map<String, dynamic>?;
  }

  /// 即将扣款（服务端按日期排好的最近 3 笔）。
  List<Map<String, dynamic>> get _upcoming {
    final List<dynamic> raw =
        (_sub["upcoming"] as List<dynamic>?) ?? const <dynamic>[];
    return raw.whereType<Map<String, dynamic>>().toList(growable: false);
  }

  Map<String, dynamic>? get _latestBatch {
    final Object? raw = _sub["latestBatch"];
    return raw is Map<String, dynamic> && raw.isNotEmpty ? raw : null;
  }

  /// 疑似订阅（账单规律检测出的 candidate）：确认弹窗的数据源。
  List<Map<String, dynamic>> get _candidates {
    final List<dynamic> raw =
        (_sub["candidates"] as List<dynamic>?) ?? const <dynamic>[];
    return raw.whereType<Map<String, dynamic>>().toList(growable: false);
  }

  /// 汇总卡主标题：所选窗口的「真实扣款」。
  String get _summaryCaption => switch (_view) {
        _PeriodView.weekly => "本周实际扣款",
        _PeriodView.monthly => "本月实际扣款",
        _PeriodView.annual => "未来一年扣款",
      };

  String get _summarySuffix => switch (_view) {
        _PeriodView.weekly => "本周",
        _PeriodView.monthly => "本月",
        _PeriodView.annual => "未来 12 个月",
      };

  /// 主数字：优先服务端窗口实扣；旧服务端没有 windows 时回退月成本折算（兼容期）。
  String get _totalText {
    final Map<String, dynamic>? w = _windowData;
    if (w != null) return "¥${_fmt((w["total"] as num?) ?? 0)}";
    final num monthly = _monthlyTotal;
    return switch (_view) {
      _PeriodView.weekly => "¥${_fmt(monthly * 7 / 30)}",
      _PeriodView.monthly => "¥${_fmt(monthly)}",
      _PeriodView.annual => "¥${_fmt(monthly * 12)}",
    };
  }

  String get _viewLabel => switch (_view) {
        _PeriodView.weekly => "/ 周",
        _PeriodView.monthly => "/ 月",
        _PeriodView.annual => "/ 年",
      };

  /// 档位 chip 里的小字窗口提示（周/月档解析服务端 label，年档固定）。
  String? get _chipSub {
    final Map<String, dynamic>? w = _windowData;
    return switch (_view) {
      _PeriodView.weekly ||
      _PeriodView.monthly =>
        w == null ? null : _shortRange(w["label"]?.toString() ?? ""),
      _PeriodView.annual => "12个月",
    };
  }

  /// `12月8日 – 12月14日` → `12/8–14`（同月省略后月）；解析失败原样返回。
  static String _shortRange(String label) {
    final RegExpMatch? m = RegExp(
      r"^(\d{1,2})月(\d{1,2})日\s*–\s*(\d{1,2})月(\d{1,2})日$",
    ).firstMatch(label.trim());
    if (m == null) return label;
    final int m1 = int.parse(m.group(1)!);
    final int d1 = int.parse(m.group(2)!);
    final int m2 = int.parse(m.group(3)!);
    final int d2 = int.parse(m.group(4)!);
    return m1 == m2 ? "$m1/$d1–$d2" : "$m1/$d1–$m2/$d2";
  }

  static String _fmt(num v) {
    final double d = v.toDouble();
    if (d == d.roundToDouble()) return d.toStringAsFixed(0);
    return d.toStringAsFixed(2);
  }

  /// `M月d日`（YYYY-MM-DD 输入；坏值原样返回）。
  static String _fmtDate(String? iso) {
    if (iso == null || iso.isEmpty) return "";
    final RegExpMatch? m =
        RegExp(r"^(\d{4})-(\d{2})-(\d{2})").firstMatch(iso.trim());
    if (m == null) return iso;
    return "${int.parse(m.group(2)!)}月${int.parse(m.group(3)!)}日";
  }

  static String _sourceLabel(String? source) => switch (source) {
        "manual" => "手动",
        "csv" => "账单导入",
        "email" => "邮件识别",
        "phone" => "手机识别",
        "chat" => "对话登记",
        "screenshot" => "截图识别",
        _ => "自动识别",
      };

  Future<Map<String, dynamic>> _post(String path, Map<String, dynamic> body,
      {Duration timeout = const Duration(seconds: 20)}) async {
    final http.Response res = await (widget.client ?? NbClient())
        .post(
          Uri.parse("${ApiConfig.httpBase}$path"),
          headers: const <String, String>{"Content-Type": "application/json"},
          body: jsonEncode(body),
          encoding: utf8,
        )
        .timeout(timeout);
    if (res.statusCode != 200) {
      // 服务端把具体原因放在 error 里（如非法输入），原样带给用户
      String message = "服务端返回 ${res.statusCode}";
      try {
        final Object? decoded = jsonDecode(res.body);
        if (decoded is Map<String, dynamic> && decoded["error"] != null) {
          message = decoded["error"].toString();
        }
      } catch (_) {
        /* 非 JSON 响应保持状态码提示 */
      }
      throw Exception(message);
    }
    final Map<String, dynamic> decoded =
        jsonDecode(res.body) as Map<String, dynamic>;
    if (decoded["ok"] != true) {
      throw Exception(decoded["error"]?.toString() ?? "操作失败");
    }
    return decoded;
  }

  Future<void> _run(Future<void> Function() action) async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      await action();
      await _load();
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text("操作失败：${e.toString().replaceFirst("Exception: ", "")}")),
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  // ─── 删除（左滑露钮） ─────────────────────────────────────

  /// 左滑删除整条链路：确认弹窗 → DELETE → 本地立即摘掉（服务端已落盘）。
  ///
  /// 返回 true 表示已删（卡片可以收起/从列表消失）；false = 用户取消或失败，
  /// 滑动组件据此把卡片收回去，避免「看着删了其实没删」。
  Future<bool> _confirmDelete(Map<String, dynamic> item) async {
    final String id = item["id"]?.toString() ?? "";
    if (id.isEmpty || _busy) return false;
    final String merchant = item["merchant"]?.toString() ?? "这条订阅";
    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (BuildContext dialogContext) => AlertDialog(
        title: const Text("删除订阅"),
        content: Text("「$merchant」将从订阅台账里彻底删除，不可恢复。\n"
            "账单里已发生的扣款不受影响。"),
        actions: <Widget>[
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text("取消"),
          ),
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(true),
            style: TextButton.styleFrom(foregroundColor: const Color(0xFFE5484D)),
            child: const Text("删除"),
          ),
        ],
      ),
    );
    if (ok != true || !mounted) return false;

    setState(() {
      _busy = true;
      _deletingId = id;
    });
    try {
      final http.Response res = await (widget.client ?? NbClient())
          .delete(Uri.parse(
              "${ApiConfig.httpBase}/api/dynamics/subscriptions/${Uri.encodeQueryComponent(id)}"
              "?userId=${Uri.encodeQueryComponent(ApiConfig.effectiveActorId)}"))
          .timeout(const Duration(seconds: 20));
      String? error;
      if (res.statusCode != 200) {
        error = "服务端返回 ${res.statusCode}";
        try {
          final Object? decoded = jsonDecode(res.body);
          if (decoded is Map<String, dynamic> && decoded["error"] != null) {
            error = decoded["error"].toString();
          }
        } catch (_) {
          /* 非 JSON 响应保持状态码提示 */
        }
      }
      // 在途期间页面被弹走也不影响：本地数据该摘还是摘，缓存必须同步，
      // 否则返回列表页还会从缓存里看到这条「已删」的订阅。
      _removeSubscriptionLocally(id);
      if (error != null) throw Exception(error);
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text("已删除「$merchant」")),
        );
      }
      // 汇总卡/即将扣款/动态页订阅卡的口径都在服务端算：静默重拉对齐
      // （不 await，失败也不打扰——列表已经删掉了）。
      unawaited(_reloadSummaryQuietly());
      return true;
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
              content: Text(
                  "删除失败：${e.toString().replaceFirst("Exception: ", "")}")),
        );
      }
      return false;
    } finally {
      if (mounted) {
        setState(() {
          _busy = false;
          _deletingId = null;
          if (_openSwipeId == id) _openSwipeId = null;
        });
      }
    }
  }

  /// 本地摘掉一条订阅并同步落盘缓存（下次进页秒显的就是删后的样子）。
  /// 汇总 / 即将扣款 / 窗口实扣都是服务端算的，这里不重算——删成功后由
  /// [_reloadSummaryQuietly] 拉一份新的覆盖，拉失败也不打扰（列表已删掉）。
  void _removeSubscriptionLocally(String id) {
    final List<dynamic> raw = (_sub["items"] as List<dynamic>?) ?? const <dynamic>[];
    final List<Map<String, dynamic>> kept = raw
        .whereType<Map<String, dynamic>>()
        .where((Map<String, dynamic> it) => it["id"]?.toString() != id)
        .toList(growable: false);
    final Map<String, dynamic> next = <String, dynamic>{
      ..._sub,
      "items": kept,
      "count": kept.length,
    };
    MobilePageCache.instance.write(
      _cacheKeyFor(ApiConfig.effectiveActorId),
      <String, dynamic>{
        "ok": true,
        "subscriptions": next,
      },
    );
    if (mounted) setState(() => _sub = next);
  }

  /// 删除后的静默重拉：只更新汇总/窗口/即将扣款等派生数据，失败不弹错
  /// （列表已经删掉了，再弹一个错误条只会让用户以为删失败）。
  Future<void> _reloadSummaryQuietly() async {
    final String actor = ApiConfig.effectiveActorId;
    try {
      final Uri uri = Uri.parse(
          "${ApiConfig.httpBase}/api/dynamics/subscriptions?userId=${Uri.encodeQueryComponent(actor)}");
      final http.Response res = await (widget.client ?? NbClient())
          .get(uri)
          .timeout(const Duration(seconds: 20));
      if (res.statusCode != 200 || !mounted) return;
      final Map<String, dynamic> body =
          jsonDecode(res.body) as Map<String, dynamic>;
      if (body["ok"] != true) return;
      if (actor != ApiConfig.effectiveActorId) return;
      MobilePageCache.instance.write(_cacheKeyFor(actor), body);
      if (!mounted) return;
      setState(() {
        _sub = (body["subscriptions"] as Map<String, dynamic>?) ??
            const <String, dynamic>{};
      });
    } catch (_) {
      // 静默：列表已完成删除，汇总下次进页会重新拉到
    }
  }

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    return Scaffold(
      backgroundColor: p.background,
      appBar: _GlassBar(title: "我的订阅"),
      body: _loading
          ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
          : _error != null
              ? _buildError(p)
              : SafeArea(
                  child: RefreshIndicator(
                    onRefresh: _load,
                    child: ListView(
                      physics: const AlwaysScrollableScrollPhysics(),
                      padding: const EdgeInsets.fromLTRB(16, 12, 16, 96),
                      children: <Widget>[
                        _buildSummary(p),
                        if (_items.isNotEmpty) ...<Widget>[
                          const SizedBox(height: 10),
                          _buildUpcoming(p),
                        ],
                        if (_candidates.isNotEmpty) ...<Widget>[
                          const SizedBox(height: 10),
                          _buildCandidatesBand(p),
                        ],
                        if (_latestBatch != null) ...<Widget>[
                          const SizedBox(height: 10),
                          _buildBatchBar(p),
                        ],
                        const SizedBox(height: 12),
                        if (_items.isEmpty)
                          _buildEmpty(p)
                        else ...<Widget>[
                          _buildListHeader(p),
                          for (final Map<String, dynamic> item in _items)
                            Padding(
                              padding: const EdgeInsets.only(bottom: 8),
                              child: _SwipeToDeleteRow(
                                open: _openSwipeId == item["id"]?.toString(),
                                onOpen: () => setState(
                                    () => _openSwipeId = item["id"]?.toString()),
                                onClose: () {
                                  if (_openSwipeId == item["id"]?.toString()) {
                                    setState(() => _openSwipeId = null);
                                  }
                                },
                                onDelete: () => _confirmDelete(item),
                                child: _SubRow(
                                  item: item,
                                  viewKey: _windowKey,
                                  onEdit: () => _showEditSheet(item),
                                ),
                              ),
                            ),
                        ],
                      ],
                    ),
                  ),
                ),
    );
  }

  Widget _buildError(MobilePalette p) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(32),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(Icons.cloud_off_outlined, size: 40, color: p.textMuted),
            const SizedBox(height: 12),
            Text(
              "订阅获取失败\n请确认已连接服务器(${ApiConfig.httpBase})",
              textAlign: TextAlign.center,
              style: TextStyle(color: p.textSecondary, fontSize: 14),
            ),
            const SizedBox(height: 16),
            OutlinedButton(
                onPressed: () => unawaited(_load()), child: const Text("重试")),
          ],
        ),
      ),
    );
  }

  /// 顶部汇总：所选窗口的真实扣款 + 已扣/待扣拆分 + 摊平参考 + 三档切换。
  /// 主数字语义 = 该窗口内钱包真实被扣走的钱（Copilot 式「已扣 vs 还剩」拆分）。
  Widget _buildSummary(MobilePalette p) {
    final int count = _items.length;
    final Map<String, dynamic>? w = _windowData;
    final bool legacy = w == null; // 旧服务端：没有窗口数据，回退折算口径
    final String windowLabel = w?["label"]?.toString() ?? "";
    final num charged = (w?["charged"] as num?) ?? 0;
    final num upcomingAmt = (w?["upcoming"] as num?) ?? 0;
    final int chargeCount = ((w?["count"] as num?) ?? 0).toInt();
    return MobileGlassPanel(
      radius: BorderRadius.circular(16),
      padding: const EdgeInsets.all(16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Text(
                legacy ? "订阅支出" : _summaryCaption,
                style: TextStyle(color: p.textSecondary, fontSize: 12),
              ),
              if (!legacy && windowLabel.isNotEmpty) ...<Widget>[
                const SizedBox(width: 8),
                Container(
                  padding:
                      const EdgeInsets.symmetric(horizontal: 7, vertical: 1),
                  decoration: BoxDecoration(
                    borderRadius: BorderRadius.circular(7),
                    border: Border.all(color: p.divider),
                  ),
                  child: Text(
                    windowLabel,
                    style: TextStyle(color: p.textMuted, fontSize: 10),
                  ),
                ),
              ],
            ],
          ),
          const SizedBox(height: 6),
          Row(
            crossAxisAlignment: CrossAxisAlignment.baseline,
            textBaseline: TextBaseline.alphabetic,
            children: <Widget>[
              Text(
                _totalText,
                style: TextStyle(
                  color: p.textPrimary,
                  fontSize: 28,
                  fontWeight: FontWeight.w600,
                  letterSpacing: -0.5,
                ),
              ),
              const SizedBox(width: 6),
              Text(
                legacy ? _viewLabel : _summarySuffix,
                style: TextStyle(color: p.textMuted, fontSize: 13),
              ),
              const Spacer(),
              Text(
                legacy ? "$count 项" : "$chargeCount 笔扣款",
                style: TextStyle(color: p.textSecondary, fontSize: 12),
              ),
            ],
          ),
          if (!legacy) ...<Widget>[
            const SizedBox(height: 6),
            Text(
              "已扣 ¥${_fmt(charged)} · 还剩 ¥${_fmt(upcomingAmt)} 未扣",
              style: TextStyle(color: p.textSecondary, fontSize: 11),
            ),
          ],
          const SizedBox(height: 4),
          Text(
            "折算平均 ¥${_fmt(_monthlyTotal)}/月 · 年付已摊进月成本，仅用于比较",
            style: TextStyle(color: p.textMuted, fontSize: 11),
          ),
          const SizedBox(height: 10),
          Row(
            children: <Widget>[
              for (final (_PeriodView view, String label) in const <(_PeriodView, String)>[
                (_PeriodView.weekly, "周"),
                (_PeriodView.monthly, "月"),
                (_PeriodView.annual, "年"),
              ]) ...<Widget>[
                Expanded(
                  child: _PeriodChip(
                    label: label,
                    sub: _view == view ? _chipSub : null,
                    selected: _view == view,
                    onTap: () => setState(() => _view = view),
                  ),
                ),
                if (view != _PeriodView.annual) const SizedBox(width: 8),
              ],
            ],
          ),
        ],
      ),
    );
  }

  /// 「即将扣款」：最近 3 笔倒计时预告（Bobby 式 x 天后；≤3 天反白强调）。
  Widget _buildUpcoming(MobilePalette p) {
    if (_upcoming.isEmpty) return const SizedBox.shrink();
    return MobileGlassPanel(
      radius: BorderRadius.circular(16),
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 4),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Padding(
            padding: const EdgeInsets.only(left: 2, bottom: 2),
            child: Text(
              "即将扣款",
              style: TextStyle(
                color: p.textPrimary,
                fontSize: 13,
                fontWeight: FontWeight.w600,
              ),
            ),
          ),
          for (int i = 0; i < _upcoming.length; i++) ...<Widget>[
            if (i > 0)
              Container(height: 1, color: p.divider),
            _UpcomingRow(item: _upcoming[i]),
          ],
        ],
      ),
    );
  }

  /// 列表小节头：排序说明 + 当前窗口高亮提示。
  Widget _buildListHeader(MobilePalette p) {
    final String hint = switch (_view) {
      _PeriodView.weekly => "高亮行 = 本周内扣款",
      _PeriodView.monthly => "高亮行 = 本月内扣款",
      _PeriodView.annual => "高亮行 = 未来一年内扣款",
    };
    return Padding(
      padding: const EdgeInsets.fromLTRB(4, 0, 4, 8),
      child: Row(
        children: <Widget>[
          Text("全部订阅", style: TextStyle(color: p.textMuted, fontSize: 11)),
          const Spacer(),
          Text(hint, style: TextStyle(color: p.textMuted, fontSize: 11)),
        ],
      ),
    );
  }

  /// 疑似订阅横栏：来自账单规律检测的候选，确认后才进台账。
  Widget _buildCandidatesBand(MobilePalette p) {
    final int count = _candidates.length;
    return MobileGlassPanel(
      radius: BorderRadius.circular(14),
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
      child: Row(
        children: <Widget>[
          Icon(Icons.radar, size: 16, color: p.textMuted),
          const SizedBox(width: 8),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  "发现 $count 个疑似订阅",
                  style: TextStyle(
                    color: p.textPrimary,
                    fontSize: 12,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                const SizedBox(height: 2),
                Text(
                  "来自账单规律识别，确认后计入订阅",
                  style: TextStyle(color: p.textMuted, fontSize: 11),
                ),
              ],
            ),
          ),
          TextButton(
            style: TextButton.styleFrom(
              foregroundColor: p.textPrimary,
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
              minimumSize: Size.zero,
              tapTargetSize: MaterialTapTargetSize.shrinkWrap,
            ),
            onPressed: _busy ? null : _confirmCandidates,
            child: const Text("去确认", style: TextStyle(fontSize: 12)),
          ),
        ],
      ),
    );
  }

  Future<void> _confirmCandidates() async {
    final List<Map<String, dynamic>>? selected = await _showConfirmSheet(
      title: "确认疑似订阅",
      subtitle: "来自自动识别 · 确认后计入订阅台账",
      items: _candidates,
      confirmLabel: "确认所选",
      defaultChecked: (Map<String, dynamic> item) =>
          ((item["occurrences"] as num?) ?? 0).toInt() >= 2,
    );
    if (selected == null) return;
    if (selected.isEmpty) return;
    await _run(() async {
      for (final Map<String, dynamic> item in selected) {
        await _post("/api/dynamics/subscriptions/update", <String, dynamic>{
          "userId": ApiConfig.effectiveActorId,
          "subscriptionId": item["id"]?.toString() ?? "",
          "action": "confirm",
        });
      }
    });
    if (mounted) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text("已确认 ${selected.length} 个订阅")),
      );
    }
  }

  /// 底部弹起的确认弹窗：
  /// 默认按 [defaultChecked] 预勾（存疑项默认不勾），「仅本次」丢弃不导入，
  /// 返回勾选条目；null = 直接关闭。条目原样透传给逐条 confirm。
  Future<List<Map<String, dynamic>>?> _showConfirmSheet({
    required String title,
    required String subtitle,
    required List<Map<String, dynamic>> items,
    required String confirmLabel,
    required bool Function(Map<String, dynamic> item) defaultChecked,
  }) {
    return showModalBottomSheet<List<Map<String, dynamic>>>(
      context: context,
      isScrollControlled: true,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(20)),
      ),
      builder: (BuildContext sheetContext) {
        final MobilePalette sp = MobileTheme.of(sheetContext);
        final List<bool> checked = <bool>[
          for (final Map<String, dynamic> item in items) defaultChecked(item),
        ];
        return StatefulBuilder(
          builder: (BuildContext innerContext, void Function(void Function()) setSheet) {
            final int selectedCount = checked.where((bool v) => v).length;
            final bool ready = selectedCount > 0;
            return SafeArea(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(20, 16, 20, 16),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: <Widget>[
                    Row(
                      children: <Widget>[
                        Expanded(
                          child: Text(
                            title,
                            style: TextStyle(
                              color: sp.textPrimary,
                              fontSize: 16,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ),
                        TextButton(
                          onPressed: () => Navigator.of(sheetContext).pop(null),
                          child: Text("关闭",
                              style: TextStyle(
                                  color: sp.textMuted, fontSize: 12)),
                        ),
                      ],
                    ),
                    Align(
                      alignment: Alignment.centerLeft,
                      child: Text(
                        subtitle,
                        style: TextStyle(color: sp.textMuted, fontSize: 11),
                      ),
                    ),
                    const SizedBox(height: 8),
                    ConstrainedBox(
                      constraints: const BoxConstraints(maxHeight: 320),
                      child: ListView.builder(
                        shrinkWrap: true,
                        itemCount: items.length,
                        itemBuilder: (BuildContext innerContext, int index) {
                          final Map<String, dynamic> item = items[index];
                          final num amount = (item["amount"] as num?) ?? 0;
                          final String period =
                              item["period"]?.toString() ?? "${item["periodDays"] ?? ""}天";
                          final String extra = switch (item["origin"]?.toString() ?? "ledger") {
                            // 邮箱收据 / 手机短信后台自动发现：只有「命中几笔」，不是规律期数
                            "email" => "邮箱收据自动发现",
                            "phone" => "短信自动发现",
                            _ => (item["tentative"] as bool?) == true
                                ? "仅 2 笔扣款，周期待确认"
                                : (item["occurrences"] != null
                                    ? "识别自 ${(item["occurrences"] as num?)?.toInt()} 期规律扣款"
                                    : ""),
                          };
                          return CheckboxListTile(
                            value: checked[index],
                            onChanged: (bool? v) =>
                                setSheet(() => checked[index] = v ?? false),
                            controlAffinity: ListTileControlAffinity.leading,
                            contentPadding: EdgeInsets.zero,
                            dense: true,
                            title: Text(
                              item["merchant"]?.toString() ?? "",
                              style: TextStyle(
                                color: sp.textPrimary,
                                fontSize: 13,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                            subtitle: Text(
                              <String>[
                                "每$period",
                                if (extra.isNotEmpty) extra,
                              ].join(" · "),
                              style: TextStyle(
                                color: checked[index]
                                    ? sp.textMuted
                                    : sp.textMuted.withValues(alpha: 0.7),
                                fontSize: 11,
                              ),
                            ),
                            secondary: Text(
                              "¥${_fmt(amount)}",
                              style: TextStyle(
                                color: sp.textPrimary,
                                fontSize: 13,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                          );
                        },
                      ),
                    ),
                    const SizedBox(height: 10),
                    Row(
                      children: <Widget>[
                        Expanded(
                          child: OutlinedButton(
                            onPressed: () =>
                                Navigator.of(sheetContext).pop(<Map<String, dynamic>>[]),
                            child: Text("仅本次",
                                style: TextStyle(
                                    color: sp.textSecondary, fontSize: 13)),
                          ),
                        ),
                        const SizedBox(width: 10),
                        Expanded(
                          flex: 2,
                          child: FilledButton(
                            style: FilledButton.styleFrom(
                              backgroundColor: sp.accent,
                              foregroundColor: sp.onAccent,
                            ),
                            onPressed: !ready
                                ? null
                                : () => Navigator.of(sheetContext)
                                    .pop(<Map<String, dynamic>>[
                                  for (int i = 0; i < items.length; i++)
                                    if (checked[i]) items[i],
                                ]),
                            child: Text("$confirmLabel $selectedCount 个",
                                style: const TextStyle(fontSize: 13)),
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
      },
    );
  }

  /// 最近导入批次条：一键整批撤销（误导入的后悔药）。
  Widget _buildBatchBar(MobilePalette p) {    final Map<String, dynamic> batch = _latestBatch!;
    final int count = ((batch["count"] as num?) ?? 0).toInt();
    return MobileGlassPanel(
      radius: BorderRadius.circular(14),
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
      child: Row(
        children: <Widget>[
          Icon(Icons.history, size: 16, color: p.textMuted),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              "最近导入 $count 项",
              style: TextStyle(color: p.textSecondary, fontSize: 12),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          ),
          TextButton(
            style: TextButton.styleFrom(
              foregroundColor: p.textPrimary,
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
              minimumSize: Size.zero,
              tapTargetSize: MaterialTapTargetSize.shrinkWrap,
            ),
            onPressed:
                _busy ? null : () => _undoBatch(batch["batchId"]?.toString() ?? ""),
            child: const Text("撤销批次", style: TextStyle(fontSize: 12)),
          ),
        ],
      ),
    );
  }

  Future<void> _undoBatch(String batchId) async {
    if (batchId.isEmpty) return;
    await _run(() => _post("/api/dynamics/subscriptions/batch/undo",
        <String, dynamic>{"userId": ApiConfig.effectiveActorId, "batchId": batchId}));
    if (mounted) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text("已撤销该批次导入")),
      );
    }
  }

  Widget _buildEmpty(MobilePalette p) {
    return MobileGlassPanel(
      radius: BorderRadius.circular(16),
      padding: const EdgeInsets.fromLTRB(20, 28, 20, 24),
      child: Column(
        children: <Widget>[
          Icon(Icons.receipt_long_outlined, size: 40, color: p.textMuted),
          const SizedBox(height: 12),
          Text(
            "还没有发现订阅",
            textAlign: TextAlign.center,
            style: TextStyle(color: p.textSecondary, fontSize: 13, height: 1.6),
          ),
        ],
      ),
    );
  }

  // ─── 行内编辑（改续费日 / 退订 / 误识别） ──────────────────

  Future<void> _showEditSheet(Map<String, dynamic> item) async {
    final MobilePalette p = MobileTheme.of(context);
    final String id = item["id"]?.toString() ?? "";
    final String merchant = item["merchant"]?.toString() ?? "";
    await showModalBottomSheet<void>(
      context: context,
      builder: (BuildContext sheetContext) {
        return SafeArea(
          child: Padding(
            padding: EdgeInsets.only(
              bottom: MediaQuery.of(sheetContext).viewInsets.bottom,
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: <Widget>[
                Padding(
                  padding: const EdgeInsets.fromLTRB(20, 18, 20, 6),
                  child: Text(
                    merchant,
                    style: TextStyle(
                      color: p.textPrimary,
                      fontSize: 16,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
                _SheetAction(
                  icon: Icons.event_outlined,
                  label: "修改下次扣款日",
                  onTap: () async {
                    final DateTime? picked = await showDatePicker(
                      context: sheetContext,
                      initialDate: DateTime.now().add(const Duration(days: 30)),
                      firstDate: DateTime(2020),
                      lastDate: DateTime(2100),
                    );
                    if (picked == null) return;
                    final String iso =
                        "${picked.year}-${picked.month.toString().padLeft(2, "0")}-${picked.day.toString().padLeft(2, "0")}";
                    if (!sheetContext.mounted) return;
                    Navigator.of(sheetContext).pop();
                    await _run(() => _post("/api/dynamics/subscriptions/update",
                        <String, dynamic>{
                          "userId": ApiConfig.effectiveActorId,
                          "subscriptionId": id,
                          "action": "set_renewal",
                          "nextRenewalDate": iso,
                        }));
                  },
                ),
                _SheetAction(
                  icon: Icons.money_off_outlined,
                  label: "已退订",
                  onTap: () {
                    Navigator.of(sheetContext).pop();
                    _run(() => _post("/api/dynamics/subscriptions/update",
                        <String, dynamic>{
                          "userId": ApiConfig.effectiveActorId,
                          "subscriptionId": id,
                          "action": "cancel",
                        }));
                  },
                ),
                _SheetAction(
                  icon: Icons.visibility_off_outlined,
                  label: "这不是订阅（标记误识别）",
                  onTap: () {
                    Navigator.of(sheetContext).pop();
                    _run(() => _post("/api/dynamics/subscriptions/update",
                        <String, dynamic>{
                          "userId": ApiConfig.effectiveActorId,
                          "subscriptionId": id,
                          "action": "ignore",
                        }));
                  },
                ),
                SizedBox(height: MediaQuery.of(sheetContext).padding.bottom + 8),
              ],
            ),
          ),
        );
      },
    );
  }
}

// ─── 部件 ──────────────────────────────────────────────────────

/// 玻璃 AppBar：与动态页同款磨砂底，只保留标题。
class _GlassBar extends StatelessWidget implements PreferredSizeWidget {
  const _GlassBar({required this.title});

  final String title;

  @override
  Size get preferredSize => const Size.fromHeight(kToolbarHeight);

  @override
  Widget build(BuildContext context) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final MobilePalette p = MobileTheme.of(context);
    return AppBar(
      backgroundColor: Colors.transparent,
      foregroundColor: p.textPrimary,
      elevation: 0,
      scrolledUnderElevation: 0,
      surfaceTintColor: Colors.transparent,
      centerTitle: true,
      title: Text(title),
      flexibleSpace: ClipRect(
        child: BackdropFilter(
          filter: ImageFilter.blur(sigmaX: 26, sigmaY: 26),
          child: Container(
            decoration: BoxDecoration(
              color: dark
                  ? Colors.white.withValues(alpha: 0.075)
                  : Colors.white.withValues(alpha: 0.72),
              border: Border(
                bottom: BorderSide(
                  color: dark
                      ? Colors.white.withValues(alpha: 0.10)
                      : Colors.black.withValues(alpha: 0.055),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// 年/月/周切换片：选中的反白（黑底白字 / 白底黑字），黑白两主题对称。
/// [sub] 是选中级的小字窗口提示（如 12/8–14、12月、12个月）。
class _PeriodChip extends StatelessWidget {
  const _PeriodChip({
    required this.label,
    required this.selected,
    required this.onTap,
    this.sub,
  });

  final String label;
  final String? sub;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final bool hasSub = selected && (sub?.isNotEmpty ?? false);
    return Material(
      color: Colors.transparent,
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(10),
        child: AnimatedContainer(
          duration: const Duration(milliseconds: 160),
          height: 32,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: selected ? p.accent : Colors.transparent,
            borderRadius: BorderRadius.circular(10),
            border: Border.all(
              color: selected ? p.accent : p.divider,
            ),
          ),
          child: Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: <Widget>[
              Text(
                label,
                style: TextStyle(
                  color: selected ? p.onAccent : p.textSecondary,
                  fontSize: 12,
                  fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                ),
              ),
              if (hasSub) ...<Widget>[
                const SizedBox(width: 4),
                Text(
                  sub!,
                  style: TextStyle(
                    color: selected
                        ? p.onAccent.withValues(alpha: 0.65)
                        : p.textSecondary,
                    fontSize: 10,
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

/// 左滑删除（2026-12-12 改为随行滑入式 / drawer 式，主流列表交互）：
/// 删除钮与卡片是**同一个滑动单元**——整行（卡片 + 右端红色删除段）跟随手势
/// 一起左移，删除钮从右边缘随卡片一同滑入，而不是固定垫在卡片底下被「揭」
/// 出来。滑开后视觉上就是「同一张卡，右端一小段变成删除按钮」。
/// 不做整卡滑走（Dismissible）：订阅金额/日期是用户要反复看的，
/// 误滑一下不该直接消失；点删除钮仍走确认弹窗 + 服务端删除。
class _SwipeToDeleteRow extends StatefulWidget {
  const _SwipeToDeleteRow({
    required this.open,
    required this.onOpen,
    required this.onClose,
    required this.onDelete,
    required this.child,
  });

  final bool open;
  final VoidCallback onOpen;
  final VoidCallback onClose;

  /// 返回 true = 已删除（不再复位，由列表移除该行）。
  final Future<bool> Function() onDelete;
  final Widget child;

  /// 露出的删除钮可见宽度（整行左移上限；左边缘另有 14px 压进卡片圆角下面）。
  static const double actionWidth = 76;

  /// 卡片圆角半径：删除钮左端要压进这个宽度，滑开时卡片右角正好落在红色
  /// 背景上，两段看起来是同一张卡。
  static const double _cardRadius = 14;

  @override
  State<_SwipeToDeleteRow> createState() => _SwipeToDeleteRowState();
}

class _SwipeToDeleteRowState extends State<_SwipeToDeleteRow>
    with SingleTickerProviderStateMixin {
  late final AnimationController _ctrl = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 180),
    value: widget.open ? 1.0 : 0.0,
  );
  bool _dragging = false;
  bool _deleting = false;

  double get _dx => -_SwipeToDeleteRow.actionWidth * _ctrl.value;

  @override
  void didUpdateWidget(covariant _SwipeToDeleteRow oldWidget) {
    super.didUpdateWidget(oldWidget);
    // 页级单开：另一张卡被滑开时本卡收到 open=false，动画收回。
    if (!widget.open && oldWidget.open && !_dragging) _ctrl.reverse();
  }

  @override
  void dispose() {
    _ctrl.dispose();
    super.dispose();
  }

  void _onDragUpdate(DragUpdateDetails d) {
    _dragging = true;
    _ctrl.value = (_ctrl.value - d.delta.dx / _SwipeToDeleteRow.actionWidth)
        .clamp(0.0, 1.0);
  }

  void _onDragEnd(DragEndDetails d) {
    _dragging = false;
    final bool fastOpen = d.velocity.pixelsPerSecond.dx < -400;
    if (_ctrl.value > 0.45 || fastOpen) {
      widget.onOpen();
      _ctrl.forward();
    } else {
      widget.onClose();
      _ctrl.reverse();
    }
  }

  Future<void> _handleDeleteTap() async {
    if (_deleting) return;
    setState(() => _deleting = true);
    final bool deleted = await widget.onDelete();
    if (!mounted) return;
    setState(() => _deleting = false);
    // 未删（取消确认 / 接口失败）：收起滑动态返回原样；已删交给列表移除。
    if (!deleted) _ctrl.reverse();
  }

  @override
  Widget build(BuildContext context) {
    return LayoutBuilder(
      builder: (BuildContext context, BoxConstraints constraints) {
        final double rowWidth = constraints.maxWidth;
        return ClipRect(
          // 整个滑动单元（卡片 + 删除段）一起平移，ClipRect 负责裁掉行外溢出：
          // 收起时删除段藏在行右边界之外，滑开时正好移进行内。
          child: AnimatedBuilder(
            animation: _ctrl,
            builder: (BuildContext context, Widget? child) =>
                Transform.translate(offset: Offset(_dx, 0), child: child),
            child: Stack(
              clipBehavior: Clip.none,
              children: <Widget>[
                // 删除段：与卡片同层，随卡片一起从右侧滑入（不是固定垫底）。
                // 左边缘压进卡片圆角下方 14px：滑开后卡片右角的透明圆弧正好
                // 露出底下的红色，两段拼成一张圆角完整的卡。
                Positioned(
                  right: -_SwipeToDeleteRow.actionWidth,
                  top: 0,
                  bottom: 0,
                  width: _SwipeToDeleteRow.actionWidth + _SwipeToDeleteRow._cardRadius,
                  child: GestureDetector(
                    behavior: HitTestBehavior.opaque,
                    onTap: _handleDeleteTap,
                    child: Container(
                      decoration: const BoxDecoration(
                        color: Color(0xFFE5484D),
                        borderRadius: BorderRadius.horizontal(
                          right: Radius.circular(_SwipeToDeleteRow._cardRadius),
                        ),
                      ),
                      alignment: Alignment.center,
                      child: _deleting
                          ? const SizedBox(
                              width: 18,
                              height: 18,
                              child: CircularProgressIndicator(
                                strokeWidth: 2,
                                valueColor:
                                    AlwaysStoppedAnimation<Color>(Colors.white),
                              ),
                            )
                          : const Column(
                              mainAxisAlignment: MainAxisAlignment.center,
                              children: <Widget>[
                                Icon(Icons.delete_outline_rounded,
                                    color: Colors.white, size: 22),
                                SizedBox(height: 2),
                                Text(
                                  "删除",
                                  style: TextStyle(
                                      color: Colors.white, fontSize: 11),
                                ),
                              ],
                            ),
                    ),
                  ),
                ),
                // 卡片本体：跟随手势整体左移，删除段跟着一起从右侧进来。
                SizedBox(
                  width: rowWidth,
                  child: GestureDetector(
                    onHorizontalDragStart: (_) => setState(() => _dragging = true),
                    onHorizontalDragUpdate: _onDragUpdate,
                    onHorizontalDragEnd: _onDragEnd,
                    onHorizontalDragCancel: () =>
                        setState(() => _dragging = false),
                    // 滑开态下点卡片本体 = 收起（不能顺手把编辑面板也弹出来）
                    onTap: () {
                      if (_ctrl.value > 0) {
                        widget.onClose();
                        _ctrl.reverse();
                      }
                    },
                    child: widget.child,
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
  }
}

/// 一条订阅：首字头像 + 名称/徽标 + 金额；第二行按当前窗口给倒计时标签。
/// 不在当前窗口的行降透明度（周档一眼看出「本周只剩这笔」），点按弹编辑面板。
class _SubRow extends StatelessWidget {
  const _SubRow({
    required this.item,
    required this.viewKey,
    required this.onEdit,
  });

  final Map<String, dynamic> item;

  /// 当前汇总档的窗口 key（week/month/year），决定高亮与标签形态。
  final String viewKey;
  final VoidCallback onEdit;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final String merchant = item["merchant"]?.toString() ?? "未知商户";
    final String period = item["period"]?.toString() ?? "";
    final String source = _MobileSubscriptionsPageState._sourceLabel(
      item["source"]?.toString(),
    );
    final String nextDate = _MobileSubscriptionsPageState._fmtDate(
      item["nextRenewalDate"]?.toString(),
    );
    final num amount = (item["amount"] as num?) ?? 0;
    final num monthly = (item["monthlyCost"] as num?) ?? amount;
    final bool inWindow =
        ((item["inWindow"] as Map<String, dynamic>?)?[viewKey]) == true;
    final int? days = (item["daysUntilNext"] as num?)?.toInt();
    final String initial = merchant.characters.first.toUpperCase();
    final bool dimmed = !inWindow;

    // 行内标签：窗口内 = 反白倒计时 pill；窗口外/无日期 = 常规灰字。
    final String pillText = days == null
        ? (nextDate.isEmpty ? "待确认" : "$nextDate 扣款")
        : days <= 0
            ? "今天扣款 ¥${_MobileSubscriptionsPageState._fmt(amount)}"
            : "$days 天后 · $nextDate ¥${_MobileSubscriptionsPageState._fmt(amount)}";
    final String plainText = <String>[
      if (period.isNotEmpty) "每$period",
      source,
      if (nextDate.isNotEmpty) (days == null ? nextDate : "$days 天后 · $nextDate"),
    ].join(" · ");

    return Material(
      color: Colors.transparent,
      child: Opacity(
        opacity: dimmed ? 0.42 : 1,
        child: MobileGlassPanel(
          radius: BorderRadius.circular(14),
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
          child: InkWell(
            onTap: onEdit,
            borderRadius: BorderRadius.circular(14),
            child: Column(
              children: <Widget>[
                Row(
                  children: <Widget>[
                    Container(
                      width: 34,
                      height: 34,
                      alignment: Alignment.center,
                      decoration: BoxDecoration(
                        color: p.innerFieldBackground,
                        borderRadius: BorderRadius.circular(10),
                      ),
                      child: Text(
                        initial,
                        style: TextStyle(
                          color: p.textPrimary,
                          fontSize: 14,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Text(
                        merchant,
                        style: TextStyle(
                          color: p.textPrimary,
                          fontSize: 14,
                          fontWeight: FontWeight.w600,
                        ),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    if (period == "年" || period == "季" || period == "周") ...<Widget>[
                      const SizedBox(width: 6),
                      Container(
                        padding: const EdgeInsets.symmetric(
                            horizontal: 6, vertical: 1),
                        decoration: BoxDecoration(
                          borderRadius: BorderRadius.circular(6),
                          border: Border.all(color: p.divider),
                        ),
                        child: Text(
                          period,
                          style: TextStyle(color: p.textMuted, fontSize: 9),
                        ),
                      ),
                    ],
                    const SizedBox(width: 8),
                    Text(
                      "¥${_MobileSubscriptionsPageState._fmt(amount)}",
                      style: TextStyle(
                        color: p.textPrimary,
                        fontSize: 14,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                Row(
                  children: <Widget>[
                    const SizedBox(width: 44),
                    if (!dimmed && days != null)
                      Container(
                        padding: const EdgeInsets.symmetric(
                            horizontal: 8, vertical: 2.5),
                        decoration: BoxDecoration(
                          color: p.accent,
                          borderRadius: BorderRadius.circular(7),
                        ),
                        child: Text(
                          pillText,
                          style: TextStyle(
                            color: p.onAccent,
                            fontSize: 10,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      )
                    else
                      Expanded(
                        child: Text(
                          plainText,
                          style: TextStyle(color: p.textMuted, fontSize: 11),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                    if (!dimmed && days != null) ...<Widget>[
                      const SizedBox(width: 8),
                      Text(
                        period.isNotEmpty ? "每$period · $source" : source,
                        style: TextStyle(color: p.textMuted, fontSize: 11),
                      ),
                    ],
                    const Spacer(),
                    if (monthly > 0 && monthly != amount)
                      Text(
                        "≈¥${_MobileSubscriptionsPageState._fmt(monthly)}/月",
                        style: TextStyle(color: p.textMuted, fontSize: 10),
                      ),
                  ],
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// 「即将扣款」一行：x 天后倒计时片（≤3 天反白）+ 商户 + 日期 + 金额。
class _UpcomingRow extends StatelessWidget {
  const _UpcomingRow({required this.item});

  final Map<String, dynamic> item;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final String merchant = item["merchant"]?.toString() ?? "";
    final num amount = (item["amount"] as num?) ?? 0;
    final int? days = (item["daysUntil"] as num?)?.toInt();
    final String date = _MobileSubscriptionsPageState._fmtDate(
      item["date"]?.toString(),
    );
    final bool urgent = days != null && days <= 3;
    final String daysText = days == null
        ? ""
        : days <= 0 ? "今天" : "$days 天后";
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 8),
      child: Row(
        children: <Widget>[
          Container(
            width: 52,
            alignment: Alignment.center,
            padding: const EdgeInsets.symmetric(vertical: 5),
            decoration: BoxDecoration(
              color: urgent ? p.accent : Colors.transparent,
              borderRadius: BorderRadius.circular(8),
              border: urgent ? null : Border.all(color: p.divider),
            ),
            child: Text(
              daysText,
              style: TextStyle(
                color: urgent ? p.onAccent : p.textSecondary,
                fontSize: 12,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  merchant,
                  style: TextStyle(
                    color: p.textPrimary,
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                  ),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
                if (date.isNotEmpty) ...<Widget>[
                  const SizedBox(height: 2),
                  Text(
                    date,
                    style: TextStyle(color: p.textMuted, fontSize: 10),
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(width: 10),
          Text(
            "¥${_MobileSubscriptionsPageState._fmt(amount)}",
            style: TextStyle(
              color: p.textPrimary,
              fontSize: 14,
              fontWeight: FontWeight.w600,
            ),
          ),
        ],
      ),
    );
  }
}

/// 编辑面板里的一个动作行。
class _SheetAction extends StatelessWidget {
  const _SheetAction({required this.icon, required this.label, required this.onTap});

  final IconData icon;
  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    return ListTile(
      leading: Icon(icon, size: 20, color: p.textSecondary),
      title: Text(
        label,
        style: TextStyle(color: p.textPrimary, fontSize: 14),
      ),
      onTap: onTap,
    );
  }
}

