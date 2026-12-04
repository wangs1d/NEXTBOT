import "package:flutter/widgets.dart";

/// Lets services without a `BuildContext` (the phone bridge, for example) open
/// a page inside the running app.
///
/// The mobile shell owns the navigator key and registers it here; when no shell
/// is mounted the accessors stay null and callers fall back to background work.
abstract final class AppNavigator {
  static GlobalKey<NavigatorState>? key;

  static BuildContext? get context => key?.currentContext;

  static bool get isAvailable => context != null;
}
