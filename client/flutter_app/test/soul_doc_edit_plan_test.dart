import "package:flutter_test/flutter_test.dart";
import "package:nextbot/core/services/memory_center_api.dart";
import "package:nextbot/mobile_ui/mobile_soul_editor_page.dart";

void main() {
  const List<MemoryCenterCoreSection> core = <MemoryCenterCoreSection>[
    MemoryCenterCoreSection(section: "本我", lines: <String>["我是 king。"]),
    MemoryCenterCoreSection(
        section: "说话", lines: <String>["跟熟人发消息那样，短，直接。", "不知道就说不知道，能查的去查了再回。"]),
  ];
  const List<MapEntry<String, String>> settings = <MapEntry<String, String>>[
    MapEntry<String, String>("默契度", "能接住他的梗"),
    MapEntry<String, String>("共同梗", "先说实话"),
  ];

  test("整份文档：改一句、删一条、加一条都能算成改动", () {
    String text = buildSoulDocText(core, settings);
    text = text.replaceFirst("不知道就说不知道，能查的去查了再回。", "不知道就直接说不知道，能查的查完再回。");
    text = text.replaceFirst("- 共同梗：先说实话", "");
    text = "$text\n- 以后说话再短一点：先给结论";

    final SoulEditPlan plan = planSoulEdit(text, core, settings);
    expect(plan.error, isNull);
    expect(plan.ops.length, 3);
    expect(plan.ops[0].kind, SoulOpKind.coreLine);
    expect(plan.ops[0].section, 1);
    expect(plan.ops[0].line, 1);
    expect(plan.ops[0].after, "不知道就直接说不知道，能查的查完再回。");
    expect(plan.ops[1].kind, SoulOpKind.deleteEntry);
    expect(plan.ops[1].key, "共同梗");
    expect(plan.ops[2].kind, SoulOpKind.upsertEntry);
    expect(plan.ops[2].key, "以后说话再短一点");
    expect(plan.ops[2].value, "先给结论");
    expect(plan.removedLines, contains("不知道就说不知道，能查的去查了再回。"));
    expect(plan.removedLines, contains("- 共同梗：先说实话"));
    expect(plan.addedLines, contains("- 以后说话再短一点：先给结论"));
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
