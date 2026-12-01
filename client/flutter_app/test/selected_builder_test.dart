import "package:flutter/widgets.dart";
import "package:flutter_test/flutter_test.dart";
import "package:nextbot/core/widgets/selected_builder.dart";

void main() {
  testWidgets("100 irrelevant stream updates do not rebuild selected chrome",
      (tester) async {
    final source = ChangeNotifier();
    int selected = 0;
    int builds = 0;
    int baselineBuilds = 0;
    await tester.pumpWidget(Column(children: [
      ListenableBuilder(
          listenable: source,
          builder: (_, __) {
            baselineBuilds++;
            return const SizedBox();
          }),
      SelectedBuilder<int>(
          listenable: source,
          select: () => selected,
          builder: (_, value) {
            builds++;
            return const SizedBox();
          }),
    ]));
    for (int i = 0; i < 100; i++) {
      source.notifyListeners();
      await tester.pump();
    }
    expect(builds, 1);
    expect(baselineBuilds, 101);
    // ignore: avoid_print
    print(
        "ENGINEERING_REBUILDS baseline=$baselineBuilds optimized=$builds notifications=100");
    selected++;
    source.notifyListeners();
    await tester.pump();
    expect(builds, 2);
    await tester.pumpWidget(const SizedBox());
    source.dispose();
  });
}
