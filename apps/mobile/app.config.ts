// SPDX-License-Identifier: AGPL-3.0-only
// The Expo configuration of Ludy Mobile (issues #4880, #5660, docs/mobile/testflight-play-runbook.md). Nothing here is a secret:
// the store accounts, signing keys, EAS project id and updates URL belong to the owner's Expo account and are injected only at
// build time via environment variables, never committed to this repository.
import type { ExpoConfig } from 'expo/config';

function optionalHttpsUrl(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '' ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

const easProjectId = process.env['EXPO_PUBLIC_EAS_PROJECT_ID']?.trim();
const easUpdatesUrl = optionalHttpsUrl(process.env['EXPO_PUBLIC_EAS_UPDATES_URL']);

const config: ExpoConfig = {
  name: 'Ludy',
  slug: 'ludy',
  version: '0.1.0',
  orientation: 'portrait',
  userInterfaceStyle: 'automatic',
  icon: './assets/icon.png',
  // The private-use URI scheme the sign-in returns to (RFC 8252): src/config.ts REDIRECT_URI, registered on the OAuth App.
  scheme: 'vn.ludy.app',
  runtimeVersion: {
    policy: 'appVersion',
  },
  updates: {
    enabled: true,
    checkAutomatically: 'ON_LOAD',
    fallbackToCacheTimeout: 0,
    ...(easUpdatesUrl ? { url: easUpdatesUrl } : {}),
  },
  ...(easProjectId ? { extra: { eas: { projectId: easProjectId } } } : {}),
  ios: {
    bundleIdentifier: 'vn.ludy.app',
    supportsTablet: true,
    config: { usesNonExemptEncryption: false },
    infoPlist: {
      NSFaceIDUsageDescription: 'Ludy dùng Face ID để mở khóa ứng dụng và xác nhận các việc quan trọng. Dữ liệu khuôn mặt không rời khỏi điện thoại.',
      NSCameraUsageDescription: 'Ludy dùng máy ảnh để chụp ảnh hóa đơn, biên lai và chứng từ đưa vào hàng đợi kế toán của công ty bạn.',
      NSPhotoLibraryUsageDescription: 'Ludy dùng thư viện ảnh để bạn chọn ảnh hóa đơn hoặc chứng từ sẵn có trên điện thoại và tải lên công ty.',
      NSMicrophoneUsageDescription: 'Ludy dùng micro để ghi âm cuộc họp trực tiếp theo sự đồng ý của các thành viên và lập biên bản.',
      UIBackgroundModes: ['audio'],
    },
  },
  android: {
    package: 'vn.ludy.app',
    adaptiveIcon: {
      foregroundImage: './assets/adaptive-icon.png',
      backgroundColor: '#ffffff',
    },
    // The secure-storage ciphertext must not travel in a cloud backup to another phone, where it could not be opened anyway.
    allowBackup: false,
    // Receipt capture (Phase 2b) and in-person meeting audio recording with foreground microphone service (Phase 3b).
    permissions: [
      'android.permission.CAMERA',
      'android.permission.READ_MEDIA_IMAGES',
      'android.permission.RECORD_AUDIO',
      'android.permission.FOREGROUND_SERVICE',
      'android.permission.FOREGROUND_SERVICE_MICROPHONE',
    ],
  },
  web: {
    favicon: './assets/favicon.png',
    // Expo 58 removed top-level `splash` from ExpoConfig; PWA splash lives under `web.splash`,
    // and `./assets/splash-icon.png` is ready for the `expo-splash-screen` plugin when added.
    splash: {
      image: './assets/splash-icon.png',
      resizeMode: 'contain',
      backgroundColor: '#ffffff',
    },
  },
  plugins: [
    'expo-secure-store',
    'expo-web-browser',
    ['expo-local-authentication', { faceIDPermission: 'Ludy dùng Face ID để mở khóa ứng dụng và xác nhận các việc quan trọng.' }],
    [
      'expo-audio',
      {
        microphonePermission: 'Ludy dùng micro để ghi âm cuộc họp trực tiếp theo sự đồng ý của các thành viên và lập biên bản.',
        recordAudioAndroid: true,
        enableBackgroundRecording: true,
        enableBackgroundPlayback: false,
      },
    ],
  ],
};

export default config;
