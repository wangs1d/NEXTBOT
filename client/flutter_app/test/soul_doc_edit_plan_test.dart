import "package:flutter_test/flutter_test.dart";
import "package:nextbot/core/services/memory_center_api.dart";
import "package:nextbot/mobile_ui/mobile_soul_editor_page.dart";

void main() {
  const List<MemoryCenterCoreSection> core = <MemoryCenterCoreSection>[
    MemoryCenterCoreSection(section: "本我", lines: <String>["我是 king。"]),
    MemoryCenterCoreSection(
        section: "说话", lines: <String>["跟熟人发消息那样，短，直接。", "不知道就说不知道，能查的去查了再回。"]),
  ];
  const List<MapEntry<String, String>> settings = <MapEntry<String, String>>[];

  test("整份文档只编辑 SOUL 句子：改一句能算成改动，不再有处事/相处设置", () {
    String text = buildSoulDocText(core, settings);
    expect(text.contains("处事"), isFalse);
    text = text.replaceFirst("不知道就说不知道，能查的去查了再回。", "不知道就直接说不知道，能查的查完再回。");

    final SoulEditPlan plan = planSoulEdit(text, core, settings);
    expect(plan.error, isNull);
    expect(plan.ops.length, 1);
    expect(plan.ops[0].kind, SoulOpKind.coreLine);
    expect(plan.ops[0].section, 1);
    expect(plan.ops[0].line, 1);
    expect(plan.ops[0].after, "不知道就直接说不知道，能查的查完再回。");
    expect(plan.removedLines, contains("不知道就说不知道，能查的去查了再回。"));
  });

  test("冻结层不能删句，也不能另开段落", () {
    final String original = buildSoulDocText(core, settings);
    final SoulEditPlan deleted = planSoulEdit(
        original.replaceFirst("不知道就说不知道，能查的去查了再回。\n", ""), core, settings);
    expect(deleted.error, isNotNull);
    expect(deleted.ops, isEmpty);

    final SoulEditPlan extraSection =
        planSoulEdit("$original\n\n## 口头禅\n随便", core, settings);
    expect(extraSection.error, isNotNull);
  });

  test("没有改动时 ops 为空", () {
    final SoulEditPlan plan =
        planSoulEdit(buildSoulDocText(core, settings), core, settings);
    expect(plan.error, isNull);
    expect(plan.ops, isEmpty);
  });
}
