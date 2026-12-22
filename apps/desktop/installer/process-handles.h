// Win32 handle ownership shared by the extraction and restart workers.
#pragma once
#include <vector>

struct InstallerHandle {
    HANDLE value = nullptr;
    InstallerHandle() = default;
    explicit InstallerHandle(HANDLE handle) : value(handle) {}
    InstallerHandle(const InstallerHandle&) = delete;
    InstallerHandle& operator=(const InstallerHandle&) = delete;
    ~InstallerHandle() { Close(); }
    void Close() {
        if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value);
        value = nullptr;
    }
};

struct InstallerAttributes {
    std::vector<unsigned char> storage;
    LPPROC_THREAD_ATTRIBUTE_LIST list = nullptr;
    ~InstallerAttributes() { if (list) DeleteProcThreadAttributeList(list); }
    bool Initialize() {
        SIZE_T size = 0;
        InitializeProcThreadAttributeList(nullptr, 2, 0, &size);
        storage.resize(size);
        auto* candidate = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
        if (!InitializeProcThreadAttributeList(candidate, 2, 0, &size)) return false;
        list = candidate;
        return true;
    }
};
