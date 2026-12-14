// 「记住上次滤镜」的落盘链路：写出去的是 FilmLook.id，读回来一个 id，
// 由调用方用 FilmLooks.byId 解释。真实临时目录，不 mock 文件系统。
import "dart:io";

import "package:flutter_test/flutter_test.dart";
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";

import "package:nextbot/features/camera_guidance/camera_look_store.dart";
import "package:nextbot/features/camera_guidance/look_presets.dart";

import "helpers/temp_path_provider.dart";

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late TempPathProviderPlatform paths;

  setUp(() {
    paths = TempPathProviderPlatform();
    PathProviderPlatform.instance = paths;
  });

  test("没有记录时不编造一个选择", () async {
    expect(await CameraLookStore.load(), isNull);
    expect(CameraLookStore.lastLookId, isNull);
  });

  test("保存后落盘，重新读取拿到同一个 id", () async {
    await CameraLookStore.save(FilmLooks.fuji400h.id);
    expect(CameraLookStore.lastLookId, FilmLooks.fuji400h.id);

    final File file =
        File("${paths.directory.path}${Platform.pathSeparator}camera_look.txt");
    expect(await file.exists(), isTrue);
    expect((await file.readAsString()).trim(), FilmLooks.fuji400h.id);

    // 进程内重读（模拟下次进相机）
    expect(await CameraLookStore.load(), FilmLooks.fuji400h.id);
  });

  test("空 id 被忽略，不会把记忆写成空串", () async {
    await CameraLookStore.save(FilmLooks.cc.id);
    await CameraLookStore.save("   ");
    expect(CameraLookStore.lastLookId, FilmLooks.cc.id);
    expect(await CameraLookStore.load(), FilmLooks.cc.id);
  });

  test("存下来的 id 能被 byId 还原成一个真实胶卷", () async {
    await CameraLookStore.save(FilmLooks.portra400.id);
    final String? id = await CameraLookStore.load();
    expect(FilmLooks.byId(id).id, FilmLooks.portra400.id);
  });

  test("选「原图」也会被记住，不会被当成没选过", () async {
    await CameraLookStore.save(FilmLooks.original.id);
    expect(await CameraLookStore.load(), FilmLooks.original.id);
    expect(FilmLooks.byId(await CameraLookStore.load()).isOriginal, isTrue);
  });
}
