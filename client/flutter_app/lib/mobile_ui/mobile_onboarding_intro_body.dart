// 手机端首启开场白（合并版）专用气泡正文：
//   问候（emoji 与上一字粘连，绝不独占一行）
//   空行
//   三问（序号圆徽 + 正文，统一正常字号）
//
// 服务端文案仍是纯文本（聊天记录/历史回放/复制都用同一份 text）；这里的排版
// 只负责把它画得更好看。解析失败 / 文案被改写时自动退回普通文本渲染。
library;

import "package:flutter/material.dart";

import "mobile_theme.dart";

/// 一条消息是否为手机端首启开场白（服务端 pushBubble 用固定 messageId 前缀）。
bool isMobileOnboardingIntroMessage(String messageId) =>
    messageId.startsWith("assistant-onboarding-intro-") ||
    messageId.startsWith("onboarding-intro-");

final RegExp _numberedLine = RegExp(r"^\s*(\d+)\s*[.、:：)）]\s*(.+?)\s*$");

class MobileOnboardingIntroBody extends StatelessWidget {
  const MobileOnboardingIntroBody({
    super.key,
    required this.text,
    required this.palette,
  });

  final String text;
  final MobilePalette palette;

  @override
  Widget build(BuildContext context) {
    final List<String> lines = text.replaceAll("\r\n", "\n").split("\n");
    final List<String> greeting = <String>[];
    final List<_IntroQuestion> questions = <_IntroQuestion>[];
    final List<String> closing = <String>[];
    bool pastGreeting = false;
    for (final String raw in lines) {
      final String line = raw.trim();
      if (line.isEmpty) {
        if (greeting.isNotEmpty) pastGreeting = true;
        continue;
      }
      final RegExpMatch? m = _numberedLine.firstMatch(line);
      if (m != null) {
        pastGreeting = true;
        questions.add(_IntroQuestion(number: m.group(1)!, label: m.group(2)!));
        continue;
      }
      if (!pastGreeting && questions.isEmpty) {
        greeting.add(line);
      } else {
        closing.add(line);
      }
    }
    // 解析不出「问候 + 至少一问」的异常文案：退回普通文本，不误伤。
    if (greeting.isEmpty || questions.isEmpty) {
      return Text(
        text,
        style: TextStyle(
          color: palette.assistantBubbleText,
          fontSize: 16,
          height: 1.6,
        ),
      );
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        Text(
          // 粘住 emoji：与上一字之间用不换行空格，避免 😊 被挤到单独一行。
          greeting.join("\n").replaceAll(" ", "\u00A0"),
          style: TextStyle(
            color: palette.assistantBubbleText,
            fontSize: 16,
            height: 1.55,
          ),
        ),
        const SizedBox(height: 16),
        for (int i = 0; i < questions.length; i++) ...<Widget>[
          _IntroQuestionRow(
            question: questions[i],
            palette: palette,
          ),
          if (i != questions.length - 1) const SizedBox(height: 11),
        ],
        if (closing.isNotEmpty) ...<Widget>[
          const SizedBox(height: 16),
          Text(
            closing.join("\n"),
            style: TextStyle(
              color: palette.assistantBubbleText,
              fontSize: 16,
              height: 1.55,
            ),
          ),
        ],
      ],
    );
  }
}

class _IntroQuestion {
  const _IntroQuestion({required this.number, required this.label});

  final String number;
  final String label;
}

class _IntroQuestionRow extends StatelessWidget {
  const _IntroQuestionRow({required this.question, required this.palette});

  final _IntroQuestion question;
  final MobilePalette palette;

  @override
  Widget build(BuildContext context) {
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Container(
          width: 22,
          height: 22,
          margin: const EdgeInsets.only(top: 2),
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: palette.assistantBubbleText.withValues(alpha: 0.10),
            shape: BoxShape.circle,
          ),
          child: Text(
            question.number,
            style: TextStyle(
              color: palette.assistantBubbleText.withValues(alpha: 0.9),
              fontSize: 12,
              height: 1.0,
              fontWeight: FontWeight.w600,
            ),
          ),
        ),
        const SizedBox(width: 10),
        Expanded(
          child: Text(
            question.label,
            style: TextStyle(
              color: palette.assistantBubbleText,
              fontSize: 16,
              height: 1.5,
            ),
          ),
        ),
      ],
    );
  }
}