// 系统时钟写入（2026-12-12）：RRULE → EXTRA_DAYS 映射的单测。
// 契约：Calendar 常量 1=周日..7=周六；单向 API，每条闹钟只写一次，
// 重复循环全靠 days 交给系统时钟自己转，映射错 = 响的日子错，必须钉死。
import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/alarm/alarm_models.dart";

void main() {
  group("systemClockDaysFromRule", () {
    test("null/空规则 = 单次闹钟，不写 days", () {
      expect(systemClockDaysFromRule(null), isNull);
      expect(systemClockDaysFromRule(""), isNull);
    });

    test("纯 DAILY → 全周七天循环", () {
      expect(systemClockDaysFromRule("RRULE:FREQ=DAILY"), [1, 2, 3, 4, 5, 6, 7]);
    });

    test("DAILY+BYDAY（工作日档）→ 按天写", () {
      // RRULE BYDAY: MO TU WE TH FR → Calendar 2..6
      expect(systemClockDaysFromRule("RRULE:FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR"), [2, 3, 4, 5, 6]);
    });

    test("WEEKLY+BYDAY → 按天写，含跨位映射（SU=1）", () {
      expect(systemClockDaysFromRule("RRULE:FREQ=WEEKLY;BYDAY=MO,WE"), [2, 4]);
      expect(systemClockDaysFromRule("RRULE:FREQ=WEEKLY;BYDAY=SU,SA"), [1, 7]);
    });

    test("WEEKLY 无 BYDAY → 单次（引擎本就不展开这种规则）", () {
      expect(systemClockDaysFromRule("RRULE:FREQ=WEEKLY"), isNull);
    });

    test("MONTHLY → 系统时钟无月循环档，落单次", () {
      expect(systemClockDaysFromRule("RRULE:FREQ=MONTHLY;BYMONTHDAY=1"), isNull);
    });

    test("非 RRULE / 乱串 → 单次兜底", () {
      expect(systemClockDaysFromRule("随便一串"), isNull);
    });

    test("大小写不敏感（服务端可能下发小写）", () {
      expect(systemClockDaysFromRule("rrule:freq=daily"), [1, 2, 3, 4, 5, 6, 7]);
    });
  });
}
