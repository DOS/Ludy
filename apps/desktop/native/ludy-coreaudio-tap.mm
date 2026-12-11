// SPDX-License-Identifier: AGPL-3.0-only
// macOS 14.2+ Core Audio Process Tap helper for Ludy Desktop (ADR-0055 slice 3d, #8094).
// Zero external dependencies; compiled with Apple clang++ for arm64 and x86_64.
// Modes:
//   --help            Prints usage and exits 0.
//   --probe-pid <pid> Zero-audio probe: validates macOS 14.2+, PID existence, and Core Audio Process Tap
//                     creation, then destroys the tap immediately without capturing any audio.
//   --pid <pid>       Streams 48 kHz 16-bit stereo interleaved PCM of the target process tree
//                     (and sibling helpers inside the same .app bundle) to binary stdout until
//                     stdin closes or SIGTERM/SIGINT arrives.
// Exit codes:
//   0   Clean shutdown
//   42  PROCESS_LOOPBACK_UNSUPPORTED (macOS < 14.2 or Core Audio tap API unsupported)
//   43  AUDIO_CAPTURE_PERMISSION_DENIED (System Audio Recording permission refused)
//   44  TARGET_PID_NOT_FOUND (target process does not exist)

#import <AudioToolbox/AudioToolbox.h>
#import <CoreAudio/AudioHardware.h>
#import <CoreAudio/AudioHardwareTapping.h>
#import <CoreAudio/CATapDescription.h>
#import <Foundation/Foundation.h>

#include <fcntl.h>
#include <libproc.h>
#include <poll.h>
#include <signal.h>
#include <sys/proc_info.h>
#include <unistd.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <climits>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <queue>
#include <string>
#include <thread>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace {

constexpr int kExitUnsupported = 42;
constexpr int kExitPermissionDenied = 43;
constexpr int kExitPidNotFound = 44;

// Non-zero sentinel returned by converterInputProc when the current chunk is exhausted so
// AudioConverterFillComplexBuffer does not treat chunk boundaries as permanent EOF (Apple QA1317).
constexpr OSStatus kNoMoreInputData = 0x6E6F6461;  // 'noda'

// Power-of-two pre-allocated lock-free SPSC ring buffer (~2 s headroom at 512-frame HAL callbacks).
constexpr size_t kRingSlots = 128;
constexpr size_t kRingMask = kRingSlots - 1;
constexpr uint32_t kMaxSlotFrames = 8192;
constexpr uint32_t kMaxChannels = 64;
constexpr uint32_t kMaxBytesPerFrame = 4096;
constexpr double kTargetSampleRate = 48000.0;
constexpr uint32_t kTargetChannels = 2;
constexpr uint32_t kTargetBitsPerChannel = 16;
constexpr uint32_t kTargetBytesPerFrame = kTargetChannels * (kTargetBitsPerChannel / 8);

std::atomic<bool> gStopRequested{false};

void handleSignal(int /*sig*/) {
  gStopRequested.store(true, std::memory_order_release);
}

bool parsePositivePid(const char* raw, pid_t& outPid) {
  if (!raw || raw[0] == '\0') return false;
  for (const char* p = raw; *p != '\0'; ++p) {
    if (*p < '0' || *p > '9') return false;
  }
  errno = 0;
  char* end = nullptr;
  long long parsed = std::strtoll(raw, &end, 10);
  if (errno != 0 || !end || *end != '\0') return false;
  if (parsed < 1 || parsed > INT32_MAX) return false;
  outPid = static_cast<pid_t>(parsed);
  return true;
}

bool processExists(pid_t pid) {
  if (pid <= 0) return false;
  if (kill(pid, 0) == 0) return true;
  return errno == EPERM;
}

std::string queryProcPath(pid_t pid) {
  char buf[PROC_PIDPATHINFO_MAXSIZE];
  std::memset(buf, 0, sizeof(buf));
  int len = proc_pidpath(pid, buf, sizeof(buf));
  if (len <= 0 || static_cast<size_t>(len) >= sizeof(buf)) return {};
  return std::string(buf, static_cast<size_t>(len));
}

// Extracts "/Path/To/App.app/Contents/" when the process executable lives inside an .app bundle.
std::string extractAppContentsPrefix(const std::string& execPath) {
  const std::string marker = ".app/Contents/";
  size_t pos = execPath.find(marker);
  if (pos == std::string::npos || pos == 0) return {};
  return execPath.substr(0, pos + marker.size());
}

struct ProcessIdentity {
  pid_t pid = 0;
  uint64_t startSec = 0;
  uint64_t startUsec = 0;
  bool hasStartTime = false;
  std::string bundlePrefix;
};

void queryProcessIdentity(pid_t pid, ProcessIdentity& out) {
  out = ProcessIdentity{};
  out.pid = pid;
  struct proc_bsdinfo info;
  std::memset(&info, 0, sizeof(info));
  int n = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info));
  if (n == static_cast<int>(sizeof(info))) {
    out.startSec = static_cast<uint64_t>(info.pbi_start_tvsec);
    out.startUsec = static_cast<uint64_t>(info.pbi_start_tvusec);
    out.hasStartTime = true;
  }
  out.bundlePrefix = extractAppContentsPrefix(queryProcPath(pid));
}

bool matchesTargetIdentity(const ProcessIdentity& expected) {
  if (!processExists(expected.pid)) return false;
  if (expected.hasStartTime) {
    struct proc_bsdinfo info;
    std::memset(&info, 0, sizeof(info));
    int n = proc_pidinfo(expected.pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info));
    if (n != static_cast<int>(sizeof(info))) return false;
    if (static_cast<uint64_t>(info.pbi_start_tvsec) != expected.startSec ||
        static_cast<uint64_t>(info.pbi_start_tvusec) != expected.startUsec) {
      return false;
    }
  }
  if (!expected.bundlePrefix.empty()) {
    const std::string currentPrefix = extractAppContentsPrefix(queryProcPath(expected.pid));
    if (currentPrefix != expected.bundlePrefix) return false;
  }
  return true;
}

std::vector<pid_t> collectTargetPids(pid_t rootPid) {
  std::unordered_set<pid_t> matched;
  matched.insert(rootPid);

  const std::string rootPath = queryProcPath(rootPid);
  const std::string bundlePrefix = extractAppContentsPrefix(rootPath);

  // proc_listallpids(nullptr, 0) returns the COUNT of PIDs (not a byte count).
  int pidCount = proc_listallpids(nullptr, 0);
  if (pidCount <= 0) {
    return std::vector<pid_t>(matched.begin(), matched.end());
  }
  // Allocate headroom in case processes spawn between count probe and list call.
  size_t capacity = static_cast<size_t>(pidCount) + 256;
  if (capacity > 65536) capacity = 65536;
  std::vector<pid_t> allPids(capacity, 0);
  int actualCount = proc_listallpids(allPids.data(), static_cast<int>(allPids.size() * sizeof(pid_t)));
  if (actualCount <= 0) {
    return std::vector<pid_t>(matched.begin(), matched.end());
  }
  if (static_cast<size_t>(actualCount) > allPids.size()) {
    actualCount = static_cast<int>(allPids.size());
  }
  allPids.resize(static_cast<size_t>(actualCount));

  std::unordered_map<pid_t, std::vector<pid_t>> childrenByParent;
  for (pid_t pid : allPids) {
    if (pid <= 0) continue;
    struct proc_bsdinfo info;
    std::memset(&info, 0, sizeof(info));
    int n = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info));
    if (n == static_cast<int>(sizeof(info))) {
      pid_t ppid = static_cast<pid_t>(info.pbi_ppid);
      if (ppid > 0 && ppid != pid) {
        childrenByParent[ppid].push_back(pid);
      }
    }
    if (!bundlePrefix.empty() && pid != rootPid) {
      std::string p = queryProcPath(pid);
      if (p.size() >= bundlePrefix.size() && p.compare(0, bundlePrefix.size(), bundlePrefix) == 0) {
        matched.insert(pid);
      }
    }
  }

  std::queue<pid_t> bfs;
  for (pid_t pid : matched) {
    bfs.push(pid);
  }
  while (!bfs.empty()) {
    pid_t current = bfs.front();
    bfs.pop();
    auto it = childrenByParent.find(current);
    if (it == childrenByParent.end()) continue;
    for (pid_t child : it->second) {
      if (matched.insert(child).second) {
        bfs.push(child);
      }
    }
  }

  std::vector<pid_t> result(matched.begin(), matched.end());
  std::sort(result.begin(), result.end());
  return result;
}

std::vector<AudioObjectID> collectTargetProcessObjectIds(pid_t rootPid) {
  std::vector<pid_t> pids = collectTargetPids(rootPid);
  std::vector<AudioObjectID> objects;
  objects.reserve(pids.size());

  AudioObjectPropertyAddress addr = {
      kAudioHardwarePropertyTranslatePIDToProcessObject,
      kAudioObjectPropertyScopeGlobal,
      kAudioObjectPropertyElementMain,
  };

  for (pid_t pid : pids) {
    AudioObjectID procObj = kAudioObjectUnknown;
    UInt32 dataSize = sizeof(procObj);
    OSStatus status = AudioObjectGetPropertyData(
        kAudioObjectSystemObject,
        &addr,
        sizeof(pid_t),
        &pid,
        &dataSize,
        &procObj);
    if (status == noErr && procObj != kAudioObjectUnknown) {
      objects.push_back(procObj);
    }
  }

  std::sort(objects.begin(), objects.end());
  objects.erase(std::unique(objects.begin(), objects.end()), objects.end());
  return objects;
}

NSArray<NSNumber*>* toNSNumberArray(const std::vector<AudioObjectID>& ids) {
  NSMutableArray<NSNumber*>* arr = [NSMutableArray arrayWithCapacity:ids.size()];
  for (AudioObjectID oid : ids) {
    [arr addObject:@(oid)];
  }
  return arr;
}

// Pre-allocated slot used in the lock-free SPSC ring buffer (zero allocations on the real-time IO thread).
struct RingSlot {
  std::vector<std::vector<uint8_t>> buffers;
  std::vector<uint32_t> channelsPerBuffer;
  uint32_t frameCount = 0;
};

struct LockFreeCaptureRing {
  AudioStreamBasicDescription tapFormat{};
  uint32_t expectedBuffers = 1;
  size_t maxBytesPerBuffer = 0;
  std::array<RingSlot, kRingSlots> slots;
  std::atomic<size_t> writeIdx{0};
  std::atomic<size_t> readIdx{0};

  bool init(const AudioStreamBasicDescription& fmt) {
    tapFormat = fmt;
    const bool nonInterleaved = (fmt.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0;
    expectedBuffers = nonInterleaved ? fmt.mChannelsPerFrame : 1;
    if (expectedBuffers == 0 || expectedBuffers > kMaxChannels || fmt.mBytesPerFrame == 0 ||
        fmt.mBytesPerFrame > kMaxBytesPerFrame) {
      return false;
    }
    maxBytesPerBuffer = static_cast<size_t>(kMaxSlotFrames) * fmt.mBytesPerFrame;
    for (auto& slot : slots) {
      slot.buffers.resize(expectedBuffers);
      slot.channelsPerBuffer.assign(expectedBuffers, nonInterleaved ? 1u : fmt.mChannelsPerFrame);
      slot.frameCount = 0;
      for (uint32_t b = 0; b < expectedBuffers; ++b) {
        slot.buffers[b].assign(maxBytesPerBuffer, 0);
      }
    }
    return true;
  }
};

// Executes on Core Audio's real-time HAL IO thread: strictly lock-free, allocation-free, syscall-free.
OSStatus ioProcCallback(
    AudioObjectID /*inDevice*/,
    const AudioTimeStamp* /*inNow*/,
    const AudioBufferList* inInputData,
    const AudioTimeStamp* /*inInputTime*/,
    AudioBufferList* /*outOutputData*/,
    const AudioTimeStamp* /*inOutputTime*/,
    void* inClientData) {
  auto* ring = static_cast<LockFreeCaptureRing*>(inClientData);
  if (!ring || !inInputData) {
    return noErr;
  }
  if (gStopRequested.load(std::memory_order_acquire)) {
    return noErr;
  }

  const uint32_t numBuffers = inInputData->mNumberBuffers;
  if (numBuffers != ring->expectedBuffers) {
    return noErr;
  }

  const uint32_t bytesPerFrame = ring->tapFormat.mBytesPerFrame;
  if (bytesPerFrame == 0) {
    return noErr;
  }

  uint32_t frameCount = kMaxSlotFrames;
  for (uint32_t i = 0; i < numBuffers; ++i) {
    const AudioBuffer& buf = inInputData->mBuffers[i];
    if (!buf.mData || buf.mDataByteSize == 0) {
      return noErr;
    }
    uint32_t framesInBuf = buf.mDataByteSize / bytesPerFrame;
    if (framesInBuf == 0) {
      return noErr;
    }
    if (framesInBuf < frameCount) {
      frameCount = framesInBuf;
    }
  }
  if (frameCount == 0) {
    return noErr;
  }

  const size_t w = ring->writeIdx.load(std::memory_order_relaxed);
  const size_t r = ring->readIdx.load(std::memory_order_acquire);
  if ((w - r) >= kRingSlots) {
    // Ring full: drop incoming chunk without blocking the real-time HAL thread.
    return noErr;
  }

  RingSlot& slot = ring->slots[w & kRingMask];
  const size_t copyBytes = static_cast<size_t>(frameCount) * bytesPerFrame;
  if (copyBytes > ring->maxBytesPerBuffer) {
    return noErr;
  }
  for (uint32_t i = 0; i < numBuffers; ++i) {
    const AudioBuffer& buf = inInputData->mBuffers[i];
    std::memcpy(slot.buffers[i].data(), buf.mData, copyBytes);
    slot.channelsPerBuffer[i] = buf.mNumberChannels > 0 ? buf.mNumberChannels : 1;
  }
  slot.frameCount = frameCount;
  ring->writeIdx.store(w + 1, std::memory_order_release);
  return noErr;
}

struct ConverterInputContext {
  const RingSlot* slot = nullptr;
  uint32_t expectedBuffers = 1;
  uint32_t frameOffset = 0;
  uint32_t bytesPerFrame = 0;
};

OSStatus converterInputProc(
    AudioConverterRef /*inAudioConverter*/,
    UInt32* ioNumberDataPackets,
    AudioBufferList* ioData,
    AudioStreamPacketDescription** outDataPacketDescription,
    void* inUserData) {
  if (outDataPacketDescription) {
    *outDataPacketDescription = nullptr;
  }
  auto* ctx = static_cast<ConverterInputContext*>(inUserData);
  if (!ctx || !ctx->slot || ctx->bytesPerFrame == 0 || ioData->mNumberBuffers != ctx->expectedBuffers) {
    *ioNumberDataPackets = 0;
    for (uint32_t i = 0; i < ioData->mNumberBuffers; ++i) {
      ioData->mBuffers[i].mData = nullptr;
      ioData->mBuffers[i].mDataByteSize = 0;
    }
    return kNoMoreInputData;
  }

  if (ctx->frameOffset >= ctx->slot->frameCount) {
    *ioNumberDataPackets = 0;
    for (uint32_t i = 0; i < ioData->mNumberBuffers; ++i) {
      ioData->mBuffers[i].mData = nullptr;
      ioData->mBuffers[i].mDataByteSize = 0;
    }
    return kNoMoreInputData;
  }

  const uint32_t available = ctx->slot->frameCount - ctx->frameOffset;
  const uint32_t toProvide = std::min(*ioNumberDataPackets, available);
  if (toProvide == 0) {
    *ioNumberDataPackets = 0;
    for (uint32_t i = 0; i < ioData->mNumberBuffers; ++i) {
      ioData->mBuffers[i].mData = nullptr;
      ioData->mBuffers[i].mDataByteSize = 0;
    }
    return kNoMoreInputData;
  }

  const size_t byteOffset = static_cast<size_t>(ctx->frameOffset) * ctx->bytesPerFrame;
  const UInt32 byteLen = static_cast<UInt32>(static_cast<size_t>(toProvide) * ctx->bytesPerFrame);
  for (uint32_t i = 0; i < ctx->expectedBuffers; ++i) {
    ioData->mBuffers[i].mNumberChannels = ctx->slot->channelsPerBuffer[i];
    ioData->mBuffers[i].mDataByteSize = byteLen;
    ioData->mBuffers[i].mData = const_cast<uint8_t*>(ctx->slot->buffers[i].data() + byteOffset);
  }
  ctx->frameOffset += toProvide;
  *ioNumberDataPackets = toProvide;
  return noErr;
}

bool writeAllStdout(const uint8_t* data, size_t len) {
  size_t written = 0;
  while (written < len) {
    if (gStopRequested.load(std::memory_order_acquire)) return false;
    struct pollfd pfd;
    pfd.fd = STDOUT_FILENO;
    pfd.events = POLLOUT;
    pfd.revents = 0;
    int ready = poll(&pfd, 1, 100);
    if (ready < 0) {
      if (errno == EINTR) continue;
      return false;
    }
    if (ready == 0) {
      continue;
    }
    if ((pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) != 0) {
      return false;
    }
    ssize_t n = write(STDOUT_FILENO, data + written, len - written);
    if (n > 0) {
      written += static_cast<size_t>(n);
      continue;
    }
    if (n < 0 && (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK)) {
      continue;
    }
    return false;
  }
  return true;
}

void printUsage() {
  std::fputs("Usage: ludy-coreaudio-tap --pid <pid> | --probe-pid <pid> | --help\n", stdout);
  std::fflush(stdout);
}

}  // namespace

int main(int argc, char* argv[]) {
  @autoreleasepool {
    signal(SIGPIPE, SIG_IGN);
    struct sigaction sa;
    std::memset(&sa, 0, sizeof(sa));
    sa.sa_handler = handleSignal;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGTERM, &sa, nullptr);
    sigaction(SIGINT, &sa, nullptr);

    if (argc == 2 && (std::strcmp(argv[1], "--help") == 0 || std::strcmp(argv[1], "-h") == 0)) {
      printUsage();
      return 0;
    }

    bool probeOnly = false;
    if (argc == 3 && std::strcmp(argv[1], "--probe-pid") == 0) {
      probeOnly = true;
    } else if (argc != 3 || std::strcmp(argv[1], "--pid") != 0) {
      std::fputs("Usage: ludy-coreaudio-tap --pid <pid> | --probe-pid <pid>\n", stderr);
      std::fflush(stderr);
      return 2;
    }

    pid_t targetPid = 0;
    if (!parsePositivePid(argv[2], targetPid)) {
      std::fputs("INVALID_PID\n", stderr);
      std::fflush(stderr);
      return 2;
    }

    if (!processExists(targetPid)) {
      std::fprintf(stderr, "TARGET_PID_NOT_FOUND:%d\n", static_cast<int>(targetPid));
      std::fflush(stderr);
      return kExitPidNotFound;
    }

    auto targetIdentity = std::make_shared<ProcessIdentity>();
    queryProcessIdentity(targetPid, *targetIdentity);

    if (@available(macOS 14.2, *)) {
      std::vector<AudioObjectID> initialObjects = collectTargetProcessObjectIds(targetPid);
      NSUUID* tapUUID = [NSUUID UUID];
      CATapDescription* tapDesc = [[CATapDescription alloc] initStereoMixdownOfProcesses:toNSNumberArray(initialObjects)];
      tapDesc.UUID = tapUUID;
      tapDesc.name = @"Ludy Desktop Meeting Tap";
      tapDesc.muteBehavior = CATapUnmuted;
      tapDesc.privateTap = YES;

      AudioObjectID tapID = kAudioObjectUnknown;
      OSStatus status = AudioHardwareCreateProcessTap(tapDesc, &tapID);
      if (status != noErr || tapID == kAudioObjectUnknown) {
        if (status == kAudioDevicePermissionsError || status == EPERM) {
          std::fprintf(stderr, "AUDIO_CAPTURE_PERMISSION_DENIED:%d\n", static_cast<int>(status));
          std::fflush(stderr);
          return kExitPermissionDenied;
        }
        if (status == kAudioHardwareUnsupportedOperationError || status == kAudioHardwareUnknownPropertyError) {
          std::fprintf(stderr, "PROCESS_LOOPBACK_UNSUPPORTED:%d\n", static_cast<int>(status));
          std::fflush(stderr);
          return kExitUnsupported;
        }
        std::fprintf(stderr, "COREAUDIO_TAP_ERROR:%d\n", static_cast<int>(status));
        std::fflush(stderr);
        return 1;
      }

      if (probeOnly) {
        AudioHardwareDestroyProcessTap(tapID);
        return 0;
      }

      // Query tap UID.
      CFStringRef tapUID = nullptr;
      UInt32 uidSize = sizeof(tapUID);
      AudioObjectPropertyAddress uidAddr = {
          kAudioTapPropertyUID,
          kAudioObjectPropertyScopeGlobal,
          kAudioObjectPropertyElementMain,
      };
      status = AudioObjectGetPropertyData(tapID, &uidAddr, 0, nullptr, &uidSize, &tapUID);
      if (status != noErr || !tapUID) {
        std::fprintf(stderr, "COREAUDIO_TAP_UID_ERROR:%d\n", static_cast<int>(status));
        std::fflush(stderr);
        AudioHardwareDestroyProcessTap(tapID);
        return 1;
      }

      // Query tap native audio format.
      AudioStreamBasicDescription tapFormat;
      std::memset(&tapFormat, 0, sizeof(tapFormat));
      UInt32 fmtSize = sizeof(tapFormat);
      AudioObjectPropertyAddress fmtAddr = {
          kAudioTapPropertyFormat,
          kAudioObjectPropertyScopeGlobal,
          kAudioObjectPropertyElementMain,
      };
      status = AudioObjectGetPropertyData(tapID, &fmtAddr, 0, nullptr, &fmtSize, &tapFormat);
      if (status != noErr || tapFormat.mSampleRate <= 0.0 || tapFormat.mChannelsPerFrame == 0 ||
          tapFormat.mChannelsPerFrame > kMaxChannels || tapFormat.mBytesPerFrame == 0 ||
          tapFormat.mBytesPerFrame > kMaxBytesPerFrame) {
        std::fprintf(stderr, "COREAUDIO_TAP_FORMAT_ERROR:%d\n", static_cast<int>(status));
        std::fflush(stderr);
        CFRelease(tapUID);
        AudioHardwareDestroyProcessTap(tapID);
        return 1;
      }

      auto ring = std::make_unique<LockFreeCaptureRing>();
      if (!ring->init(tapFormat)) {
        std::fputs("COREAUDIO_RING_INIT_ERROR\n", stderr);
        std::fflush(stderr);
        CFRelease(tapUID);
        AudioHardwareDestroyProcessTap(tapID);
        return 1;
      }

      // Output format: 48 kHz stereo signed 16-bit interleaved PCM matching Ludy's AudioWorklet.
      AudioStreamBasicDescription outFormat;
      std::memset(&outFormat, 0, sizeof(outFormat));
      outFormat.mSampleRate = kTargetSampleRate;
      outFormat.mFormatID = kAudioFormatLinearPCM;
      outFormat.mFormatFlags = kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked;
      outFormat.mBitsPerChannel = kTargetBitsPerChannel;
      outFormat.mChannelsPerFrame = kTargetChannels;
      outFormat.mFramesPerPacket = 1;
      outFormat.mBytesPerFrame = kTargetBytesPerFrame;
      outFormat.mBytesPerPacket = kTargetBytesPerFrame;

      AudioConverterRef converter = nullptr;
      status = AudioConverterNew(&tapFormat, &outFormat, &converter);
      if (status != noErr || !converter) {
        std::fprintf(stderr, "COREAUDIO_CONVERTER_ERROR:%d\n", static_cast<int>(status));
        std::fflush(stderr);
        CFRelease(tapUID);
        AudioHardwareDestroyProcessTap(tapID);
        return 1;
      }

      // Dynamically refresh tapped processes when the meeting app spawns/initializes audio helpers.
      dispatch_queue_t refreshQueue = dispatch_queue_create("vn.ludy.desktop.tap.refresh", DISPATCH_QUEUE_SERIAL);
      auto lastObjects = std::make_shared<std::vector<AudioObjectID>>(std::move(initialObjects));
      AudioObjectPropertyAddress procListAddr = {
          kAudioHardwarePropertyProcessObjectList,
          kAudioObjectPropertyScopeGlobal,
          kAudioObjectPropertyElementMain,
      };
      AudioObjectPropertyListenerBlock procListBlock = ^(UInt32 /*inNumberAddresses*/, const AudioObjectPropertyAddress* /*inAddresses*/) {
        @autoreleasepool {
          if (gStopRequested.load(std::memory_order_acquire)) return;
          if (!matchesTargetIdentity(*targetIdentity)) {
            gStopRequested.store(true, std::memory_order_release);
            return;
          }
          std::vector<AudioObjectID> currentObjects = collectTargetProcessObjectIds(targetPid);
          if (currentObjects == *lastObjects) return;
          CATapDescription* updated = [[CATapDescription alloc] initStereoMixdownOfProcesses:toNSNumberArray(currentObjects)];
          updated.UUID = tapUUID;
          updated.name = @"Ludy Desktop Meeting Tap";
          updated.muteBehavior = CATapUnmuted;
          updated.privateTap = YES;
          AudioObjectPropertyAddress descAddr = {
              kAudioTapPropertyDescription,
              kAudioObjectPropertyScopeGlobal,
              kAudioObjectPropertyElementMain,
          };
          // Pin lifetime explicitly across the C HAL call so ARC -O2 cannot release updated early.
          CFTypeRef retainedDesc = CFBridgingRetain(updated);
          OSStatus setStatus =
              AudioObjectSetPropertyData(tapID, &descAddr, 0, nullptr, sizeof(retainedDesc), &retainedDesc);
          CFRelease(retainedDesc);
          if (setStatus == noErr) {
            *lastObjects = std::move(currentObjects);
          } else {
            std::fprintf(stderr, "COREAUDIO_TAP_UPDATE_ERROR:%d\n", static_cast<int>(setStatus));
            std::fflush(stderr);
          }
        }
      };
      bool listenerInstalled =
          (AudioObjectAddPropertyListenerBlock(kAudioObjectSystemObject, &procListAddr, refreshQueue, procListBlock) == noErr);

      // Create private aggregate device attached to the process tap.
      NSString* aggUID = [NSString stringWithFormat:@"vn.ludy.desktop.tap.%@", [[NSUUID UUID] UUIDString]];
      NSDictionary* tapEntry = @{
        @kAudioSubTapUIDKey : (__bridge NSString*)tapUID,
        @kAudioSubTapDriftCompensationKey : @YES,
      };
      NSDictionary* aggDesc = @{
        @kAudioAggregateDeviceNameKey : @"Ludy Core Audio Tap",
        @kAudioAggregateDeviceUIDKey : aggUID,
        @kAudioAggregateDeviceIsPrivateKey : @YES,
        @kAudioAggregateDeviceIsStackedKey : @NO,
        @kAudioAggregateDeviceTapAutoStartKey : @NO,
        @kAudioAggregateDeviceTapListKey : @[ tapEntry ],
      };

      AudioObjectID aggDeviceID = kAudioObjectUnknown;
      status = AudioHardwareCreateAggregateDevice((__bridge CFDictionaryRef)aggDesc, &aggDeviceID);
      if (status != noErr || aggDeviceID == kAudioObjectUnknown) {
        std::fprintf(stderr, "COREAUDIO_AGGREGATE_ERROR:%d\n", static_cast<int>(status));
        std::fflush(stderr);
        if (listenerInstalled) {
          AudioObjectRemovePropertyListenerBlock(kAudioObjectSystemObject, &procListAddr, refreshQueue, procListBlock);
          dispatch_sync(refreshQueue, ^{});
        }
        AudioConverterDispose(converter);
        CFRelease(tapUID);
        AudioHardwareDestroyProcessTap(tapID);
        return 1;
      }

      AudioDeviceIOProcID ioProcID = nullptr;
      status = AudioDeviceCreateIOProcID(aggDeviceID, ioProcCallback, ring.get(), &ioProcID);
      if (status != noErr || !ioProcID) {
        std::fprintf(stderr, "COREAUDIO_IOPROC_ERROR:%d\n", static_cast<int>(status));
        std::fflush(stderr);
        AudioHardwareDestroyAggregateDevice(aggDeviceID);
        if (listenerInstalled) {
          AudioObjectRemovePropertyListenerBlock(kAudioObjectSystemObject, &procListAddr, refreshQueue, procListBlock);
          dispatch_sync(refreshQueue, ^{});
        }
        AudioConverterDispose(converter);
        CFRelease(tapUID);
        AudioHardwareDestroyProcessTap(tapID);
        return 1;
      }

      status = AudioDeviceStart(aggDeviceID, ioProcID);
      if (status != noErr) {
        if (status == kAudioDevicePermissionsError || status == EPERM) {
          std::fprintf(stderr, "AUDIO_CAPTURE_PERMISSION_DENIED:%d\n", static_cast<int>(status));
        } else {
          std::fprintf(stderr, "COREAUDIO_START_ERROR:%d\n", static_cast<int>(status));
        }
        std::fflush(stderr);
        AudioDeviceDestroyIOProcID(aggDeviceID, ioProcID);
        AudioHardwareDestroyAggregateDevice(aggDeviceID);
        if (listenerInstalled) {
          AudioObjectRemovePropertyListenerBlock(kAudioObjectSystemObject, &procListAddr, refreshQueue, procListBlock);
          dispatch_sync(refreshQueue, ^{});
        }
        AudioConverterDispose(converter);
        CFRelease(tapUID);
        AudioHardwareDestroyProcessTap(tapID);
        return (status == kAudioDevicePermissionsError || status == EPERM) ? kExitPermissionDenied : 1;
      }

      // Set stdout non-blocking so writeAllStdout polls with bounded timeouts and never hangs on stop.
      int stdoutFlags = fcntl(STDOUT_FILENO, F_GETFL, 0);
      if (stdoutFlags >= 0) {
        fcntl(STDOUT_FILENO, F_SETFL, stdoutFlags | O_NONBLOCK);
      }

      // Watch stdin EOF with poll() so main() can always join stdinThread cleanly on shutdown.
      std::thread stdinThread([]() {
        uint8_t sink[64];
        struct pollfd pfd;
        pfd.fd = STDIN_FILENO;
        pfd.events = POLLIN;
        while (!gStopRequested.load(std::memory_order_acquire)) {
          pfd.revents = 0;
          int ready = poll(&pfd, 1, 100);
          if (ready < 0) {
            if (errno == EINTR) continue;
            break;
          }
          if (ready == 0) {
            continue;
          }
          if ((pfd.revents & (POLLHUP | POLLERR | POLLNVAL)) != 0 && (pfd.revents & POLLIN) == 0) {
            break;
          }
          ssize_t n = read(STDIN_FILENO, sink, sizeof(sink));
          if (n == 0) {
            break;
          }
          if (n < 0) {
            if (errno == EINTR) continue;
            break;
          }
        }
        gStopRequested.store(true, std::memory_order_release);
      });

      // Signal readiness ONLY after the aggregate tap IOProc has started cleanly.
      std::fputs("COREAUDIO_READY\n", stderr);
      std::fflush(stderr);

      // Dedicated writer loop drains lock-free ring slots, converts to 48 kHz Int16 stereo, writes to stdout.
      constexpr UInt32 kMaxOutFrames = 4096;
      std::vector<uint8_t> outPcm(static_cast<size_t>(kMaxOutFrames) * kTargetBytesPerFrame);
      auto lastIdentityCheck = std::chrono::steady_clock::now();
      while (!gStopRequested.load(std::memory_order_acquire)) {
        auto now = std::chrono::steady_clock::now();
        if (now - lastIdentityCheck >= std::chrono::milliseconds(500)) {
          lastIdentityCheck = now;
          if (!matchesTargetIdentity(*targetIdentity)) {
            gStopRequested.store(true, std::memory_order_release);
            break;
          }
        }
        const size_t r = ring->readIdx.load(std::memory_order_relaxed);
        const size_t w = ring->writeIdx.load(std::memory_order_acquire);
        if (r == w) {
          std::this_thread::sleep_for(std::chrono::milliseconds(5));
          continue;
        }

        const RingSlot& slot = ring->slots[r & kRingMask];
        ConverterInputContext inputCtx;
        inputCtx.slot = &slot;
        inputCtx.expectedBuffers = ring->expectedBuffers;
        inputCtx.frameOffset = 0;
        inputCtx.bytesPerFrame = tapFormat.mBytesPerFrame;

        while (inputCtx.frameOffset < slot.frameCount && !gStopRequested.load(std::memory_order_acquire)) {
          AudioBufferList outList;
          outList.mNumberBuffers = 1;
          outList.mBuffers[0].mNumberChannels = kTargetChannels;
          outList.mBuffers[0].mDataByteSize = static_cast<UInt32>(outPcm.size());
          outList.mBuffers[0].mData = outPcm.data();

          UInt32 outFrames = kMaxOutFrames;
          OSStatus convStatus = AudioConverterFillComplexBuffer(
              converter,
              converterInputProc,
              &inputCtx,
              &outFrames,
              &outList,
              nullptr);
          if (outFrames > kMaxOutFrames) {
            outFrames = kMaxOutFrames;
          }
          if (outFrames > 0) {
            size_t outBytes = static_cast<size_t>(outFrames) * kTargetBytesPerFrame;
            if (!writeAllStdout(outPcm.data(), outBytes)) {
              gStopRequested.store(true, std::memory_order_release);
              break;
            }
          }
          if (convStatus == kNoMoreInputData) {
            break;
          }
          if (convStatus != noErr) {
            AudioConverterReset(converter);
            break;
          }
          if (outFrames == 0) {
            break;
          }
        }

        ring->readIdx.store(r + 1, std::memory_order_release);
      }

      gStopRequested.store(true, std::memory_order_release);
      if (stdinThread.joinable()) {
        stdinThread.join();
      }

      // Clean reverse-order teardown (IOProc stopped & destroyed before ring unique_ptr goes out of scope).
      AudioDeviceStop(aggDeviceID, ioProcID);
      AudioDeviceDestroyIOProcID(aggDeviceID, ioProcID);
      if (listenerInstalled) {
        AudioObjectRemovePropertyListenerBlock(kAudioObjectSystemObject, &procListAddr, refreshQueue, procListBlock);
        dispatch_sync(refreshQueue, ^{});
      }
      AudioHardwareDestroyAggregateDevice(aggDeviceID);
      AudioConverterDispose(converter);
      CFRelease(tapUID);
      AudioHardwareDestroyProcessTap(tapID);

      return 0;
    } else {
      std::fputs("PROCESS_LOOPBACK_UNSUPPORTED:macos_lt_14_2\n", stderr);
      std::fflush(stderr);
      return kExitUnsupported;
    }
  }
}
