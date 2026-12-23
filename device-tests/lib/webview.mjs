// The app's WebView over the Chrome DevTools protocol. Emulator system images are userdebug builds,
// where every WebView can be inspected, so this drives the exact APK users install.
import { adb, sh, pid, sleep } from './device.mjs';

const PORT = 9222;

// Runs in the page: finds what a person could see and touch.
const HELPERS = `window.__t || (window.__t = {
  shown(el) {
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    if (r.width < 2 || r.height < 2 || s.visibility === 'hidden' || s.display === 'none') return false;
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return false;
    const top = document.elementFromPoint(x, y);
    return !!top && (el === top || el.contains(top) || top.contains(el));
  },
  label(el) { return (el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || '').trim().replace(/\\s+/g, ' '); },
  find(selector, pattern) {
    const re = pattern ? new RegExp(pattern[0], pattern[1]) : null;
    const all = [...document.querySelectorAll(selector)].filter(el => !re || re.test(this.label(el)));
    let el = all.find(e => this.shown(e));
    if (!el && all.length) { all[0].scrollIntoView({ block: 'center', inline: 'center' }); el = all.find(e => this.shown(e)); }
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: this.label(el).slice(0, 80) };
  },
  focused() {
    const el = document.activeElement;
    if (!el || el === document.body) return null;
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    return { text: this.label(el).slice(0, 60), tag: el.tagName.toLowerCase(), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2),
      onScreen: r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth,
      // A card draws its ring on the poster inside it.
      ring: [el, ...el.querySelectorAll('*')].some(e => { const c = getComputedStyle(e); return c.outlineStyle !== 'none' && parseFloat(c.outlineWidth) > 0; }) || s.boxShadow !== 'none' };
  }
});`;

// Records what the app asks its native side for, with the device's clock, so that a memory failure in
// logcat can be matched to the request that was running. URLs are cut before the query (keys live there).
const NATIVE_TAP = `(() => {
  const install = () => {
    const c = window.Capacitor;
    if (!c || !c.nativePromise) return false;
    if (c.__dt) return true;
    c.__dt = Math.random().toString(36).slice(2, 6);
    const real = c.nativePromise.bind(c);
    let n = 0;
    const now = () => new Date().toTimeString().slice(0, 8);
    const size = v => { try { return typeof v === 'string' ? v.length : JSON.stringify(v ?? '').length; } catch { return -1; } };
    c.nativePromise = (plugin, method, options) => {
      const http = plugin === 'CapacitorHttp';
      const id = c.__dt + ++n;
      const sent = http ? 0 : size(options);
      const what = http
        ? (options?.method || method) + ' ' + String(options?.url).split('?')[0].slice(0, 150)
          + (options?.headers?.Range || options?.headers?.range ? ' Range' : '') + (options?.responseType ? ' as=' + options.responseType : '')
        : plugin + '.' + method;
      if (http) console.log('DT-CALL start ' + id + ' ' + now() + ' ' + what);
      if (sent > 2e6) console.log('DT-CALL start ' + id + ' ' + now() + ' ' + what + ' sends=' + sent);
      const done = text => { if (http || sent > 2e6) console.log('DT-CALL end ' + id + ' ' + now() + ' ' + text); };
      return real(plugin, method, options).then(r => {
        const got = size(http ? r?.data : r);
        if (!http && got > 2e6) console.log('DT-CALL start ' + id + ' ' + now() + ' ' + what + ' returns=' + got);
        done((http ? 'status=' + r?.status + ' ' : '') + 'chars=' + got);
        return r;
      }, e => { done('failed ' + String(e?.message || e).slice(0, 100)); throw e; });
    };
    return true;
  };
  if (!install()) { const t = setInterval(() => { if (install()) clearInterval(t); }, 50); }
})()`;

/** The lines NATIVE_TAP logged, over every page of the run. */
export const calls = [];

export class Page {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.waiting = new Map();
    this.errors = [];
    this.big = [];
    this.requests = new Map();
    this.closed = false;
    ws.addEventListener('message', e => this.receive(JSON.parse(String(e.data))));
    ws.addEventListener('close', () => { this.closed = true; for (const w of this.waiting.values()) w.reject(new Error('WebView connection closed')); this.waiting.clear(); });
  }

  static async connect(pkg, timeout = 45_000) {
    const end = Date.now() + timeout;
    let last = 'no process';
    while (Date.now() < end) {
      const id = pid(pkg);
      if (id && sh('cat /proc/net/unix').includes(`webview_devtools_remote_${id}`)) {
        try {
          adb(['forward', `tcp:${PORT}`, `localabstract:webview_devtools_remote_${id}`]);
          const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(5000) })).json();
          const target = list.find(t => t.type === 'page' && /localhost/.test(t.url));
          if (target) {
            const ws = new WebSocket(target.webSocketDebuggerUrl);
            await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', () => reject(new Error('websocket refused'))); });
            const page = new Page(ws);
            await page.send('Runtime.enable');
            await page.send('Network.enable');
            await page.send('Page.enable');
            await page.send('Page.addScriptToEvaluateOnNewDocument', { source: NATIVE_TAP });
            await page.send('Runtime.evaluate', { expression: NATIVE_TAP });
            return page;
          }
          last = 'no page target';
        } catch (e) { last = e.message; }
      } else if (id) last = 'WebView is not inspectable';
      await sleep(1000);
    }
    throw new Error(`could not attach to the WebView: ${last}`);
  }

  receive(msg) {
    if (msg.id) {
      const w = this.waiting.get(msg.id);
      if (!w) return;
      this.waiting.delete(msg.id);
      if (msg.error) w.reject(new Error(msg.error.message));
      else w.resolve(msg.result);
    } else if (msg.method === 'Network.requestWillBeSent') {
      this.requests.set(msg.params.requestId, msg.params.request.url);
    } else if (msg.method === 'Network.loadingFinished') {
      // Large bodies crossing into the app are what runs it out of memory: keep a list.
      if (msg.params.encodedDataLength > 3_000_000) this.big.push(`${Math.round(msg.params.encodedDataLength / 1e6)} MB ${String(this.requests.get(msg.params.requestId)).slice(0, 220)}`);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      this.errors.push(`uncaught: ${(d.exception?.description || d.text).split('\n')[0]}`);
    } else if (msg.method === 'Runtime.consoleAPICalled' && String(msg.params.args[0]?.value).startsWith('DT-CALL ')) {
      calls.push(msg.params.args[0].value.slice(8));
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      this.errors.push(`console: ${msg.params.args.map(a => a.value ?? a.description ?? a.type).join(' ').split('\n')[0]}`.slice(0, 300));
    }
  }

  send(method, params = {}, timeout = 30_000) {
    if (this.closed) return Promise.reject(new Error('WebView connection closed'));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new Error(`${method}: no answer from the WebView in ${timeout / 1000} s (frozen?)`)); }, timeout);
      this.waiting.set(id, { resolve: v => { clearTimeout(timer); resolve(v); }, reject: e => { clearTimeout(timer); reject(e); } });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression, timeout) {
    const r = await this.send('Runtime.evaluate', { expression: `${HELPERS}\n${expression}`, returnByValue: true, awaitPromise: true }, timeout);
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception?.description || r.exceptionDetails.text).split('\n')[0]);
    return r.result.value;
  }

  async waitFor(expression, timeout = 20_000, what = expression) {
    const end = Date.now() + timeout;
    for (;;) {
      const value = await this.eval(expression).catch(e => { if (this.closed) throw e; return null; });
      if (value) return value;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await sleep(500);
    }
  }

  find(selector, pattern, timeout = 20_000) {
    const p = pattern ? JSON.stringify([pattern.source, pattern.flags]) : 'null';
    return this.waitFor(`__t.find(${JSON.stringify(selector)}, ${p})`, timeout, `${selector} ${pattern || ''}`);
  }

  /** A real touch in the middle of the element. */
  async tap(selector, pattern, timeout) {
    await this.find(selector, pattern, timeout);
    await sleep(350); // let a scroll or transition settle, then look again
    const at = await this.find(selector, pattern, timeout);
    // The 2021 WebView on the Android 12 image never answers an injected touch: the click is made in the page.
    if (Page.clickInPage) {
      await this.eval(`(() => { const el = document.elementFromPoint(${at.x}, ${at.y}); if (!el) return false;
        if (el.matches('input, textarea')) el.focus();
        el.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true, cancelable: true, clientX: ${at.x}, clientY: ${at.y} })); return true; })()`);
      await sleep(600);
      return at;
    }
    await this.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: at.x, y: at.y }] });
    await sleep(60);
    await this.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(600);
    return at;
  }

  async type(text) {
    await this.send('Input.insertText', { text });
  }

  text() {
    return this.eval('document.body.innerText');
  }

  close() {
    try { this.ws.close(); } catch { /* already gone */ }
  }
}
