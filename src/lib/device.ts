import { getOrCreateDeviceId, getOrCreateSessionId } from "@/lib/cookies";
import type { ClientInfo, DeviceInfo } from "@/types/portal";

export type ClientDeviceType = Exclude<DeviceInfo["device_type"], null>;

export interface ParsedUserAgent {
  browser: string | null;
  os: string | null;
  device_type: ClientDeviceType;
}

const BOT_PATTERN =
  /bot|crawl|spider|slurp|curl|wget|python-requests|httpclient|headlesschrome|facebookexternalhit|twitterbot|linkedinbot|whatsapp|telegrambot|preview/i;
const TABLET_PATTERN =
  /ipad|tablet|kindle|silk\/|playbook|android(?!.*mobile)|sm-t\d|gt-p\d/i;
const MOBILE_PATTERN =
  /mobile|iphone|ipod|android|windows phone|blackberry|bb10|opera mini|iemobile/i;

export function parseUserAgentClient(ua: string): ParsedUserAgent {
  if (typeof ua !== "string" || ua.trim().length === 0) {
    return { browser: null, os: null, device_type: "unknown" };
  }

  const value = ua;

  let deviceType: ClientDeviceType;
  if (BOT_PATTERN.test(value)) {
    deviceType = "bot";
  } else if (TABLET_PATTERN.test(value)) {
    deviceType = "tablet";
  } else if (MOBILE_PATTERN.test(value)) {
    deviceType = "mobile";
  } else {
    deviceType = "desktop";
  }

  let browser: string | null = null;
  if (/edg(a|e|ios)?\//i.test(value) || /edge\//i.test(value)) {
    browser = "Edge";
  } else if (/opr\//i.test(value) || /opera/i.test(value)) {
    browser = "Opera";
  } else if (/samsungbrowser\//i.test(value)) {
    browser = "Samsung Internet";
  } else if (/yabrowser\//i.test(value)) {
    browser = "Yandex Browser";
  } else if (/firefox\//i.test(value) || /fxios\//i.test(value)) {
    browser = "Firefox";
  } else if (
    /chrome\//i.test(value) ||
    /crios\//i.test(value) ||
    /chromium\//i.test(value)
  ) {
    browser = "Chrome";
  } else if (/msie\s/i.test(value) || /trident\//i.test(value)) {
    browser = "Internet Explorer";
  } else if (/safari\//i.test(value)) {
    browser = "Safari";
  }

  let os: string | null = null;
  if (/windows phone/i.test(value)) {
    os = "Windows Phone";
  } else if (/iphone|ipad|ipod/i.test(value)) {
    os = "iOS";
  } else if (/android/i.test(value)) {
    os = "Android";
  } else if (/windows/i.test(value)) {
    os = "Windows";
  } else if (/\bcros\b/i.test(value)) {
    os = "ChromeOS";
  } else if (/macintosh|mac os x/i.test(value)) {
    os = "macOS";
  } else if (/linux/i.test(value)) {
    os = "Linux";
  }

  return { browser, os, device_type: deviceType };
}

export function getClientInfo(): ClientInfo {
  const device_id = getOrCreateDeviceId();
  const session_id = getOrCreateSessionId();

  let screen = "";
  let language = "";
  let timezone = "";
  let platform = "";

  try {
    if (typeof window !== "undefined") {
      const width = window.screen?.width || window.innerWidth || 0;
      const height = window.screen?.height || window.innerHeight || 0;
      screen = width > 0 || height > 0 ? `${width}x${height}` : "";
    }
  } catch {
    screen = "";
  }

  try {
    if (typeof navigator !== "undefined") {
      language = navigator.languages?.[0] || navigator.language || "";
    }
  } catch {
    language = "";
  }

  try {
    timezone =
      Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    timezone = "";
  }

  try {
    platform =
      typeof navigator !== "undefined" ? navigator.platform || "" : "";
  } catch {
    platform = "";
  }

  return {
    device_id,
    session_id,
    screen,
    language,
    timezone,
    platform,
  };
}
