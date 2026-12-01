import "dart:ui" show ImageFilter;

import "package:flutter/material.dart";

/// 一块「玻璃」。
///
/// 深浅两套都是**同一套做法**，只是明暗反过来：
/// - 深色：半透明白叠在黑底上（白 7.5% → 2.8%），细白描边；
/// - 浅色：半透明白叠在浅灰底上（白 88% → 62%），细黑描边 + 极淡投影。
///
/// 没有色相——用户定调只要黑白。玻璃的"厚度"靠三样东西：上亮下暗的
/// 纵向落差、比底色亮一档的填充、一圈 0.5px 的边；缺一样就变成塑料片。
/// 必须真糊到底（页面垫了 [MobileGlassHalo]），纯色底上盖 blur 等于没糊。
class MobileGlassPanel extends StatelessWidget {
  const MobileGlassPanel({
    super.key,
    required this.radius,
    required this.child,
    this.padding,
    this.blur = 22,
  });

  final BorderRadius radius;
  final Widget child;
  final EdgeInsets? padding;
  final double blur;

  @override
  Widget build(BuildContext context) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    return Container(
      // 投影放在裁剪外面，否则会被 ClipRRect 一起裁掉（浅色玻璃靠它浮起来）。
      decoration: BoxDecoration(
        borderRadius: radius,
        boxShadow: dark
            ? null
            : <BoxShadow>[
                BoxShadow(
                  color: const Color(0xFF000000).withValues(alpha: 0.045),
                  blurRadius: 16,
                  offset: const Offset(0, 6),
                ),
              ],
      ),
      child: ClipRRect(
        borderRadius: radius,
        // 与名字胶囊/顶栏圆钮同款：不 saveLayer 的话模糊核会采样到圆角外，
        // 糊出一圈毛边。
        clipBehavior: Clip.antiAliasWithSaveLayer,
        child: BackdropFilter(
          filter: ImageFilter.blur(sigmaX: blur, sigmaY: blur),
          child: Container(
            padding: padding,
            decoration: BoxDecoration(
              borderRadius: radius,
              gradient: LinearGradient(
                begin: Alignment.topCenter,
                end: Alignment.bottomCenter,
                colors: dark
                    ? <Color>[
                        Colors.white.withValues(alpha: 0.075),
                        Colors.white.withValues(alpha: 0.028),
                      ]
                    : <Color>[
                        Colors.white.withValues(alpha: 0.88),
                        Colors.white.withValues(alpha: 0.62),
                      ],
              ),
              border: Border.all(
                color: dark
                    ? Colors.white.withValues(alpha: 0.10)
                    : const Color(0xFF000000).withValues(alpha: 0.055),
                width: 0.5,
              ),
            ),
            child: child,
          ),
        ),
      ),
    );
  }
}

/// 页面的底光：顶部一抹极淡的光，往下 60% 化没。
///
/// 它的唯一职责是给玻璃面板提供「可糊的东西」——纯色底上盖 blur 是看不见
/// 任何变化的，加了这层才有明暗层次。深色用白光 5.5%，浅色用白光 45%
/// （浅色底是浅灰，白光把顶部提亮，玻璃卡上半部才有反光感）。
class MobileGlassHalo extends StatelessWidget {
  const MobileGlassHalo({super.key, required this.dark});

  final bool dark;

  @override
  Widget build(BuildContext context) {
    return IgnorePointer(
      child: DecoratedBox(
        decoration: BoxDecoration(
          gradient: RadialGradient(
            center: const Alignment(0, -1.15),
            radius: 1.05,
            colors: <Color>[
              Colors.white.withValues(alpha: dark ? 0.055 : 0.45),
              Colors.white.withValues(alpha: 0),
            ],
            stops: const <double>[0, 0.62],
          ),
        ),
      ),
    );
  }
}
