#include "../native/windows/policy.hpp"
#include <iostream>
#include <stdexcept>
using namespace chdss;
static_assert(OutputClock::default_delay <= 500000, "lookahead is audible latency; keep it at or under 50 ms");
static_assert(Timeline::settled + OutputClock::check_interval + 100000 <= OutputClock::default_delay, "an exclusion check must vouch for audio before it is due");
static_assert(Timeline::settled == 200000 && Timeline::settled < OutputClock::default_delay, "the placement margin must fit inside the lookahead");
#define CHECK(x) do { if (!(x)) throw std::runtime_error(#x); } while (0)
int main() { try {
  CHECK(process_loopback_candidate(10, 19041)); // updated Windows 10 version 2004
  CHECK(process_loopback_candidate(10, 19045)); // Windows 10 version 22H2
  CHECK(process_loopback_candidate(10, 22000)); // Windows 11
  CHECK(!process_loopback_candidate(10, 18363));
  CHECK(!process_loopback_candidate(6, 9600));
  auto w = parse_source("window:123:0");
  CHECK(w.scope == Scope::application && w.window == 123);
  CHECK(parse_source("screen:0:0").scope == Scope::display);
  for (auto s : {"window:0:0", "window:-1:0", "window:0x12:0", "window:123:0junk", "screen:x:0", "window:18446744073709551616:0"}) {
    bool failed = false; try { parse_source(s); } catch (const std::exception&) { failed = true; }
    CHECK(failed);
  }
  Processes p = {
    {1, 0, 1, "c:/windows/explorer.exe"},
    {10, 1, 2, "c:/chrome/chrome.exe"},
    {11, 10, 3, "c:/chrome/chrome.exe"},
    {12, 10, 4, "c:/chrome/chrome.exe"},
    {20, 1, 2, "c:/discord/discord.exe"},
    {21, 20, 3, "c:/discord/discord.exe"},
    {30, 1, 2, "c:/chdss/chdss.exe"},
    {31, 30, 3, "c:/chdss/chdss-audio.exe"},
    {40, 1, 2, "c:/music/music.exe"}
  };
  CHECK(application_root(p, 11) == 10); // renderer owner -> root, audio sibling 12 covered
  CHECK(application_root(p, 40) == 40); // never ascend to desktop shell
  CHECK((display_roots(p, {11, 12, 21, 31, 40}, 31) == std::vector<std::uint32_t>{10, 40}));
  p.push_back({50, 10, 5, "c:/discord/DiscordCanary.exe"});
  CHECK((display_roots(p, {11, 40, 50}, 31) == std::vector<std::uint32_t>{40}));
  CHECK(basename("C:\\Apps\\DiscordPTB.EXE") == "discordptb.exe");
  p.push_back({60, 1, 3, "c:/DiscordPTB.exe"});
  p.push_back({61, 60, 4, "c:/utility/worker.exe"});
  CHECK((display_roots(p, {40, 61, 99999}, 31) == std::vector<std::uint32_t>{40}));
  p.push_back({70, 1, 6, "c:/music/music.exe"});
  p.push_back({71, 70, 5, "c:/music/music.exe"}); // reused parent PID is newer
  CHECK(application_root(p, 71) == 71);
  p.push_back({80, 40, 5, "c:/plugin/plugin.exe"});
  CHECK((display_roots(p, {40, 80}, 31) == std::vector<std::uint32_t>{40}));
  p.push_back({81, 40, 0, ""}); // inaccessible child -> reject containing tree
  CHECK(display_roots(p, {40}, 31).empty());
  p.push_back({90, 1, 0, ""});
  p.push_back({91, 90, 8, "c:/music/music.exe"});
  CHECK(display_roots(p, {91}, 31).empty()); // protected/unverifiable live parent
  ProcessHistory history;
  auto remembered = history.update(p, 31);
  CHECK(denied_process(remembered, 61, 31));
  auto reused = p;
  for (auto& q : reused) if (q.pid == 60) q = {60, 1, 100, "c:/music/music.exe"};
  remembered = history.update(reused, 31);
  CHECK(denied_process(remembered, 61, 31)); // Discord's differently-named orphan remains excluded after parent PID reuse
  {
    // Windows hides the path of system processes from an ordinary user, but their age and executable
    // name are always known. That is enough to tell a real parent from a reused PID.
    auto service = [](std::uint32_t pid, std::uint32_t parent, std::uint64_t created, const char* name) { return Process{pid, parent, created, "", false, name}; };
    Processes q = {
      service(4, 0, 1, "System"), service(600, 4, 2, "wininit.exe"), service(700, 600, 3, "services.exe"),
      service(800, 700, 4, "svchost.exe"),
      {1000, 900, 10, "c:/windows/explorer.exe"},       // userinit (900) exited long ago
      {1100, 1000, 20, "c:/games/game.exe"},
      {1200, 800, 21, "c:/store/spotify.exe"},         // Store apps are started by a system service
      {1300, 1250, 22, "c:/apps/player.exe"},          // started by a launcher (1250) that exited
      {31, 1000, 23, "c:/chdss/chdss-audio.exe"}
    };
    CHECK((display_roots(q, {1100, 1200, 1300}, 31) == std::vector<std::uint32_t>{1100, 1200, 1300}));
    // A service is started later and receives the PID the exited launcher or userinit once had.
    // This used to exclude the application, or everything started from Explorer, for good.
    q.push_back(service(1250, 700, 500, "svchost.exe"));
    q.push_back(service(900, 700, 501, "WmiPrvSE.exe"));
    CHECK(!denied_process(q, 1000, 31) && !denied_process(q, 1100, 31) && !denied_process(q, 1300, 31));
    CHECK((display_roots(q, {1100, 1200, 1300}, 31) == std::vector<std::uint32_t>{1100, 1200, 1300}));
    ProcessHistory memory;
    for (int pass = 0; pass < 3; ++pass)
      for (auto& entry : memory.update(q, 31)) CHECK(entry.excluded == (entry.pid == 31));
    // Discord is recognised by name even when its path cannot be read, and so are its children.
    q.push_back(service(2000, 1000, 600, "Discord.exe"));
    q.push_back({2001, 2000, 601, "c:/discord/overlay-helper.exe"});
    CHECK(denied_process(q, 2000, 31) && denied_process(q, 2001, 31));
    CHECK((display_roots(q, {1100, 2001}, 31) == std::vector<std::uint32_t>{1100}));
    // An application that itself started Discord cannot be captured as a tree while Discord lives...
    q.push_back(service(2100, 1300, 700, "DiscordPTB.exe"));
    CHECK((display_roots(q, {1100, 1300}, 31) == std::vector<std::uint32_t>{1100}));
    // ...but an exited process makes no sound: it must not silence its former parent forever.
    for (auto& entry : q) if (entry.pid == 2100) entry.alive = false;
    CHECK((display_roots(q, {1100, 1300}, 31) == std::vector<std::uint32_t>{1100, 1300}));
    // A process whose age is unknown is still treated with suspicion, but only while that lasts.
    Processes unsure = {{1000, 0, 10, "c:/windows/explorer.exe"}, {5000, 1000, 0, ""}, {5001, 5000, 30, "c:/apps/tool.exe"}, {31, 1000, 23, "c:/chdss/chdss-audio.exe"}};
    ProcessHistory cautious;
    auto first = cautious.update(unsure, 31);
    CHECK(denied_process(first, 5001, 31) && !process(first, 5001)->excluded);
    unsure[1] = {5000, 1000, 25, "c:/apps/launcher.exe"};
    auto second = cautious.update(unsure, 31);
    CHECK(!denied_process(second, 5001, 31));
    CHECK((display_roots(second, {5001}, 31) == std::vector<std::uint32_t>{5001}));
    // An audio session owned by a process that cannot be opened is skipped, never a reason to stop.
    CHECK(display_roots(q, {800, 1100}, 31) == std::vector<std::uint32_t>{1100});
    // Thousands of remembered processes must not slow a pass down: this is linear, not quadratic.
    Processes many = {{1, 0, 1, "c:/windows/explorer.exe"}, {31, 1, 5, "c:/chdss/chdss-audio.exe"}};
    for (std::uint32_t n = 0; n < 20000; ++n) many.push_back({100 + n, n % 7 ? 100 + n - 1 : 1, 10 + n, n % 2 ? "c:/apps/a.exe" : "c:/apps/b.exe"});
    Lineage big(many, 31);
    std::size_t allowed = 0;
    for (auto& entry : many) if (!big.denied(entry.pid)) ++allowed;
    CHECK(allowed == many.size() - 1 && big.safe_tree(100));
  }
  {
    auto block = [](std::int64_t first, std::size_t frames) { std::vector<float> v(frames * 2); for (std::size_t i = 0; i < frames; ++i) v[i * 2] = v[i * 2 + 1] = static_cast<float>(first + static_cast<std::int64_t>(i)); return v; };
    auto values = [](const std::vector<float>& v) { std::vector<std::int64_t> out; for (std::size_t i = 0; i < v.size(); i += 2) out.push_back(static_cast<std::int64_t>(v[i])); return out; };
    Timeline t;
    t.push(100, {0.25f, -0.25f, 0.5f, -0.5f}, 110, 0);
    CHECK((t.take(99, 4) == std::vector<float>{0, 0, 0.25f, -0.25f, 0.5f, -0.5f, 0, 0}));
    CHECK((t.take(104, 2) == std::vector<float>{0, 0, 0, 0}));
    // Timestamp jitter of a few samples must not open holes or overlaps: packets continue end to end.
    Timeline jitter;
    std::int64_t stamp = 10000, content = 1;
    for (int n = 0; n < 50; ++n) {
      jitter.push(stamp + (n % 3 - 1) * 2, block(content, 480), stamp + 960, 9000);
      stamp += 480; content += 480;
    }
    auto run = values(jitter.take(9998, 24000)); // The first (early by two frames) timestamp anchors the run.
    for (std::size_t i = 0; i < 24000; ++i) CHECK(run[i] == static_cast<std::int64_t>(i) + 1);
    CHECK(jitter.reanchored() == 0 && jitter.dropped() == 0);
    // A real pause in the stream stays a pause.
    Timeline pause;
    pause.push(1000, block(1, 480), 1500, 0);
    pause.push(1480 + 4800, block(481, 480), 6800, 0);
    auto paused = values(pause.take(1000, 5760));
    CHECK(paused[479] == 480 && paused[480] == 0 && paused[5279] == 0 && paused[5280] == 481);
    // Timestamps that run behind the output (seen with process loopback on some Windows 10 systems)
    // used to mark every packet stale: the application went silent for the rest of the share.
    Timeline late;
    std::int64_t now = 100000, emitted = now - 5280;
    late.push(now - 9600, block(1, 480), now, emitted);
    CHECK(late.reanchored() == 1);
    std::int64_t heard = 0;
    for (int n = 1; n < 200; ++n) { // 2 s of real time, timestamps consistently 200 ms late
      now += 480; emitted += 480;
      late.push(now - 9600, block(1 + n * 480, 480), now, emitted);
      for (auto v : values(late.take(emitted - 480, 480))) if (v) ++heard;
    }
    CHECK(late.reanchored() == 1);                 // one correction, then steady
    CHECK(heard > 180 * 480);                      // everything is audible, after the 100 ms lookahead
    // Timestamps the device itself flags as unreliable are played in arrival order, not discarded.
    Timeline flagged;
    now = 50000; emitted = now - 5280; heard = 0;
    for (int n = 0; n < 100; ++n) {
      flagged.push(0, block(1 + n * 480, 480), now, emitted, false);
      now += 480; emitted += 480;
      for (auto v : values(flagged.take(emitted - 480, 480))) if (v) ++heard;
    }
    CHECK(heard > 85 * 480);
    // A stream whose clock runs fast pulls ahead; it sheds a packet instead of piling up delay.
    Timeline fast;
    now = 200000; emitted = now - 5280;
    for (int n = 0; n < 400; ++n) {
      fast.push(now - 600, block(1, 485), now, emitted); // 485 frames of audio every 480 frames of time
      now += 480; emitted += 480;
      fast.take(emitted - 480, 480);
    }
    CHECK(fast.dropped() >= 2 && fast.dropped() <= 8 && fast.reanchored() == 0);
    // A timestamp base that jumps backwards (a device restart) re-anchors instead of muting.
    Timeline jump;
    now = 300000; emitted = now - 5280; heard = 0;
    for (int n = 0; n < 120; ++n) {
      jump.push(n < 40 ? now - 700 : now - 700 - 2000000, block(1 + n * 480, 480), now, emitted);
      now += 480; emitted += 480;
      for (auto v : values(jump.take(emitted - 480, 480))) if (v) ++heard;
    }
    CHECK(jump.reanchored() == 1 && heard > 105 * 480);
    // A backlog is discarded, never fatal.
    Timeline flood;
    for (std::size_t n = 0; n < Timeline::max_packets + 10; ++n) flood.push(static_cast<std::int64_t>(n) * 10, block(1, 10), static_cast<std::int64_t>(n) * 10 + 20, 0);
  }
  {
    // An application alone passes through untouched; so do several that fit together.
    Limiter limiter;
    CHECK((mix({{0.75f, -0.75f}}, 1, limiter) == std::vector<float>{0.75f, -0.75f}));
    CHECK((mix({{0.25f, -0.5f}, {0.5f, -0.25f}}, 1, limiter) == std::vector<float>{0.75f, -0.75f}));
    CHECK(limiter.gain() == 1.0f);
    // Two loud applications: the mix is turned down, not cut off, and never exceeds full scale.
    auto tone = [](std::int64_t start) { std::vector<float> v(960); for (int i = 0; i < 480; ++i) v[i * 2] = v[i * 2 + 1] = 0.9f * std::sin(static_cast<float>(start + i) * 0.05f); return v; };
    int cut = 0;
    float largest = 0, step = 0, last = 0;
    for (int n = 0; n < 100; ++n) {
      auto out = mix({tone(n * 480), tone(n * 480)}, 480, limiter);
      for (int i = 0; i < 480; ++i) {
        auto sample = out[i * 2];
        if (n && std::fabs(sample) >= 0.99999f && std::fabs(last) >= 0.99999f) ++cut; // flat tops
        largest = std::max(largest, std::fabs(sample)); step = std::max(step, std::fabs(sample - last)); last = sample;
      }
    }
    CHECK(largest <= 1.0f && largest > 0.95f);
    CHECK(cut == 0);
    CHECK(step < 0.1f);                                    // a 0.05 rad tone at 1.8 moves at most 0.09
    CHECK(limiter.gain() < 0.6f && limiter.gain() > 0.5f); // 1 / 1.8
    // Once it is quiet again the level returns smoothly, within about a second.
    float previous = limiter.gain();
    for (int n = 0; n < 120; ++n) { mix({std::vector<float>(960, 0.1f)}, 480, limiter); CHECK(limiter.gain() >= previous && limiter.gain() - previous < 0.05f); previous = limiter.gain(); }
    CHECK(limiter.gain() == 1.0f);
    bool refused = false; try { mix({{1.0f}}, 1, limiter); } catch (const std::exception&) { refused = true; }
    CHECK(refused);
  }
  {
    // The process list is only examined again when it differs from the last one.
    auto signature = [](const Processes& from) { ProcessSignature made; for (auto& entry : from) made.add(entry.pid, entry.parent, entry.created); return made; };
    Processes list = {{4, 0, 1, ""}, {100, 4, 10, "c:/a.exe"}, {200, 100, 20, "c:/b.exe"}};
    auto base = signature(list);
    CHECK(signature(list) == base);
    auto started = list; started.push_back({300, 100, 30, "c:/discord.exe"}); CHECK(signature(started) != base);
    auto ended = list; ended.pop_back(); CHECK(signature(ended) != base);
    auto recycled = list; recycled[2].created = 21; CHECK(signature(recycled) != base); // same PID, another process
    auto adopted = list; adopted[2].parent = 4; CHECK(signature(adopted) != base);
    CHECK(ProcessSignature() != base);
  }
  {
    // The loop as it runs with a precise timer: a pass every 5 to 7 ms, a process check when 15 ms
    // have gone by, and now and then a pass that takes 12 ms. Output must keep up and stay steady.
    const std::uint64_t origin = 7000000000;
    OutputClock clock(origin);
    std::uint64_t now = origin, checked = 0, last_block = 0, longest = 0; int resyncs = 0, checks = 0;
    for (int i = 0; i < 20000; ++i) {
      auto pass = now;
      if (!checked || pass - checked >= OutputClock::check_interval) { checked = pass; now += 20000; ++checks; }
      if (i % 97 == 0) now += 120000;
      if (clock.resync(now)) ++resyncs;
      while (clock.ready(now, checked - Timeline::settled)) {
        auto start = clock.advance();
        CHECK(origin + static_cast<std::uint64_t>(start + OutputClock::quantum) * 10000000 / 48000 + Timeline::settled <= checked);
        if (last_block) longest = std::max(longest, now - last_block);
        last_block = now;
      }
      now += 50000 + static_cast<std::uint64_t>(i % 3) * 10000;
    }
    CHECK(resyncs == 0);
    CHECK(longest < 350000);                    // never more than 35 ms between two deliveries
    CHECK(checks < 20000 / 2);                  // and far fewer process checks than passes
    auto lag = static_cast<std::int64_t>(now - origin - OutputClock::default_delay) * 48000 / 10000000 - clock.frame();
    CHECK(lag >= 0 && lag < 48000 / 40);
  }
  {
    // Coarse Windows 10 timers (~15.6 ms passes plus snapshot work) must still keep real time.
    // Previously only one 10 ms quantum left per pass, so output fell behind and capture stopped.
    const std::uint64_t origin = 1000000000, delay = OutputClock::default_delay, pass = 186000; // 18.6 ms
    OutputClock clock(origin);
    std::uint64_t now = origin; int resyncs = 0; std::int64_t emitted = 0;
    for (int i = 0; i < 2000; ++i) { // ~37 s
      auto checked = now; now += pass;
      if (clock.resync(now)) ++resyncs;
      while (clock.ready(now, checked)) {
        auto start = clock.advance();
        CHECK(origin + static_cast<std::uint64_t>(start + OutputClock::quantum) * 10000000 / 48000 <= checked); // never audio newer than the check
        emitted += OutputClock::quantum;
      }
      if (now < origin + delay + pass) continue; // still inside the initial quarantine
      auto lag = static_cast<std::int64_t>(now - origin - delay) * 48000 / 10000000 - clock.frame();
      CHECK(lag >= 0 && lag < 48000 * 3 / 100); // stays within ~30 ms of real time
    }
    CHECK(resyncs == 0);
    CHECK(emitted == clock.frame() && emitted > 48000 * 36);
    // A multi-second stall (e.g. activating a new application's loopback) skips stale audio and continues.
    auto checked = now; now += 30000000; // 3 s
    CHECK(clock.resync(now));
    auto before = clock.frame();
    CHECK(!clock.ready(now, checked)); // audio from the stall is newer than the last exclusion check
    checked = now; now += pass;
    CHECK(!clock.resync(now));
    int burst = 0;
    while (clock.ready(now, checked)) { clock.advance(); ++burst; }
    CHECK(burst >= 1 && burst <= 13); // catch-up bursts stay small
    CHECK(clock.frame() > before);
    auto lag = static_cast<std::int64_t>(now - origin - delay) * 48000 / 10000000 - clock.frame();
    CHECK(lag >= 0 && lag < 48000 / 4);
    // Nothing is due before the quarantine elapses.
    OutputClock fresh(origin);
    CHECK(!fresh.ready(origin + delay, origin + delay));
    CHECK(fresh.ready(origin + delay + 100000, origin + delay));
  }
  {
    // Diagnostics: levels are reported relative to full scale, and silence is not an error.
    CHECK(decibels(0.0f) == "-inf dB");
    CHECK(decibels(1.0f) == "0.0 dB");
    CHECK(decibels(0.5f) == "-6.0 dB");
    CHECK(decibels(-1.0f) == "-inf dB");
    // Diagnostics: every application that plays but is not heard gets a reason; a captured one gets none.
    Processes tree = {
      {1, 0, 1, "c:/windows/explorer.exe"},
      {10, 1, 2, "c:/chrome/chrome.exe"},
      {11, 10, 3, "c:/chrome/chrome.exe"},
      {20, 1, 2, "c:/discord/discord.exe"},
      {21, 20, 3, "c:/utility/worker.exe"},
      {30, 1, 2, "c:/chdss/chdss.exe"},
      {40, 1, 2, "c:/music/music.exe"},
      {50, 1, 2, "c:/game/game.exe"},
      {51, 50, 3, "c:/discord/discord.exe"},
      {60, 1, 2, ""}
    };
    Lineage lineage(tree, 30);
    std::vector<std::uint32_t> captured = {10};
    CHECK(not_captured(lineage, 11, captured).empty());
    CHECK(not_captured(lineage, 10, captured).empty());
    CHECK(not_captured(lineage, 20, captured).find("excluded") == 0);
    CHECK(not_captured(lineage, 21, captured).find("excluded") == 0);
    CHECK(not_captured(lineage, 30, captured).find("excluded") == 0);
    CHECK(not_captured(lineage, 40, captured) == "waiting to be captured");
    CHECK(not_captured(lineage, 50, captured) == "its application also runs an excluded process");
    CHECK(not_captured(lineage, 60, captured) == "its ancestry cannot be established");
    CHECK(not_captured(lineage, 999, captured) == "the process has exited");
  }
  std::cout << "{\"type\":\"test-result\",\"suite\":\"windows-audio-policy\",\"success\":true}\n";
  return 0;
} catch (const std::exception& e) {
  std::cerr << e.what() << '\n';
  std::cout << "{\"type\":\"test-result\",\"suite\":\"windows-audio-policy\",\"success\":false}\n";
  return 1;
}
}
