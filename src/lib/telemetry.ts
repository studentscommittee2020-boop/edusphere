/**
 * No-op telemetry stub.
 *
 * The simplified portal collects no product analytics. These exports remain
 * so older call sites can be removed without breaking imports.
 */
export function trackPageView(_path: string): void {}

export function trackEvent(
  _eventName: string,
  _properties?: Record<string, unknown>,
): void {}

export function track(
  eventName: string,
  properties?: Record<string, unknown>,
): void {
  trackEvent(eventName, properties);
}

export function initTelemetry(): void {}

export function setTelemetryUser(_userId: string | null): void {}
