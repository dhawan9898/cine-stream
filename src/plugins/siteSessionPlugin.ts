// siteSessionPlugin.ts - Native bridge (SiteSessionPlugin.java): shows a site's own "are you human"
// page so the viewer can pass it themselves, and hands back the session cookie it set.
import { registerPlugin } from '@capacitor/core';

export interface VerifyResult {
  value?: string;
  cookies?: string;
  userAgent?: string;
  /** The site (https origin) that set the cookie; sites move domains during the check. */
  origin?: string;
  cancelled?: boolean;
  timedOut?: boolean;
}

export interface SiteSessionPluginApi {
  verify(options: { url: string; cookieName: string; title?: string; headers?: Record<string, string>; timeoutMs?: number }): Promise<VerifyResult>;
  cookies(options: { url: string }): Promise<{ cookies: string }>;
}

export const SiteSession = registerPlugin<SiteSessionPluginApi>('SiteSession');
