import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.cinehype.stream',
  appName: 'CineStream',
  webDir: 'dist',
  // Pinch to zoom the screens (the video player is native and unaffected).
  zoomEnabled: true,
  server: {
    androidScheme: 'https'
  },
  plugins: {
    // Light bar icons at launch, whatever the phone's theme. themeService.ts switches them for the Light theme.
    SystemBars: {
      style: 'DARK',
    },
    CapacitorHttp: {
      enabled: true
    }
  }
};

export default config;
