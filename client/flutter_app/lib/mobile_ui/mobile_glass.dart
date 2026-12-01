import "dart:math";

import "package:flutter/material.dart";

import "mobile_theme.dart";

/// 一块「磨砂玻璃」。
///
/// 2026-12-01 定稿。走过四次弯路，结论写在这儿，别再退回任何一条：
///
///  1. 纵向渐变做厚度 → 纯色底上读成"卡里有一块光"（用户否了两次）；
///  2. 填充压到 2%/10% → 淡成线框，没有玻璃感；
///  3. 只加双层描边 → 边界有了，但**还是没有磨砂**。原因很硬：磨砂的质感
///     来自"背后有东西被糊开"，而这一页的背景是纯色，没有任何东西可糊，
///     所以再调边框都只是"线框"。
///  4. 现在：**卡面自带细颗粒**（[_FrostGrain]）+ 均匀半透明填充 + 双层
///     描边。颗粒就是磨砂表面本身——真实磨砂玻璃的视觉特征就是"透光 + 表面
///     有细腻颗粒"，不依赖背后有什么。
///
/// 三个旋钮，各管一件事，别串：
///  - 填充 alpha → 透不透（深 6% / 浅 32%）；
///  - 外圈边 → 边界强度（深 白 16% / 浅 黑 7%）；
///  - 内圈边 → 玻璃切面反光（深 白 5% / 浅 白 55%）；
///  - 颗粒 alpha → 磨砂粗细（深 4% / 浅 11%）。
class MobileGlassPanel extends StatelessWidget {
  const MobileGlassPanel({
    super.key,
    required this.radius,
    required this.child,
    this.padding,
  });

  final BorderRadius radius;
  final Widget child;
  final EdgeInsets? padding;

  @override
  Widget build(BuildContext context) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    // 填充：深色一层很薄的雾；浅色是半透明的乳白（能透出底下的浅灰，
    // 不是死白）。这两个数是"透明度"的唯一旋钮。
    final Color fill = dark
        ? Colors.white.withValues(alpha: 0.06)
        : Colors.white.withValues(alpha: 0.32);
    return Container(
      // 投影放在裁剪外面，否则会被 ClipRRect 一起裁掉。
      decoration: BoxDecoration(
        borderRadius: radius,
        boxShadow: dark
            ? null
            : <BoxShadow>[
                BoxShadow(
                  color: const Color(0xFF000000).withValues(alpha: 0.07),
                  blurRadius: 20,
                  offset: const Offset(0, 8),
                ),
              ],
      ),
      child: ClipRRect(
        borderRadius: radius,
        clipBehavior: Clip.antiAliasWithSaveLayer,
        // 不再套 BackdropFilter：页面底是纯色，背后没有可糊的东西，模糊的
        // 结果和不模糊完全一致；磨砂感改由卡面颗粒表达（见 [_FrostGrain]）。
        child: Container(
          decoration: BoxDecoration(
            borderRadius: radius,
            color: fill,
            border: Border.all(
              color: dark
                  ? Colors.white.withValues(alpha: 0.16)
                  : const Color(0xFF000000).withValues(alpha: 0.07),
              width: 0.5,
              strokeAlign: BorderSide.strokeAlignInside,
            ),
          ),
          // 内圈亮边：紧贴外框内侧那一条，模拟玻璃切面的反光。
          // 只画边、不画底，所以不会变成"中间亮一块"的光。
          child: Container(
            decoration: BoxDecoration(
              borderRadius: radius,
              border: Border.all(
                color: dark
                    ? Colors.white.withValues(alpha: 0.05)
                    : Colors.white.withValues(alpha: 0.55),
                width: 0.5,
                strokeAlign: BorderSide.strokeAlignInside,
              ),
            ),
            child: Stack(
              children: <Widget>[
                // 磨砂颗粒压在最底下、内容之上：它属于"玻璃这层材质"，
                // 不属于内容，所以不能被 padding 挤到内容区里。
                Positioned.fill(
                  child: IgnorePointer(
                    child: CustomPaint(
                      painter: _FrostGrainPainter(
                        color: dark
                            ? Colors.white.withValues(alpha: 0.04)
                            : const Color(0xFF000000).withValues(alpha: 0.05),
                      ),
                    ),
                  ),
                ),
                // padding 放在最里层：内圈边框要贴住外框，不能被 padding 推开。
                Padding(
                  padding: padding ?? EdgeInsets.zero,
                  child: child,
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// 磨砂颗粒：卡面那层极细的随机点。
///
/// 为什么用噪点而不是模糊：背景是纯色，`BackdropFilter` 糊不出任何东西；
/// 而真实磨砂玻璃的视觉特征，除了"透"，就是**表面有一层细腻的颗粒**。
/// 点径 < 1px、密度约每 26 平方像素一颗、alpha 压到 5% 上下——近看是质感，
/// 远看只是"这层玻璃不是一块纯色片"。
///
/// 用固定种子：每帧生成的点完全一致，不会闪。
class _FrostGrainPainter extends CustomPainter {
  _FrostGrainPainter({required this.color});

  final Color color;

  /// 同一种子 = 同一张颗粒图。改种子等于换一批颗粒，视觉上无差别。
  static const int _seed = 20261201;

  @override
  void paint(Canvas canvas, Size size) {
    if (size.isEmpty) return;
    final Random rnd = Random(_seed);
    // 面积越大点越多；上限防极端大卡把帧率拖垮。
    final int count =
        (size.width * size.height / 26).clamp(0, 8000).toInt();
    final Paint paint = Paint()
      ..color = color
      ..style = PaintingStyle.fill
      ..isAntiAlias = false;
    for (int i = 0; i < count; i++) {
      final double x = rnd.nextDouble() * size.width;
      final double y = rnd.nextDouble() * size.height;
      final double r = 0.3 + rnd.nextDouble() * 0.45;
      canvas.drawCircle(Offset(x, y), r, paint);
    }
  }

  @override
  bool shouldRepaint(covariant _FrostGrainPainter old) => old.color != color;
}

/// 页面底：一整张铺满全屏（含状态栏）的**纯色**底。
///
/// 2026-12-01 用户定：
///  - **背景要一直拉到屏幕最顶端**。做法是把它包在 Scaffold **外面**、让
///    Scaffold 自身透明——如果铺在 body 里，body 从 AppBar 底下才开始，状态
///    栏和名字胶囊那一条就是另一个色块，看着像顶栏"贴"在页面上。
///  - **背景不许有任何东西**。先是 RadialGradient 的圆边在屏上露弧线（用户
///    原话「背景不干净」），换成竖向线性之后仍会看出"上亮下暗"，所以整层
///    提亮也已经删干净——现在就是一块纯色。玻璃的厚度由面板自己的填充渐变
///    + 描边 + 投影承担，不依赖背后有光。
class MobileGlassBackdrop extends StatelessWidget {
  const MobileGlassBackdrop({
    super.key,
    required this.dark,
    required this.child,
  });

  final bool dark;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final Color base =
        dark ? MobileTheme.agentHomeDarkBase : MobileTheme.agentHomeLightBase;
    return DecoratedBox(
      decoration: BoxDecoration(color: base),
      child: child,
    );
  }
}

/// 局部垫光：给一块区域加同样的竖向提亮（列表页滚动区之外用不到，
/// 留作局部容器用）。没有形状——这也是它和旧径向版本的唯一区别。
class MobileGlassHalo extends StatelessWidget {
  const MobileGlassHalo({super.key, required this.dark});

  final bool dark;

  @override
  Widget build(BuildContext context) {
    return IgnorePointer(
      child: DecoratedBox(
        decoration: BoxDecoration(
          gradient: LinearGradient(
            begin: Alignment.topCenter,
            end: Alignment.bottomCenter,
            colors: <Color>[
              Colors.white.withValues(alpha: dark ? 0.05 : 0.45),
              Colors.white.withValues(alpha: 0),
            ],
            stops: const <double>[0, 0.5],
          ),
        ),
      ),
    );
  }
}
