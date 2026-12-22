#pragma once
#include <shellapi.h>
#include <memory>
#include <string>
#include "process-handles.h"
#include "restart-banner.h"
#include "restart-wait.h"

extern "C" __declspec(dllexport) int __cdecl InstallerFindProcess(LPCWSTR executable);

namespace restart_status {
struct Owner {
    InstallerHandle job{CreateJobObjectW(nullptr, nullptr)};
    InstallerHandle launching{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
    InstallerHandle worker;
    std::wstring target;
    ULONGLONG started = 0;
};

struct Launch {
    std::wstring command;
    std::wstring program;
    std::wstring directory;
    InstallerHandle job;
    InstallerHandle signal;
    InstallerAttributes attributes;
};

// Only the status process inherits the read-only phase event. Its job stays outside the app's process tree.
static DWORD WINAPI LaunchWorker(void* data) {
    std::unique_ptr<Launch> launch(static_cast<Launch*>(data));
    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof(startup);
    startup.lpAttributeList = launch->attributes.list;
    PROCESS_INFORMATION process{};
    if (!CreateProcessW(launch->program.c_str(), &launch->command[0], nullptr, nullptr, TRUE,
            EXTENDED_STARTUPINFO_PRESENT, nullptr, launch->directory.c_str(), &startup.StartupInfo, &process)) return 0;
    CloseHandle(process.hThread);
    launch.reset(); // The installer now holds the only job handle.
    WaitForSingleObject(process.hProcess, INFINITE);
    CloseHandle(process.hProcess);
    return 0;
}

struct WindowSearch {
    LPCWSTR target;
    HWND found = nullptr;
};

// Only the loaded workspace or welcome window is marked by Desktop, never its auxiliary dialogs.
static BOOL CALLBACK FindWindowForApp(HWND window, LPARAM parameter) {
    if (!GetPropW(window, L"HarnessInstaller.PrimaryWindow") || !IsWindowVisible(window) || IsIconic(window) ||
        GetWindow(window, GW_OWNER) || (GetWindowLongPtrW(window, GWL_EXSTYLE) & (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE))) return TRUE;
    RECT client{};
    if (!GetClientRect(window, &client) || IsRectEmpty(&client) || !MonitorFromWindow(window, MONITOR_DEFAULTTONULL)) return TRUE;
    DWORD pid = 0;
    GetWindowThreadProcessId(window, &pid);
    InstallerHandle process(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid));
    if (!process.value) return TRUE;
    auto& search = *reinterpret_cast<WindowSearch*>(parameter);
    wchar_t path[32768];
    DWORD count = ARRAYSIZE(path);
    if (!QueryFullProcessImageNameW(process.value, 0, path, &count) ||
        _wcsicmp(path, search.target) != 0) return TRUE;
    DWORD cloaked = 0;
    if (FAILED(DwmGetWindowAttribute(window, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) || cloaked) return TRUE;
    search.found = window;
    return FALSE;
}

static bool TimedOut(ULONGLONG elapsed) {
    if (!RestartWait::Expired(elapsed)) return false;
    OutputDebugStringW(L"Installer: timed out waiting for the primary window.\n");
    return true;
}

struct Progress {
    HANDLE launching;
    LPCWSTR target;
    ULONGLONG started = 0;
    ULONGLONG nextCheck = 0;
    HWND candidate = nullptr;
    wchar_t expanded[32768]{};

    bool Showing(HWND window) {
        const ULONGLONG now = GetTickCount64();
        if (launching) {
            if (WaitForSingleObject(launching, 0) != WAIT_OBJECT_0) return true;
            CloseHandle(launching);
            launching = nullptr;
            started = now;
            restart_banner::ShowPhase(window, 1);
            const DWORD length = GetLongPathNameW(target, expanded, ARRAYSIZE(expanded));
            if (length && length < ARRAYSIZE(expanded)) target = expanded;
        }
        // The installer may still be refreshing its cache before it enters the final wait.
        if (TimedOut(now - started)) return false;
        if (now < nextCheck) return true;
        nextCheck = now + 150;
        WindowSearch search{target};
        EnumWindows(FindWindowForApp, reinterpret_cast<LPARAM>(&search));
        // A window that disappears or is replaced during the show animation cannot finish the handoff.
        if (search.found && search.found == candidate) return false;
        candidate = search.found;
        return true;
    }
};

static INT_PTR CALLBACK Dialog(HWND window, UINT message, WPARAM, LPARAM lp) {
    if (message == WM_INITDIALOG) { SetWindowLongPtrW(window, DWLP_USER, lp); return TRUE; }
    if (message == WM_TIMER) {
        auto* progress = reinterpret_cast<Progress*>(GetWindowLongPtrW(window, DWLP_USER));
        if (progress->Showing(window)) restart_banner::Animate(window);
        else DestroyWindow(window);
        return TRUE;
    }
    if (message == WM_CLOSE) { DestroyWindow(window); return TRUE; }
    if (message == WM_DESTROY) { PostQuitMessage(0); return TRUE; }
    return FALSE;
}
}

// The worker can still be creating the window when the installer commits or aborts.
extern "C" __declspec(dllexport) restart_status::Owner* __cdecl InstallerStartRestartStatus(
        LPCWSTR installer, LPCWSTR target, LPCWSTR theme, int language, LPCWSTR text) noexcept {
    try {
        HMODULE module{};
        if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_PIN,
                reinterpret_cast<LPCWSTR>(&restart_status::LaunchWorker), &module)) return nullptr;
        wchar_t dll[MAX_PATH]{}, system[MAX_PATH]{};
        const DWORD length = GetModuleFileNameW(module, dll, ARRAYSIZE(dll));
        const UINT sysLength = GetSystemDirectoryW(system, ARRAYSIZE(system));
        if (!length || length >= ARRAYSIZE(dll) || !sysLength || sysLength >= ARRAYSIZE(system)) return nullptr;
        auto owner = std::make_unique<restart_status::Owner>();
        owner->target = target;
        auto launch = std::make_unique<restart_status::Launch>();
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        HANDLE self = GetCurrentProcess();
        if (!owner->job.value || !owner->launching.value ||
            !SetInformationJobObject(owner->job.value, JobObjectExtendedLimitInformation, &limits, sizeof(limits)) ||
            !DuplicateHandle(self, owner->job.value, self, &launch->job.value, 0, FALSE, DUPLICATE_SAME_ACCESS) ||
            !DuplicateHandle(self, owner->launching.value, self, &launch->signal.value, SYNCHRONIZE, TRUE, 0) ||
            !launch->attributes.Initialize() ||
            !UpdateProcThreadAttribute(launch->attributes.list, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
                &launch->job.value, sizeof(HANDLE), nullptr, nullptr) ||
            !UpdateProcThreadAttribute(launch->attributes.list, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                &launch->signal.value, sizeof(HANDLE), nullptr, nullptr)) return nullptr;

        // An inherited installation directory would prevent its rename while the status window is alive.
        launch->directory = system;
        launch->program = std::wstring(system) + L"\\rundll32.exe";
        launch->command = L"\"" + launch->program + L"\" \"" + dll + L"\",ShowRestartStatus \"" +
            installer + L"\" \"" + target + L"\" " + std::to_wstring(reinterpret_cast<UINT_PTR>(launch->signal.value)) +
            L" " + std::to_wstring(language) + L" " + theme + L" " + text;
        auto* args = launch.release();
        owner->worker.value = CreateThread(nullptr, 0, restart_status::LaunchWorker, args, 0, nullptr);
        if (!owner->worker.value) { delete args; return nullptr; }
        return owner.release();
    } catch (const std::bad_alloc&) {
        return nullptr; // The installation can continue without the optional window.
    }
}

extern "C" __declspec(dllexport) void __cdecl InstallerRestartLaunching(restart_status::Owner* owner) {
    if (owner && SetEvent(owner->launching.value)) owner->started = GetTickCount64();
}

// Only the installer tail waits. Launch, cache refresh, and backup removal run without waiting for the window.
extern "C" __declspec(dllexport) void __cdecl InstallerCloseRestartStatus(restart_status::Owner* handle, int finish) {
    std::unique_ptr<restart_status::Owner> owner(handle);
    if (!owner || !finish || !owner->started) return;
    restart_status::RestartWait wait;
    // Closing the owner's job stops only the status process. Desktop runs outside this job.
    while (WaitForSingleObject(owner->worker.value, wait.Delay(GetTickCount64() - owner->started)) == WAIT_TIMEOUT) {
        const ULONGLONG elapsed = GetTickCount64() - owner->started;
        if (restart_status::TimedOut(elapsed)) return;
        if (wait.ProcessGone(InstallerFindProcess(owner->target.c_str()), elapsed)) {
            OutputDebugStringW(L"Installer: application absent on three consecutive checks after launch.\n");
            return;
        }
    }
}

#if defined(_M_IX86)
#pragma comment(linker, "/EXPORT:ShowRestartStatusW=_ShowRestartStatusW@16")
#else
#pragma comment(linker, "/EXPORT:ShowRestartStatusW")
#endif
extern "C" void CALLBACK ShowRestartStatusW(HWND, HINSTANCE instance, LPWSTR raw, int) {
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
    if (!raw || *raw != L'"') return;
    wchar_t* end = wcschr(raw + 1, L'"');
    if (!end || end[1] != L' ') return;
    *end = 0;
    const wchar_t* installer = raw + 1;
    if (end[2] != L'"') return;
    const wchar_t* target = end + 3;
    end = wcschr(end + 3, L'"');
    if (!end || end[1] != L' ') return;
    *end = 0;
    wchar_t* lang{};
    const UINT_PTR handle = static_cast<UINT_PTR>(wcstoull(end + 2, &lang, 10));
    if (!handle || *lang != L' ') return;
    restart_status::Progress progress{reinterpret_cast<HANDLE>(handle), target};
    wchar_t* theme{};
    const long language = wcstol(lang + 1, &theme, 10);
    if (*theme != L' ') return;
    wchar_t* text = wcschr(++theme, L' ');
    if (!text) return;
    *text++ = 0;
    LPCWSTR texts[restart_banner::phaseCount]{text};
    for (size_t i = 1; i < ARRAYSIZE(texts); ++i) {
        text = wcschr(text, L'|');
        if (!text) return;
        *text++ = 0;
        texts[i] = text;
    }
    const bool dark = wcscmp(theme, L"dark") == 0;
    wchar_t locale[LOCALE_NAME_MAX_LENGTH]{};
    LCIDToLocaleName(MAKELCID(language, SORT_DEFAULT), locale, ARRAYSIZE(locale), 0);
#pragma warning(push)
#pragma warning(disable: 4191)
    const auto setDpi = reinterpret_cast<decltype(&SetThreadDpiAwarenessContext)>(
        GetProcAddress(GetModuleHandleW(L"user32.dll"), "SetThreadDpiAwarenessContext"));
#pragma warning(pop)
    if (setDpi) setDpi(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    struct { DLGTEMPLATE dialog; WORD menu, cls, title; } layout{};
    layout.dialog.style = WS_POPUP | DS_CENTER | DS_MODALFRAME;
    layout.dialog.dwExtendedStyle = WS_EX_APPWINDOW;
    layout.dialog.cx = 180;
    layout.dialog.cy = 50;
    HWND window = CreateDialogIndirectParamW(instance, &layout.dialog, nullptr, restart_status::Dialog, reinterpret_cast<LPARAM>(&progress));
    if (!window) return;
    SetWindowTextW(window, installer_brand::productName);
    const DWORD style = WS_CHILD | WS_VISIBLE;
    HWND image = CreateWindowW(L"STATIC", L"", style | SS_ICON, 0,0,0,0, window,
        reinterpret_cast<HMENU>(restart_banner::iconId), instance, nullptr);
    HWND title = CreateWindowW(L"STATIC", L"", style, 0,0,0,0, window, reinterpret_cast<HMENU>(restart_banner::titleId), instance, nullptr);
    HWND label = CreateWindowW(L"STATIC", texts[0], style, 0,0,0,0, window, reinterpret_cast<HMENU>(restart_banner::bodyId), instance, nullptr);
    if (!image || !title || !label) { DestroyWindow(window); return; }
    HICON large{}, smallIcon{};
    ExtractIconExW(installer, 0, &large, &smallIcon, 1);
    SendMessageW(image, STM_SETICON, reinterpret_cast<WPARAM>(large), 0);
    SendMessageW(window, WM_SETICON, ICON_BIG, reinterpret_cast<LPARAM>(large));
    SendMessageW(window, WM_SETICON, ICON_SMALL, reinterpret_cast<LPARAM>(smallIcon));
    InstallerStyleRestartBanner(window, texts, locale, L"Microsoft YaHei UI", 14,
        dark ? RGB(21,21,23) : RGB(255,255,255), dark ? RGB(255,255,255) : RGB(15,17,21));
    if (GetPropW(window, restart_banner::stateKey) && progress.Showing(window) && SetTimer(window, 1, 40, nullptr)) {
        ShowWindow(window, SW_SHOWNOACTIVATE);
        MSG message{};
        while (GetMessageW(&message, nullptr, 0, 0) > 0) {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    }
    if (IsWindow(window)) DestroyWindow(window);
    DestroyIcon(large);
    DestroyIcon(smallIcon);
}
