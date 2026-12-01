import "dart:io";
import "package:flutter_secure_storage/flutter_secure_storage.dart";
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";

/// One isolated directory per test provider; reopening a store shares that directory.
class TempPathProviderPlatform extends PathProviderPlatform {
  TempPathProviderPlatform() {
    FlutterSecureStorage.setMockInitialValues(<String, String>{});
  }
  final Directory directory =
      Directory.systemTemp.createTempSync("nextbot-history-test-");
  @override
  Future<String?> getApplicationDocumentsPath() async => directory.path;
  @override
  Future<String?> getApplicationSupportPath() async => directory.path;
  @override
  Future<String?> getTemporaryPath() async => directory.path;
}
