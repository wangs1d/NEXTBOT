import "dart:async";
import "dart:ui" as ui;

import "package:camera/camera.dart";
import "package:flutter/material.dart";

import "auto_frame.dart";
import "camera_guidance_controller.dart";

// 相机页在文件末尾声明同一个别名；这里自己定义一份，本文件才能独立编译。
typedef FlutterCameraController = CameraController;

/// 变焦：手动捏合 / 点倍率胶囊 + 倍率胶囊组件。
///
/// 相机的自动焦段不在这里：它由 [CameraGuidanceController] 一次算好、页面
/// 走成一段动画（`_runAutoZoom`），因为"一份取景只调一次"这件事由控制器
/// 的目标状态决定。这里只管用户亲手改倍率，以及把倍率显示成胶囊。
class CameraZoomControl {
  CameraZoomControl({
    required FlutterCameraController? Function() camera,
    required CameraGuidanceController guidance,
    required bool Function() busy,
  })  : _camera = camera,
        _guidance = guidance,
        _busy = busy;

  /// 自动推镜的数字变焦上限。超过就是裁切插值，画质撑不住；
  /// 需要更大的主体就让用户走近，而不是把镜头一路拉到糊。
  static const double autoZoomCeiling = AutoFrame.maxAutoZoom;

  final FlutterCameraController? Function() _camera;
  final CameraGuidanceController _guidance;
  final bool Function() _busy;

  double _zoom = 1;
  bool _canZoom = true;
  double _minZoom = 1;
  double _maxZoom = 1;
  bool _setting = false;
  Completer<void>? _settled;

  /// 双指捏合：用户最先尝试的手势。
  double _pinchBase = 1;

  double get zoom => _zoom;
  bool get canZoom => _canZoom;
  double get maxZoom => _maxZoom;
  double get minZoom => _minZoom;

  /// 正在下发一条倍率命令。
  bool get isSetting => _setting;

  /// 挂起中的倍率调用。拍照前要等它落地，否则快门拍到的可能是半路上的焦段。
  Future<void>? get settled => _settled?.future;

  /// 镜头挂载后、拿到设备支持的区间再调用。倍率调用失败时退回到 1×。
  Future<void> bindRange(FlutterCameraController camera) async {
    try {
      _minZoom = await camera.getMinZoomLevel();
      _maxZoom = await camera.getMaxZoomLevel();
      _zoom = 1.0.clamp(_minZoom, _maxZoom);
      await camera.setZoomLevel(_zoom);
    } catch (_) {
      _minZoom = _maxZoom = _zoom = 1;
    }
    _canZoom = _maxZoom - _minZoom > 0.01;
  }

  /// 只记录倍率（页面走完一段自动变焦后调用）。
  void adopt(double value) {
    if (value.isFinite && value > 0) _zoom = value;
  }

  Future<void> setZoom(double value, {bool automatic = false}) async {
    final FlutterCameraController? camera = _camera();
    if (camera == null || !camera.value.isInitialized || _busy() || _setting) {
      return;
    }
    // 自动闭环绝不越过 3×；手动点选保留设备真实支持的倍率。
    if (automatic && value > autoZoomCeiling) return;
    final double next = value.clamp(_minZoom, _maxZoom);
    _setting = true;
    _settled = Completer<void>();
    _guidance.submitZoomBusy(true);
    try {
      await camera.setZoomLevel(next);
      if (identical(camera, _camera())) _zoom = next;
    } catch (_) {
      // 平台拒绝了这一档：这次变焦就此结束，不再重试。
    } finally {
      _setting = false;
      _settled?.complete();
      _settled = null;
      _guidance.submitZoomBusy(false);
    }
  }

  void pinchStart() {
    _pinchBase = _zoom;
  }

  /// 捏合回调返回是否需要重建：倍率真的变了才重建。
  Future<bool> pinch(ScaleUpdateDetails details) async {
    if (details.pointerCount < 2 || !_canZoom) return false;
    final double next = (_pinchBase * details.scale).clamp(_minZoom, _maxZoom);
    if ((next - _zoom).abs() <= 0.01) return false;
    await setZoom(next);
    return true;
  }

  /// 顶部倍率胶囊：手机真实拥有的焦段，`1× 2× 3×`，激活项是白的。
  /// 点击的是标签本身——一个胶囊里三个独立药丸读起来像三个按钮在抢。
  ///
  /// 自动焦段只落在这些固定档上，所以这里的激活项就是此刻真实的取景倍率，
  /// 不会出现"标签写着 2×、画面其实在 1.7×"。
  Widget buildCapsule({required VoidCallback onManualPick}) {
    if (!_canZoom || _maxZoom <= 1.05) return const SizedBox.shrink();
    final List<double> stops =
        AutoFrame.zoomStops(min: _minZoom, max: _maxZoom);
    // 只有夹在两档之间的值（捏合途中）才单独占一格；自动变焦永远落在档上。
    final bool between =
        stops.every((double stop) => (_zoom - stop).abs() > 0.12);
    // 磨砂玻璃：画面能透过控件继续看得见，胶囊读起来是叠在取景上的东西，
    // 而不是贴在画面上的贴纸。位置也是各家相机收敛过的——快门正上方居中。
    return ClipRRect(
      borderRadius: BorderRadius.circular(14),
      child: BackdropFilter(
        filter: ui.ImageFilter.blur(sigmaX: 14, sigmaY: 14),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 3),
          decoration: BoxDecoration(
            color: Colors.white.withValues(alpha: 0.14),
            borderRadius: BorderRadius.circular(14),
            border: Border.all(
              color: Colors.white.withValues(alpha: 0.30),
              width: 0.8,
            ),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              for (final double stop in stops)
                _ZoomChip(
                  value: stop,
                  active: (_zoom - stop).abs() < 0.08,
                  onTap: () {
                    onManualPick();
                    unawaited(setZoom(stop));
                  },
                ),
              if (between)
                _ZoomChip(
                  value: _zoom,
                  active: true,
                  onTap: onManualPick,
                ),
            ],
          ),
        ),
      ),
    );
  }
}

/// 共用胶囊里的一档焦段：是标签，不是按钮。激活档白色加粗，其余压暗；
/// 单项没有自己的底色，外面那个胶囊是唯一的容器。
class _ZoomChip extends StatelessWidget {
  const _ZoomChip({
    required this.value,
    required this.active,
    required this.onTap,
  });

  final double value;
  final bool active;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final String label = value == value.roundToDouble()
        ? "${value.toInt()}×"
        : "${value.toStringAsFixed(1)}×";
    return GestureDetector(
      onTap: onTap,
      behavior: HitTestBehavior.opaque,
      child: AnimatedContainer(
        duration: const Duration(milliseconds: 140),
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
        child: Text(
          label,
          style: TextStyle(
            color: active ? Colors.white : Colors.white.withValues(alpha: 0.55),
            fontSize: 12,
            fontWeight: active ? FontWeight.w700 : FontWeight.w500,
            letterSpacing: 0.2,
            shadows: const <Shadow>[
              Shadow(color: Color(0x73000000), blurRadius: 2),
            ],
          ),
        ),
      ),
    );
  }
}
