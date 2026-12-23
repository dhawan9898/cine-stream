// main.tsx - CineStream App Entry Point
import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App.tsx';
import 'streamkit/styles/fonts.css';
import 'streamkit/styles/dock.css'
import 'streamkit/styles/shared.css';
import './index.css';
import 'streamkit/styles/stage.css';
import { applyGlassStyle, getGlassStyle } from './services/glassService.ts';
import { startCloudSync } from './services/cloudAccount.ts';
import { openLibrary } from './services/historyService.ts';
import { startErrorCapture } from './services/errorCapture.ts';
import { refreshSavedStream, startStreamRevalidator, initSpeculation, loadProviderConfig } from './providers/index.ts';
import { applyMotion } from 'streamkit/core/motion.ts';
import { startWidgetSync } from './services/widgetSync.ts';

// Failures are sent to the app_errors table (see services/errorCapture.ts). First, so it sees
// everything that goes wrong while the rest starts.
startErrorCapture();

// Keep stray async failures (e.g. blocked autoplay, dropped requests) from surfacing as crashes.
window.addEventListener('unhandledrejection', (e) => {
  console.warn('Unhandled rejection:', e.reason);
  e.preventDefault();
});

// Transparent-glass setting (index.html applies it pre-paint too).
applyGlassStyle(getGlassStyle());

// Saved stream links load with the app; while it is idle they are re-checked and dead ones looked up again.
startStreamRevalidator(refreshSavedStream);
initSpeculation();
// Provider kill switch / host overrides: the saved copy applies at once, a fresh one downloads in the background.
void loadProviderConfig();
// History older than the newest titles comes from the phone's database.
void openLibrary();
// Signed in: bring history, My List and settings in line with the other devices.
startCloudSync();

// Settings -> Reduce motion, before the first frame.
applyMotion();
// Home-screen widget's copy of the newest history (Android).
startWidgetSync();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
