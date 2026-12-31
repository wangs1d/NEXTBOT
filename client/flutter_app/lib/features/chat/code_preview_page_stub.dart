import "package:flutter/material.dart";

/// Web 端占位（Chat 在 Web 端不提供代码作品内嵌预览）。
class CodePreviewPage extends StatelessWidget {
  const CodePreviewPage({
    super.key,
    required this.url,
    required this.title,
    this.downloadPath,
    this.imageUrl,
  });

  final String url;
  final String title;
  final String? downloadPath;
  final String? imageUrl;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text(title.isEmpty ? "真实效果" : title)),
      body: Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: SelectableText("当前平台不支持内嵌预览，请在手机或电脑客户端打开：\n$url"),
        ),
      ),
    );
  }
}
