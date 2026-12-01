import "dart:async";
import "dart:convert";
import "dart:io" show File;
import "dart:ui" show ImageFilter;

import "package:file_picker/file_picker.dart";
import "package:flutter/material.dart";
import "package:http/http.dart" as http;

import "../core/config/api_config.dart";
import "../core/services/model_api_tester.dart" show MailWatchApi;
import "../core/services/nb_http.dart";
import "mobile_glass.dart";
import "mobile_page_cache.dart";
import "mobile_theme.dart";

/// 订阅管理页（动态页订阅卡点入）。
///
/// - 简洁：顶部一块玻璃汇总卡，年 / 月 / 周三档折算切换（年付折算进月成本）；
/// - 详细：每条订阅带周期、扣款日、来源徽标（自动识别/手动/账单导入/邮件识别）、
///   下次扣款日；行内可改续费日、退订、标记误识别；
/// - 直观：按下次扣款时间近 → 远排；最近导入批次一条横栏，支持整批撤销。
///
/// 黑白配色：复用 [MobilePalette] 双主题，组件底走 [MobileGlassPanel] 磨砂。
class MobileSubscriptionsPage extends StatefulWidget {
  const MobileSubscriptionsPage({super.key, this.client});

  /// 注入 http client（测试用）。
  final http.Client? client;

  @override
  State<MobileSubscriptionsPage> createState() => _MobileSubscriptionsPageState();
}

/// 汇总口径三档：周 / 月 / 年（全部由月成本折算，年付订阅自动摊平）。
enum _PeriodView { weekly, monthly, annual }

class _MobileSubscriptionsPageState extends State<MobileSubscriptionsPage> {
  bool _loading = true;
  String? _error;
  Map<String, dynamic> _sub = const <String, dynamic>{};
  _PeriodView _view = _PeriodView.monthly;
  bool _busy = false;

  /// 邮箱是否已连接（能力接入页的 MailWatch 状态）：
  /// 连接了才显示「邮箱已连接」徽标——订阅会随邮件扫描自动发现。
  bool _mailConnected = false;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
    unawaited(_probeMail());
  }

  Future<void> _probeMail() async {
    try {
      final Map<String, dynamic> res = await MailWatchApi.status();
      if (!mounted) return;
      // 多租户改造后响应为 { ok, actorId, status: {...} }，running 在内层
      final Object? inner = res["status"];
      final Map<String, dynamic> status =
          inner is Map<String, dynamic> ? inner : res;
      setState(() => _mailConnected = status["running"] == true);
    } catch (_) {
      // 邮箱状态拿不到不阻塞订阅页——徽标只是提示，不是功能开关
    }
  }

  Future<void> _load() async {
    // 缓存先上屏（与目标/资料库页同一套 stale-while-revalidate）：订阅摘要
    // 是高频回看页，上次成功响应直接秒显，网络在后台静默刷新（2026-12-01）。
    final Map<String, dynamic>? cached =
        await MobilePageCache.instance.read("dynamics-subscriptions");
    if (!mounted) return;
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
          "${ApiConfig.httpBase}/api/dynamics/subscriptions?userId=${Uri.encodeQueryComponent(ApiConfig.effectiveActorId)}");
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
      if (!mounted) return;
      MobilePageCache.instance.write("dynamics-subscriptions", body);
      setState(() {
        _sub = (body["subscriptions"] as Map<String, dynamic>?) ??
            const <String, dynamic>{};
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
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
    return raw.whereType<Map<String, dynamic>>().toList(growable: false);
  }

  num get _monthlyTotal => (_sub["monthlyTotal"] as num?) ?? 0;

  Map<String, dynamic>? get _latestBatch {
    final Object? raw = _sub["latestBatch"];
    return raw is Map<String, dynamic> && raw.isNotEmpty ? raw : null;
  }

  /// 疑似订阅（邮箱/账单规律检测出的 candidate）：确认弹窗的数据源。
  List<Map<String, dynamic>> get _candidates {
    final List<dynamic> raw =
        (_sub["candidates"] as List<dynamic>?) ?? const <dynamic>[];
    return raw.whereType<Map<String, dynamic>>().toList(growable: false);
  }

  String get _totalText {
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
        _ => "自动识别",
      };

  Future<void> _post(String path, Map<String, dynamic> body) async {
    final http.Response res = await (widget.client ?? NbClient())
        .post(
          Uri.parse("${ApiConfig.httpBase}$path"),
          headers: const <String, String>{"Content-Type": "application/json"},
          body: jsonEncode(body),
          encoding: utf8,
        )
        .timeout(const Duration(seconds: 20));
    if (res.statusCode != 200) {
      throw Exception("服务端返回 ${res.statusCode}");
    }
    final Map<String, dynamic> decoded =
        jsonDecode(res.body) as Map<String, dynamic>;
    if (decoded["ok"] != true) {
      throw Exception(decoded["error"]?.toString() ?? "操作失败");
    }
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

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    return Scaffold(
      backgroundColor: p.background,
      appBar: _GlassBar(
        title: "我的订阅",
        onAdd: _showAddSheet,
        onImport: _importCsv,
      ),
      body: _loading
          ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
          : _error != null
              ? _buildError(p)
              : Stack(
                  children: <Widget>[
                    Positioned.fill(child: MobileGlassHalo(dark: dark)),
                    SafeArea(
                      child: RefreshIndicator(
                        onRefresh: _load,
                        child: ListView(
                          physics: const AlwaysScrollableScrollPhysics(),
                          padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
                          children: <Widget>[
                            _buildSummary(p),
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
                            else
                              for (final Map<String, dynamic> item in _items)
                                Padding(
                                  padding: const EdgeInsets.only(bottom: 8),
                                  child: _SubRow(
                                    item: item,
                                    onEdit: () => _showEditSheet(item),
                                  ),
                                ),
                          ],
                        ),
                      ),
                    ),
                  ],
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

  /// 顶部汇总：本月订阅支出 + 年/月/周切换 + 订阅数。
  Widget _buildSummary(MobilePalette p) {
    final int count = _items.length;
    return MobileGlassPanel(
      radius: BorderRadius.circular(16),
      padding: const EdgeInsets.all(16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            "订阅支出",
            style: TextStyle(color: p.textSecondary, fontSize: 12),
          ),
          if (_mailConnected) ...<Widget>[
            const SizedBox(height: 4),
            Align(
              alignment: Alignment.centerLeft,
              child: Container(
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                decoration: BoxDecoration(
                  borderRadius: BorderRadius.circular(7),
                  border: Border.all(color: p.divider),
                ),
                child: Text(
                  "邮箱已连接 · 会自动发现订阅",
                  style: TextStyle(color: p.textMuted, fontSize: 10),
                ),
              ),
            ),
          ],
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
                _viewLabel,
                style: TextStyle(color: p.textMuted, fontSize: 13),
              ),
              const Spacer(),
              Text(
                "$count 项",
                style: TextStyle(color: p.textSecondary, fontSize: 12),
              ),
            ],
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

  /// 疑似订阅横栏：来自邮箱/账单规律检测的候选，确认后才进台账。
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
                  "来自邮箱/账单自动识别，确认后计入订阅",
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

  /// 「导入账单」：选支付宝/微信导出的 CSV → 解析 → 确认弹窗 → 入库。
  Future<void> _importCsv() async {
    final FilePickerResult? picked = await FilePicker.platform.pickFiles(
      type: FileType.custom,
      allowedExtensions: const <String>["csv"],
      withData: true,
    );
    if (picked == null || picked.files.isEmpty) return;
    final PlatformFile file = picked.files.first;
    setState(() => _busy = true);
    try {
      String base64;
      if (file.bytes != null) {
        base64 = base64Encode(file.bytes!);
      } else if (file.path != null) {
        base64 = base64Encode(await File(file.path!).readAsBytes());
      } else {
        return;
      }
      final http.Response res = await (widget.client ?? NbClient())
          .post(
            Uri.parse(
                "${ApiConfig.httpBase}/api/dynamics/subscriptions/parse-csv"),
            headers: const <String, String>{"Content-Type": "application/json"},
            body: jsonEncode(<String, dynamic>{
              "userId": ApiConfig.effectiveActorId,
              "filename": file.name,
              "base64": base64,
            }),
            encoding: utf8,
          )
          .timeout(const Duration(seconds: 30));
      final Map<String, dynamic> decoded =
          jsonDecode(res.body) as Map<String, dynamic>;
      if (decoded["ok"] != true) {
        throw Exception(decoded["error"]?.toString() ?? "解析失败");
      }
      final List<dynamic> rawSuggestions =
          (decoded["suggestions"] as List<dynamic>?) ?? const <dynamic>[];
      final List<Map<String, dynamic>> suggestions =
          rawSuggestions.whereType<Map<String, dynamic>>().toList();
      if (!mounted) return;
      if (suggestions.isEmpty) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text("账单里没发现规律扣款，暂无可导入的订阅")),
        );
        return;
      }
      final String platformLabel = switch (decoded["platform"]?.toString()) {
        "wechat" => "微信",
        "alipay" => "支付宝",
        _ => "账单",
      };
      final int readCount = ((decoded["transactionsCount"] as num?) ?? 0).toInt();
      final List<Map<String, dynamic>>? selected = await _showConfirmSheet(
        title: "发现 ${suggestions.length} 个订阅",
        subtitle: "来自$platformLabel账单解析 · 读了 $readCount 笔支出",
        items: suggestions,
        confirmLabel: "导入所选",
        defaultChecked: (Map<String, dynamic> item) =>
            (item["tentative"] as bool?) != true,
      );
      if (selected == null || selected.isEmpty) return;
      await _post("/api/dynamics/subscriptions/import", <String, dynamic>{
        "userId": ApiConfig.effectiveActorId,
        "source": "csv",
        "items": selected,
      });
      await _load();
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text("已导入 ${selected.length} 个订阅")),
        );
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
              content:
                  Text("导入失败：${e.toString().replaceFirst("Exception: ", "")}")),
        );
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  /// 底部弹起的导入/确认弹窗（设计稿③）：
  /// 默认按 [defaultChecked] 预勾（存疑项默认不勾），「仅本次」丢弃不导入，
  /// 返回勾选条目；null = 直接关闭。条目原样透传给 /import 或逐条 confirm。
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
                          final String extra = switch (item["source"]?.toString() ?? "") {
                            "candidate" =>
                              "识别自 ${(item["occurrences"] as num?)?.toInt() ?? 0} 期规律扣款",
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
                            onPressed: selectedCount == 0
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
          Icon(Icons.autorenew_outlined, size: 40, color: p.textMuted),
          const SizedBox(height: 12),
          Text(
            "还没有订阅记录\n连接邮箱（能力接入）可自动发现订阅，\n也可以手动添加或导入账单文件",
            textAlign: TextAlign.center,
            style: TextStyle(color: p.textSecondary, fontSize: 13, height: 1.6),
          ),
          const SizedBox(height: 16),
          FilledButton(
            style: FilledButton.styleFrom(
              backgroundColor: p.accent,
              foregroundColor: p.onAccent,
            ),
            onPressed: _busy ? null : _showAddSheet,
            child: const Text("手动添加订阅"),
          ),
        ],
      ),
    );
  }

  // ─── 手动添加 ──────────────────────────────────────────────

  Future<void> _showAddSheet() async {
    final Map<String, dynamic>? created = await showModalBottomSheet<Map<String, dynamic>>(
      context: context,
      isScrollControlled: true,
      builder: (_) => _SubscriptionFormSheet(client: widget.client),
    );
    if (created != null) await _load();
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

/// 玻璃 AppBar：与动态页同款磨砂底，右侧「导入账单」与「＋」手动添加。
class _GlassBar extends StatelessWidget implements PreferredSizeWidget {
  const _GlassBar({required this.title, this.onAdd, this.onImport});

  final String title;
  final VoidCallback? onAdd;
  final VoidCallback? onImport;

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
      actions: <Widget>[
        if (onImport != null)
          IconButton(
            tooltip: "导入账单文件",
            icon: const Icon(Icons.upload_file_outlined, size: 21),
            onPressed: onImport,
          ),
        if (onAdd != null)
          IconButton(
            tooltip: "手动添加订阅",
            icon: const Icon(Icons.add, size: 22),
            onPressed: onAdd,
          ),
      ],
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
class _PeriodChip extends StatelessWidget {
  const _PeriodChip({
    required this.label,
    required this.selected,
    required this.onTap,
  });

  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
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
          child: Text(
            label,
            style: TextStyle(
              color: selected ? p.onAccent : p.textSecondary,
              fontSize: 12,
              fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
            ),
          ),
        ),
      ),
    );
  }
}

/// 一条订阅：首字头像 + 名称/周期/来源 + 金额/下次扣款。点按弹编辑面板。
class _SubRow extends StatelessWidget {
  const _SubRow({required this.item, required this.onEdit});

  final Map<String, dynamic> item;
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
    final String initial = merchant.characters.first.toUpperCase();
    return Material(
      color: Colors.transparent,
      child: MobileGlassPanel(
        radius: BorderRadius.circular(14),
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
        child: InkWell(
          onTap: onEdit,
          borderRadius: BorderRadius.circular(14),
          child: Row(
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
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      merchant,
                      style: TextStyle(
                        color: p.textPrimary,
                        fontSize: 14,
                        fontWeight: FontWeight.w600,
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    const SizedBox(height: 3),
                    Row(
                      children: <Widget>[
                        Flexible(
                          child: Text(
                            <String>[
                              if (period.isNotEmpty) "每$period",
                              source,
                            ].join(" · "),
                            style: TextStyle(color: p.textMuted, fontSize: 11),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 10),
              Column(
                crossAxisAlignment: CrossAxisAlignment.end,
                children: <Widget>[
                  Text(
                    "¥${_MobileSubscriptionsPageState._fmt(amount)}",
                    style: TextStyle(
                      color: p.textPrimary,
                      fontSize: 14,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(height: 3),
                  Text(
                    nextDate.isEmpty ? "待确认" : "$nextDate 扣款",
                    style: TextStyle(color: p.textMuted, fontSize: 11),
                  ),
                ],
              ),
            ],
          ),
        ),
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

/// 手动添加订阅的表单（底部弹起）。
class _SubscriptionFormSheet extends StatefulWidget {
  const _SubscriptionFormSheet({this.client});

  final http.Client? client;

  @override
  State<_SubscriptionFormSheet> createState() => _SubscriptionFormSheetState();
}

class _SubscriptionFormSheetState extends State<_SubscriptionFormSheet> {
  final TextEditingController _merchant = TextEditingController();
  final TextEditingController _amount = TextEditingController();
  final TextEditingController _note = TextEditingController();
  final TextEditingController _customDays = TextEditingController();
  int? _periodDays = 30;
  DateTime? _nextRenewal;
  bool _busy = false;
  String? _error;

  static const List<(int, String)> _periods = <(int, String)>[
    (7, "周"),
    (30, "月"),
    (90, "季"),
    (365, "年"),
  ];

  @override
  void dispose() {
    _merchant.dispose();
    _amount.dispose();
    _note.dispose();
    _customDays.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    final String merchant = _merchant.text.trim();
    final num? amount = num.tryParse(_amount.text.trim());
    final int? custom = int.tryParse(_customDays.text.trim());
    final int? periodDays = _periodDays ?? custom;
    if (merchant.isEmpty || amount == null || amount <= 0 || periodDays == null || periodDays < 1) {
      setState(() => _error = "请填好名称、金额和周期");
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final http.Response res = await (widget.client ?? NbClient())
          .post(
            Uri.parse("${ApiConfig.httpBase}/api/dynamics/subscriptions"),
            headers: const <String, String>{"Content-Type": "application/json"},
            body: jsonEncode(<String, dynamic>{
              "userId": ApiConfig.effectiveActorId,
              "merchant": merchant,
              "amount": amount,
              "periodDays": periodDays,
              if (_nextRenewal != null)
                "nextRenewalDate":
                    "${_nextRenewal!.year}-${_nextRenewal!.month.toString().padLeft(2, "0")}-${_nextRenewal!.day.toString().padLeft(2, "0")}",
              if (_note.text.trim().isNotEmpty) "note": _note.text.trim(),
            }),
            encoding: utf8,
          )
          .timeout(const Duration(seconds: 20));
      final Map<String, dynamic> decoded =
          jsonDecode(res.body) as Map<String, dynamic>;
      if (decoded["ok"] != true) {
        throw Exception(decoded["error"]?.toString() ?? "登记失败");
      }
      if (!mounted) return;
      Navigator.of(context).pop(<String, dynamic>{"ok": true});
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = e.toString().replaceFirst("Exception: ", "");
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    return SafeArea(
      child: Padding(
        padding: EdgeInsets.only(
          left: 20,
          right: 20,
          top: 18,
          bottom: MediaQuery.of(context).viewInsets.bottom + 16,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: <Widget>[
            Text(
              "手动添加订阅",
              style: TextStyle(
                color: p.textPrimary,
                fontSize: 16,
                fontWeight: FontWeight.w600,
              ),
            ),
            const SizedBox(height: 14),
            _Field(
              controller: _merchant,
              label: "名称",
              hint: "如 Netflix / 爱奇艺 VIP",
            ),
            const SizedBox(height: 10),
            _Field(
              controller: _amount,
              label: "每期金额",
              hint: "如 15.49",
              keyboardType:
                  const TextInputType.numberWithOptions(decimal: true),
            ),
            const SizedBox(height: 12),
            Text("周期", style: TextStyle(color: p.textSecondary, fontSize: 12)),
            const SizedBox(height: 6),
            Row(
              children: <Widget>[
                for (final (int days, String label) in _periods) ...<Widget>[
                  Expanded(
                    child: _PeriodChip(
                      label: label,
                      selected: _periodDays == days,
                      onTap: () => setState(() => _periodDays = days),
                    ),
                  ),
                  const SizedBox(width: 8),
                ],
                Expanded(
                  child: _PeriodChip(
                    label: "自定义",
                    selected: _periodDays == null,
                    onTap: () => setState(() => _periodDays = null),
                  ),
                ),
              ],
            ),
            if (_periodDays == null) ...<Widget>[
              const SizedBox(height: 8),
              _Field(
                controller: _customDays,
                label: "周期天数（1~366）",
                hint: "如 14",
                keyboardType: TextInputType.number,
              ),
            ],
            const SizedBox(height: 12),
            Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    _nextRenewal == null
                        ? "下次扣款日（可选）"
                        : "下次扣款：${_nextRenewal!.year}-${_nextRenewal!.month.toString().padLeft(2, "0")}-${_nextRenewal!.day.toString().padLeft(2, "0")}",
                    style: TextStyle(color: p.textSecondary, fontSize: 12),
                  ),
                ),
                TextButton(
                  onPressed: () async {
                    final DateTime? picked = await showDatePicker(
                      context: context,
                      initialDate: _nextRenewal ?? DateTime.now(),
                      firstDate: DateTime(2020),
                      lastDate: DateTime(2100),
                    );
                    if (picked != null) setState(() => _nextRenewal = picked);
                  },
                  child: Text(_nextRenewal == null ? "选择" : "修改",
                      style: TextStyle(fontSize: 12)),
                ),
                if (_nextRenewal != null)
                  TextButton(
                    onPressed: () => setState(() => _nextRenewal = null),
                    child: const Text("清除", style: TextStyle(fontSize: 12)),
                  ),
              ],
            ),
            const SizedBox(height: 8),
            _Field(
              controller: _note,
              label: "备注（可选）",
              hint: "如 套餐级别 / 和谁共用",
            ),
            if (_error != null) ...<Widget>[
              const SizedBox(height: 8),
              Text(
                _error!,
                style: TextStyle(color: p.textPrimary, fontSize: 12),
              ),
            ],
            const SizedBox(height: 14),
            FilledButton(
              style: FilledButton.styleFrom(
                backgroundColor: p.accent,
                foregroundColor: p.onAccent,
                padding: const EdgeInsets.symmetric(vertical: 12),
              ),
              onPressed: _busy ? null : _submit,
              child: Text(_busy ? "登记中…" : "添加订阅"),
            ),
          ],
        ),
      ),
    );
  }
}

/// 表单里的一个输入行（标签在上，输入框玻璃底）。
class _Field extends StatelessWidget {
  const _Field({
    required this.controller,
    required this.label,
    required this.hint,
    this.keyboardType,
  });

  final TextEditingController controller;
  final String label;
  final String hint;
  final TextInputType? keyboardType;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Text(label, style: TextStyle(color: p.textSecondary, fontSize: 12)),
        const SizedBox(height: 6),
        TextField(
          controller: controller,
          keyboardType: keyboardType,
          style: TextStyle(color: p.textPrimary, fontSize: 14),
          decoration: InputDecoration(
            hintText: hint,
            hintStyle: TextStyle(color: p.textMuted, fontSize: 13),
            filled: true,
            fillColor: p.innerFieldBackground,
            contentPadding:
                const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
            border: OutlineInputBorder(
              borderRadius: BorderRadius.circular(12),
              borderSide: BorderSide.none,
            ),
          ),
        ),
      ],
    );
  }
}
