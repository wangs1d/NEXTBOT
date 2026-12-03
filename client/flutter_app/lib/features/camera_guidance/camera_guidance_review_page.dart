import "dart:async";
import "dart:io";

import "package:flutter/material.dart";
import "package:image_picker/image_picker.dart";

import "photo_evaluation.dart";

/// Phase 4 review surface shown before guided captures re-enter the chat
/// upload pipeline.
class CameraGuidanceReviewPage extends StatefulWidget {
  const CameraGuidanceReviewPage({
    super.key,
    required this.captures,
    this.agentName,
  });

  final List<XFile> captures;
  final String? agentName;

  static Future<List<XFile>?> show(
    BuildContext context, {
    required List<XFile> captures,
    String? agentName,
  }) {
    return Navigator.of(context).push<List<XFile>>(
      MaterialPageRoute<List<XFile>>(
        builder: (_) => CameraGuidanceReviewPage(
          captures: captures,
          agentName: agentName,
        ),
      ),
    );
  }

  @override
  State<CameraGuidanceReviewPage> createState() =>
      _CameraGuidanceReviewPageState();
}

class _CameraGuidanceReviewPageState extends State<CameraGuidanceReviewPage> {
  final CameraPhotoEvaluator _evaluator = const CameraPhotoEvaluator();
  final Map<int, Future<CameraPhotoEvaluation>> _evaluations =
      <int, Future<CameraPhotoEvaluation>>{};

  String get _agentName {
    final String name = widget.agentName?.trim() ?? "";
    return name.isEmpty ? "Agent" : name;
  }

  Future<CameraPhotoEvaluation> _evaluationAt(int index) {
    return _evaluations.putIfAbsent(
      index,
      () => _evaluator.evaluate(widget.captures[index]),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: const Color(0xFF101012),
      appBar: AppBar(
        backgroundColor: const Color(0xFF101012),
        foregroundColor: Colors.white,
        title: const Text("拍摄回顾"),
        leading: IconButton(
          icon: const Icon(Icons.close),
          onPressed: () => Navigator.of(context).pop(),
        ),
      ),
      body: SafeArea(
        child: Column(
          children: <Widget>[
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 12, 20, 18),
              child: Align(
                alignment: Alignment.centerLeft,
                child: Text(
                  "$_agentName 已经看过这组照片",
                  style: const TextStyle(color: Colors.white, fontSize: 17),
                ),
              ),
            ),
            Expanded(
              child: ListView.separated(
                padding: const EdgeInsets.fromLTRB(16, 0, 16, 20),
                itemCount: widget.captures.length,
                separatorBuilder: (_, __) => const SizedBox(height: 14),
                itemBuilder: (BuildContext context, int index) =>
                    _buildPhotoCard(index),
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 16),
              child: SizedBox(
                width: double.infinity,
                height: 48,
                child: FilledButton(
                  onPressed: () => Navigator.of(context).pop(widget.captures),
                  style: FilledButton.styleFrom(
                    backgroundColor: const Color(0xFF56E39F),
                    foregroundColor: Colors.black,
                  ),
                  child: const Text("使用这组照片"),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildPhotoCard(int index) {
    final XFile capture = widget.captures[index];
    return Container(
      clipBehavior: Clip.antiAlias,
      decoration: BoxDecoration(
        color: const Color(0xFF1C1C20),
        borderRadius: BorderRadius.circular(18),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          AspectRatio(
            aspectRatio: 1.45,
            child: Image.file(
              File(capture.path),
              fit: BoxFit.cover,
              errorBuilder: (_, __, ___) => const ColoredBox(
                color: Color(0xFF25252A),
                child: Center(
                  child: Icon(Icons.image_not_supported_outlined,
                      color: Colors.white54, size: 32),
                ),
              ),
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(14, 12, 14, 14),
            child: FutureBuilder<CameraPhotoEvaluation>(
              future: _evaluationAt(index),
              builder: (BuildContext context,
                  AsyncSnapshot<CameraPhotoEvaluation> snapshot) {
                if (!snapshot.hasData) {
                  if (snapshot.hasError) {
                    return _buildEvaluation(
                        index,
                        const CameraPhotoEvaluation(
                          score: 50,
                          headline: "照片已保存",
                          suggestions: <String>["Agent 会在发送后继续分析这张照片"],
                          nextSuggestion: "可以继续使用这组照片",
                        ));
                  }
                  return const SizedBox(
                    height: 54,
                    child: Align(
                      alignment: Alignment.centerLeft,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    ),
                  );
                }
                return _buildEvaluation(index, snapshot.data!);
              },
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildEvaluation(int index, CameraPhotoEvaluation evaluation) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Row(
          children: <Widget>[
            Text(
              "第 ${index + 1} 张",
              style: const TextStyle(color: Colors.white70),
            ),
            const Spacer(),
            Text(
              "${evaluation.score} 分",
              style: const TextStyle(
                color: Color(0xFF56E39F),
                fontWeight: FontWeight.w700,
              ),
            ),
          ],
        ),
        const SizedBox(height: 7),
        Text(
          evaluation.headline,
          style: const TextStyle(
            color: Colors.white,
            fontSize: 16,
            fontWeight: FontWeight.w600,
          ),
        ),
        const SizedBox(height: 6),
        Text(
          evaluation.suggestions.first,
          style: const TextStyle(color: Colors.white60, fontSize: 12),
        ),
        const SizedBox(height: 4),
        Text(
          evaluation.nextSuggestion,
          style: const TextStyle(color: Colors.white38, fontSize: 12),
        ),
      ],
    );
  }
}
