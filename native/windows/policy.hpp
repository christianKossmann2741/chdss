#pragma once
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <iterator>
#include <limits>
#include <map>
#include <stdexcept>
#include <string>
#include <unordered_map>
#include <vector>
namespace chdss {
// OBS also admits updated Windows 10 2004+. Actual activation must still succeed.
inline bool process_loopback_candidate(std::uint32_t major, std::uint32_t build) {
  return major > 10 || (major == 10 && build >= 19041);
}
enum class Scope { application, display };
struct Source { Scope scope; std::uintptr_t window; };
inline std::uint64_t decimal(const std::string& s) {
  if (s.empty()) throw std::runtime_error("Missing source ID");
  std::uint64_t n = 0;
  for (char c : s) {
    if (c < '0' || c > '9' || n > (UINT64_MAX - (c - '0')) / 10)
      throw std::runtime_error("Source ID must be decimal and fit uint64");
    n = n * 10 + (c - '0');
  }
  return n;
}
inline Source parse_source(const std::string& s) {
  auto a = s.find(':'); auto b = a == std::string::npos ? a : s.find(':', a + 1);
  if (a == std::string::npos || b == std::string::npos || s.find(':', b + 1) != std::string::npos)
    throw std::runtime_error("Expected window:<decimal HWND>:<id> or screen:<id>:<id>");
  auto kind = s.substr(0, a); auto n = decimal(s.substr(a + 1, b - a - 1));
  decimal(s.substr(b + 1));
  if (kind == "screen") return {Scope::display, 0};
  if (kind != "window" || n == 0 || n > std::numeric_limits<std::uintptr_t>::max())
    throw std::runtime_error("Invalid window source");
  return {Scope::application, static_cast<std::uintptr_t>(n)};
}
// `image` is the full executable path, readable only for processes this user may open. `name` (the
// executable's base name) and `created` come from the system process list and are known for every
// process, including protected and system ones. `alive` is false for remembered, exited processes.
struct Process {
  std::uint32_t pid, parent; std::uint64_t created; std::string image; bool excluded = false;
  std::string name = {}; bool alive = true;
};
using Processes = std::vector<Process>;
inline std::string lower(std::string s) {
  for (auto& c : s) if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
  return s;
}
inline std::string basename(const std::string& path) {
  return lower(path.substr(path.find_last_of("/\\") + 1));
}
inline std::string name_of(const Process& p) { return p.name.empty() ? basename(p.image) : basename(p.name); }
inline const Process* process(const Processes& p, std::uint32_t id) {
  auto i = std::find_if(p.begin(), p.end(), [id](auto& x) { return x.pid == id; });
  return i == p.end() ? nullptr : &*i;
}
// Full identity: this process can be opened, so it can be an application root and be captured.
inline bool verified(const Process* p) { return p && p->created && !p->image.empty(); }
// Enough identity to reason about ancestry: when it started and which executable it runs.
inline bool known(const Process* p) { return p && p->created && !name_of(*p).empty(); }
inline bool parent_edge(const Process* child, const Process* parent) {
  return child && parent && child->parent == parent->pid && child->created && parent->created && parent->created < child->created;
}
inline bool denied_name(const std::string& image) {
  auto n = basename(image);
  return n == "discord.exe" || n == "discordptb.exe" || n == "discordcanary.exe" ||
    n == "chdss.exe" || n == "chdss-audio.exe";
}
enum class Verdict : signed char { unknown = -1, allowed = 0, excluded = 1, uncertain = 2 };
// One consistent view of a process list. Every question is answered from real parent links: a parent
// must be older than its child, so a PID that was reused by a younger process ends the ancestry.
//
// Earlier versions could not see the age or name of processes the user may not open (most system
// services). A service that happened to reuse the PID of an application's exited parent then looked
// like an "unverifiable parent", and the application, or everything started from Explorer, lost its
// audio silently and permanently. Ages and names are now known for all processes, so only processes
// that really descend from an excluded application are excluded.
class Lineage {
  const Processes& ps_;
  std::uint32_t own_root_;
  std::unordered_map<std::uint32_t, std::size_t> index_;
  mutable std::vector<Verdict> verdict_;
  std::vector<char> unsafe_;
  Verdict judge(std::size_t i) const {
    std::vector<std::size_t> chain;
    auto result = Verdict::uncertain; // An ancestry loop is not a real ancestry.
    for (std::size_t n = 0; n <= ps_.size(); ++n) {
      if (verdict_[i] != Verdict::unknown) { result = verdict_[i]; break; }
      chain.push_back(i);
      auto& p = ps_[i];
      if (p.excluded || p.pid == own_root_ || (known(&p) && denied_name(name_of(p)))) { result = Verdict::excluded; break; }
      if (!known(&p)) { result = Verdict::uncertain; break; }
      auto parent = p.parent && p.parent != p.pid ? index_.find(p.parent) : index_.end();
      if (parent == index_.end()) { result = Verdict::allowed; break; } // The parent exited.
      auto& q = ps_[parent->second];
      if (!q.created) { result = Verdict::uncertain; break; } // Cannot rule this process out as the parent.
      if (q.created >= p.created) { result = Verdict::allowed; break; } // The parent's PID was reused.
      i = parent->second;
    }
    for (auto c : chain) verdict_[c] = result;
    return result;
  }
public:
  Lineage(const Processes& ps, std::uint32_t own_root) : ps_(ps), own_root_(own_root), verdict_(ps.size(), Verdict::unknown), unsafe_(ps.size(), 0) {
    index_.reserve(ps.size());
    for (std::size_t i = 0; i < ps.size(); ++i) index_.emplace(ps[i].pid, i);
    // A process tree is unsafe to capture as a whole while it contains a live process that must not
    // be heard. Without a creation time a child cannot be proven to be outside a tree, so such links
    // are followed conservatively.
    for (std::size_t i = 0; i < ps.size(); ++i) {
      if (!ps[i].alive || judge(i) == Verdict::allowed) continue;
      auto j = i;
      for (std::size_t n = 0; n <= ps.size() && !unsafe_[j]; ++n) {
        unsafe_[j] = 1;
        auto& entry = ps[j];
        auto parent = entry.parent && entry.parent != entry.pid ? index_.find(entry.parent) : index_.end();
        if (parent == index_.end()) break;
        auto& q = ps[parent->second];
        if (entry.created && q.created && q.created >= entry.created) break;
        j = parent->second;
      }
    }
  }
  const Process* find(std::uint32_t pid) const {
    auto i = index_.find(pid);
    return i == index_.end() ? nullptr : &ps_[i->second];
  }
  Verdict verdict(std::uint32_t pid) const {
    auto i = index_.find(pid);
    return i == index_.end() ? Verdict::uncertain : judge(i->second);
  }
  // Unknown processes are denied, not optimistically accepted.
  bool denied(std::uint32_t pid) const { return verdict(pid) != Verdict::allowed; }
  bool descendant(std::uint32_t child, std::uint32_t root) const {
    for (std::size_t n = 0; n <= ps_.size(); ++n) {
      if (child == root) return true;
      auto p = find(child);
      auto parent = p ? find(p->parent) : nullptr;
      if (!parent_edge(p, parent)) return false;
      child = parent->pid;
    }
    return false;
  }
  std::uint32_t application_root(std::uint32_t pid) const {
    auto p = find(pid);
    if (!verified(p)) throw std::runtime_error("Cannot verify application process identity");
    for (std::size_t n = 0; n < ps_.size(); ++n) {
      auto parent = find(p->parent);
      // Full executable path plus creation time: never broaden into Explorer, launchers,
      // another installation, a reused parent PID, or an unknown/protected process.
      if (!verified(parent) || !parent_edge(p, parent) || lower(parent->image) != lower(p->image)) return p->pid;
      p = parent;
    }
    throw std::runtime_error("Invalid process ancestry");
  }
  bool safe_tree(std::uint32_t root) const {
    auto i = index_.find(root);
    return i != index_.end() && verified(&ps_[i->second]) && !unsafe_[i->second];
  }
  // Roots covered by another root's process tree are dropped so no application is mixed twice.
  std::vector<std::uint32_t> distinct(std::vector<std::uint32_t> candidates) const {
    std::sort(candidates.begin(), candidates.end());
    candidates.erase(std::unique(candidates.begin(), candidates.end()), candidates.end());
    auto all = candidates;
    candidates.erase(std::remove_if(candidates.begin(), candidates.end(), [&](auto root) {
      for (auto other : all) if (other != root && descendant(root, other)) return true;
      return false;
    }), candidates.end());
    return candidates;
  }
  // Application roots that are playing audio and may be captured.
  std::vector<std::uint32_t> roots(const std::vector<std::uint32_t>& active) const {
    std::vector<std::uint32_t> found;
    for (auto pid : active) {
      if (denied(pid) || !verified(find(pid))) continue;
      auto root = application_root(pid);
      if (!denied(root) && safe_tree(root)) found.push_back(root);
    }
    return distinct(std::move(found));
  }
};
inline std::uint32_t application_root(const Processes& ps, std::uint32_t pid) { return Lineage(ps, 0).application_root(pid); }
inline bool descendant(const Processes& ps, std::uint32_t child, std::uint32_t root) { return Lineage(ps, 0).descendant(child, root); }
inline bool denied_process(const Processes& ps, std::uint32_t id, std::uint32_t own_root) { return Lineage(ps, own_root).denied(id); }
inline bool safe_tree(const Processes& ps, std::uint32_t root, std::uint32_t own_root) { return Lineage(ps, own_root).safe_tree(root); }
inline std::vector<std::uint32_t> display_roots(const Processes& ps, const std::vector<std::uint32_t>& active, std::uint32_t own_pid) {
  return Lineage(ps, application_root(ps, own_pid)).roots(active);
}
// Tells whether the process list changed since it was last examined. A (pid, creation time, parent)
// triple identifies a process for as long as it lives, and every rule above depends on nothing else,
// so an unchanged list needs no new examination: that is almost every pass.
class ProcessSignature {
  std::uint64_t hash_ = 1469598103934665603ULL, count_ = 0;
  void mix(std::uint64_t value) { for (int i = 0; i < 8; ++i) { hash_ ^= (value >> (i * 8)) & 255; hash_ *= 1099511628211ULL; } }
public:
  void add(std::uint32_t pid, std::uint32_t parent, std::uint64_t created) {
    mix((static_cast<std::uint64_t>(pid) << 32) | parent); mix(created); ++count_;
  }
  bool operator==(const ProcessSignature& other) const { return hash_ == other.hash_ && count_ == other.count_; }
  bool operator!=(const ProcessSignature& other) const { return !(*this == other); }
};
// Remembers processes after they exit, so the children of an excluded application stay excluded when
// their parent is gone or its PID has been reused.
class ProcessHistory {
  std::map<std::uint32_t, Process> history_;
public:
  Processes update(const Processes& current, std::uint32_t own_root) {
    for (auto& entry : history_) entry.second.alive = false;
    for (auto p : current) {
      auto old = history_.find(p.pid);
      if (old != history_.end() && p.created && p.created == old->second.created)
        p.excluded = old->second.excluded;
      p.alive = true;
      history_[p.pid] = std::move(p);
    }
    // PIDs are recycled, so this stays small; if it ever does not, forget exited processes that
    // carry no exclusion rather than ending the share.
    if (history_.size() > 50000)
      for (auto i = history_.begin(); i != history_.end();) i = !i->second.alive && !i->second.excluded ? history_.erase(i) : std::next(i);
    Processes ps; ps.reserve(history_.size());
    for (auto& p : history_) ps.push_back(p.second);
    Lineage lineage(ps, own_root);
    // Only a definite exclusion is remembered. A momentary uncertainty must never become permanent.
    for (auto& p : ps) {
      if (!p.excluded && lineage.verdict(p.pid) == Verdict::excluded) {
        p.excluded = true; history_[p.pid].excluded = true;
      }
    }
    return ps;
  }
};
struct Packet { std::int64_t start; std::vector<float> samples; };
// One capture stream's audio on the shared output timeline (frames at 48 kHz since the clock origin).
//
// A device timestamp places the first packet of a run; the packets that follow are laid end to end.
// Placing every packet by its own rounded timestamp used to open one-sample holes and overlaps
// (audible ticks), and it silently discarded a whole stream as "stale" whenever its timestamps ran
// behind the output: on systems where process-loopback timestamps are late, drift, or are flagged
// unreliable, that stream went quiet for the rest of the share. Such a stream is now re-anchored on
// its arrival time instead, so audio that was captured is audio that is heard.
class Timeline {
  std::vector<Packet> packets_;
  std::int64_t next_ = unset;   // where the next packet of the current run goes
  std::int64_t offset_ = 0;     // correction that maps this stream's timestamps onto the output clock
  std::uint64_t reanchored_ = 0, dropped_ = 0;
  static constexpr std::int64_t unset = std::numeric_limits<std::int64_t>::min();
public:
  // A timestamp step larger than this is a real gap or overlap, not jitter. Because a packet may be
  // placed this much earlier than its timestamp, the output holds back the same margin (see
  // `settled`) before treating audio as covered by an exclusion check.
  static constexpr std::int64_t tolerance = 960;
  // 100 ns ticks to subtract from the time of an exclusion check before comparing it to positions.
  static constexpr std::uint64_t settled = static_cast<std::uint64_t>(tolerance) * 10000000 / 48000;
  // A position further ahead of its arrival than this cannot be right.
  static constexpr std::int64_t max_ahead = 48000;
  // A stream can drift this far ahead of real time; a larger backward step is a new timestamp base.
  static constexpr std::int64_t max_lead = 4800;
  static constexpr std::size_t max_packets = 512;
  std::uint64_t reanchored() const { return reanchored_; }
  std::uint64_t dropped() const { return dropped_; }
  // `stamp`: device timestamp of the first frame. `arrival`: the clock when the packet was read.
  // `emitted`: the first frame the output has not produced yet. `trusted` is false when the device
  // flagged the timestamp as unreliable; `discontinuity` when it reported lost data before this packet.
  void push(std::int64_t stamp, std::vector<float> samples, std::int64_t arrival, std::int64_t emitted,
            bool trusted = true, bool discontinuity = false) {
    if (samples.size() % 2) throw std::runtime_error("Invalid stereo packet");
    auto frames = static_cast<std::int64_t>(samples.size() / 2);
    if (!frames) return;
    auto usable = [&](std::int64_t position) { return position + frames > emitted && position <= arrival + max_ahead; };
    auto fresh = arrival - frames; // Where a packet read just now belongs if its timestamp cannot be used.
    std::int64_t position;
    if (!trusted) {
      position = next_ != unset && usable(next_) && next_ >= fresh - tolerance ? next_ : fresh;
    } else {
      position = stamp + offset_;
      if (next_ != unset) {
        auto step = position - next_;
        if (step < -tolerance && step >= -max_lead && usable(next_)) {
          // This stream's clock runs faster than ours and it has pulled ahead of real time: drop one
          // packet rather than stack it on audio that is still waiting to play.
          ++dropped_;
          return;
        }
        // Within jitter, or a reported discontinuity that would overlap: continue end to end.
        if (step <= tolerance && step >= -tolerance && (!discontinuity || step < 0)) position = next_;
      }
      if (!usable(position) || (next_ != unset && position - next_ < -max_lead)) {
        // Too late to be heard, implausibly early, or a jump back in time: these timestamps are not
        // on our clock (any more).
        position = next_ != unset && usable(next_) ? std::max(next_, fresh) : fresh;
        offset_ = position - stamp;
        ++reanchored_;
      }
    }
    next_ = position + frames;
    packets_.push_back({position, std::move(samples)});
    // Never a reason to end the share: start this stream's queue afresh.
    if (packets_.size() > max_packets) { packets_.clear(); next_ = unset; }
  }
  std::vector<float> take(std::int64_t start, std::size_t frames) {
    std::vector<float> out(frames * 2, 0.0f);
    auto end = start + static_cast<std::int64_t>(frames);
    for (auto& packet : packets_) {
      auto packet_end = packet.start + static_cast<std::int64_t>(packet.samples.size() / 2);
      for (auto frame = std::max(start, packet.start); frame < std::min(end, packet_end); ++frame)
        for (int c = 0; c < 2; ++c)
          out[(frame - start) * 2 + c] += packet.samples[(frame - packet.start) * 2 + c];
    }
    packets_.erase(std::remove_if(packets_.begin(), packets_.end(), [&](auto& p) {
      return p.start + static_cast<std::int64_t>(p.samples.size() / 2) <= end;
    }), packets_.end());
    return out;
  }
};
// Paces 10 ms output quanta against the capture clock (QPC, 100 ns ticks).
// Rule 1: never emit audio captured after the most recent exclusion check (`checked`).
// Rule 2: a slow loop pass (coarse ~15.6 ms Windows timers, process snapshots) catches up;
// beyond `max_lag` the stale audio is skipped instead of being emitted late or ending the share.
class OutputClock {
  std::uint64_t origin_, delay_, max_lag_;
  std::int64_t frame_ = 0;
  static std::uint64_t ticks(std::int64_t frames) { return static_cast<std::uint64_t>(frames) * 10000000 / 48000; }
  static std::int64_t frames(std::uint64_t ticks) { return static_cast<std::int64_t>(ticks * 48000 / 10000000); }
public:
  static constexpr std::int64_t quantum = 480;
  // The lookahead covers WASAPI packet delivery (~10 ms) and the wait for an exclusion check that
  // vouches for the audio: `Timeline::settled` (20 ms) plus one check interval plus one pass. It was
  // 100 ms while opening a stream or scanning audio sessions still held up the loop. Exclusion
  // safety comes from `checked`, not from this delay. Lag beyond 100 ms is skipped so catch-up
  // bursts stay small and cannot pile latency into the playback buffer.
  static constexpr std::uint64_t default_delay = 500000, default_max_lag = 1000000;
  // How often the process list is checked: every 15 ms, on the first pass that finds it due.
  static constexpr std::uint64_t check_interval = 150000;
  explicit OutputClock(std::uint64_t origin, std::uint64_t delay = default_delay, std::uint64_t max_lag = default_max_lag) : origin_(origin), delay_(delay), max_lag_(max_lag) {}
  std::uint64_t origin() const { return origin_; }
  std::int64_t frame() const { return frame_; }
  // Returns true when stale audio was skipped to restore real time.
  bool resync(std::uint64_t now) {
    if (now < origin_ + delay_ + ticks(frame_) + max_lag_) return false;
    auto due = frames(now - origin_ - delay_) / quantum * quantum;
    frame_ = std::max(frame_, due - quantum);
    return true;
  }
  bool ready(std::uint64_t now, std::uint64_t checked) const {
    auto end = ticks(frame_ + quantum);
    return now >= origin_ + delay_ + end && origin_ + end <= checked;
  }
  std::int64_t advance() { auto start = frame_; frame_ += quantum; return start; }
};
// Diagnostics: a peak sample value as a level relative to full scale.
inline std::string decibels(float peak) {
  if (!(peak > 0)) return "-inf dB";
  char text[32];
  std::snprintf(text, sizeof(text), "%.1f dB", 20.0 * std::log10(static_cast<double>(peak)));
  return text;
}
// Diagnostics: why an application that is playing audio is not part of a screen share's audio.
// Empty when one of the `captured` application roots covers it.
inline std::string not_captured(const Lineage& lineage, std::uint32_t pid, const std::vector<std::uint32_t>& captured) {
  auto p = lineage.find(pid);
  if (!p || !p->alive) return "the process has exited";
  auto verdict = lineage.verdict(pid);
  if (verdict == Verdict::excluded) return "excluded (Discord, CHDSS, or started by one of them)";
  if (verdict == Verdict::uncertain) return "its ancestry cannot be established";
  if (!verified(p)) return "its executable path cannot be read";
  std::uint32_t root = 0;
  try { root = lineage.application_root(pid); } catch (const std::exception&) { return "its application cannot be identified"; }
  if (lineage.denied(root)) return "its application is excluded";
  if (!lineage.safe_tree(root)) return "its application also runs an excluded process";
  for (auto other : captured) if (lineage.descendant(root, other)) return {};
  return "waiting to be captured";
}
// Several loud applications together exceed full scale. Cutting the peaks off is heard as crackling;
// this turns the sum down for as long as it is too loud, as Windows does for its own mix. A whole
// block is known before any of it is played, so the level is down before the peak arrives, except
// for a peak in the first millisecond, which is still cut.
class Limiter {
  float gain_ = 1.0f;
  static constexpr std::size_t ramp = 48;
public:
  float gain() const { return gain_; }
  void apply(std::vector<float>& block) {
    float peak = 0;
    for (auto sample : block) peak = std::max(peak, std::fabs(sample));
    auto frames = block.size() / 2;
    auto wanted = peak > 1.0f ? 1.0f / peak : 1.0f;
    auto from = gain_;
    // Down at once, up again over about half a second, so the level does not flutter.
    auto to = wanted < from ? wanted : std::min(wanted, from + (1.0f - from) * 0.06f + 0.0005f);
    if (from == 1.0f && to == 1.0f) return;
    auto length = to < from ? std::min(ramp, frames) : frames;
    for (std::size_t frame = 0; frame < frames; ++frame) {
      auto part = frame < length ? static_cast<float>(frame + 1) / static_cast<float>(length) : 1.0f;
      auto gain = from + (to - from) * part;
      for (std::size_t channel = 0; channel < 2; ++channel) {
        auto& sample = block[frame * 2 + channel];
        sample = std::max(-1.0f, std::min(1.0f, sample * gain));
      }
    }
    gain_ = to;
  }
};
inline std::vector<float> mix(const std::vector<std::vector<float>>& inputs, std::size_t frames, Limiter& limiter) {
  std::vector<float> out(frames * 2, 0.0f);
  for (auto& input : inputs) {
    if (input.size() != out.size()) throw std::runtime_error("Invalid stereo block");
    for (std::size_t i = 0; i < out.size(); ++i) out[i] += input[i];
  }
  limiter.apply(out);
  return out;
}
}
