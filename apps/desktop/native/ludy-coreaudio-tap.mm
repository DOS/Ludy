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

#include <libproc.h>
#include <signal.h>
#include <sys/proc_info.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <chrono>
#include <climits>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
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

constexpr size_t kMaxQueuedChunks = 128;
constexpr size_t kMaxBufferBytes = 4 * 1024 * 1024;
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
  if (len <= 0) return {};
  return std::string(buf, static_cast<size_t>(len));
}

// Extracts "/Path/To/App.app/Contents/" when the process executable lives inside an .app bundle.
std::string extractAppContentsPrefix(const std::string& execPath) {
  const std::string marker = ".app/Contents/";
  size_t pos = execPath.find(marker);
  if (pos == std::string::npos || pos == 0) return {};
  return execPath.substr(0, pos + marker.size());
}

std::vector<pid_t> collectTargetPids(pid_t rootPid) {
  std::unordered_set<pid_t> matched;
  matched.insert(rootPid);

  const std::string rootPath = queryProcPath(rootPid);
  const std::string bundlePrefix = extractAppContentsPrefix(rootPath);

  int byteCount = proc_listallpids(nullptr, 0);
  if (byteCount <= 0) {
    return std::vector<pid_t>(matched.begin(), matched.end());
  }
  // Allocate headroom in case processes spawn between size probe and list call.
  size_t capacity = static_cast<size_t>(byteCount) / sizeof(pid_t) + 256;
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

struct CapturedChunk {
  std::vector<std::vector<uint8_t>> buffers;
  std::vector<uint32_t> channelsPerBuffer;
  uint32_t frameCount = 0;
};

struct CaptureState {
  AudioStreamBasicDescription tapFormat{};
  std::mutex queueMutex;
  std::condition_variable queueCv;
  std::deque<CapturedChunk> queue;
};

OSStatus ioProcCallback(
    AudioObjectID /*inDevice*/,
    const AudioTimeStamp* /*inNow*/,
    const AudioBufferList* inInputData,
    const AudioTimeStamp* /*inInputTime*/,
    AudioBufferList* /*outOutputData*/,
    const AudioTimeStamp* /*inOutputTime*/,
    void* inClientData) {
  auto* state = static_cast<CaptureState*>(inClientData);
  if (!state || !inInputData || inInputData->mNumberBuffers == 0) {
    return noErr;
  }
  if (gStopRequested.load(std::memory_order_acquire)) {
    return noErr;
  }

  const uint32_t numBuffers = inInputData->mNumberBuffers;
  if (numBuffers > kMaxChannels) {
    return noErr;
  }

  const uint32_t bytesPerFrame = state->tapFormat.mBytesPerFrame;
  if (bytesPerFrame == 0) {
    return noErr;
  }

  uint32_t frameCount = 0;
  CapturedChunk chunk;
  chunk.buffers.reserve(numBuffers);
  chunk.channelsPerBuffer.reserve(numBuffers);

  for (uint32_t i = 0; i < numBuffers; ++i) {
    const AudioBuffer& buf = inInputData->mBuffers[i];
    if (!buf.mData || buf.mDataByteSize == 0 || buf.mDataByteSize > kMaxBufferBytes) {
      return noErr;
    }
    uint32_t framesInBuf = buf.mDataByteSize / bytesPerFrame;
    if (framesInBuf == 0) {
      return noErr;
    }
    if (i == 0) {
      frameCount = framesInBuf;
    } else if (framesInBuf < frameCount) {
      frameCount = framesInBuf;
    }
    size_t copyBytes = static_cast<size_t>(frameCount) * bytesPerFrame;
    std::vector<uint8_t> copy(copyBytes);
    std::memcpy(copy.data(), buf.mData, copyBytes);
    chunk.buffers.push_back(std::move(copy));
    chunk.channelsPerBuffer.push_back(buf.mNumberChannels > 0 ? buf.mNumberChannels : 1);
  }

  if (frameCount == 0) {
    return noErr;
  }
  // Ensure every buffer matches the minimum frameCount identically.
  const size_t exactBytes = static_cast<size_t>(frameCount) * bytesPerFrame;
  for (auto& b : chunk.buffers) {
    if (b.size() > exactBytes) {
      b.resize(exactBytes);
    }
  }
  chunk.frameCount = frameCount;

  {
    std::lock_guard<std::mutex> lock(state->queueMutex);
    if (state->queue.size() >= kMaxQueuedChunks) {
      state->queue.pop_front();
    }
    state->queue.push_back(std::move(chunk));
  }
  state->queueCv.notify_one();
  return noErr;
}

struct ConverterInputContext {
  const CapturedChunk* chunk = nullptr;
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
  if (!ctx || !ctx->chunk || ctx->frameOffset >= ctx->chunk->frameCount || ctx->bytesPerFrame == 0) {
    *ioNumberDataPackets = 0;
    return noErr;
  }

  const uint32_t available = ctx->chunk->frameCount - ctx->frameOffset;
  const uint32_t toProvide = std::min(*ioNumberDataPackets, available);
  const uint32_t expectedBuffers = static_cast<uint32_t>(ctx->chunk->buffers.size());
  if (ioData->mNumberBuffers < expectedBuffers || toProvide == 0) {
    *ioNumberDataPackets = 0;
    return noErr;
  }

  const size_t byteOffset = static_cast<size_t>(ctx->frameOffset) * ctx->bytesPerFrame;
  const UInt32 byteLen = static_cast<UInt32>(static_cast<size_t>(toProvide) * ctx->bytesPerFrame);
  for (uint32_t i = 0; i < expectedBuffers; ++i) {
    ioData->mBuffers[i].mNumberChannels = ctx->chunk->channelsPerBuffer[i];
    ioData->mBuffers[i].mDataByteSize = byteLen;
    ioData->mBuffers[i].mData = const_cast<uint8_t*>(ctx->chunk->buffers[i].data() + byteOffset);
  }
  ctx->frameOffset += toProvide;
  *ioNumberDataPackets = toProvide;
  return noErr;
}

bool writeAllStdout(const uint8_t* data, size_t len) {
  size_t written = 0;
  while (written < len) {
    ssize_t n = write(STDOUT_FILENO, data + written, len - written);
    if (n > 0) {
      written += static_cast<size_t>(n);
      continue;
    }
    if (n < 0 && errno == EINTR) {
      if (gStopRequested.load(std::memory_order_acquire)) return false;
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
        if (gStopRequested.load(std::memory_order_acquire)) return;
        std::vector<AudioObjectID> currentObjects = collectTargetProcessObjectIds(targetPid);
        if (currentObjects == *lastObjects) return;
        *lastObjects = std::move(currentObjects);
        CATapDescription* updated = [[CATapDescription alloc] initStereoMixdownOfProcesses:toNSNumberArray(*lastObjects)];
        updated.UUID = tapUUID;
        updated.name = @"Ludy Desktop Meeting Tap";
        updated.muteBehavior = CATapUnmuted;
        updated.privateTap = YES;
        AudioObjectPropertyAddress descAddr = {
            kAudioTapPropertyDescription,
            kAudioObjectPropertyScopeGlobal,
            kAudioObjectPropertyElementMain,
        };
        CATapDescription* __unsafe_unretained rawDesc = updated;
        AudioObjectSetPropertyData(tapID, &descAddr, 0, nullptr, sizeof(rawDesc), &rawDesc);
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

      auto captureState = std::make_shared<CaptureState>();
      captureState->tapFormat = tapFormat;

      AudioDeviceIOProcID ioProcID = nullptr;
      status = AudioDeviceCreateIOProcID(aggDeviceID, ioProcCallback, captureState.get(), &ioProcID);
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

      // Watch stdin EOF so parent closing pipe terminates capture cleanly.
      std::thread stdinThread([captureState]() {
        uint8_t sink[64];
        while (!gStopRequested.load(std::memory_order_acquire)) {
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
        captureState->queueCv.notify_all();
      });

      // Signal readiness ONLY after the aggregate tap IOProc has started cleanly.
      std::fputs("COREAUDIO_READY\n", stderr);
      std::fflush(stderr);

      // Dedicated writer loop drains queued chunks, converts to 48 kHz Int16 stereo, writes to stdout.
      std::vector<uint8_t> outPcm(4096 * kTargetBytesPerFrame);
      while (!gStopRequested.load(std::memory_order_acquire)) {
        CapturedChunk chunk;
        {
          std::unique_lock<std::mutex> lock(captureState->queueMutex);
          captureState->queueCv.wait_for(lock, std::chrono::milliseconds(100), [&captureState]() {
            return gStopRequested.load(std::memory_order_acquire) || !captureState->queue.empty();
          });
          if (gStopRequested.load(std::memory_order_acquire)) break;
          if (captureState->queue.empty()) continue;
          chunk = std::move(captureState->queue.front());
          captureState->queue.pop_front();
        }

        ConverterInputContext inputCtx;
        inputCtx.chunk = &chunk;
        inputCtx.frameOffset = 0;
        inputCtx.bytesPerFrame = tapFormat.mBytesPerFrame;

        while (inputCtx.frameOffset < chunk.frameCount && !gStopRequested.load(std::memory_order_acquire)) {
          AudioBufferList outList;
          outList.mNumberBuffers = 1;
          outList.mBuffers[0].mNumberChannels = kTargetChannels;
          outList.mBuffers[0].mDataByteSize = static_cast<UInt32>(outPcm.size());
          outList.mBuffers[0].mData = outPcm.data();

          UInt32 outFrames = static_cast<UInt32>(outPcm.size() / kTargetBytesPerFrame);
          OSStatus convStatus = AudioConverterFillComplexBuffer(
              converter,
              converterInputProc,
              &inputCtx,
              &outFrames,
              &outList,
              nullptr);
          if (outFrames > 0) {
            size_t outBytes = static_cast<size_t>(outFrames) * kTargetBytesPerFrame;
            if (!writeAllStdout(outPcm.data(), outBytes)) {
              gStopRequested.store(true, std::memory_order_release);
              break;
            }
          }
          if (convStatus != noErr || outFrames == 0) {
            break;
          }
        }
      }

      // Clean reverse-order teardown.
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

      // Detach stdinThread if it is blocked on read(STDIN_FILENO) while we exit via SIGTERM/EPIPE.
      if (stdinThread.joinable()) {
        stdinThread.detach();
      }
      return 0;
    } else {
      std::fputs("PROCESS_LOOPBACK_UNSUPPORTED:macos_lt_14_2\n", stderr);
      std::fflush(stderr);
      return kExitUnsupported;
    }
  }
}
