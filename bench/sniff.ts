// sniff.ts - Optional (--sniff): opens a provider's embed page in headless Chrome and records the first
// stream the page requests, a rough stand-in for the app's WebView sniffer. Datacenter networks and
// headless browsers are refused by many of these sites, so a miss here is weaker evidence than a hit.
import type { Browser } from 'playwright-core';

const STREAM = /\.(m3u8|mpd)(\?|$)|\.mp4(\?|$)/i;
const AD = /doubleclick|googlesyndication|adservice|popads|histats|\/ads?\//i;

export class Sniffer {
  private browser?: Browser;
  private active = 0;
  private waiting: Array<() => void> = [];

  private maxPages: number;
  private timeoutMs: number;

  constructor(maxPages = 3, timeoutMs = 25_000) {
    this.maxPages = maxPages;
    this.timeoutMs = timeoutMs;
  }

  async start() {
    const { chromium } = await import('playwright-core');
    this.browser = await chromium.launch({
      executablePath: process.env.CHROME_PATH || undefined,
      args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required', '--mute-audio']
    });
  }

  async stop() {
    await this.browser?.close();
  }

  private async slot() {
    if (this.active < this.maxPages) { this.active++; return; }
    await new Promise<void>(r => this.waiting.push(r));
    this.active++;
  }

  private release() {
    this.active--;
    this.waiting.shift()?.();
  }

  async sniff(url: string, headers: Record<string, string> = {}): Promise<{ outcome: 'direct' | 'none' | 'error'; ms: number; format?: string; host?: string }> {
    if (!this.browser) throw new Error('sniffer not started');
    await this.slot();
    const t0 = Date.now();
    const context = await this.browser.newContext({ extraHTTPHeaders: Object.fromEntries(Object.entries(headers).filter(([k]) => !/user-agent/i.test(k))) });
    try {
      const page = await context.newPage();
      // Popups are ads.
      context.on('page', p => { if (p !== page) p.close().catch(() => undefined); });
      const found = new Promise<string | null>(resolve => {
        const timer = setTimeout(() => resolve(null), this.timeoutMs);
        context.on('request', req => {
          const u = req.url();
          if (STREAM.test(u) && !AD.test(u)) { clearTimeout(timer); resolve(u); }
        });
      });
      page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.timeoutMs }).then(async () => {
        // Players wait for a tap: click the middle a few times (each frame's play overlay).
        for (let i = 0; i < 3; i++) {
          await page.waitForTimeout(2500);
          await page.mouse.click(640, 360).catch(() => undefined);
        }
      }).catch(() => undefined);
      const hit = await found;
      const ms = Date.now() - t0;
      if (!hit) return { outcome: 'none', ms };
      return { outcome: 'direct', ms, format: /\.mpd/i.test(hit) ? 'dash' : /\.mp4/i.test(hit) ? 'mp4' : 'hls', host: new URL(hit).hostname };
    } catch {
      return { outcome: 'error', ms: Date.now() - t0 };
    } finally {
      await context.close().catch(() => undefined);
      this.release();
    }
  }
}
