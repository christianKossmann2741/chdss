// Runs the helper's real capture loop, on real Windows processes, timers, threads and pipes, against
// make-believe audio devices. Shows what no unit test can: that audio keeps flowing evenly while
// applications start, streams break and devices answer slowly, how old it is when it leaves, and
// that an excluded application is never even opened.
#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <audiopolicy.h>
#include <objbase.h>
#include <atomic>
#include <map>
#include <mutex>
#include <set>
#include <string>
#include <thread>
#include <vector>
namespace fake {
HRESULT STDAPICALLTYPE activate(LPCWSTR, REFIID, PROPVARIANT*, IActivateAudioInterfaceCompletionHandler*, IActivateAudioInterfaceAsyncOperation**);
HRESULT STDAPICALLTYPE create(REFCLSID, LPUNKNOWN, DWORD, REFIID, LPVOID*);
}
#define ActivateAudioInterfaceAsync fake::activate
#define CoCreateInstance fake::create
#define main helper_main
#include "../native/windows/main.cpp"
#undef main
#undef CoCreateInstance
#undef ActivateAudioInterfaceAsync

namespace fake {
struct Application { float level = 0; DWORD open_ms = 20; bool broken = false; };
std::mutex mutex;
std::map<DWORD, Application> applications;
std::vector<DWORD> playing;
std::set<DWORD> opened;
std::atomic<DWORD> scan_ms{5};
std::atomic<int> streams{0};
constexpr std::uint64_t mark_every = 5000000; // Every half second one 10 ms packet is louder.

template<class Interface> struct Object : Interface {
  std::atomic<ULONG> references{1};
  virtual ~Object() = default;
  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID, void** out) override { *out = static_cast<Interface*>(this); AddRef(); return S_OK; }
  ULONG STDMETHODCALLTYPE AddRef() override { return ++references; }
  ULONG STDMETHODCALLTYPE Release() override { auto left = --references; if (!left) delete this; return left; }
};
struct Stream;
struct Packets : Object<IAudioCaptureClient> {
  Stream* stream;
  std::vector<float> data = std::vector<float>(960);
  explicit Packets(Stream* s);
  ~Packets() override;
  HRESULT STDMETHODCALLTYPE GetNextPacketSize(UINT32* frames) override;
  HRESULT STDMETHODCALLTYPE GetBuffer(BYTE** out, UINT32* frames, DWORD* flags, UINT64* position, UINT64* time) override;
  HRESULT STDMETHODCALLTYPE ReleaseBuffer(UINT32) override;
};
struct Stream : Object<IAudioClient> {
  DWORD pid; std::uint64_t next = 0;
  explicit Stream(DWORD id) : pid(id) { ++streams; }
  ~Stream() override { --streams; }
  HRESULT STDMETHODCALLTYPE Initialize(AUDCLNT_SHAREMODE, DWORD, REFERENCE_TIME, REFERENCE_TIME, const WAVEFORMATEX*, LPCGUID) override { return S_OK; }
  HRESULT STDMETHODCALLTYPE GetBufferSize(UINT32*) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE GetStreamLatency(REFERENCE_TIME*) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE GetCurrentPadding(UINT32*) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE IsFormatSupported(AUDCLNT_SHAREMODE, const WAVEFORMATEX*, WAVEFORMATEX**) override { return S_OK; }
  HRESULT STDMETHODCALLTYPE GetMixFormat(WAVEFORMATEX**) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE GetDevicePeriod(REFERENCE_TIME*, REFERENCE_TIME*) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE Start() override { next = qpc_100ns() / 100000 * 100000; return S_OK; }
  HRESULT STDMETHODCALLTYPE Stop() override { return S_OK; }
  HRESULT STDMETHODCALLTYPE Reset() override { return S_OK; }
  HRESULT STDMETHODCALLTYPE SetEventHandle(HANDLE) override { return S_OK; }
  HRESULT STDMETHODCALLTYPE GetService(REFIID, void** out) override { *out = static_cast<IAudioCaptureClient*>(new Packets(this)); return S_OK; }
};
Packets::Packets(Stream* s) : stream(s) { stream->AddRef(); }
Packets::~Packets() { stream->Release(); }
// A packet covers 10 ms and becomes readable 5 ms after its last sample was played.
HRESULT Packets::GetNextPacketSize(UINT32* frames) {
  { std::lock_guard<std::mutex> lock(mutex); if (applications[stream->pid].broken) { applications[stream->pid].broken = false; return AUDCLNT_E_DEVICE_INVALIDATED; } }
  *frames = qpc_100ns() >= stream->next + 150000 ? 480 : 0;
  return S_OK;
}
HRESULT Packets::GetBuffer(BYTE** out, UINT32* frames, DWORD* flags, UINT64* position, UINT64* time) {
  float level; { std::lock_guard<std::mutex> lock(mutex); level = applications[stream->pid].level; }
  if (stream->next % mark_every < 100000) level *= 1.5f;
  std::fill(data.begin(), data.end(), level);
  *out = reinterpret_cast<BYTE*>(data.data()); *frames = 480; *flags = 0; *position = 0; *time = stream->next;
  return S_OK;
}
HRESULT Packets::ReleaseBuffer(UINT32) { stream->next += 100000; return S_OK; }

struct Operation : Object<IActivateAudioInterfaceAsyncOperation> {
  DWORD pid = 0;
  HRESULT STDMETHODCALLTYPE GetActivateResult(HRESULT* result, IUnknown** out) override { *result = S_OK; *out = static_cast<IAudioClient*>(new Stream(pid)); return S_OK; }
};
HRESULT STDAPICALLTYPE activate(LPCWSTR, REFIID, PROPVARIANT* property, IActivateAudioInterfaceCompletionHandler* handler, IActivateAudioInterfaceAsyncOperation** out) {
  auto parameters = reinterpret_cast<const AUDIOCLIENT_ACTIVATION_PARAMS*>(property->blob.pBlobData);
  auto operation = new Operation; operation->pid = parameters->ProcessLoopbackParams.TargetProcessId;
  DWORD delay; { std::lock_guard<std::mutex> lock(mutex); opened.insert(operation->pid); delay = applications[operation->pid].open_ms; }
  operation->AddRef(); handler->AddRef();
  std::thread([operation, handler, delay] { Sleep(delay); handler->ActivateCompleted(operation); handler->Release(); operation->Release(); }).detach();
  *out = operation;
  return S_OK;
}
struct Control : Object<IAudioSessionControl2> {
  DWORD pid;
  explicit Control(DWORD id) : pid(id) {}
  HRESULT STDMETHODCALLTYPE GetState(AudioSessionState* state) override { *state = AudioSessionStateActive; return S_OK; }
  HRESULT STDMETHODCALLTYPE GetProcessId(DWORD* id) override { *id = pid; return S_OK; }
  HRESULT STDMETHODCALLTYPE IsSystemSoundsSession() override { return S_FALSE; }
  HRESULT STDMETHODCALLTYPE GetDisplayName(LPWSTR*) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE SetDisplayName(LPCWSTR, LPCGUID) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE GetIconPath(LPWSTR*) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE SetIconPath(LPCWSTR, LPCGUID) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE GetGroupingParam(GUID*) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE SetGroupingParam(LPCGUID, LPCGUID) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE RegisterAudioSessionNotification(IAudioSessionEvents*) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE UnregisterAudioSessionNotification(IAudioSessionEvents*) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE GetSessionIdentifier(LPWSTR*) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE GetSessionInstanceIdentifier(LPWSTR*) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE SetDuckingPreference(BOOL) override { return E_NOTIMPL; }
};
struct Sessions : Object<IAudioSessionEnumerator> {
  std::vector<DWORD> pids;
  HRESULT STDMETHODCALLTYPE GetCount(int* count) override { *count = static_cast<int>(pids.size()); return S_OK; }
  HRESULT STDMETHODCALLTYPE GetSession(int index, IAudioSessionControl** out) override { *out = new Control(pids[static_cast<std::size_t>(index)]); return S_OK; }
};
struct Manager : Object<IAudioSessionManager2> {
  HRESULT STDMETHODCALLTYPE GetSessionEnumerator(IAudioSessionEnumerator** out) override {
    Sleep(scan_ms); // Devices answer slowly while one is plugged in or out.
    auto sessions = new Sessions; { std::lock_guard<std::mutex> lock(mutex); sessions->pids = playing; }
    *out = sessions; return S_OK;
  }
  HRESULT STDMETHODCALLTYPE GetAudioSessionControl(LPCGUID, DWORD, IAudioSessionControl**) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE GetSimpleAudioVolume(LPCGUID, DWORD, ISimpleAudioVolume**) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE RegisterSessionNotification(IAudioSessionNotification*) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE UnregisterSessionNotification(IAudioSessionNotification*) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE RegisterDuckNotification(LPCWSTR, IAudioVolumeDuckNotification*) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE UnregisterDuckNotification(IAudioVolumeDuckNotification*) override { return E_NOTIMPL; }
};
struct Device : Object<IMMDevice> {
  HRESULT STDMETHODCALLTYPE Activate(REFIID iid, DWORD, PROPVARIANT*, void** out) override {
    if (iid != __uuidof(IAudioSessionManager2)) return E_NOINTERFACE;
    *out = static_cast<IAudioSessionManager2*>(new Manager); return S_OK;
  }
  HRESULT STDMETHODCALLTYPE OpenPropertyStore(DWORD, IPropertyStore**) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE GetId(LPWSTR*) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE GetState(DWORD*) override { return E_NOTIMPL; }
};
struct Devices : Object<IMMDeviceCollection> {
  HRESULT STDMETHODCALLTYPE GetCount(UINT* count) override { *count = 1; return S_OK; }
  HRESULT STDMETHODCALLTYPE Item(UINT, IMMDevice** out) override { *out = new Device; return S_OK; }
};
struct Enumerator : Object<IMMDeviceEnumerator> {
  HRESULT STDMETHODCALLTYPE EnumAudioEndpoints(EDataFlow, DWORD, IMMDeviceCollection** out) override { *out = new Devices; return S_OK; }
  HRESULT STDMETHODCALLTYPE GetDefaultAudioEndpoint(EDataFlow, ERole, IMMDevice** out) override { *out = new Device; return S_OK; }
  HRESULT STDMETHODCALLTYPE GetDevice(LPCWSTR, IMMDevice**) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE RegisterEndpointNotificationCallback(IMMNotificationClient*) override { return E_NOTIMPL; }
  HRESULT STDMETHODCALLTYPE UnregisterEndpointNotificationCallback(IMMNotificationClient*) override { return E_NOTIMPL; }
};
HRESULT STDAPICALLTYPE create(REFCLSID, LPUNKNOWN, DWORD, REFIID, LPVOID* out) { *out = static_cast<IMMDeviceEnumerator*>(new Enumerator); return S_OK; }
}

namespace {
#define EXPECT(x) do { if (!(x)) throw std::runtime_error(std::string("line ") + std::to_string(__LINE__) + ": " #x); } while (0)
std::wstring executable() { wchar_t path[MAX_PATH]; GetModuleFileNameW(nullptr, path, MAX_PATH); return path; }
HANDLE launch(const std::wstring& path, const std::wstring& arguments, DWORD* pid = nullptr) {
  std::wstring command = L"\"" + path + L"\" " + arguments;
  STARTUPINFOW startup{}; startup.cb = sizeof(startup); PROCESS_INFORMATION info{};
  if (!CreateProcessW(path.c_str(), command.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &startup, &info)) throw std::runtime_error("Cannot start a test process");
  CloseHandle(info.hThread); if (pid) *pid = info.dwProcessId;
  return info.hProcess;
}
// An application that belongs to nobody: started by a process that has exited, as from a launcher.
DWORD orphan(const std::wstring& folder, const std::wstring& name) {
  auto copy = folder + L"\\" + name;
  if (!CopyFileW(executable().c_str(), copy.c_str(), FALSE)) throw std::runtime_error("Cannot copy the test program");
  Handle helper(launch(executable(), L"--launch \"" + copy + L"\" " + std::to_wstring(GetCurrentProcessId())));
  if (WaitForSingleObject(helper.value, 20000) != WAIT_OBJECT_0) throw std::runtime_error("The launcher did not finish");
  DWORD pid = 0; GetExitCodeProcess(helper.value, &pid); // The launcher's exit code is the new PID.
  return pid;
}
// What arrives at the other end of the helper's output pipe.
class Listener {
  Handle read_; std::thread thread_; std::mutex mutex_;
  std::vector<std::pair<std::uint64_t, float>> blocks_; // arrival and level of every 10 ms
  void run() {
    std::vector<float> block(960); std::size_t filled = 0;
    for (;;) {
      DWORD got = 0;
      if (!ReadFile(read_.value, reinterpret_cast<BYTE*>(block.data()) + filled, static_cast<DWORD>(block.size() * 4 - filled), &got, nullptr) || !got) return;
      filled += got;
      if (filled < block.size() * 4) continue;
      filled = 0;
      float level = 0; for (auto sample : block) level = std::max(level, std::fabs(sample));
      std::lock_guard<std::mutex> lock(mutex_); blocks_.push_back({qpc_100ns(), level});
    }
  }
public:
  explicit Listener(HANDLE pipe) : read_(pipe), thread_([this] { run(); }) {}
  ~Listener() { thread_.join(); }
  std::vector<std::pair<std::uint64_t, float>> since(std::uint64_t time) {
    std::lock_guard<std::mutex> lock(mutex_); std::vector<std::pair<std::uint64_t, float>> out;
    for (auto& block : blocks_) if (block.first >= time) out.push_back(block);
    return out;
  }
};
double longest_wait(const std::vector<std::pair<std::uint64_t, float>>& blocks) {
  std::uint64_t longest = 0;
  for (std::size_t i = 1; i < blocks.size(); ++i) longest = std::max(longest, blocks[i].first - blocks[i - 1].first);
  return static_cast<double>(longest) / 10000;
}
// The age of the audio when it left: marks are captured at whole half seconds.
double age(const std::vector<std::pair<std::uint64_t, float>>& blocks, float level) {
  std::vector<double> ages;
  for (std::size_t i = 1; i < blocks.size(); ++i)
    if (blocks[i].second > level * 1.4f && blocks[i - 1].second < level * 1.2f) ages.push_back(static_cast<double>(blocks[i].first % fake::mark_every) / 10000);
  if (ages.empty()) return -1;
  std::sort(ages.begin(), ages.end());
  return ages[ages.size() / 2];
}
bool near_level(float value, float level) { return std::fabs(value - level) < 0.01f || std::fabs(value - level * 1.5f) < 0.01f; }

struct Run {
  std::string failure; bool returned = false;
  std::unique_ptr<Listener> listener; std::thread thread;
  Handle write;
  explicit Run(Source source) {
    ResetEvent(stop_event); shutdown_requested = false; stop_reason = nullptr;
    HANDLE read_end = nullptr, write_end = nullptr;
    if (!CreatePipe(&read_end, &write_end, nullptr, 1 << 16)) throw std::runtime_error("Cannot create a pipe");
    SetStdHandle(STD_OUTPUT_HANDLE, write_end); write.value = write_end;
    listener = std::make_unique<Listener>(read_end);
    thread = std::thread([this, source] { try { ComRuntime com; run_capture(source); returned = true; } catch (const std::exception& error) { failure = error.what(); } });
  }
  ~Run() { if (thread.joinable()) stop(); } // A failed expectation leaves the helper running.
  // Returns how long the helper needed to stop.
  double stop() {
    auto began = qpc_100ns(); request_stop("the test"); thread.join();
    auto took = static_cast<double>(qpc_100ns() - began) / 10000;
    CloseHandle(write.value); write.value = nullptr; listener.reset();
    return took;
  }
};
void play(std::vector<DWORD> pids) { std::lock_guard<std::mutex> lock(fake::mutex); fake::playing = std::move(pids); }
}

int main(int argc, char** argv) {
  std::vector<std::string> arguments(argv + 1, argv + argc);
  if (arguments.size() == 2 && arguments[0] == "--idle") { // An application: exists until the test ends.
    Handle test(OpenProcess(SYNCHRONIZE, FALSE, static_cast<DWORD>(std::stoul(arguments[1]))));
    if (test.value) WaitForSingleObject(test.value, 120000);
    return 0;
  }
  if (arguments.size() == 3 && arguments[0] == "--launch") {
    DWORD pid = 0; std::wstring path(arguments[1].begin(), arguments[1].end());
    CloseHandle(launch(path, L"--idle " + std::to_wstring(std::stoul(arguments[2])), &pid));
    return static_cast<int>(pid);
  }
  // `--measure` prints numbers without judging them (used to compare with earlier versions).
  const bool judge = arguments.empty();
  Handle stop(CreateEventW(nullptr, TRUE, FALSE, nullptr)); stop_event = stop.value;
  std::ostringstream numbers;
  try {
    wchar_t temporary[MAX_PATH]; GetTempPathW(MAX_PATH, temporary);
    auto folder = std::wstring(temporary) + L"capture-loop-" + std::to_wstring(GetCurrentProcessId());
    CreateDirectoryW(folder.c_str(), nullptr);
    auto player = orphan(folder, L"player.exe"), game = orphan(folder, L"game.exe"), discord = orphan(folder, L"Discord.exe");
    { std::lock_guard<std::mutex> lock(fake::mutex);
      fake::applications[player] = {0.2f, 20, false}; fake::applications[game] = {0.3f, 400, false}; fake::applications[discord] = {0.05f, 20, false}; }
    {
      play({player});
      Run run({Scope::display, 0});
      Sleep(1500);
      auto steady = qpc_100ns();
      Sleep(4000);
      auto blocks = run.listener->since(steady);
      EXPECT(run.failure.empty());
      auto even = longest_wait(blocks), old = age(blocks, 0.2f);
      std::size_t right = 0; for (auto& block : blocks) if (near_level(block.second, 0.2f)) ++right;
      numbers << "\"blocks\":" << blocks.size() << ",\"steadyLongestWaitMs\":" << even << ",\"audioAgeMs\":" << old;
      if (judge) {
        EXPECT(blocks.size() > 370 && blocks.size() < 430); // 4 s of audio in 4 s
        EXPECT(right == blocks.size());                     // every one of them complete
        EXPECT(old > 0 && old < 95);
      }
      // A game starts: its stream needs 400 ms to open, and the devices answer slowly meanwhile.
      auto start = qpc_100ns();
      fake::scan_ms = 120;
      play({player, game});
      Sleep(2500);
      blocks = run.listener->since(start);
      auto wait = longest_wait(blocks);
      numbers << ",\"applicationStartLongestWaitMs\":" << wait;
      EXPECT(!blocks.empty() && near_level(blocks.back().second, 0.5f));
      if (judge) {
        EXPECT(wait < 250); // It used to be the full 400 ms and more. A busy computer adds a little.
        for (auto& block : blocks) EXPECT(near_level(block.second, 0.2f) || near_level(block.second, 0.5f));
      }
      // Discord joins the audio sessions: never opened, never heard.
      play({player, game, discord});
      auto joined = qpc_100ns();
      Sleep(1200);
      for (auto& block : run.listener->since(joined)) EXPECT(near_level(block.second, 0.5f));
      { std::lock_guard<std::mutex> lock(fake::mutex); EXPECT(!fake::opened.count(discord)); fake::applications[player].broken = true; }
      // The player's device goes away: the game carries on, the player comes back by itself.
      auto broke = qpc_100ns();
      Sleep(2500);
      blocks = run.listener->since(broke);
      numbers << ",\"streamBreakLongestWaitMs\":" << longest_wait(blocks);
      EXPECT(near_level(blocks.back().second, 0.5f));
      if (judge) for (auto& block : blocks) EXPECT(block.second > 0.29f);
      // Stopping never waits for a stream that is still opening.
      auto slow = orphan(folder, L"slow.exe");
      { std::lock_guard<std::mutex> lock(fake::mutex); fake::applications[slow] = {0.1f, 3000, false}; }
      play({player, game, slow});
      Sleep(900);
      auto took = run.stop();
      numbers << ",\"stopMs\":" << took;
      EXPECT(run.returned && run.failure.empty());
      if (judge) EXPECT(took < 1000);
    }
    {
      // A window share: only the application that owns the window.
      fake::scan_ms = 5;
      auto window = CreateWindowExW(0, L"STATIC", L"", 0, 0, 0, 10, 10, nullptr, nullptr, nullptr, nullptr);
      EXPECT(window);
      { std::lock_guard<std::mutex> lock(fake::mutex); fake::applications[GetCurrentProcessId()] = {0.4f, 20, false}; fake::opened.clear(); }
      Run run({Scope::application, reinterpret_cast<std::uintptr_t>(window)});
      Sleep(1000);
      auto steady = qpc_100ns();
      Sleep(1500);
      auto blocks = run.listener->since(steady);
      EXPECT(run.failure.empty() && blocks.size() > 130);
      for (auto& block : blocks) EXPECT(near_level(block.second, 0.4f));
      { std::lock_guard<std::mutex> lock(fake::mutex); EXPECT(fake::opened == std::set<DWORD>{GetCurrentProcessId()}); }
      DestroyWindow(window); // Closing it ends the share for good.
      Sleep(500);
      EXPECT(!run.returned && !run.failure.empty());
      run.stop();
    }
    Sleep(3500); // The slow activation completes after everything is gone.
    EXPECT(fake::streams == 0);
    std::cerr << "{\"type\":\"test-result\",\"suite\":\"windows-capture-loop\",\"success\":true," << numbers.str() << "}\n";
    return 0;
  } catch (const std::exception& error) {
    std::cerr << "{\"type\":\"test-result\",\"suite\":\"windows-capture-loop\",\"success\":false,\"message\":" << json_string(error.what()) << (numbers.str().empty() ? "" : ",") << numbers.str() << "}\n" << std::flush;
    ExitProcess(1); // Other threads may still be running.
  }
}
