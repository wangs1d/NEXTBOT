#ifndef RUNNER_EMBEDDED_FONT_H_
#define RUNNER_EMBEDDED_FONT_H_

#include <windows.h>

#include <string>
#include <vector>

// 与 in-app 主字体同源（pubspec.yaml 内嵌的 MiSans）。
// GDI 用不了 Flutter 的 asset 字体，这里从 flutter_assets 目录把
// MiSans 各字重 OTF 以进程私有方式注册进 GDI；资源缺失时回退
// in-app 字体回退链的 Windows 项（Microsoft YaHei，app_theme.dart）。
// 不回退 Segoe UI：它无中文字形，中文会落到宋体，与主界面观感割裂。
// （原属 schedule_floating_window.cpp；悬浮窗删除后由灵动岛窗口沿用。）

inline bool g_misans_ready = false;  // 至少成功注册一个 MiSans 字重

inline void LoadEmbeddedMiSans() {
  static bool tried = false;
  if (tried) return;
  tried = true;
  wchar_t exe_path[MAX_PATH]{};
  if (GetModuleFileNameW(nullptr, exe_path, MAX_PATH) == 0) return;
  std::wstring dir(exe_path);
  const size_t slash = dir.find_last_of(L"\\/");
  if (slash == std::wstring::npos) return;
  dir.resize(slash + 1);
  const wchar_t* kWeightFiles[] = {
      L"MiSans-Regular.otf", L"MiSans-Medium.otf",
      L"MiSans-Semibold.otf", L"MiSans-Bold.otf"};
  for (const wchar_t* name : kWeightFiles) {
    HANDLE file = CreateFileW(
        (dir + L"data\\flutter_assets\\assets\\fonts\\" + name).c_str(),
        GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) continue;
    LARGE_INTEGER size{};
    if (GetFileSizeEx(file, &size) && size.QuadPart > 0 &&
        size.QuadPart < 64 * 1024 * 1024) {
      std::vector<unsigned char> buf(static_cast<size_t>(size.QuadPart));
      DWORD read = 0;
      if (ReadFile(file, buf.data(), static_cast<DWORD>(buf.size()), &read,
                   nullptr) &&
          read == buf.size()) {
        DWORD count = 0;
        // 进程私有注册（无需 RemoveFontMemResourceEx，随进程退出释放）
        if (AddFontMemResourceEx(buf.data(), read, nullptr, &count) != nullptr) {
          g_misans_ready = true;
        }
      }
    }
    CloseHandle(file);
  }
}

inline const wchar_t* UiFontFamily() {
  return g_misans_ready ? L"MiSans" : L"Microsoft YaHei";
}

inline bool g_misans_island_regular = false;
inline bool g_misans_island_medium = false;
inline bool g_misans_island_semibold = false;

// 岛文字用与应用同一套 MiSans（4 个字重都在 assets 里），必须
// AddFontResourceExW 会话级注册，GDI+ 才认族名；GDI 下 Medium/Semibold
// 是独立族名，需按字重显式点名。
inline void LoadIslandMiSansFonts() {
  static bool tried = false;
  if (tried) return;
  tried = true;
  wchar_t exe_path[MAX_PATH]{};
  if (GetModuleFileNameW(nullptr, exe_path, MAX_PATH) == 0) return;
  std::wstring dir(exe_path);
  const size_t slash = dir.find_last_of(L"\\/");
  if (slash == std::wstring::npos) return;
  dir.resize(slash + 1);
  const wchar_t* kWeightFiles[] = {
      L"MiSans-Regular.otf", L"MiSans-Medium.otf",
      L"MiSans-Semibold.otf", L"MiSans-Bold.otf"};
  for (const wchar_t* name : kWeightFiles) {
    const std::wstring full =
        dir + L"data\\flutter_assets\\assets\\fonts\\" + name;
    if (AddFontResourceExW(full.c_str(), 0, nullptr) > 0) {
      if (wcsstr(name, L"Regular") != nullptr) g_misans_island_regular = true;
      else if (wcsstr(name, L"Medium") != nullptr) g_misans_island_medium = true;
      else if (wcsstr(name, L"Semibold") != nullptr) g_misans_island_semibold = true;
    }
  }
}

inline const wchar_t* IslandFontFamily() {
  LoadIslandMiSansFonts();
  // 族名以字体文件 name 表为准（PrivateFontCollection 实测 2026-10-01）：
  // MiSans Bold 归基础族（nameID1 = "MiSans"），Medium/Semibold 各自独立。
  if (g_misans_island_regular) return L"MiSans";
  return UiFontFamily();  // 回退 Microsoft YaHei
}

// Regular 档（<450）：MiSans Regular；回退时用现有的 Medium 族代替。
inline const wchar_t* IslandFontFamilyRegular() {
  LoadIslandMiSansFonts();
  if (g_misans_island_regular) return L"MiSans";
  return IslandFontFamily();
}

// Medium 在 GDI 的 RIBBI 规则下是独立族名（nameID1，实测
// "MiSans Medium"）：基础族收到 <600 的字重请求不会选出 Medium。
// <600 的字重文字必须显式点名这个族。
inline const wchar_t* IslandFontFamilyMedium() {
  LoadIslandMiSansFonts();
  if (g_misans_island_medium) return L"MiSans Medium";
  return IslandFontFamily();
}

inline const wchar_t* IslandFontFamilySemibold() {
  LoadIslandMiSansFonts();
  if (g_misans_island_semibold) return L"MiSans Semibold";
  // 缺 Semibold 面时落到基础族（Bold）。
  return IslandFontFamily();
}

#endif  // RUNNER_EMBEDDED_FONT_H_
