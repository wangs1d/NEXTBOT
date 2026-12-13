part of "travel_plan_archive.dart";

// ═══════════════════════════════════════════════════════════════════
// 行程一键分享 / 保存（2026-12-13）
//
// 草案卡 + 明细卡整体包进 RepaintBoundary，点「分享 / 保存」时：
//   1. 截成 PNG（pixelRatio 3，微信/朋友圈够清晰）；
//   2. 手机端存进系统相册「NextBot」专辑（GallerySaver）；
//      桌面端落 Downloads/NextBot/（下载目录不可用回落应用文档目录）；
//   3. 拉起系统分享面板发图片，文案带 H5 只读页链接
//      （POST /travel/plans/:id/share 换分享码 → /travel/share/:code/page；
//      planId 缺失或服务端不可达时只发图，不阻塞）。
// ═══════════════════════════════════════════════════════════════════

/// 单测入口：用真实草案载荷（[draftJson]，与流里的 draft 卡同一解析路径）
/// 拼出和聊天里同构的分享块。只给 test/ 用，生产代码一律走 [_DraftShareBlock]。
@visibleForTesting
Widget travelPlanShareBlockForTest({
  required BuildContext context,
  required Map<String, dynamic> draftJson,
  required Widget cards,
}) {
  return _DraftShareBlock(
    draft: _DraftData.fromJson(draftJson),
    colors: _StageColors.of(context),
    cards: cards,
  );
}

/// 草案分享块：包住调用方构建好的卡片列（[cards]），底部挂分享按钮。
class _DraftShareBlock extends StatefulWidget {
  const _DraftShareBlock({
    required this.draft,
    required this.colors,
    required this.cards,
  });

  final _DraftData draft;
  final _StageColors colors;

  /// 被截图的内容（草案卡 + 明细卡，由调用方按各自排版组装）。
  final Widget cards;

  @override
  State<_DraftShareBlock> createState() => _DraftShareBlockState();
}

class _DraftShareBlockState extends State<_DraftShareBlock> {
  final GlobalKey _captureKey = GlobalKey();
  bool _busy = false;

  Future<void> _sharePlan() async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      final String name = _shareName();
      final File png = await _capturePng(name);
      String savedAt = "";
      if (GallerySaver.supported) {
        // 手机端：进相册独立专辑，分享面板只是顺路。
        if (await GallerySaver.saveFile(png.path, filename: name)) {
          savedAt = "系统相册 · NextBot 专辑";
        }
      } else {
        final File? kept = await _keepOnDesktop(png, name);
        if (kept != null) savedAt = kept.path;
      }
      final String text = _shareText(await _resolveShareLink());
      try {
        await Share.shareXFiles(<XFile>[XFile(png.path)], text: text);
      } catch (_) {
        // 分享面板不可用（平台未实现/无分享目标）：图片已落盘，保存结果照常提示。
      }
      if (!mounted) return;
      _toast(savedAt.isEmpty ? "行程图片已生成，可直接分享" : "已保存：$savedAt");
    } catch (e) {
      if (!mounted) return;
      _toast("分享失败：$e");
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  /// 截行程卡 → PNG 落临时目录（相册/分享/落盘都以这份文件为准）。
  Future<File> _capturePng(String name) async {
    // 点下去时当前帧还是「未点」的样子：先让 setState(_busy) 那一帧画完，
    // 保证 toImage 抓到的是完全就绪的卡片（图片字节也都解码到位）。
    // toImage 是同步抓 layer，抢在帧中间抓会得到缺图的图。
    await WidgetsBinding.instance.endOfFrame;
    if (!mounted) throw Exception("行程卡已关闭");
    final Object? render = _captureKey.currentContext?.findRenderObject();
    if (render is! RenderRepaintBoundary || !render.attached) {
      throw Exception("行程卡还没画完，稍后再试");
    }
    final ui.Image image = await render.toImage(pixelRatio: 3);
    final ByteData? data = await image.toByteData(format: ui.ImageByteFormat.png);
    if (data == null) throw Exception("行程图片编码失败");
    final Directory dir = await getTemporaryDirectory();
    final File file = File("${dir.path}${Platform.pathSeparator}$name");
    return file.writeAsBytes(data.buffer.asUint8List(), flush: true);
  }

  /// 桌面端无系统相册：复制一份到下载目录，用户能直接找到 PNG。
  Future<File?> _keepOnDesktop(File png, String name) async {
    try {
      final Directory? downloads = await getDownloadsDirectory();
      final Directory base = downloads ?? await getApplicationDocumentsDirectory();
      final Directory target =
          Directory("${base.path}${Platform.pathSeparator}NextBot");
      await target.create(recursive: true);
      return png.copy("${target.path}${Platform.pathSeparator}$name");
    } catch (_) {
      return png; // 下载目录不可用时保留临时文件，至少分享面板还有图可发。
    }
  }

  /// 生成/复用分享码并拼 H5 只读页链接。
  /// planId 缺失或服务端不可达返回 null——链接是锦上添花，不阻塞发图。
  Future<String?> _resolveShareLink() async {
    final String planId = widget.draft.planId.trim();
    if (planId.isEmpty) return null;
    try {
      final http.Response resp = await NbHttp
          .post(Uri.parse("${ApiConfig.httpBase}/travel/plans/$planId/share"))
          .timeout(const Duration(seconds: 10));
      if (resp.statusCode != 200) return null;
      final Object? decoded = jsonDecode(resp.body);
      final String code =
          decoded is Map ? decoded["shareCode"]?.toString() ?? "" : "";
      if (code.length < 4) return null;
      return "${ApiConfig.httpBase}/travel/share/$code/page";
    } catch (_) {
      return null;
    }
  }

  String _shareText(String? link) {
    final _DraftData draft = widget.draft;
    final String title = draft.title.isEmpty ? draft.destination : draft.title;
    final StringBuffer text = StringBuffer("我在 NextBot 规划了「$title」");
    if (draft.days.isNotEmpty) text.write("，共 ${draft.days.length} 天");
    if (link != null) text.write("，完整行程看这里：$link");
    return text.toString();
  }

  String _shareName() {
    final DateTime now = DateTime.now();
    String two(int v) => v.toString().padLeft(2, "0");
    return "nextbot_trip_${now.year}${two(now.month)}${two(now.day)}_${two(now.hour)}${two(now.minute)}.png";
  }

  void _toast(String msg) {
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(
      content: Text(msg, style: const TextStyle(fontSize: 12)),
      behavior: SnackBarBehavior.floating,
      duration: const Duration(seconds: 2),
    ));
  }

  @override
  Widget build(BuildContext context) {
    final _StageColors c = widget.colors;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        RepaintBoundary(key: _captureKey, child: widget.cards),
        Padding(
          padding: const EdgeInsets.only(top: 10),
          child: OutlinedButton.icon(
            onPressed: _busy ? null : _sharePlan,
            style: OutlinedButton.styleFrom(
              foregroundColor: c.text2,
              side: BorderSide(color: c.border),
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 9),
              minimumSize: const Size(0, 36),
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(12),
              ),
            ),
            icon: _busy
                ? const SizedBox(
                    width: 14,
                    height: 14,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : const Icon(Icons.ios_share, size: 15),
            label: const Text("分享 / 保存行程",
                style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600)),
          ),
        ),
      ],
    );
  }
}
