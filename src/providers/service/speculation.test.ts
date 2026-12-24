import test from 'node:test';
import assert from 'node:assert/strict';
import { initSpeculation } from './speculation.ts';

test('initSpeculation called concurrently before getBattery resolves attaches listeners only once', async () => {
  const g = globalThis as { navigator?: unknown };
  const saved = Object.getOwnPropertyDescriptor(g, 'navigator');
  let getBatteryCalls = 0;
  const events: string[] = [];
  let resolveBattery!: (b: { level: number; charging: boolean; addEventListener: (e: string, cb: () => void) => void }) => void;

  Object.defineProperty(g, 'navigator', {
    configurable: true,
    value: {
      getBattery: () => {
        getBatteryCalls++;
        return new Promise(r => { resolveBattery = r; });
      }
    }
  });
  try {
    initSpeculation();
    initSpeculation();
    initSpeculation();
    assert.equal(getBatteryCalls, 1);
    resolveBattery({
      level: 0.9,
      charging: false,
      addEventListener: e => { events.push(e); }
    });
    await new Promise(r => setTimeout(r, 10));
    assert.deepEqual(events, ['levelchange', 'chargingchange']);
    initSpeculation();
    assert.equal(getBatteryCalls, 1);
  } finally {
    if (saved) Object.defineProperty(g, 'navigator', saved); else delete g.navigator;
  }
});
