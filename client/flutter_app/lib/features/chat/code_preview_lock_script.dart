/// 作品全屏页注入脚本：保证任何作品都能上下/左右滚动与缩放。
///
/// 背景：不少生成式 HTML 作品会写 `html,body{overflow:hidden;height:100%}` +
/// 固定尺寸 canvas，直接塞进 WebView 后既滚不动也看不到全貌。这里在页面
/// 文档创建时覆盖成允许滚动（内联样式优先级高于作品样式表），并补一条允许
/// 缩放的 viewport；缩放由宿主 WebView2 的 setZoomFactor / 手机原生缩放负责。
///
/// 注意：addScriptToExecuteOnDocumentCreated 可能在 `<html>` / `<head>` 尚未
/// 创建时执行，绝不能向 `document` 直接 appendChild，否则会破坏后续 HTML 解析。
const String kCodePreviewViewportScript = r'''
(function () {
  function applyViewport() {
    var host = document.head || document.documentElement;
    if (!host) return;
    var meta = document.querySelector('meta[name="viewport"]');
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'viewport';
      host.appendChild(meta);
    }
    var content = meta.getAttribute('content') || '';
    if (content.indexOf('user-scalable=no') >= 0 ||
        content.indexOf('maximum-scale=1') >= 0 ||
        content.indexOf('width=device-width') < 0) {
      meta.setAttribute('content', 'width=device-width,initial-scale=1,minimum-scale=1,maximum-scale=5,user-scalable=yes,viewport-fit=cover');
    }
  }
  function unlockScroll() {
    if (!document.body) return;
    var nodes = [document.documentElement, document.body];
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (!el || !el.style) continue;
      el.style.overflow = 'auto';
      el.style.overflowX = 'auto';
      el.style.overflowY = 'auto';
      el.style.height = 'auto';
      el.style.minHeight = '100%';
    }
  }
  function apply() { applyViewport(); unlockScroll(); }
  document.addEventListener('DOMContentLoaded', apply);
  window.addEventListener('load', apply);
  setTimeout(apply, 250);
  if (document.documentElement) apply();
})();
''';
