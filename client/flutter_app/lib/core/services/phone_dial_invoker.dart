import "package:flutter/foundation.dart";
import "package:flutter/services.dart";
import "package:url_launcher/url_launcher.dart";

/// 手机桥接拨号的原生通道包装。
///
/// 与 Android 端 [PhoneBridgePlugin]（Kotlin）配套：
/// `dial` 拉起原生拨号确认窗，用户确认后 ACTION_CALL/ACTION_DIAL，
/// 返回 `{ok, state, ...}`；`mode: "dialpad"` 时只把号码放进系统拨号盘（用户自己拨）。
/// 任何异常都归一化为 `{ok: false, error: ...}`，不会向调用方抛出。
class PhoneDialInvoker {
  PhoneDialInvoker._();

  static const MethodChannel _channel = MethodChannel("pai/phone_bridge");

  static Future<Map<String, dynamic>> dial({
    required String number,
    String contactName = "",
    String reason = "",
    String mode = "direct",
    int confirmTimeoutSec = 20,
  }) async {
    if (kIsWeb || defaultTargetPlatform != TargetPlatform.android) {
      return <String, dynamic>{"ok": false, "error": "unsupported_platform"};
    }
    try {
      final dynamic raw = await _channel.invokeMethod<dynamic>("dial", <String, dynamic>{
        "number": number,
        "contactName": contactName,
        "reason": reason,
        "mode": mode,
        "confirmTimeoutSec": confirmTimeoutSec,
      });
      if (raw is Map) {
        return raw.map<String, dynamic>(
          (Object? k, Object? v) => MapEntry(k?.toString() ?? "", v),
        );
      }
      return <String, dynamic>{"ok": false, "error": "bad_native_result"};
    } on PlatformException catch (e) {
      return <String, dynamic>{
        "ok": false,
        "error": e.code,
        if (e.message != null) "message": e.message,
      };
    } on MissingPluginException {
      return <String, dynamic>{"ok": false, "error": "native_channel_missing"};
    } catch (e) {
      return <String, dynamic>{"ok": false, "error": "dial_exception:$e"};
    }
  }

  /// 把号码填进系统拨号盘（`ACTION_DIAL` 预填，不直接呼出）：2026-12-31 用户定，
  /// 快递卡/详情页的「联系快递员」一律走这里。原生不可用（非安卓 / 无插件）时
  /// 回落 `tel:` 链接；两者都不行返回 false，由调用方把号码提示给用户。
  static Future<bool> openDialPad({
    required String number,
    String contactName = "",
  }) async {
    final Map<String, dynamic> r = await dial(
      number: number,
      contactName: contactName,
      reason: "快递员联系",
      mode: "dialpad",
    );
    if (r["ok"] == true) return true;
    try {
      return await launchUrl(Uri.parse("tel:$number"), mode: LaunchMode.externalApplication);
    } catch (_) {
      return false;
    }
  }
}
