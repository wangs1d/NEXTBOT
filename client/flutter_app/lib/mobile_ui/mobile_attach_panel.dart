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

/// 手机端输入栏「+」点开的底部附件面板。
///
/// 结构（对齐设计稿）：
/// - 顶部拖拽把手
/// - 一排功能入口：拍照 / 相册 / 辅助拍照 / 技能 / 打电话
///   （辅助拍照只存相册不进聊天；拍给 Agent 的照片走「拍照」；
///    「技能」关闭面板后由外层拉起技能选择弹窗）
/// - 下面直接铺最近相册九宫格（右下角选择圈）
///
/// 交互（2026-11-19 起，对齐主流相册勾选）：
/// - 点一下照片：勾选/取消勾选（角标圈常显），可勾多张
/// - 选完按「添加 N 张」统一返回；照片进输入框上方待发送区，
///   由调用方让用户配文字后一并发送，面板只负责选图
///
/// 返回 `List<VisionWireFrame>`（空列表代表取消）；打电话项通过
/// [onCall] 回调外部处理，技能项通过 [onSkill] 回调外部拉起选择弹窗。
class MobileAttachPanel extends StatefulWidget {
  const MobileAttachPanel({
    super.key,
    required this.onCall,
    required this.onSkill,
    this.agentName,
  });

  /// 点「打电话」时回调，由外层决定拉起哪个通话入口。
  final VoidCallback onCall;

  /// 点「技能」时回调：面板先关闭，再由外层从底部拉起技能选择弹窗。
  final VoidCallback onSkill;

  /// 用户为 Agent 设置的名字；空串时由引导页回退到占位名 Agent。
  final String? agentName;

  static Future<List<VisionWireFrame>?> show(
    BuildContext context, {
    required VoidCallback onCall,
    required VoidCallback onSkill,
    String? agentName,
  }) {
    return showModalBottomSheet<List<VisionWireFrame>>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.transparent,
      barrierColor: Colors.black54,
      builder: (BuildContext sheetContext) =>
          MobileAttachPanel(onCall: onCall, onSkill: onSkill, agentName: agentName),
    );
  }

  @override
  State<MobileAttachPanel> createState() => _MobileAttachPanelState();
}

class _MobileAttachPanelState extends State<MobileAttachPanel> {
  final List<AssetEntity> _assets = <AssetEntity>[];
  final Set<String> _selectedIds = <String>{};
  bool _loading = true;
  bool _denied = false;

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

  Future<void> _sendSelected() async {
    final List<VisionWireFrame> frames = <VisionWireFrame>[];
    for (final AssetEntity asset in _assets) {
      if (!_selectedIds.contains(asset.id)) continue;
      final VisionWireFrame? frame = await _toFrame(asset);
      if (frame != null) frames.add(frame);
      if (frames.length >= kAgentUserVisionMaxFrames) break;
    }
    if (!mounted) return;
    if (frames.isEmpty) {
      Navigator.of(context).pop(<VisionWireFrame>[]);
      return;
    }
    Navigator.of(context).pop(frames);
  }

  /// 点照片：勾选/取消勾选（上限 kAgentUserVisionMaxFrames 张）。
  void _onTapTile(AssetEntity asset) {
    setState(() {
      if (_selectedIds.contains(asset.id)) {
        _selectedIds.remove(asset.id);
      } else if (_selectedIds.length < kAgentUserVisionMaxFrames) {
        _selectedIds.add(asset.id);
      }
    });
  }

  Future<void> _takePhoto() async {
    final VisionWireFrame? frame = await pickCameraVisionWireFrame();
    if (!mounted || frame == null) return;
    Navigator.of(context).pop(<VisionWireFrame>[frame]);
  }

  /// 辅助拍照（2026-12-07 定稿）：只帮用户把照片拍好存进相册，不往聊天
  /// 待发送区带图；要发照片给 Agent 走「拍照」或相册选择。拍完收起面板回聊天。
  /// 对准只做引导，快门始终由用户按。
  Future<void> _takeGuidedPhoto() async {
    await CameraGuidancePage.show(context);
    if (!mounted) return;
    Navigator.of(context).pop(<VisionWireFrame>[]);
  }

  Future<void> _pickFromSystemGallery() async {
    final List<VisionWireFrame> frames = await pickGalleryVisionWireFrames();
    if (!mounted || frames.isEmpty) return;
    Navigator.of(context).pop(frames);
  }

  /// 「本地文件」入口已下线（2026-12-09）：手机端附件面板只保留拍照/相册/
  /// 辅助拍照/打电话，避免与技能入口抢占输入栏空间。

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
            if (_selectedIds.isNotEmpty)
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 4, 12, 4),
                child: Row(
                  children: <Widget>[
                    Text(
                      "已选 ${_selectedIds.length}/$kAgentUserVisionMaxFrames",
                      style: TextStyle(fontSize: 12, color: labelColor),
                    ),
                    const Spacer(),
                    GestureDetector(
                      onTap: () => setState(_selectedIds.clear),
                      child: Text("清空",
                          style: TextStyle(fontSize: 12, color: labelColor)),
                    ),
                  ],
                ),
              ),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 10),
              child: Row(
                children: <Widget>[
                  _actionTile(
                    icon: Icons.photo_camera_outlined,
                    label: "拍照",
                    color: iconColor,
                    labelColor: labelColor,
                    onTap: _takePhoto,
                  ),
                  _actionTile(
                    icon: Icons.photo_library_outlined,
                    label: "相册",
                    color: iconColor,
                    labelColor: labelColor,
                    onTap: _pickFromSystemGallery,
                  ),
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
                    onTap: () {
                      final VoidCallback openSkills = widget.onSkill;
                      Navigator.of(context).pop(<VisionWireFrame>[]);
                      // 等附件面板退场后再拉起技能弹窗，避免两个底部弹窗抢动画。
                      WidgetsBinding.instance.addPostFrameCallback(
                        (_) => openSkills(),
                      );
                    },
                  ),
                  _actionTile(
                    icon: Icons.phone_outlined,
                    label: "打电话",
                    color: iconColor,
                    labelColor: labelColor,
                    onTap: () {
                      Navigator.of(context).pop(<VisionWireFrame>[]);
                      widget.onCall();
                    },
                  ),
                ],
              ),
            ),
            Divider(
                height: 1, color: dark ? const Color(0xFF262626) : p.divider),
            _buildGrid(p, dark, labelColor),
            if (_selectedIds.isNotEmpty)
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 10, 16, 12),
                child: SizedBox(
                  width: double.infinity,
                  height: 42,
                  child: ElevatedButton(
                    style: ElevatedButton.styleFrom(
                      backgroundColor: dark ? Colors.white : p.accent,
                      foregroundColor: dark ? Colors.black : p.onAccent,
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(21),
                      ),
                      elevation: 0,
                    ),
                    onPressed: _selectedIds.isEmpty ? null : _sendSelected,
                    child: Text(
                      _selectedIds.isEmpty
                          ? "选择要添加的照片"
                          : "添加 ${_selectedIds.length} 张",
                      style: const TextStyle(fontSize: 13),
                    ),
                  ),
                ),
              ),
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
          final bool selected = _selectedIds.contains(asset.id);
          return GestureDetector(
            onTap: () => _onTapTile(asset),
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
                      color: selected
                          ? Colors.white
                          : Colors.black.withValues(alpha: 0.35),
                      border: Border.all(color: Colors.white, width: 2),
                    ),
                    child: selected
                        ? const Icon(Icons.check, size: 13, color: Colors.black)
                        : null,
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
