// Windows x64 process-scoped WASAPI loopback. Never opens a whole-endpoint loopback.
#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <tlhelp32.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <audiopolicy.h>
#include <objbase.h>
#if __has_include(<audioclientactivationparams.h>)
#include <audioclientactivationparams.h>
#else
// SDK ABI introduced in build 20348. llvm-mingw lacks this header, not the API.
enum AUDIOCLIENT_ACTIVATION_TYPE { AUDIOCLIENT_ACTIVATION_TYPE_DEFAULT, AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK };
enum PROCESS_LOOPBACK_MODE { PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE = 0 };
struct AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS { DWORD TargetProcessId; PROCESS_LOOPBACK_MODE ProcessLoopbackMode; };
struct AUDIOCLIENT_ACTIVATION_PARAMS { AUDIOCLIENT_ACTIVATION_TYPE ActivationType; union { AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS ProcessLoopbackParams; }; };
#define VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK L"VAD\\Process_Loopback"
static_assert(sizeof(AUDIOCLIENT_ACTIVATION_PARAMS) == 12, "Windows SDK activation ABI");
#endif
#include "policy.hpp"
#include <atomic>
#include <chrono>
#include <csignal>
#include <cmath>
#include <cstddef>
#include <cstdio>
#include <cstring>
#include <deque>
#include <future>
#include <iostream>
#include <map>
#include <memory>
#include <mutex>
#include <sstream>
#include <thread>

using namespace chdss;
namespace {
HANDLE stop_event = nullptr;
std::atomic<bool> shutdown_requested{false};
std::atomic<const char*> stop_reason{nullptr};
void request_stop(const char* reason) {
  const char* none = nullptr;
  stop_reason.compare_exchange_strong(none, reason);
  shutdown_requested.store(true); SetEvent(stop_event);
}
// A failure after which this capture can never resume (the shared window is gone). Everything else
// is worth one more try: CHDSS relaunches the helper instead of ending the broadcast.
struct Fatal : std::runtime_error {
  std::string code;
  Fatal(const char* message, const char* reason) : std::runtime_error(message), code(reason) {}
};
std::string hresult(HRESULT hr) {
  char code[32]; std::snprintf(code, sizeof(code), "HRESULT 0x%08lX", static_cast<unsigned long>(hr));
  return code;
}
void check(HRESULT hr, const char* context) {
  if (FAILED(hr)) throw std::runtime_error(std::string(context) + " (" + hresult(hr) + ")");
}
std::string utf8(const std::wstring& text) {
  if (text.empty()) return {};
  int size = WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0, nullptr, nullptr);
  std::string out(size, '\0');
  WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), out.data(), size, nullptr, nullptr);
  return out;
}
std::string json_string(const std::string& text) {
  std::string out = "\"";
  for (unsigned char c : text) {
    if (c == '"' || c == '\\') { out += '\\'; out += static_cast<char>(c); }
    else if (c < 32) { char b[7]; std::snprintf(b, sizeof(b), "\\u%04x", c); out += b; }
    else out += static_cast<char>(c);
  }
  return out + "\"";
}
// --diagnostics: the helper reports each step it takes as a {"type":"log"} line on stderr, which the
// diagnostics build of CHDSS writes into its session log. Without the flag nothing extra is printed.
bool diagnostics = false;
// Streams are opened on threads of their own: a line is written in one piece.
void print_line(const std::string& line) {
  static std::mutex mutex;
  std::lock_guard<std::mutex> lock(mutex);
  std::cerr << line + "\n" << std::flush;
}
void diag(const std::string& message) {
  if (!diagnostics) return;
  print_line("{\"type\":\"log\",\"message\":" + json_string(message.size() > 1800 ? message.substr(0, 1800) + " ..." : message) + "}");
}
std::string label(const Process* p, std::uint32_t pid) {
  auto name = p ? name_of(*p) : std::string();
  return std::to_string(pid) + " " + (name.empty() ? "unknown" : name);
}
std::string milliseconds(std::uint64_t ticks) { return std::to_string(ticks / 10000); }
struct Handle {
  HANDLE value = nullptr;
  explicit Handle(HANDLE h = nullptr) : value(h) {}
  ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
};
template<class T> struct Com {
  T* value = nullptr;
  ~Com() { if (value) value->Release(); }
  Com() = default;
  Com(const Com&) = delete;
  Com& operator=(const Com&) = delete;
  T** put() { if (value) value->Release(); value = nullptr; return &value; }
  T* operator->() const { return value; }
};
struct ComRuntime {
  ComRuntime() { check(CoInitializeEx(nullptr, COINIT_MULTITHREADED), "Initialize COM MTA"); }
  ~ComRuntime() { CoUninitialize(); }
};
#ifndef CREATE_WAITABLE_TIMER_HIGH_RESOLUTION
#define CREATE_WAITABLE_TIMER_HIGH_RESOLUTION 0x00000002
#endif
// Waits a few milliseconds and means it. An ordinary wait ends on the system's timer tick, 15.6 ms
// apart by default; Windows 10 version 1803 added timers that do not. Without one the ordinary wait
// is used, and the loop catches up on what became due meanwhile.
class Pace {
  Handle timer_{CreateWaitableTimerExW(nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_MODIFY_STATE | SYNCHRONIZE)};
public:
  bool precise() const { return timer_.value != nullptr; }
  void wait(DWORD milliseconds) {
    LARGE_INTEGER due; due.QuadPart = -static_cast<LONGLONG>(milliseconds) * 10000;
    if (!timer_.value || !SetWaitableTimer(timer_.value, &due, 0, nullptr, nullptr, FALSE)) { WaitForSingleObject(stop_event, milliseconds); return; }
    HANDLE waits[] = {stop_event, timer_.value};
    WaitForMultipleObjects(2, waits, FALSE, milliseconds + 50);
  }
};
// A game that uses every processor core must not starve the sound of the broadcast. The multimedia
// scheduler gives audio threads their share ahead of ordinary work; every audio program uses it.
class AudioPriority {
  using Set = HANDLE(WINAPI*)(LPCWSTR, LPDWORD);
  using Revert = BOOL(WINAPI*)(HANDLE);
  HMODULE library_ = LoadLibraryExW(L"avrt.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
  HANDLE task_ = nullptr;
public:
  AudioPriority() {
    DWORD index = 0;
    auto set = library_ ? reinterpret_cast<Set>(reinterpret_cast<void*>(GetProcAddress(library_, "AvSetMmThreadCharacteristicsW"))) : nullptr;
    if (set) task_ = set(L"Audio", &index);
    if (!task_) SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
  }
  ~AudioPriority() {
    auto revert = library_ ? reinterpret_cast<Revert>(reinterpret_cast<void*>(GetProcAddress(library_, "AvRevertMmThreadCharacteristics"))) : nullptr;
    if (task_ && revert) revert(task_);
    if (library_) FreeLibrary(library_);
  }
  AudioPriority(const AudioPriority&) = delete;
  AudioPriority& operator=(const AudioPriority&) = delete;
  bool scheduled() const { return task_ != nullptr; }
};
// Windows 11 slows down programs without a visible window to save power, and this is one.
void refuse_power_throttling() {
  using Set = BOOL(WINAPI*)(HANDLE, int, LPVOID, DWORD);
  auto set = reinterpret_cast<Set>(reinterpret_cast<void*>(GetProcAddress(GetModuleHandleW(L"kernel32.dll"), "SetProcessInformation")));
  if (!set) return;
  constexpr int power_throttling = 4;                          // ProcessPowerThrottling
  constexpr ULONG execution_speed = 1, timer_resolution = 4;   // named, and switched off
  struct { ULONG Version, ControlMask, StateMask; } state = {1, execution_speed | timer_resolution, 0};
  if (set(GetCurrentProcess(), power_throttling, &state, sizeof(state))) return;
  state.ControlMask = execution_speed; // Before Windows 11 only the execution speed can be named.
  set(GetCurrentProcess(), power_throttling, &state, sizeof(state));
}
bool stopping() { return WaitForSingleObject(stop_event, 0) == WAIT_OBJECT_0; }
BOOL WINAPI console_stop(DWORD event) {
  if (event == CTRL_C_EVENT || event == CTRL_BREAK_EVENT || event == CTRL_CLOSE_EVENT || event == CTRL_SHUTDOWN_EVENT) {
    request_stop("a console control event"); return TRUE;
  }
  return FALSE;
}
void signal_stop(int) { request_stop("a termination signal"); }
std::uint64_t created(HANDLE h) {
  FILETIME a{}, b{}, c{}, d{};
  if (!GetProcessTimes(h, &a, &b, &c, &d)) return 0;
  return (static_cast<std::uint64_t>(a.dwHighDateTime) << 32) | a.dwLowDateTime;
}
// The system process list carries what OpenProcess will not reveal for protected and system
// processes: every process's creation time, parent and executable name. Layout is the documented
// prefix of SYSTEM_PROCESS_INFORMATION, stable since Windows Vista.
struct SystemProcess {
  ULONG NextEntryOffset, NumberOfThreads;
  LARGE_INTEGER WorkingSetPrivateSize;
  ULONG HardFaultCount, NumberOfThreadsHighWatermark;
  ULONGLONG CycleTime;
  LARGE_INTEGER CreateTime, UserTime, KernelTime;
  struct { USHORT Length, MaximumLength; PWSTR Buffer; } ImageName;
  LONG BasePriority;
  HANDLE UniqueProcessId, InheritedFromUniqueProcessId;
};
static_assert(offsetof(SystemProcess, CreateTime) == 32 && offsetof(SystemProcess, ImageName) == 56 &&
  offsetof(SystemProcess, UniqueProcessId) == 80, "SYSTEM_PROCESS_INFORMATION x64 layout");
// Full image paths are immutable for a (pid, creation time) identity; cache them (and the fact that
// a path cannot be read) so each pass costs one system call plus work for new processes only.
using ImageCache = std::map<std::pair<DWORD, std::uint64_t>, std::string>;
// Returns false while a path may still become readable: the process list is then examined again soon.
bool resolve_image(Process& p, const ImageCache& images, ImageCache& seen) {
  if (!p.created) return true;
  auto key = std::make_pair(static_cast<DWORD>(p.pid), p.created);
  auto cached = images.find(key);
  if (cached != images.end()) { p.image = cached->second; seen.emplace(key, p.image); return true; }
  Handle handle(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, p.pid));
  if (!handle.value) {
    // Not permitted is permanent for this process; anything else may be a process still starting.
    if (GetLastError() != ERROR_ACCESS_DENIED) return false;
    seen.emplace(key, std::string());
    return true;
  }
  // The PID may already belong to another process: only accept a path for this exact identity.
  if (created(handle.value) != p.created) return false;
  wchar_t path[32768]; DWORD len = 32768;
  if (QueryFullProcessImageNameW(handle.value, 0, path, &len)) p.image = utf8(std::wstring(path, len));
  if (p.image.empty()) return false;
  seen.emplace(key, p.image);
  return true;
}
// What is known about the process list, kept between passes.
struct Snapshot {
  Processes processes;
  ImageCache images;
  ProcessSignature signature;
  bool complete = false;           // every path that can be read has been read
  bool system_process_list = true; // false while the fallback enumeration is in use
  unsigned reused = 0;
};
bool snapshot_system(Snapshot& last, bool& changed) {
  using Query = LONG(WINAPI*)(ULONG, PVOID, ULONG, PULONG);
  static const auto query = reinterpret_cast<Query>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtQuerySystemInformation"));
  static std::vector<BYTE> buffer(1 << 18);
  if (!query) return false;
  LONG status = 0;
  for (int attempt = 0; attempt < 8; ++attempt) {
    ULONG needed = 0;
    status = query(5 /* SystemProcessInformation */, buffer.data(), static_cast<ULONG>(buffer.size()), &needed);
    if (static_cast<ULONG>(status) != 0xC0000004UL) break; // STATUS_INFO_LENGTH_MISMATCH
    buffer.resize(std::max<std::size_t>(buffer.size() * 2, static_cast<std::size_t>(needed) + 65536));
  }
  if (status < 0) return false;
  auto pid = [](HANDLE id) { return static_cast<std::uint32_t>(reinterpret_cast<std::uintptr_t>(id)); };
  ProcessSignature signature;
  for (std::size_t offset = 0;;) {
    if (offset + sizeof(SystemProcess) > buffer.size()) return false;
    auto entry = reinterpret_cast<const SystemProcess*>(buffer.data() + offset);
    signature.add(pid(entry->UniqueProcessId), pid(entry->InheritedFromUniqueProcessId), static_cast<std::uint64_t>(entry->CreateTime.QuadPart));
    if (!entry->NextEntryOffset) break;
    offset += entry->NextEntryOffset;
  }
  // The same processes as last time. Paths that could not be read yet are tried again now and then.
  if (last.system_process_list && !last.processes.empty() && signature == last.signature && (last.complete || ++last.reused % 16)) { changed = false; return true; }
  Processes out; ImageCache seen;
  bool complete = true;
  for (std::size_t offset = 0;;) {
    auto entry = reinterpret_cast<const SystemProcess*>(buffer.data() + offset);
    Process p{pid(entry->UniqueProcessId), pid(entry->InheritedFromUniqueProcessId), static_cast<std::uint64_t>(entry->CreateTime.QuadPart), ""};
    if (entry->ImageName.Buffer && entry->ImageName.Length)
      p.name = utf8(std::wstring(entry->ImageName.Buffer, entry->ImageName.Length / sizeof(wchar_t)));
    if (!resolve_image(p, last.images, seen)) complete = false;
    out.push_back(std::move(p));
    if (!entry->NextEntryOffset) break;
    offset += entry->NextEntryOffset;
  }
  last.processes = std::move(out); last.images = std::move(seen);
  last.signature = signature; last.complete = complete; last.reused = 0;
  changed = true;
  return true;
}
// Fallback when the system process list is unavailable: ages are only known for processes this user
// may open, so ancestry through protected processes stays uncertain.
void snapshot_toolhelp(Processes& out, const ImageCache& images, ImageCache& seen) {
  Handle snap(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0));
  if (snap.value == INVALID_HANDLE_VALUE) throw std::runtime_error("Cannot enumerate process identities");
  PROCESSENTRY32W entry{}; entry.dwSize = sizeof(entry);
  if (!Process32FirstW(snap.value, &entry)) throw std::runtime_error("Cannot read process snapshot");
  do {
    Process p{entry.th32ProcessID, entry.th32ParentProcessID, 0, ""};
    p.name = utf8(entry.szExeFile);
    Handle handle(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, p.pid));
    if (handle.value) p.created = created(handle.value);
    resolve_image(p, images, seen);
    out.push_back(std::move(p));
  } while (Process32NextW(snap.value, &entry));
  if (GetLastError() != ERROR_NO_MORE_FILES) throw std::runtime_error("Process snapshot incomplete");
}
// Brings the snapshot up to date. Returns false when nothing changed since the last call.
bool refresh(Snapshot& last) {
  bool changed = true;
  if (snapshot_system(last, changed)) { last.system_process_list = true; return changed; }
  Processes out; ImageCache seen;
  snapshot_toolhelp(out, last.images, seen);
  last.processes = std::move(out); last.images = std::move(seen); last.system_process_list = false; last.complete = false;
  return true;
}
Processes snapshot() { Snapshot once; refresh(once); return std::move(once.processes); }

DWORD owner_root(const Processes& ps) {
  auto self = process(ps, GetCurrentProcessId());
  auto parent = self ? process(ps, self->parent) : nullptr;
  if (verified(parent) && parent_edge(self, parent)) {
    auto name = basename(parent->image);
    if (name == "electron.exe" || name == "chdss.exe") return application_root(ps, parent->pid);
  }
  return application_root(ps, GetCurrentProcessId());
}
// Diagnostics: the name and mix format of an output device.
const PROPERTYKEY device_friendly_name = {{0xa45c254e, 0xdf1c, 0x4efd, {0x80, 0x20, 0x67, 0xd1, 0x46, 0xa8, 0x50, 0xe0}}, 14};
std::string describe_device(IMMDevice* device) {
  std::string text = "unnamed device";
  Com<IPropertyStore> store;
  if (SUCCEEDED(device->OpenPropertyStore(STGM_READ, store.put()))) {
    PROPVARIANT name; PropVariantInit(&name);
    if (SUCCEEDED(store->GetValue(device_friendly_name, &name)) && name.vt == VT_LPWSTR && name.pwszVal) text = utf8(name.pwszVal);
    PropVariantClear(&name);
  }
  Com<IAudioClient> client;
  if (SUCCEEDED(device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(client.put())))) {
    WAVEFORMATEX* format = nullptr;
    if (SUCCEEDED(client->GetMixFormat(&format)) && format) {
      text += " (" + std::to_string(format->nSamplesPerSec) + " Hz, " + std::to_string(format->nChannels) + " channels, " + std::to_string(format->wBitsPerSample) + " bit)";
      CoTaskMemFree(format);
    }
  }
  return text;
}
// Diagnostics: the device applications play to by default. A change of it during a share is a
// frequent moment for audio to stop.
std::string default_device() {
  Com<IMMDeviceEnumerator> enumerator;
  if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, __uuidof(IMMDeviceEnumerator), reinterpret_cast<void**>(enumerator.put())))) return "cannot be read";
  Com<IMMDevice> device;
  auto found = enumerator->GetDefaultAudioEndpoint(eRender, eConsole, device.put());
  if (FAILED(found)) return "none (" + hresult(found) + ")";
  return describe_device(device.value);
}
void report_devices() {
  Com<IMMDeviceEnumerator> enumerator;
  Com<IMMDeviceCollection> devices;
  UINT count = 0;
  if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, __uuidof(IMMDeviceEnumerator), reinterpret_cast<void**>(enumerator.put()))) ||
      FAILED(enumerator->EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE, devices.put())) || FAILED(devices->GetCount(&count))) {
    diag("output devices cannot be listed"); return;
  }
  diag(std::to_string(count) + " active output device" + (count == 1 ? "" : "s"));
  for (UINT i = 0; i < count; ++i) {
    Com<IMMDevice> device;
    if (SUCCEEDED(devices->Item(i, device.put()))) diag("output device " + std::to_string(i + 1) + ": " + describe_device(device.value));
  }
}
// Diagnostics: what one scan of the audio sessions found.
struct SessionScan { unsigned devices = 0, sessions = 0, playing = 0, shared = 0, system = 0; };
// Devices and sessions come and go while they are enumerated (headphones unplugged, an application
// closing). Whatever cannot be read is skipped. Only a total failure returns false, and the caller
// then keeps the previous list: a hiccup in session enumeration must never end the share.
bool active_sessions(std::vector<std::uint32_t>& out, SessionScan* scan = nullptr) {
  Com<IMMDeviceEnumerator> enumerator;
  if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, __uuidof(IMMDeviceEnumerator), reinterpret_cast<void**>(enumerator.put())))) return false;
  Com<IMMDeviceCollection> devices;
  if (FAILED(enumerator->EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE, devices.put()))) return false;
  UINT count = 0;
  if (FAILED(devices->GetCount(&count))) return false;
  std::vector<std::uint32_t> pids;
  for (UINT i = 0; i < count; ++i) {
    Com<IMMDevice> device;
    if (FAILED(devices->Item(i, device.put()))) continue;
    Com<IAudioSessionManager2> manager;
    if (FAILED(device->Activate(__uuidof(IAudioSessionManager2), CLSCTX_ALL, nullptr, reinterpret_cast<void**>(manager.put())))) continue;
    Com<IAudioSessionEnumerator> sessions;
    if (FAILED(manager->GetSessionEnumerator(sessions.put()))) continue;
    int size = 0;
    if (FAILED(sessions->GetCount(&size))) continue;
    if (scan) { ++scan->devices; scan->sessions += static_cast<unsigned>(size); }
    for (int j = 0; j < size; ++j) {
      Com<IAudioSessionControl> control;
      if (FAILED(sessions->GetSession(j, control.put()))) continue;
      AudioSessionState state = AudioSessionStateInactive;
      if (FAILED(control->GetState(&state)) || state != AudioSessionStateActive) continue;
      Com<IAudioSessionControl2> session;
      if (FAILED(control->QueryInterface(__uuidof(IAudioSessionControl2), reinterpret_cast<void**>(session.put())))) continue;
      DWORD pid = 0;
      auto result = session->GetProcessId(&pid);
      auto system_sounds = session->IsSystemSoundsSession() == S_OK;
      // Multi-process sessions are ambiguous. Fail closed: neither guess nor capture all.
      if (result == S_OK && pid && !system_sounds) pids.push_back(pid);
      if (scan) { ++scan->playing; if (system_sounds) ++scan->system; else if (result != S_OK || !pid) ++scan->shared; }
    }
  }
  std::sort(pids.begin(), pids.end()); pids.erase(std::unique(pids.begin(), pids.end()), pids.end());
  out = std::move(pids);
  return true;
}
// Enumerating audio sessions asks every output device and can take tens of milliseconds, longer while
// a device appears or disappears. It has a thread of its own so that the audio never waits for it.
class SessionScanner {
public:
  struct Result { std::vector<std::uint32_t> pids; SessionScan scan; bool succeeded = false; };
private:
  std::mutex mutex_;
  Result latest_;
  std::uint64_t completed_ = 0;
  std::thread thread_;
  void run() {
    try {
      ComRuntime com;
      while (!stopping()) {
        Result next;
        next.succeeded = active_sessions(next.pids, &next.scan);
        { std::lock_guard<std::mutex> lock(mutex_); latest_ = std::move(next); ++completed_; }
        WaitForSingleObject(stop_event, 250);
      }
    } catch (const std::exception&) { request_stop("audio sessions cannot be watched"); }
  }
public:
  SessionScanner() : thread_([this] { run(); }) {}
  ~SessionScanner() { SetEvent(stop_event); thread_.join(); }
  SessionScanner(const SessionScanner&) = delete;
  SessionScanner& operator=(const SessionScanner&) = delete;
  // True when a scan finished since `seen`.
  bool take(std::uint64_t& seen, Result& out) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (completed_ == seen) return false;
    seen = completed_; out = latest_;
    return true;
  }
};
struct Listing { const Processes* processes; bool first = true; };
BOOL CALLBACK list_window(HWND hwnd, LPARAM parameter) {
  auto& listing = *reinterpret_cast<Listing*>(parameter);
  if (!IsWindowVisible(hwnd) || GetWindow(hwnd, GW_OWNER)) return TRUE;
  int size = GetWindowTextLengthW(hwnd);
  if (!size) return TRUE;
  std::wstring title(size + 1, L'\0');
  title.resize(GetWindowTextW(hwnd, title.data(), size + 1));
  DWORD pid = 0; GetWindowThreadProcessId(hwnd, &pid);
  auto p = process(*listing.processes, pid);
  if (!verified(p)) return TRUE;
  DWORD root = 0;
  try { root = application_root(*listing.processes, pid); } catch (...) { return TRUE; }
  if (!listing.first) std::cout << ',';
  listing.first = false;
  auto id = reinterpret_cast<std::uintptr_t>(hwnd);
  std::cout << "{\"windowId\":" << id << ",\"pid\":" << pid << ",\"rootPid\":" << root
    << ",\"name\":" << json_string(utf8(title)) << ",\"executable\":" << json_string(p->image)
    << ",\"sourceId\":" << json_string("window:" + std::to_string(id) + ":0") << '}';
  return TRUE;
}
void list_windows() {
  auto ps = snapshot(); Listing listing{&ps};
  std::cout << '[';
  if (!EnumWindows(list_window, reinterpret_cast<LPARAM>(&listing))) throw std::runtime_error("Cannot enumerate windows");
  std::cout << "]\n";
}
void require_supported_windows() {
  using VersionFn = LONG(WINAPI*)(OSVERSIONINFOW*);
  auto fn = reinterpret_cast<VersionFn>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "RtlGetVersion"));
  OSVERSIONINFOW version{}; version.dwOSVersionInfoSize = sizeof(version);
  auto known_version = fn && fn(&version) == 0;
  diag(known_version ? "Windows " + std::to_string(version.dwMajorVersion) + "." + std::to_string(version.dwMinorVersion) + " build " + std::to_string(version.dwBuildNumber) + ", helper process " + std::to_string(GetCurrentProcessId())
    : std::string("the Windows version cannot be read"));
  if (!known_version || !process_loopback_candidate(version.dwMajorVersion, version.dwBuildNumber))
    throw std::runtime_error("Filtered audio requires updated Windows 10 version 2004 (build 19041) or newer. Install Windows updates, or turn off audio for video-only sharing. Unfiltered audio will not be used.");
}
std::uint64_t qpc_100ns() {
  LARGE_INTEGER time{}, frequency{};
  QueryPerformanceCounter(&time); QueryPerformanceFrequency(&frequency);
  return static_cast<std::uint64_t>(static_cast<long double>(time.QuadPart) * 10000000 / frequency.QuadPart);
}
class Activation final : public IActivateAudioInterfaceCompletionHandler, public IAgileObject {
  std::atomic<ULONG> references_{1};
public:
  Handle done{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
  HRESULT result = E_PENDING;
  Com<IAudioClient> client;
  AUDIOCLIENT_ACTIVATION_PARAMS params{};
  PROPVARIANT property{};
  explicit Activation(DWORD pid) {
    if (!done.value) throw std::runtime_error("Cannot create activation event");
    params.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
    params.ProcessLoopbackParams.TargetProcessId = pid;
    params.ProcessLoopbackParams.ProcessLoopbackMode = PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;
    property.vt = VT_BLOB; property.blob.cbSize = sizeof(params);
    property.blob.pBlobData = reinterpret_cast<BYTE*>(&params);
  }
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID iid, void** out) override {
    if (!out) return E_POINTER;
    *out = nullptr;
    if (iid == __uuidof(IUnknown) || iid == __uuidof(IActivateAudioInterfaceCompletionHandler))
      *out = static_cast<IActivateAudioInterfaceCompletionHandler*>(this);
    else if (iid == __uuidof(IAgileObject)) *out = static_cast<IAgileObject*>(this);
    else return E_NOINTERFACE;
    AddRef(); return S_OK;
  }
  ULONG STDMETHODCALLTYPE AddRef() override { return ++references_; }
  ULONG STDMETHODCALLTYPE Release() override {
    auto count = --references_; if (!count) delete this; return count;
  }
  HRESULT STDMETHODCALLTYPE ActivateCompleted(IActivateAudioInterfaceAsyncOperation* operation) override {
    Com<IUnknown> unknown; HRESULT activation = E_FAIL;
    result = operation->GetActivateResult(&activation, unknown.put());
    if (SUCCEEDED(result)) result = activation;
    if (SUCCEEDED(result)) result = unknown->QueryInterface(__uuidof(IAudioClient), reinterpret_cast<void**>(client.put()));
    SetEvent(done.value); return S_OK;
  }
};
class Capture {
  Com<IAudioClient> client_;
  Com<IAudioCaptureClient> capture_;
  Handle event_{CreateEventW(nullptr, FALSE, FALSE, nullptr)};
  Handle process_;
  // Activates a process-loopback client and initializes it. Activation problems throw; a refused
  // Initialize returns its HRESULT so the caller can retry with other parameters on a fresh client.
  HRESULT open(DWORD pid, REFERENCE_TIME buffer) {
    Com<Activation> activation; *activation.put() = new Activation(pid);
    Com<IActivateAudioInterfaceAsyncOperation> operation;
    check(ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, __uuidof(IAudioClient), &activation->property, activation.value, operation.put()), "Activate filtered audio. On Windows 10, install available updates; unsupported systems cannot safely capture filtered audio");
    HANDLE waits[] = {stop_event, activation->done.value};
    auto wait = WaitForMultipleObjects(2, waits, FALSE, 10000);
    if (wait == WAIT_OBJECT_0) throw std::runtime_error("Capture stopped during activation");
    if (wait != WAIT_OBJECT_0 + 1) throw std::runtime_error("Process-loopback activation timed out");
    check(activation->result, "Filtered audio activation failed. On Windows 10, install available updates or use video-only sharing; unfiltered audio will not be used");
    *client_.put() = activation->client.value; client_->AddRef();
    // Request the actual output format. AUTOCONVERTPCM makes Windows resample/remix.
    // Never label an endpoint's native PCM as float/48 kHz.
    WAVEFORMATEX format{};
    format.wFormatTag = WAVE_FORMAT_IEEE_FLOAT; format.nChannels = 2; format.nSamplesPerSec = 48000;
    format.wBitsPerSample = 32; format.nBlockAlign = 8; format.nAvgBytesPerSec = 48000 * 8;
    auto result = client_->Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY, buffer, 0, &format, nullptr);
    if (FAILED(result)) client_.put(); // A client whose Initialize failed cannot be reused.
    return result;
  }
public:
  Process identity;
  Timeline timeline;
  std::uint64_t opened = 0;
  // Diagnostics: what this stream delivered since the last summary, and how it was opened.
  struct Delivered { std::uint64_t packets = 0, frames = 0, silent = 0, bad_stamps = 0, gaps = 0; float peak = 0; };
  Delivered delivered;
  bool large_buffer = true;
  explicit Capture(const Process& p) : process_(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, p.pid)), identity(p) {
    if (!process_.value || created(process_.value) != p.created) throw std::runtime_error("Capture process identity changed");
    if (!event_.value) throw std::runtime_error("Cannot create audio event");
    // Half a second of capture buffer rides out a slow pass (activating another application,
    // enumerating sessions) without losing packets. Some systems only accept the default size.
    auto result = open(p.pid, 5000000);
    if (FAILED(result)) {
      diag("a 500 ms capture buffer was refused for " + label(&p, p.pid) + " (" + hresult(result) + "); trying the default size");
      large_buffer = false;
      result = open(p.pid, 0);
    }
    check(result, "Initialize float32/stereo/48k process loopback");
    check(client_->SetEventHandle(event_.value), "Set loopback event");
    check(client_->GetService(__uuidof(IAudioCaptureClient), reinterpret_cast<void**>(capture_.put())), "Get process capture client");
    if (WaitForSingleObject(process_.value, 0) != WAIT_TIMEOUT) throw std::runtime_error("Application exited during activation");
    check(client_->Start(), "Start process-loopback");
    opened = qpc_100ns();
  }
  ~Capture() { if (client_.value) client_->Stop(); }
  bool alive() const { return WaitForSingleObject(process_.value, 0) == WAIT_TIMEOUT; }
  // `arrival` and `emitted` are frames on the output clock: now, and the first frame not yet produced.
  void drain(std::uint64_t origin, std::int64_t arrival, std::int64_t emitted) {
    UINT32 size = 0;
    for (;;) {
      check(capture_->GetNextPacketSize(&size), "Read loopback packet size");
      if (!size) break;
      BYTE* data = nullptr; DWORD flags = 0; UINT64 position = 0, qpc = 0;
      check(capture_->GetBuffer(&data, &size, &flags, &position, &qpc), "Read loopback packet");
      try {
        std::vector<float> samples(static_cast<std::size_t>(size) * 2, 0.0f);
        if (!(flags & AUDCLNT_BUFFERFLAGS_SILENT) && data)
          std::memcpy(samples.data(), data, samples.size() * sizeof(float));
        for (auto& sample : samples) {
          if (!std::isfinite(sample)) sample = 0;
          delivered.peak = std::max(delivered.peak, std::fabs(sample));
        }
        ++delivered.packets; delivered.frames += size;
        if (flags & AUDCLNT_BUFFERFLAGS_SILENT) ++delivered.silent;
        if (flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR) ++delivered.bad_stamps;
        if (flags & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY) ++delivered.gaps;
        auto stamp = static_cast<std::int64_t>(std::llround((static_cast<long double>(qpc) - static_cast<long double>(origin)) * 48000 / 10000000));
        // A flagged or late timestamp no longer discards the audio: the timeline places it by arrival.
        timeline.push(stamp, std::move(samples), arrival, emitted,
          !(flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR), (flags & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY) != 0);
      } catch (...) { capture_->ReleaseBuffer(size); throw; }
      check(capture_->ReleaseBuffer(size), "Release loopback packet");
    }
  }
};
DWORD WINAPI read_stdin(void*) {
  char buffer[256]; DWORD read = 0;
  while (!stopping()) {
    if (!ReadFile(GetStdHandle(STD_INPUT_HANDLE), buffer, sizeof(buffer), &read, nullptr) || !read) {
      if (!stopping()) request_stop("CHDSS closed the control pipe");
      break;
    }
  }
  return 0;
}
class InputThread {
  Handle thread_{CreateThread(nullptr, 0, read_stdin, nullptr, 0, nullptr)};
public:
  InputThread() { if (!thread_.value) throw std::runtime_error("Cannot create stdin EOF worker"); }
  ~InputThread() {
    SetEvent(stop_event); CancelSynchronousIo(thread_.value);
    WaitForSingleObject(thread_.value, INFINITE);
  }
};
class Output {
  Handle ready_{CreateEventW(nullptr, FALSE, FALSE, nullptr)};
  std::mutex mutex_;
  std::deque<std::vector<float>> queue_;
  Handle thread_;
  static DWORD WINAPI run(void* parameter) {
    auto& self = *static_cast<Output*>(parameter);
    AudioPriority priority;
    HANDLE waits[] = {stop_event, self.ready_.value};
    while (WaitForMultipleObjects(2, waits, FALSE, INFINITE) == WAIT_OBJECT_0 + 1) {
      for (;;) {
        std::vector<float> block;
        { std::lock_guard<std::mutex> lock(self.mutex_); if (self.queue_.empty()) break;
          block = std::move(self.queue_.front()); self.queue_.pop_front(); }
        auto data = reinterpret_cast<const BYTE*>(block.data()); DWORD left = static_cast<DWORD>(block.size() * sizeof(float));
        while (left && !stopping()) {
          DWORD written = 0;
          if (!WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), data, left, &written, nullptr) || !written) {
            if (!stopping()) request_stop("CHDSS stopped reading audio");
            return 0; // broken pipe / consumer closed = clean stop
          }
          left -= written; data += written;
        }
      }
    }
    return 0;
  }
public:
  std::atomic<std::uint64_t> discarded{0}; // Diagnostics: blocks lost to a stalled consumer.
  Output() {
    if (!ready_.value) throw std::runtime_error("Cannot create PCM output event");
    thread_.value = CreateThread(nullptr, 0, run, this, 0, nullptr);
    if (!thread_.value) throw std::runtime_error("Cannot create PCM output worker");
  }
  ~Output() {
    SetEvent(stop_event);
    // Cancel blocked pipe writes too, otherwise EOF/signals could hang with an unread stdout.
    CancelSynchronousIo(thread_.value); SetEvent(ready_.value);
    WaitForSingleObject(thread_.value, INFINITE);
  }
  void push(std::vector<float> block) {
    std::lock_guard<std::mutex> lock(mutex_);
    // A consumer that stalls (CHDSS busy for a moment) loses the oldest audio: delay stays bounded
    // and the share continues, instead of the whole capture ending.
    if (queue_.size() >= 64) { queue_.pop_front(); ++discarded; }
    queue_.push_back(std::move(block)); SetEvent(ready_.value);
  }
};
// Opening a stream takes 20 to 200 ms and used to hold up everyone else's audio each time another
// application started to play. It happens on a thread of its own; the loop collects the result.
struct Opening {
  Process process;
  std::uint64_t began;
  std::future<std::unique_ptr<Capture>> result;
  explicit Opening(const Process& p) : process(p), began(qpc_100ns()), result(std::async(std::launch::async, [p] {
    ComRuntime com;
    return std::make_unique<Capture>(p);
  })) {}
  bool finished() const { return result.wait_for(std::chrono::seconds(0)) == std::future_status::ready; }
};
void run_capture(Source source) {
  refuse_power_throttling();
  AudioPriority priority;
  Pace pace;
  Snapshot current;
  refresh(current);
  ProcessHistory history;
  auto own = owner_root(current.processes);
  auto ps = history.update(current.processes, own);
  if (diagnostics) {
    diag(std::to_string(current.processes.size()) + " processes listed through " + (current.system_process_list ? "the system process list" : "the fallback process snapshot") + "; CHDSS itself is " + label(process(ps, own), own));
    diag(std::string("audio thread scheduling: ") + (priority.scheduled() ? "multimedia" : "ordinary, high priority") + ", " + (pace.precise() ? "precise" : "coarse") + " timer");
    report_devices();
    diag("default output device: " + default_device());
  }
  DWORD selected_pid = 0, selected_root = 0;
  std::uint64_t selected_created = 0;
  HWND window = reinterpret_cast<HWND>(source.window);
  if (source.scope == Scope::application) {
    if (!IsWindow(window) || !GetWindowThreadProcessId(window, &selected_pid)) throw Fatal("Selected HWND is no longer valid", "source-gone");
    selected_root = application_root(ps, selected_pid);
    selected_created = process(ps, selected_pid)->created;
    diag("window share: the window belongs to " + label(process(ps, selected_pid), selected_pid) + ", its application starts at " + label(process(ps, selected_root), selected_root));
  } else diag("screen share: every application that plays audio is captured separately, except Discord and CHDSS");
  std::map<DWORD, std::unique_ptr<Capture>> streams;
  auto began = qpc_100ns();
  if (source.scope == Scope::application) {
    auto stream = std::make_unique<Capture>(*process(ps, selected_root));
    diag("stream opened for " + label(&stream->identity, selected_root) + " in " + milliseconds(qpc_100ns() - began) + " ms" + (stream->large_buffer ? "" : " with the default buffer size"));
    streams.emplace(selected_root, std::move(stream));
  } else {
    // Even silent desktops prove API/format activation before announcing readiness.
    Capture probe(*process(ps, GetCurrentProcessId()));
    diag("process capture works on this system: a test stream opened in " + milliseconds(qpc_100ns() - began) + " ms" + (probe.large_buffer ? "" : " with the default buffer size"));
  }
  Output output;
  print_line(std::string("{\"type\":\"ready\",\"sampleRate\":48000,\"channels\":2,\"scope\":\"") + (source.scope == Scope::application ? "application" : "display") + "\"}");
  // Timestamp-aligned lookahead; audio that is too late is skipped, never emitted.
  OutputClock clock(qpc_100ns());
  Limiter limiter;
  auto frames_since = [&](std::uint64_t time) { return static_cast<std::int64_t>((time - clock.origin()) * 48000 / 10000000); };
  std::map<DWORD, std::unique_ptr<Opening>> openings;
  // However this function is left, streams that are still opening are cancelled, not waited for.
  struct Leave { ~Leave() { SetEvent(stop_event); } } leave;
  const bool application = source.scope == Scope::application;
  std::unique_ptr<SessionScanner> scanner;
  if (!application) scanner = std::make_unique<SessionScanner>();
  std::uint64_t scans_seen = 0;
  std::vector<std::uint32_t> sessions;
  // Applications that could not be captured, or whose tree turned unsafe, are tried again later
  // instead of on every pass and instead of ending the share.
  std::map<DWORD, std::uint64_t> retry_at;
  std::map<DWORD, int> strikes;
  auto lineage = std::make_unique<Lineage>(ps, own);
  std::vector<std::uint32_t> wanted;
  std::uint64_t checked = 0; // Audio captured before this instant is covered by the last exclusion check.
  // Diagnostics: counted between two summaries, and what was last reported, to report changes only.
  struct Progress {
    std::uint64_t since = 0, passes = 0, checks = 0, examined = 0, slowest = 0, blocks = 0, skips = 0, limited = 0, silent_blocks = 0;
    float peak = 0; bool silence_reported = false;
    std::string plan, playing, device;
  } progress;
  progress.since = qpc_100ns();
  // Called while handling a capture error. Each failure in a row doubles the wait (1 s to 32 s), so
  // an application that cannot be captured costs the others almost nothing.
  auto failed = [&](DWORD root) {
    auto count = ++strikes[root];
    // The single stream of a window share has no other audio to protect: give up after a few tries.
    if (application && count > 5) throw;
    retry_at[root] = qpc_100ns() + (10000000ULL << std::min(count - 1, 5));
  };
  while (!stopping()) {
    auto pass = qpc_100ns();
    if (!checked || pass - checked >= OutputClock::check_interval) {
      auto examined = refresh(current);
      if (examined) { ps = history.update(current.processes, own); lineage = std::make_unique<Lineage>(ps, own); }
      checked = pass; // The list was read after this instant.
      ++progress.checks; if (examined) ++progress.examined;
      auto now = qpc_100ns();
      if (!application) {
        SessionScanner::Result found;
        if (scanner->take(scans_seen, found)) {
          // On failure the previous list stays in use.
          if (found.succeeded) sessions = found.pids;
          if (diagnostics) {
            auto& scan = found.scan;
            std::string playing = found.succeeded ? std::to_string(scan.playing) + " of " + std::to_string(scan.sessions) + " audio sessions playing on " + std::to_string(scan.devices) + " device" + (scan.devices == 1 ? "" : "s") : std::string("audio sessions could not be read; keeping the previous list");
            if (found.succeeded && scan.system) playing += ", " + std::to_string(scan.system) + " system sounds (never captured)";
            if (found.succeeded && scan.shared) playing += ", " + std::to_string(scan.shared) + " shared by several processes (never captured)";
            for (auto pid : sessions) playing += " [" + label(lineage->find(pid), pid) + "]";
            if (playing != progress.playing) { diag(playing); progress.playing = playing; }
          }
        }
        auto eligible = [&](std::uint32_t root) {
          auto p = lineage->find(root);
          return verified(p) && p->alive && !lineage->denied(root) && lineage->safe_tree(root);
        };
        // An application that is already captured stays captured while it remains eligible, even when
        // it is silent for a moment: re-activating it on every pause clipped the start of each sound.
        std::vector<std::uint32_t> candidates;
        auto keep = [&](DWORD root) {
          auto p = lineage->find(root);
          if (eligible(root)) candidates.push_back(root);
          else if (p && p->alive) retry_at[root] = now + 50000000ULL; // Its tree turned unsafe: leave it alone for 5 s.
        };
        for (auto& stream : streams) keep(stream.first);
        for (auto& opening : openings) keep(opening.first);
        for (auto root : lineage->roots(sessions)) if (eligible(root)) candidates.push_back(root);
        wanted = lineage->distinct(std::move(candidates));
      } else {
        DWORD pid = 0; GetWindowThreadProcessId(window, &pid);
        auto selected = process(current.processes, selected_pid);
        if (pid != selected_pid || !verified(selected) || selected->created != selected_created)
          throw Fatal("Selected window application exited or changed identity", "source-gone");
        wanted.assign(1, selected_root);
      }
      if (diagnostics) {
        std::string plan = wanted.empty() ? "capturing nothing: no application that may be captured is playing" : "capturing";
        for (auto root : wanted) plan += " [" + label(lineage->find(root), root) + "]";
        if (!application) for (auto pid : sessions) {
          auto reason = not_captured(*lineage, pid, wanted);
          if (!reason.empty()) plan += "; not capturing [" + label(lineage->find(pid), pid) + "]: " + reason;
        }
        if (plan != progress.plan) { diag(plan); progress.plan = plan; }
      }
      // First remove and destroy queues for roots that became excluded, exited, or changed.
      // No already-buffered packet from a newly unsafe tree is allowed into the mix.
      for (auto i = streams.begin(); i != streams.end();) {
        auto p = lineage->find(i->first);
        const char* closed = nullptr;
        if (!verified(p) || !p->alive || !i->second->alive()) closed = "the application exited";
        else if (p->created != i->second->identity.created) closed = "its process ID now belongs to another process";
        else if (std::find(wanted.begin(), wanted.end(), i->first) == wanted.end()) closed = "it may no longer be captured";
        if (closed) {
          if (diagnostics) diag("stream closed for " + label(&i->second->identity, i->first) + ": " + closed);
          i = streams.erase(i);
        } else ++i;
      }
      // Streams that finished opening join only now, after the check above: the application must
      // still be the same process and still be allowed.
      for (auto i = openings.begin(); i != openings.end();) {
        auto& opening = *i->second;
        if (!opening.finished()) { ++i; continue; }
        auto root = i->first;
        try {
          auto stream = opening.result.get();
          auto p = lineage->find(root);
          auto allowed = verified(p) && p->alive && p->created == opening.process.created && std::find(wanted.begin(), wanted.end(), root) != wanted.end();
          if (diagnostics) diag("stream opened for " + label(&opening.process, root) + " in " + milliseconds(now - opening.began) + " ms" + (stream->large_buffer ? "" : " with the default buffer size") + (allowed ? "" : ", but it may no longer be captured"));
          if (allowed) streams.emplace(root, std::move(stream));
          i = openings.erase(i);
        } catch (const std::exception& problem) {
          if (stopping()) throw;
          if (diagnostics) diag("stream could not be opened for " + label(&opening.process, root) + " after " + milliseconds(now - opening.began) + " ms (failure " + std::to_string(strikes[root] + 1) + " in a row; it is tried again later): " + problem.what());
          i = openings.erase(i);
          // One application that cannot be captured right now must not end everyone else's audio.
          failed(root);
        }
      }
      for (auto pid : wanted) {
        if (streams.count(pid) || openings.count(pid)) continue;
        auto p = lineage->find(pid);
        if (!verified(p) || !p->alive) {
          if (application) throw Fatal("Selected application root exited", "source-gone");
          continue;
        }
        auto wait = retry_at.find(pid);
        if (wait != retry_at.end()) { if (now < wait->second) continue; retry_at.erase(wait); }
        openings.emplace(pid, std::make_unique<Opening>(*p));
      }
    }
    auto now = qpc_100ns();
    for (auto i = streams.begin(); i != streams.end();) {
      try {
        i->second->drain(clock.origin(), frames_since(now), clock.frame());
        // Ten seconds of healthy capture clears earlier failures.
        if (now - i->second->opened > 100000000ULL) strikes.erase(i->first);
        ++i;
      } catch (const std::exception& problem) {
        // A stream that broke (its audio device went away, the audio service restarted) is reopened.
        auto root = i->first;
        if (diagnostics) diag("stream broke for " + label(&i->second->identity, root) + " (failure " + std::to_string(strikes[root] + 1) + " in a row; it is reopened): " + problem.what());
        i = streams.erase(i);
        failed(root);
      }
    }
    now = qpc_100ns();
    // A stalled pass drops stale audio (a short gap) rather than emitting it late or failing.
    if (clock.resync(now)) {
      ++progress.skips;
      if (diagnostics) diag("this pass took " + milliseconds(now - pass) + " ms: audio that would have been late was skipped");
    }
    // Emit every due quantum, but only audio captured before the last exclusion check. Packets
    // are laid end to end within a small tolerance of their timestamps, so hold back that margin.
    constexpr auto block = static_cast<std::size_t>(OutputClock::quantum);
    while (clock.ready(now, checked - Timeline::settled)) {
      auto start = clock.advance();
      std::vector<std::vector<float>> inputs;
      for (auto& stream : streams) inputs.push_back(stream.second->timeline.take(start, block));
      auto mixed = mix(inputs, block, limiter);
      if (diagnostics) {
        float loudest = 0;
        for (auto sample : mixed) loudest = std::max(loudest, std::fabs(sample));
        progress.peak = std::max(progress.peak, loudest);
        ++progress.blocks;
        if (limiter.gain() < 1.0f) ++progress.limited;
        // The start and end of every silence longer than three seconds, with the time it happened.
        if (loudest > 0) {
          if (progress.silence_reported) diag("sound again after " + std::to_string(progress.silent_blocks / 100) + " s of silence");
          progress.silent_blocks = 0; progress.silence_reported = false;
        } else if (++progress.silent_blocks == 300) {
          progress.silence_reported = true;
          diag("silence for 3 s: " + std::to_string(streams.size()) + " stream" + (streams.size() == 1 ? "" : "s") + " open, " + (application ? std::string("window share") : std::to_string(sessions.size()) + " application" + (sessions.size() == 1 ? "" : "s") + " playing"));
        }
      }
      output.push(std::move(mixed));
    }
    if (diagnostics) {
      ++progress.passes;
      progress.slowest = std::max(progress.slowest, qpc_100ns() - pass);
      if (now - progress.since >= 50000000ULL) {
        std::ostringstream line;
        line << "last " << milliseconds(now - progress.since) << " ms: " << progress.passes << " passes (slowest " << milliseconds(progress.slowest) << " ms), "
          << progress.blocks << " blocks sent, loudest " << decibels(progress.peak) << ", " << progress.limited << " turned down because the mix was too loud, " << progress.skips << " late skips, "
          << output.discarded.exchange(0) << " blocks discarded because CHDSS was not reading, " << current.processes.size() << " processes"
          << (current.system_process_list ? "" : " (fallback process snapshot)") << " checked " << progress.checks << " times, " << progress.examined << " times with changes";
        for (auto& stream : streams) {
          auto& delivered = stream.second->delivered;
          line << "; [" << label(&stream.second->identity, stream.first) << "] " << delivered.packets << " packets, " << delivered.frames << " frames, loudest " << decibels(delivered.peak)
            << ", " << delivered.silent << " marked silent, " << delivered.bad_stamps << " bad timestamps, " << delivered.gaps << " gaps, "
            << stream.second->timeline.reanchored() << " re-timed and " << stream.second->timeline.dropped() << " dropped since it opened";
          delivered = {};
        }
        diag(line.str());
        auto device = default_device();
        if (device != progress.device) { if (!progress.device.empty()) diag("the default output device changed to: " + device); progress.device = device; }
        progress.since = now; progress.passes = 0; progress.checks = 0; progress.examined = 0; progress.slowest = 0; progress.blocks = 0; progress.skips = 0; progress.limited = 0; progress.peak = 0;
      }
    }
    pace.wait(5);
  }
  if (diagnostics) {
    auto reason = stop_reason.load();
    diag(std::string("capture ended: ") + (reason ? reason : "stop requested"));
  }
}
}
int main(int argc, char** argv) {
  Handle stop(CreateEventW(nullptr, TRUE, FALSE, nullptr)); stop_event = stop.value;
  if (!stop_event) { std::cerr << "{\"type\":\"error\",\"message\":\"Cannot initialize stop event\"}\n"; return 1; }
  SetConsoleCtrlHandler(console_stop, TRUE);
  std::signal(SIGINT, signal_stop); std::signal(SIGTERM, signal_stop);
  try {
    std::vector<std::string> arguments(argv + 1, argv + argc);
    auto flag = std::find(arguments.begin(), arguments.end(), "--diagnostics");
    if (flag != arguments.end()) { diagnostics = true; arguments.erase(flag); }
    require_supported_windows(); ComRuntime com;
    if (arguments.size() == 1 && arguments[0] == "--list") list_windows();
    else if (arguments.size() == 2 && arguments[0] == "--source") {
      auto source = parse_source(arguments[1]);
      InputThread input;
      run_capture(source);
    }
    else throw std::runtime_error("Usage: chdss-audio.exe --list | --source window:<decimal HWND>:<id> | --source screen:<id>:<id> [--diagnostics]");
    SetEvent(stop_event); return 0;
  } catch (const std::exception& error) {
    // A requested shutdown during asynchronous activation is not a capture failure.
    bool requested = shutdown_requested.load(); SetEvent(stop_event);
    if (requested) return 0;
    // A code marks a failure that is final; without one CHDSS relaunches the helper.
    auto fatal = dynamic_cast<const Fatal*>(&error);
    std::cerr << "{\"type\":\"error\",\"message\":" << json_string(error.what());
    if (fatal) std::cerr << ",\"code\":" << json_string(fatal->code);
    std::cerr << "}\n" << std::flush;
    return 1;
  }
}
