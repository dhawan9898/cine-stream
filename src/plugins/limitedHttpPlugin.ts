// limitedHttpPlugin.ts - Native bridge (LimitedHttpPlugin.java): a GET that stops reading and hangs up
// after `maxBytes`, whatever the server wants to send.
import { registerPlugin } from '@capacitor/core';

export interface LimitedHttpApi {
  /** `data`: the answer as text, or base64 with `bytes`. Empty for an error status. */
  get(options: { url: string; headers: Record<string, string>; timeoutMs: number; maxBytes: number; bytes: boolean }):
    Promise<{ status: number; headers: Record<string, string>; data: string }>;
}

export const LimitedHttp = registerPlugin<LimitedHttpApi>('LimitedHttp');
