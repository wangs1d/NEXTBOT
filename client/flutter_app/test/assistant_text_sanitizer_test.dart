import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/utils/assistant_text_sanitizer.dart";
import "package:nextbot/core/utils/content_summary_parser.dart";

void main() {
  test("strips leading timestamp frame from full text", () {
    expect(
      stripAssistantTimestampFrames("[ts:2026-08-08 19:29:02|周六|just now] 你好"),
      "你好",
    );
  });

  test("preserves spaces across streamed chunks", () {
    final AssistantTextSanitizer sanitizer = AssistantTextSanitizer();

    expect(
      sanitizer.ingest("[ts:2026-08-08 19:29:02|周六|just now]Hello"),
      "Hello",
    );
    expect(sanitizer.ingest(" world"), " world");
    expect(sanitizer.ingest("!"), "!");
  });

  test("waits for an incomplete timestamp frame before showing text", () {
    final AssistantTextSanitizer sanitizer = AssistantTextSanitizer();

    expect(sanitizer.ingest("[ts:2026-08-08"), "");
    expect(
      sanitizer.ingest(" 19:29:02|周六|just now]你好"),
      "你好",
    );
  });

  test("does not strip ordinary bracketed content", () {
    final AssistantTextSanitizer sanitizer = AssistantTextSanitizer();

    expect(sanitizer.ingest("[计划] 先检查一下"), "[计划] 先检查一下");
  });

  test("strips echoed variant frame with weekday and relative tail", () {
    expect(
      stripAssistantTimestampFrames("[ts:2026-09-03 21:35:07]周四[now]\n\n王哥，"),
      "王哥，",
    );
  });

  test("strips malformed frame with line break inside (incident form)", () {
    expect(
      stripAssistantTimestampFrames("[ts\n2026-09-03 21:35:07]周四[now]\n王哥，"),
      "王哥，",
    );
  });

  test("stripAllTimestampFrameLines removes frame lines in the middle", () {
    expect(
      stripAssistantProtocolFrames(
        "王哥，\n[ts:2026-09-03 21:35:07]周四[now]\n这照片得用专门的图库搜，",
      ),
      "王哥，\n这照片得用专门的图库搜，",
    );
  });

  test("stripAllTimestampFrameLines removes malformed frame lines", () {
    expect(
      stripAllTimestampFrameLines("开头\n[ts\n2026-09-03 21:35:07]周四[now]\n结尾"),
      "开头\n结尾",
    );
  });

  test("keeps ordinary bracketed lines when removing frame lines", () {
    const text = "前缀 [ts:2026-09-03 21:35:07]周四[now] 后缀\n[计划] 先检查";
    expect(stripAllTimestampFrameLines(text), text);
  });

  test("ingest tolerates malformed frame split across chunks", () {
    final AssistantTextSanitizer sanitizer = AssistantTextSanitizer();

    expect(sanitizer.ingest("[ts"), "");
    expect(sanitizer.ingest("\n2026-09-03 21:35:07]周四[now]"), "");
    expect(sanitizer.ingest("\n王哥，"), "\n王哥，");
  });

  test("ingest drops a frame line arriving mid-stream", () {
    final AssistantTextSanitizer sanitizer = AssistantTextSanitizer();

    expect(sanitizer.ingest("王哥，"), "王哥，");
    expect(sanitizer.ingest("\n[ts:2026-09-03 21:35:07]周四[now]"), "");
    expect(sanitizer.ingest("\n稍等"), "\n稍等");
  });

  test("strips canonical NEXT_UP block", () {
    expect(
      stripAssistantProtocolFrames(
        "行程给你排好了。\n[NEXT_UP_START]\n- 帮我订酒店\n- 看看天气\n[NEXT_UP_END]",
      ).trim(),
      "行程给你排好了。",
    );
  });

  test("strips underscore-missing NEXT_UP variant (2026-10-24 leak)", () {
    expect(
      stripAssistantProtocolFrames(
        "行程给你排好了。\n[NEXT_UPSTART]\n- 帮我订酒店\n- 看看天气\n[NEXT_UP_END]",
      ).trim(),
      "行程给你排好了。",
    );
    expect(
      stripAssistantProtocolFrames(
        "行程给你排好了。\n[NEXT_UPSTART]\n- 帮我订酒店\n[NEXT_UPEND]",
      ).trim(),
      "行程给你排好了。",
    );
  });

  test("removes orphan NEXT_UP markers", () {
    expect(
      stripAssistantProtocolFrames("行程给你排好了。[NEXT_UP_END]").trim(),
      "行程给你排好了。",
    );
  });

  /// 2026-11-12 真机事故：模型把 [NEXT_UP_END] 简写成裸 [END]（不含 UP），
  /// 旧正则不认 → 漏进建议列表/正文。
  test("strips bare [END] shorthand terminator (2026-11-12 leak)", () {
    expect(
      stripAssistantProtocolFrames(
        "其他我自己定。\n[NEXT_UP_START]\n下个月出发，人均一万五\n就按居民岛省钱版排\n[END]",
      ).trim(),
      "其他我自己定。",
    );
    // 无 START 的孤立裸 [END] 也清掉
    expect(
      stripAssistantProtocolFrames("正文说完了。\n[END]\n下一句。").trim(),
      "正文说完了。\n下一句。",
    );
    // 不误伤普通括注
    expect(
      stripAssistantProtocolFrames("比赛打完了 [注1]，下周继续。"),
      "比赛打完了 [注1]，下周继续。",
    );
  });

  test("ingest strips NEXT_UP block arriving mid-stream", () {
    final AssistantTextSanitizer sanitizer = AssistantTextSanitizer();

    expect(sanitizer.ingest("行程给你排好了。\n"), "行程给你排好了。\n");
    expect(
      sanitizer.ingest("[NEXT_UPSTART]\n- 帮我订酒店\n[NEXT_UP_END]"),
      "",
    );
  });

  const String markdownGolden = "## 代码示例\n\n```js\nfunction render() {\n  const a = 1;\n\n\n  return a;   \n}\n```\n\n参考 [链接](https://example.com) 和 \\(a^2+b^2=c^2\\)。";

  test("preserves markdown golden text and fenced code blank lines", () {
    expect(stripAssistantProtocolFrames(markdownGolden), markdownGolden);
    final AssistantTextSanitizer sanitizer = AssistantTextSanitizer();
    final StringBuffer out = StringBuffer();
    for (int i = 0; i < markdownGolden.length; i += 3) {
      final int end = (i + 3 < markdownGolden.length) ? i + 3 : markdownGolden.length;
      out.write(sanitizer.ingest(markdownGolden.substring(i, end)));
    }
    out.write(sanitizer.drainPending());
    expect(out.toString(), markdownGolden);
  });

  test("does not collapse blank lines when text only mentions up/dsml/render/tool_call", () {
    const String sample = "group up dsml tool_call render\n\n\n```txt\nA\n\n\nB\n```";
    expect(stripAssistantProtocolFrames(sample), sample);
    expect(ContentSummaryParser.stripSummaryBlocks(sample), sample);
  });

  test("stream ingest preserves whitespace-only chunks inside code fences", () {
    final AssistantTextSanitizer sanitizer = AssistantTextSanitizer();
    final StringBuffer out = StringBuffer();
    for (final String chunk in <String>["```js\nconst a = 1;", "\n\n  ", "const b = 2;", "   \n", "```"]) {
      out.write(sanitizer.ingest(chunk));
    }
    out.write(sanitizer.drainPending());
    expect(out.toString(), "```js\nconst a = 1;\n\n  const b = 2;   \n```");
  });
}
