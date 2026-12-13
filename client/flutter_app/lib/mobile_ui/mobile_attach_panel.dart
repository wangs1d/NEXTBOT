import "dart:async";
import "dart:typed_data";

import "package:flutter/material.dart";
import "package:permission_handler/permission_handler.dart";
import "package:photo_manager/photo_manager.dart";

import "../core/vision/pick_gallery_vision.dart";
import "../core/vision/vision_user_limits.dart";
import "../core/vision/vision_wire_frame.dart";
import "../features/camera_guidance/camera_guidance_page.dart";
import "../features/gallery/device_album_cache.dart";
import "mobile_theme.dart";

/// 手机端输入栏「+」展开的内联附件面板（2026-12-14 恢复设计稿形态）。
///
/// 结构（对齐设计稿）：
/// - 顶部拖拽把手
/// - 一排功能入口：相册 / 技能
///   （拍照已移到输入栏左侧独立相机按钮，2026-12-10；辅助拍照、本地文件、
///    打电话入口暂隐藏，开关见 [MobileAttachPanel.showGuidedPhoto] /
///    [MobileAttachPanel.showCall]）
/// - 下面直接铺最近相册九宫格（右下角选择圈）
///
/// 交互（2026-12-14 恢复 2026-11-19 的设计，撤销 11-20 的「勾选+添加」两段式）：
/// - 点任一张照片：直接作为待发送附件回填到输入框上方，面板随即收起
/// - 「相册」：拉起系统相册多选，选完同样直接回填并收起
/// - 「技能」：收起面板，由外层拉起技能选择弹窗
/// - 关闭面板（输入栏 ×）= 取消，不带走任何选图
///
/// 面板由聊天页内联在输入栏下方展开（不走底部弹窗），输入框始终可见。
class MobileAttachPanel extends StatefulWidget {
  const MobileAttachPanel({
    super.key,
    required this.onFrames,
    required this.onSkill,
    required this.onClose,
    this.onCall,
    this.debugPickGallery,
  });

  /// 选到图后回调（单张即回传一张）；外层负责回填待发送条并收起面板。
  final ValueChanged<List<VisionWireFrame>> onFrames;

  /// 点「技能」：外层先收起面板，再从底部拉起技能选择弹窗。
  final VoidCallback onSkill;

  /// 收起面板（辅助拍照完成后、或外层需要关闭时）。
  final VoidCallback onClose;

  /// 点「打电话」时回调（入口暂隐藏）。
  final VoidCallback? onCall;

  /// 测试注入：替换「相册」入口的系统选图（默认 [pickGalleryVisionWireFrames]）。
  /// 交互契约由 `test/mobile_attach_panel_contract_test.dart` 锁死，勿删。
  @visibleForTesting
  final Future<List<VisionWireFrame>> Function()? debugPickGallery;

  /// 「辅助拍照」入口开关（2026-12-12）：功能代码保留，仅不在面板露出。
  /// 要恢复入口改回 true 即可。
  static const bool showGuidedPhoto = false;

  /// 「打电话」入口开关（2026-12-13）：功能代码保留，仅不在面板露出。
  /// 要恢复入口改回 true 即可。
  static const bool showCall = false;

  @override
  State<MobileAttachPanel> createState() => _MobileAttachPanelState();
}

class _MobileAttachPanelState extends State<MobileAttachPanel> {
  final List<AssetEntity> _assets = <AssetEntity>[];
  bool _loading = true;
  bool _denied = false;
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    unawaited(_loadGallery());
  }

  Future<void> _loadGallery() async {
    try {
      final AssetPathEntity? path = await DeviceAlbumCache.instance.path();
      if (path == null) {
        if (mounted) setState(() => _denied = true);
        return;
      }
      final List<AssetEntity> assets =
          await DeviceAlbumCache.instance.range(0, 60);
      if (!mounted) return;
      setState(() {
        _assets.addAll(assets);
        _loading = false;
      });
      // 面板只露出两行，预热可见的前 12 张；其余滚到时按需走同一缓存。
      unawaited(DeviceAlbumCache.instance.warm(
        assets.take(12),
        size: DeviceAlbumCache.cellThumbSize,
      ));
    } catch (_) {
      if (mounted) setState(() => _loading = false);
    }
  }

  /// 相册资源 → VisionWireFrame。
  /// 直接取 2048px 的原尺寸缩略图（平台侧已处理 EXIF 方向），不再把
  /// 12MP 原图读进内存；发送前统一走 [frameFromGalleryBytes] 压缩。
  Future<VisionWireFrame?> _toFrame(AssetEntity asset) async {
    try {
      final Uint8List? bytes = await asset.thumbnailDataWithSize(
        const ThumbnailSize(
          kAgentUserVisionMaxEdgePx,
          kAgentUserVisionMaxEdgePx,
        ),
        quality: 88,
      );
      if (bytes == null || bytes.isEmpty) return null;
      return await frameFromGalleryBytes(
        bytes,
        name: "${asset.id}.${asset.title ?? 'jpg'}",
      );
    } catch (_) {
      return null;
    }
  }

  /// 点照片：直接把这张回填到输入框上方，面板由外层收起。
  Future<void> _onTapTile(AssetEntity asset) async {
    if (_busy) return;
    _busy = true;
    try {
      final VisionWireFrame? frame = await _toFrame(asset);
      if (!mounted || frame == null) return;
      widget.onFrames(<VisionWireFrame>[frame]);
    } finally {
      _busy = false;
    }
  }

  /// 辅助拍照（2026-12-07 定稿）：只帮用户把照片拍好存进相册，不往聊天
  /// 待发送区带图；拍完收起面板回聊天。入口暂隐藏（2026-12-12），
  /// 仅面板开关关闭，本方法保留待恢复。
  // ignore: unused_element
  Future<void> _takeGuidedPhoto() async {
    await CameraGuidancePage.show(context);
    if (!mounted) return;
    widget.onClose();
  }

  /// 「相册」入口：系统相册多选，选完直接回填并收起。
  Future<void> _pickFromSystemGallery() async {
    if (_busy) return;
    _busy = true;
    try {
      final List<VisionWireFrame> frames =
          await (widget.debugPickGallery?.call() ?? pickGalleryVisionWireFrames());
      if (!mounted || frames.isEmpty) return;
      widget.onFrames(frames);
    } finally {
      _busy = false;
    }
  }

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final Color sheetBg = dark ? const Color(0xFF151515) : p.surface;
    final Color iconColor = dark ? const Color(0xFFE6E6E6) : p.textPrimary;
    final Color labelColor = dark ? const Color(0xFF9A9A9A) : p.textSecondary;

    return Container(
      decoration: BoxDecoration(
        color: sheetBg,
        borderRadius: const BorderRadius.vertical(top: Radius.circular(18)),
      ),
      child: SafeArea(
        top: false,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Container(
              width: 36,
              height: 4,
              margin: const EdgeInsets.only(top: 10, bottom: 6),
              decoration: BoxDecoration(
                color: dark ? const Color(0xFF4A4A4A) : p.divider,
                borderRadius: BorderRadius.circular(2),
              ),
            ),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 10),
              child: Row(
                children: <Widget>[
                  _actionTile(
                    icon: Icons.photo_library_outlined,
                    label: "相册",
                    color: iconColor,
                    labelColor: labelColor,
                    onTap: _pickFromSystemGallery,
                  ),
                  // 辅助拍照入口暂隐藏（2026-12-12）：开关见
                  // [MobileAttachPanel.showGuidedPhoto]。
                  if (MobileAttachPanel.showGuidedPhoto)
                    _actionTile(
                      icon: Icons.center_focus_strong_outlined,
                      label: "辅助拍照",
                      color: iconColor,
                      labelColor: labelColor,
                      onTap: _takeGuidedPhoto,
                    ),
                  _actionTile(
                    icon: Icons.auto_awesome_outlined,
                    label: "技能",
                    color: iconColor,
                    labelColor: labelColor,
                    onTap: widget.onSkill,
                  ),
                  // 打电话入口暂隐藏（2026-12-13）：开关见
                  // [MobileAttachPanel.showCall]。
                  if (MobileAttachPanel.showCall)
                    _actionTile(
                      icon: Icons.phone_outlined,
                      label: "打电话",
                      color: iconColor,
                      labelColor: labelColor,
                      onTap: () => widget.onCall?.call(),
                    ),
                ],
              ),
            ),
            Divider(
                height: 1, color: dark ? const Color(0xFF262626) : p.divider),
            _buildGrid(p, dark, labelColor),
          ],
        ),
      ),
    );
  }

  Widget _actionTile({
    required IconData icon,
    required String label,
    required Color color,
    required Color labelColor,
    required VoidCallback onTap,
  }) {
    return Expanded(
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: onTap,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Container(
              width: 46,
              height: 46,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: color.withValues(alpha: 0.08),
              ),
              child: Icon(icon, size: 23, color: color),
            ),
            const SizedBox(height: 7),
            Text(label, style: TextStyle(fontSize: 11, color: labelColor)),
          ],
        ),
      ),
    );
  }

  Widget _buildGrid(MobilePalette p, bool dark, Color labelColor) {
    const double tileH = 92;
    if (_denied) {
      return SizedBox(
        height: 180,
        child: Center(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Icon(Icons.photo_library_outlined, size: 30, color: labelColor),
              const SizedBox(height: 10),
              Text("需要相册权限才能显示照片",
                  style: TextStyle(fontSize: 12, color: labelColor)),
              const SizedBox(height: 10),
              TextButton(
                onPressed: () => unawaited(openAppSettings()),
                child: const Text("去设置"),
              ),
            ],
          ),
        ),
      );
    }
    if (_loading) {
      return const SizedBox(
        height: 180,
        child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
      );
    }
    if (_assets.isEmpty) {
      return SizedBox(
        height: 180,
        child: Center(
          child: Text("相册还没有照片",
              style: TextStyle(fontSize: 12, color: labelColor)),
        ),
      );
    }
    return SizedBox(
      height: tileH * 2 + 8 + 12,
      child: GridView.builder(
        padding: const EdgeInsets.fromLTRB(8, 4, 8, 8),
        physics: const BouncingScrollPhysics(),
        gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
          crossAxisCount: 4,
          mainAxisSpacing: 4,
          crossAxisSpacing: 4,
          childAspectRatio: 1,
        ),
        itemCount: _assets.length,
        itemBuilder: (BuildContext context, int index) {
          final AssetEntity asset = _assets[index];
          return GestureDetector(
            onTap: () => unawaited(_onTapTile(asset)),
            child: Stack(
              fit: StackFit.expand,
              children: <Widget>[
                ClipRRect(
                  borderRadius: BorderRadius.circular(4),
                  child: FutureBuilder<Uint8List?>(
                    future: DeviceAlbumCache.instance.thumbFor(
                      asset,
                      size: DeviceAlbumCache.cellThumbSize,
                    ),
                    builder: (BuildContext context,
                        AsyncSnapshot<Uint8List?> snapshot) {
                      final Uint8List? thumb = snapshot.data;
                      if (thumb == null) {
                        return Container(
                            color: dark ? const Color(0xFF232323) : p.divider);
                      }
                      return Image.memory(thumb,
                          fit: BoxFit.cover, gaplessPlayback: true);
                    },
                  ),
                ),
                Positioned(
                  right: 4,
                  bottom: 4,
                  child: Container(
                    width: 18,
                    height: 18,
                    decoration: BoxDecoration(
                      shape: BoxShape.circle,
                      color: Colors.black.withValues(alpha: 0.35),
                      border: Border.all(color: Colors.white, width: 2),
                    ),
                  ),
                ),
              ],
            ),
          );
        },
      ),
    );
  }
}
