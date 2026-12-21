#pragma once
#include <commctrl.h>
#include <cmath>
#include <new>
#include "product-brand.h"
#include "restart-text.h"
namespace restart_banner {
constexpr wchar_t stateKey[] = L"HarnessInstaller.RestartBanner";
constexpr int iconId = 0xffff, titleId = 76, bodyId = 1030;
constexpr int phaseCount = 2;
struct Paragraph {
    LPCWSTR text{};
    LONG height{};
    HBITMAP bitmap{};
};
struct Style {
    DLGPROC previous;
    HBRUSH brush;
    HFONT font;
    HFONT titleFont;
    COLORREF background;
    COLORREF foreground;
    UINT dpi;
    Paragraph paragraphs[phaseCount]{};
    int phase = -1;
    BOOL motion = TRUE;
    ULONGLONG started = GetTickCount64();
    RECT track{};
    HDC trackDC{};
    HBITMAP buffer{};

    int px(int value) const { return MulDiv(value, dpi, 96); }
    int left() const { return px(20) + px(32) + px(12); }
    int bodyWidth() const { return px(388) - left() - px(20); }
    ~Style() {
        if (trackDC) DeleteDC(trackDC);
        if (buffer) DeleteObject(buffer);
        for (auto& body : paragraphs) if (body.bitmap) DeleteObject(body.bitmap);
        DeleteObject(font);
        DeleteObject(brush);
        DeleteObject(titleFont);
    }
};

// Use a text static for accessibility. DirectWrite supplies only the pixels.
inline LRESULT CALLBACK BodyProc(HWND label, UINT message, WPARAM wp, LPARAM lp, UINT_PTR, DWORD_PTR) {
    if (message == WM_PAINT || message == WM_PRINTCLIENT) {
        const auto* state = static_cast<Style*>(GetPropW(GetParent(label), stateKey));
        if (state && state->phase >= 0 && state->paragraphs[state->phase].bitmap) {
            const auto& body = state->paragraphs[state->phase];
            PAINTSTRUCT paint{};
            HDC dc = message == WM_PAINT ? BeginPaint(label, &paint) : reinterpret_cast<HDC>(wp);
            HDC source = CreateCompatibleDC(dc);
            if (source) {
                SelectObject(source, body.bitmap);
                BitBlt(dc, 0, 0, state->bodyWidth(), body.height, source, 0, 0, SRCCOPY);
                DeleteDC(source);
            }
            if (message == WM_PAINT) EndPaint(label, &paint);
            return 0;
        }
    }
    if (message == WM_NCDESTROY) RemoveWindowSubclass(label, BodyProc, 1);
    return DefSubclassProc(label, message, wp, lp);
}

inline void PaintTrack(HDC dc, const Style& state) {
    const RECT& track = state.track;
    if (!state.buffer || !RectVisible(dc, &track)) return;
    const int width = track.right - track.left, height = track.bottom - track.top;
    const bool dark = state.background != RGB(255,255,255);
    const COLORREF rail = dark ? RGB(61,63,69) : RGB(230,232,236);
    const double cycle = static_cast<double>((GetTickCount64() - state.started) % 2400) / 2400.0;
    const double position = state.motion ? 0.5 - 0.5 * std::cos(6.283185307179586 * cycle) : 0.5;
    const int span = width / 4;
    const int left = static_cast<int>(std::lround((width - span) * position));
    RECT rect{0, 0, width, height};
    FillRect(state.trackDC, &rect, state.brush);
    SetDCBrushColor(state.trackDC, rail);
    RoundRect(state.trackDC, 0, 0, width, height, height, height);
    SetDCBrushColor(state.trackDC, state.foreground);
    RoundRect(state.trackDC, left, 0, left + span, height, height, height);
    BitBlt(dc, track.left, track.top, width, height, state.trackDC, 0, 0, SRCCOPY);
}

inline void Animate(HWND window) {
    const auto* state = static_cast<Style*>(GetPropW(window, stateKey));
    if (state && state->motion && state->buffer && state->phase >= 0) InvalidateRect(window, &state->track, FALSE);
}

inline void ShowPhase(HWND window, int phase) {
    auto* state = static_cast<Style*>(GetPropW(window, stateKey));
    if (!state || phase < 0 || phase >= phaseCount || phase == state->phase) return;
    const bool first = state->phase < 0;
    state->phase = phase;
    const auto& body = state->paragraphs[phase];
    const int padding = state->px(20), iconSize = state->px(32), titleHeight = state->px(22);
    const int width = state->px(388), bodyTop = padding + titleHeight + state->px(4);
    const int trackTop = bodyTop + body.height + state->px(16);
    state->track = {padding, trackTop, width - padding, trackTop + state->px(4)};
    RECT client{}, outer{};
    GetClientRect(window, &client);
    GetWindowRect(window, &outer);
    const int newWidth = width + outer.right - outer.left - client.right;
    const int newHeight = state->track.bottom + padding + outer.bottom - outer.top - client.bottom;
    SetWindowPos(window, nullptr, (outer.left + outer.right - newWidth) / 2,
        (outer.top + outer.bottom - newHeight) / 2, newWidth, newHeight,
        SWP_NOACTIVATE | SWP_NOZORDER | (first ? 0 : SWP_NOMOVE));
    const HWND label = GetDlgItem(window, bodyId);
    SetWindowPos(GetDlgItem(window, iconId), nullptr, padding, padding + state->px(2), iconSize, iconSize, SWP_NOZORDER);
    SetWindowPos(GetDlgItem(window, titleId), nullptr, state->left(), padding, state->bodyWidth(), titleHeight, SWP_NOZORDER);
    SetWindowPos(label, nullptr, state->left(), bodyTop, state->bodyWidth(), body.height, SWP_NOZORDER);
    SetWindowTextW(label, body.text);
    RedrawWindow(window, nullptr, nullptr, RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_UPDATENOW);
}

inline INT_PTR CALLBACK DialogProc(HWND window, UINT message, WPARAM wp, LPARAM lp) {
    auto* state = static_cast<Style*>(GetPropW(window, stateKey));
    if (message == WM_NCCALCSIZE && wp) {
        SetWindowLongPtrW(window, DWLP_MSGRESULT, 0);
        return TRUE;
    }
    // Static labels pass pointer hits to the dialog. Let Windows own the move loop.
    if (message == WM_NCHITTEST) {
        SetWindowLongPtrW(window, DWLP_MSGRESULT, HTCAPTION);
        return TRUE;
    }
    if (message == WM_PAINT || message == WM_PRINTCLIENT) {
        PAINTSTRUCT paint{};
        HDC dc = message == WM_PAINT ? BeginPaint(window, &paint) : reinterpret_cast<HDC>(wp);
        RECT bounds{};
        GetClientRect(window, &bounds);
        if (message != WM_PAINT || !EqualRect(&paint.rcPaint, &state->track)) FillRect(dc, &bounds, state->brush);
        PaintTrack(dc, *state);
        if (message == WM_PAINT) EndPaint(window, &paint);
        return TRUE;
    }
    if (message == WM_CTLCOLORDLG || message == WM_CTLCOLORSTATIC) {
        const auto dc = reinterpret_cast<HDC>(wp);
        SetTextColor(dc, state->foreground);
        SetBkColor(dc, state->background);
        return reinterpret_cast<INT_PTR>(state->brush);
    }
    auto result = state->previous(window, message, wp, lp);
    if (message == WM_NCDESTROY) {
        RemovePropW(window, stateKey);
        delete state;
    }
    return result;
}
}

// The localized strings belong to the status process and must outlive the dialog.
static void InstallerStyleRestartBanner(HWND window, LPCWSTR const* texts,
    LPCWSTR locale, LPCWSTR face, int logicalFontSize, COLORREF background, COLORREF foreground) {
    const HWND label = GetDlgItem(window, restart_banner::bodyId);
    const HWND icon = GetDlgItem(window, restart_banner::iconId);
    if (!label || !icon) return;
    const HMODULE user = GetModuleHandleW(L"user32.dll");
#pragma warning(push)
#pragma warning(disable: 4191)
    const auto getDpi = reinterpret_cast<decltype(&GetDpiForWindow)>(GetProcAddress(user, "GetDpiForWindow"));
#pragma warning(pop)
    const UINT dpi = getDpi ? getDpi(window) : 96;
    const auto px = [dpi](int value) { return MulDiv(value, dpi, 96); };
    HMODULE module;
    if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_PIN,
        reinterpret_cast<LPCWSTR>(&restart_banner::DialogProc), &module)) return;
    auto* state = new (std::nothrow) restart_banner::Style{
        reinterpret_cast<DLGPROC>(GetWindowLongPtrW(window, DWLP_DLGPROC)), CreateSolidBrush(background),
        CreateFontW(-px(logicalFontSize), 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE, DEFAULT_CHARSET,
            OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH, face), CreateFontW(-px(16), 0, 0, 0, FW_SEMIBOLD, FALSE, FALSE, FALSE, DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH, face), background, foreground, dpi};
    if (!state) return;
    if (!state->brush || !state->titleFont || !state->font || !SetPropW(window, restart_banner::stateKey, state)) {
        delete state;
        return;
    }
    SetWindowLongPtrW(window, DWLP_DLGPROC, reinterpret_cast<LONG_PTR>(&restart_banner::DialogProc));
    SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, &state->motion, 0);
    const bool useBitmaps = SetWindowSubclass(label, restart_banner::BodyProc, 1, 0) != FALSE;
    HDC dc = GetDC(window);
    HGDIOBJ previous = SelectObject(dc, state->font);
    for (size_t i = 0; i < ARRAYSIZE(state->paragraphs); ++i) {
        auto& body = state->paragraphs[i];
        body.text = texts[i];
        RECT paragraph{0, 0, state->bodyWidth(), 0};
        DrawTextW(dc, body.text, -1, &paragraph, DT_CALCRECT | DT_WORDBREAK | DT_NOPREFIX | DT_EDITCONTROL);
        body.height = paragraph.bottom;
        if (useBitmaps) body.bitmap = RenderRestartParagraph(window, body.text, face, locale,
            logicalFontSize, state->bodyWidth(), dpi, background, foreground, body.height);
    }
    SelectObject(dc, previous);
    state->trackDC = CreateCompatibleDC(dc);
    if (state->trackDC) {
        state->buffer = CreateCompatibleBitmap(dc, px(388) - 2 * px(20), px(4));
        if (state->buffer) {
            SelectObject(state->trackDC, state->buffer);
            SelectObject(state->trackDC, GetStockObject(NULL_PEN));
            SelectObject(state->trackDC, GetStockObject(DC_BRUSH));
        }
    }
    ReleaseDC(window, dc);
    // The stock Banner dialog has a raised system edge outside the themed client area.
    SetWindowLongPtrW(window, GWL_STYLE, GetWindowLongPtrW(window, GWL_STYLE) & ~DS_MODALFRAME);
    SetWindowLongPtrW(window, GWL_EXSTYLE, GetWindowLongPtrW(window, GWL_EXSTYLE) &
        ~(WS_EX_DLGMODALFRAME | WS_EX_WINDOWEDGE));
    const BOOL dark = background != RGB(255, 255, 255);
    DwmSetWindowAttribute(window, DWMWA_USE_IMMERSIVE_DARK_MODE, &dark, sizeof(dark));
    ApplyInstallerDwmFrame(window);
    const HWND title = GetDlgItem(window, restart_banner::titleId);
    SetWindowLongPtrW(title, GWL_STYLE, (GetWindowLongPtrW(title, GWL_STYLE) & ~SS_TYPEMASK) | SS_LEFT | SS_NOPREFIX);
    SetWindowTextW(title, installer_brand::productName);
    SendMessageW(title, WM_SETFONT, reinterpret_cast<WPARAM>(state->titleFont), FALSE);
    const LONG_PTR style = GetWindowLongPtrW(label, GWL_STYLE);
    SetWindowLongPtrW(label, GWL_STYLE, (style & ~SS_TYPEMASK) | SS_LEFT | SS_NOPREFIX | SS_EDITCONTROL);
    SendMessageW(label, WM_SETFONT, reinterpret_cast<WPARAM>(state->font), FALSE);
    restart_banner::ShowPhase(window, 0);
}
