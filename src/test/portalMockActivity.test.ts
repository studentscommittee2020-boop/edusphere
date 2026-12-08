import { describe, expect, it, vi } from 'vitest';
import type { MockActor } from '../services/portalMockActivity';
import type { ClientInfo, Role, TrackEvent } from '../types/portal';

type MockModule = typeof import('../services/portalMockActivity');

const SARA_ID = '44444444-4444-4444-8444-000000000001';
const OMAR_ID = '44444444-4444-4444-8444-000000000002';
const LINA_ID = '44444444-4444-4444-8444-000000000003';
const COUNCIL_ID = '55555555-5555-4555-8555-000000000001';
const OWNER_ID = '55555555-5555-4555-8555-000000000002';

const UA_CHROME_ANDROID =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';
const UA_SAFARI_IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
const UA_FIREFOX_WINDOWS =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:125.0) Gecko/20100101 Firefox/125.0';
const UA_SAFARI_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15';
const UA_CHROME_ANDROID_TABLET =
  'Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

function actor(userId: string, email: string, fullName: string, role: Role): MockActor {
  return { user_id: userId, email, full_name: fullName, role };
}

const councilActor = actor(COUNCIL_ID, 'council@example.com', 'Student Council', 'council');
const ownerActor = actor(OWNER_ID, 'owner@example.com', 'Portal Owner', 'owner');
const saraActor = actor(SARA_ID, 'sara@example.com', 'Sara Haddad', 'student');

function makeClient(deviceId = 'test-device-00000001', platform = 'Linux armv8l'): ClientInfo {
  return {
    device_id: deviceId,
    session_id: 'test-session-00000001',
    screen: '412x915',
    language: 'en-GB',
    timezone: 'Asia/Beirut',
    platform,
  };
}

async function loadFresh(): Promise<MockModule> {
  vi.resetModules();
  return import('../services/portalMockActivity');
}

describe('portalMockActivity permissions', () => {
  it('rejects every list function when nobody is signed in', async () => {
    const mod = await loadFresh();
    await expect(mod.listActivity()).rejects.toThrow('You do not have permission to do that.');
    await expect(mod.listUserDevices(SARA_ID)).rejects.toThrow('You do not have permission to do that.');
    await expect(mod.getAbuseFlags(24)).rejects.toThrow('You do not have permission to do that.');
    await expect(mod.getErrorSummary(168)).rejects.toThrow('You do not have permission to do that.');
  });

  it('rejects every list function for a student actor', async () => {
    const mod = await loadFresh();
    mod.setActivityActor(saraActor);
    await expect(mod.listActivity()).rejects.toThrow('You do not have permission to do that.');
    await expect(mod.listUserDevices(SARA_ID)).rejects.toThrow('You do not have permission to do that.');
    await expect(mod.getAbuseFlags()).rejects.toThrow('You do not have permission to do that.');
    await expect(mod.getErrorSummary()).rejects.toThrow('You do not have permission to do that.');
  });

  it('allows a council actor to read', async () => {
    const mod = await loadFresh();
    mod.setActivityActor(councilActor);
    const activity = await mod.listActivity({ limit: 5 });
    expect(activity).toHaveLength(5);
    const devices = await mod.listUserDevices(SARA_ID);
    expect(devices.length).toBeGreaterThan(0);
    const flags = await mod.getAbuseFlags(24);
    expect(flags.length).toBeGreaterThan(0);
    const errors = await mod.getErrorSummary(168);
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe('portalMockActivity owner hiding', () => {
  it('hides owner activity, logins and devices from council', async () => {
    const mod = await loadFresh();
    mod.setActivityActor(councilActor);

    const activity = await mod.listActivity({ limit: 500 });
    expect(activity.some((e) => e.role === 'owner')).toBe(false);
    expect(activity.some((e) => e.email === 'owner@example.com')).toBe(false);

    const recent = mod.getRecentLogins();
    expect(recent.some((r) => r.email === 'owner@example.com')).toBe(false);
    expect(recent.some((r) => r.role === 'owner')).toBe(false);

    const ownerDevices = await mod.listUserDevices(OWNER_ID);
    expect(ownerDevices).toEqual([]);

    const counters = mod.getActivityCounters();
    expect(counters.devices_total).toBe(12);
  });

  it('shows owner rows to the owner actor', async () => {
    const mod = await loadFresh();
    mod.setActivityActor(ownerActor);

    const activity = await mod.listActivity({ limit: 500 });
    expect(activity.some((e) => e.role === 'owner')).toBe(true);
    expect(activity.some((e) => e.email === 'owner@example.com')).toBe(true);

    const recent = mod.getRecentLogins();
    expect(recent.some((r) => r.email === 'owner@example.com')).toBe(true);

    const ownerDevices = await mod.listUserDevices(OWNER_ID);
    expect(ownerDevices).toHaveLength(1);
    expect(ownerDevices[0]?.device_id).toBe('owner-laptop-firefox-0001');

    const counters = mod.getActivityCounters();
    expect(counters.devices_total).toBe(13);
  });

  it('hides a freshly recorded owner login from council recent logins', async () => {
    const mod = await loadFresh();
    mod.recordMockLogin(ownerActor, UA_FIREFOX_WINDOWS, makeClient('owner-new-device-001'));

    mod.setActivityActor(councilActor);
    const forCouncil = mod.getRecentLogins();
    expect(forCouncil[0]?.email).not.toBe('owner@example.com');

    mod.setActivityActor(ownerActor);
    const forOwner = mod.getRecentLogins();
    expect(forOwner[0]?.email).toBe('owner@example.com');
    expect(forOwner[0]?.user_id).toBe(OWNER_ID);
  });
});

describe('portalMockActivity seed data', () => {
  it('seeds Sara with five devices in three countries, Omar with two, others with one', async () => {
    const mod = await loadFresh();
    mod.setActivityActor(councilActor);

    const saraDevices = await mod.listUserDevices(SARA_ID);
    expect(saraDevices).toHaveLength(5);
    expect(saraDevices[0]?.device_id).toBe('sara-android-pixel-0001');
    const countries = [...new Set(saraDevices.map((d) => d.last_country))].sort();
    expect(countries).toEqual(['DE', 'FR', 'LB']);

    const omarDevices = await mod.listUserDevices(OMAR_ID);
    expect(omarDevices).toHaveLength(2);

    const linaDevices = await mod.listUserDevices(LINA_ID);
    expect(linaDevices).toHaveLength(1);

    const councilDevices = await mod.listUserDevices(COUNCIL_ID);
    expect(councilDevices).toHaveLength(2);
    expect(councilDevices.map((d) => d.device_id)).toContain('council-laptop-chrome-01');
    expect(councilDevices.map((d) => d.device_id)).toContain('council-phone-android-02');
  });

  it('seeds about ninety events including real-looking document views', async () => {
    const mod = await loadFresh();
    mod.setActivityActor(ownerActor);
    const all = await mod.listActivity({ limit: 500 });
    expect(all.length).toBeGreaterThanOrEqual(85);
    expect(all.length).toBeLessThanOrEqual(100);

    const views = all.filter((e) => e.event === 'doc_view');
    expect(views.length).toBeGreaterThan(20);
    expect(views.every((e) => e.doc_title !== null && e.doc_title !== '')).toBe(true);
    expect(views.some((e) => e.doc_title?.includes('Final Exam'))).toBe(true);
    expect(views.some((e) => e.doc_id !== null)).toBe(true);
  });

  it('returns recent logins newest first, capped at 20, with device details', () => {
    return loadFresh().then((mod) => {
      mod.setActivityActor(councilActor);
      const recent = mod.getRecentLogins();
      expect(recent).toHaveLength(20);
      expect(recent[0]?.device).not.toBeNull();
      expect(recent[0]?.device?.browser).not.toBeNull();
      for (let i = 1; i < recent.length; i += 1) {
        const prev = recent[i - 1];
        const curr = recent[i];
        expect(prev).toBeDefined();
        expect(curr).toBeDefined();
        if (prev && curr) {
          expect(Date.parse(prev.logged_at)).toBeGreaterThanOrEqual(Date.parse(curr.logged_at));
        }
      }
      expect(recent.some((r) => r.role === 'council')).toBe(true);
    });
  });
});

describe('portalMockActivity listActivity filters and pagination', () => {
  it('filters by user, event and severity', async () => {
    const mod = await loadFresh();
    mod.setActivityActor(councilActor);

    const saraLogins = await mod.listActivity({ user_id: SARA_ID, event: 'login', limit: 500 });
    expect(saraLogins.length).toBeGreaterThan(0);
    expect(saraLogins.every((e) => e.user_id === SARA_ID)).toBe(true);
    expect(saraLogins.every((e) => e.event === 'login')).toBe(true);
    expect(saraLogins.every((e) => e.email === 'sara@example.com')).toBe(true);

    const failed = await mod.listActivity({ event: 'login_failed', limit: 500 });
    expect(failed.length).toBeGreaterThanOrEqual(6);
    expect(failed.every((e) => e.event === 'login_failed')).toBe(true);
    expect(failed.some((e) => e.email === 'unknown@example.com')).toBe(true);

    const notable = await mod.listActivity({ severity_min: 1, limit: 500 });
    expect(notable.length).toBeGreaterThanOrEqual(6);
    expect(notable.every((e) => e.severity >= 1)).toBe(true);
    expect(notable.some((e) => e.event === 'violation')).toBe(true);
  });

  it('filters by since and by search across email, name, path and IP', async () => {
    const mod = await loadFresh();
    mod.setActivityActor(councilActor);

    const since = new Date(Date.now() - 36 * 60 * 60 * 1000).toISOString();
    const recent = await mod.listActivity({ since, limit: 500 });
    expect(recent.length).toBeGreaterThan(0);
    expect(recent.every((e) => e.at >= since)).toBe(true);

    const byEmail = await mod.listActivity({ search: 'sara@example', limit: 500 });
    expect(byEmail.length).toBeGreaterThan(0);
    expect(byEmail.every((e) => e.email === 'sara@example.com')).toBe(true);

    const byName = await mod.listActivity({ search: 'omar khalil', limit: 500 });
    expect(byName.length).toBeGreaterThan(0);
    expect(byName.every((e) => (e.full_name ?? '').toLowerCase().includes('omar khalil'))).toBe(true);

    const byIp = await mod.listActivity({ search: '91.134.22.10', limit: 500 });
    expect(byIp.length).toBeGreaterThan(0);
    expect(byIp.every((e) => e.device.ip === '91.134.22.10')).toBe(true);

    const byPath = await mod.listActivity({ search: '/view/', event: 'doc_view', limit: 500 });
    expect(byPath.length).toBeGreaterThan(0);
    expect(byPath.every((e) => (e.path ?? '').startsWith('/view/'))).toBe(true);
  });

  it('paginates with before_id without overlap and caps the limit at 500', async () => {
    const mod = await loadFresh();
    mod.setActivityActor(councilActor);

    const page1 = await mod.listActivity({ limit: 5 });
    expect(page1).toHaveLength(5);
    for (let i = 1; i < page1.length; i += 1) {
      const prev = page1[i - 1];
      const curr = page1[i];
      if (prev && curr) {
        expect(Date.parse(prev.at)).toBeGreaterThanOrEqual(Date.parse(curr.at));
      }
    }

    const lastOfPage1 = page1[page1.length - 1];
    expect(lastOfPage1).toBeDefined();
    if (!lastOfPage1) {
      return;
    }
    const page2 = await mod.listActivity({ limit: 5, before_id: lastOfPage1.id });
    expect(page2).toHaveLength(5);
    expect(page2.every((e) => e.id < lastOfPage1.id)).toBe(true);
    const idsPage1 = new Set(page1.map((e) => e.id));
    expect(page2.some((e) => idsPage1.has(e.id))).toBe(false);

    const capped = await mod.listActivity({ limit: 10000 });
    expect(capped.length).toBeLessThanOrEqual(500);
    expect(capped.length).toBeGreaterThan(80);
  });
});

describe('portalMockActivity abuse flags', () => {
  it('flags Sara as severity 2 many_devices and many_countries in 24 h, plus failed logins', async () => {
    const mod = await loadFresh();
    mod.setActivityActor(councilActor);

    const flags = await mod.getAbuseFlags(24);
    const manyDevices = flags.find((f) => f.user_id === SARA_ID && f.flag === 'many_devices');
    expect(manyDevices?.severity).toBe(2);
    expect(manyDevices?.count).toBe(5);
    expect(manyDevices?.detail['devices']).toBe(5);
    expect(manyDevices?.email).toBe('sara@example.com');
    expect(manyDevices?.window_hours).toBe(24);

    const manyCountries = flags.find((f) => f.user_id === SARA_ID && f.flag === 'many_countries');
    expect(manyCountries?.severity).toBe(2);
    expect(manyCountries?.count).toBe(3);
    expect(manyCountries?.detail['countries']).toBe(3);

    const saraFlags = flags.filter((f) => f.user_id === SARA_ID).map((f) => f.flag).sort();
    expect(saraFlags).toEqual(['many_countries', 'many_devices']);

    const failedLogins = flags.find((f) => f.flag === 'failed_logins' && f.email === 'unknown@example.com');
    expect(failedLogins?.severity).toBe(1);
    expect(failedLogins?.count).toBe(6);
    expect(failedLogins?.detail['attempts']).toBe(6);

    expect(flags.some((f) => f.user_id === OMAR_ID && f.flag === 'many_devices')).toBe(false);
    expect(flags.some((f) => f.email === 'owner@example.com')).toBe(false);
    expect(flags.some((f) => f.user_id === OWNER_ID)).toBe(false);

    const counters = mod.getActivityCounters();
    expect(counters.alerts_open).toBe(2);
  });

  it('keeps the same Sara flags over seven days and does not flag Omar violations yet', async () => {
    const mod = await loadFresh();
    mod.setActivityActor(councilActor);
    const flags = await mod.getAbuseFlags(168);
    const manyDevices = flags.find((f) => f.user_id === SARA_ID && f.flag === 'many_devices');
    expect(manyDevices?.severity).toBe(2);
    expect(manyDevices?.count).toBe(5);
    expect(flags.some((f) => f.user_id === OMAR_ID && f.flag === 'violations')).toBe(false);
  });

  it('uses thresholds: three devices is severity 1, fifteen failed logins is severity 2', async () => {
    const mod = await loadFresh();
    const fresh = actor('88888888-8888-4888-8888-000000000001', 'fresh@example.com', 'Fresh Student', 'student');
    mod.recordMockLogin(fresh, UA_CHROME_ANDROID, makeClient('thresh-device-0001'));
    mod.recordMockLogin(fresh, UA_CHROME_ANDROID, makeClient('thresh-device-0002'));
    mod.recordMockLogin(fresh, UA_FIREFOX_WINDOWS, makeClient('thresh-device-0003'));
    for (let i = 0; i < 15; i += 1) {
      mod.recordMockLoginFailed('brute@example.com', 'rejected');
    }

    mod.setActivityActor(councilActor);
    const flags = await mod.getAbuseFlags(24);
    const manyDevices = flags.find((f) => f.user_id === fresh.user_id && f.flag === 'many_devices');
    expect(manyDevices?.severity).toBe(1);
    expect(manyDevices?.count).toBe(3);

    const failedLogins = flags.find((f) => f.flag === 'failed_logins' && f.email === 'brute@example.com');
    expect(failedLogins?.severity).toBe(2);
    expect(failedLogins?.count).toBe(15);
  });

  it('flags a device shared by three students', async () => {
    const mod = await loadFresh();
    const ids = [
      '99999999-9999-4999-8999-000000000001',
      '99999999-9999-4999-8999-000000000002',
      '99999999-9999-4999-8999-000000000003',
    ];
    ids.forEach((id, index) => {
      mod.recordMockLogin(
        actor(id, `shared${index}@example.com`, `Shared Student ${index + 1}`, 'student'),
        UA_CHROME_ANDROID,
        makeClient('shared-device-000001'),
      );
    });

    mod.setActivityActor(councilActor);
    const flags = await mod.getAbuseFlags(24);
    const shared = flags.find((f) => f.flag === 'shared_device');
    expect(shared?.severity).toBe(2);
    expect(shared?.count).toBe(3);
    expect(shared?.detail['students']).toBe(3);
  });
});

describe('portalMockActivity error summary', () => {
  it('groups client errors by message with counts, users and latest path', async () => {
    const mod = await loadFresh();
    mod.setActivityActor(councilActor);

    const summary = await mod.getErrorSummary(168);
    const resize = summary.find((s) => s.message === 'ResizeObserver loop limit exceeded');
    expect(resize?.count).toBe(6);
    expect(resize?.users).toBe(5);
    expect(resize?.path).toContain('/view/');

    const failedFetch = summary.find((s) => s.message === 'Failed to fetch dynamically imported module');
    expect(failedFetch?.count).toBe(3);
    expect(failedFetch?.users).toBe(3);

    const chunk = summary.find((s) => s.message === 'ChunkLoadError: Loading chunk 42 failed');
    expect(chunk?.count).toBe(2);

    expect(summary[0]?.message).toBe('ResizeObserver loop limit exceeded');

    const defaultSummary = await mod.getErrorSummary();
    expect(defaultSummary.find((s) => s.message === 'ResizeObserver loop limit exceeded')?.count).toBe(6);

    const counters = mod.getActivityCounters();
    expect(counters.client_errors_24h).toBe(3);
  });

  it('narrows the error summary to the last 24 hours', async () => {
    const mod = await loadFresh();
    mod.setActivityActor(councilActor);
    const summary = await mod.getErrorSummary(24);
    expect(summary.find((s) => s.message === 'ResizeObserver loop limit exceeded')?.count).toBe(2);
    expect(summary.find((s) => s.message === 'ChunkLoadError: Loading chunk 42 failed')).toBeUndefined();
  });
});

describe('portalMockActivity trackEvents', () => {
  it('accepts only page, client_error and consent from anonymous callers', async () => {
    const mod = await loadFresh();
    mod.setActivityActor(null);
    await mod.trackEvents(
      [
        { event: 'page', path: '/anon-seen' },
        { event: 'consent', path: '/privacy' },
        { event: 'violation', path: '/anon-violation', detail: { kind: 'print' } },
        { event: 'doc_open', path: '/anon-doc' },
        { event: 'logout', path: '/anon-logout' },
      ],
      makeClient('anon-device-000001'),
    );

    mod.setActivityActor(councilActor);
    const seen = await mod.listActivity({ search: '/anon-seen' });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.event).toBe('page');
    expect(seen[0]?.user_id).toBeNull();

    const violation = await mod.listActivity({ search: '/anon-violation' });
    expect(violation).toHaveLength(0);

    const docOpen = await mod.listActivity({ search: '/anon-doc' });
    expect(docOpen).toHaveLength(0);

    const logout = await mod.listActivity({ search: '/anon-logout' });
    expect(logout).toHaveLength(0);
  });

  it('records violations at severity 1 and everything else at severity 0, ignoring client severity', async () => {
    const mod = await loadFresh();
    mod.setActivityActor(saraActor);
    const sneakyPage = { event: 'page', path: '/student-page', severity: 2 } as unknown as TrackEvent;
    await mod.trackEvents(
      [
        { event: 'violation', path: '/student-violation', detail: { kind: 'contextmenu' } },
        { event: 'doc_open', path: '/student-doc', doc_id: '20000000-0000-4000-8000-000000000001' },
        { event: 'client_error', path: '/student-error', detail: { message: 'boom' } },
        sneakyPage,
      ],
      makeClient('sara-track-device-01'),
    );

    mod.setActivityActor(councilActor);
    const violation = await mod.listActivity({ search: '/student-violation' });
    expect(violation).toHaveLength(1);
    expect(violation[0]?.severity).toBe(1);
    expect(violation[0]?.detail['kind']).toBe('contextmenu');
    expect(violation[0]?.email).toBe('sara@example.com');

    const docOpen = await mod.listActivity({ search: '/student-doc' });
    expect(docOpen).toHaveLength(1);
    expect(docOpen[0]?.severity).toBe(0);
    expect(docOpen[0]?.doc_id).toBe('20000000-0000-4000-8000-000000000001');

    const page = await mod.listActivity({ search: '/student-page' });
    expect(page).toHaveLength(1);
    expect(page[0]?.severity).toBe(0);
  });

  it('never throws, even on malformed input', async () => {
    const mod = await loadFresh();
    await expect(mod.trackEvents([], makeClient())).resolves.toBeUndefined();
    await expect(
      mod.trackEvents(null as unknown as TrackEvent[], makeClient()),
    ).resolves.toBeUndefined();
    await expect(
      mod.trackEvents([{ event: 'login' }] as unknown as TrackEvent[], makeClient()),
    ).resolves.toBeUndefined();
  });
});

describe('portalMockActivity device parsing and login recording', () => {
  it('parses Chrome/Android, Safari/iPhone and Firefox/Windows user agents', async () => {
    const mod = await loadFresh();
    const chromeUser = actor('66666666-6666-4666-8666-000000000001', 'chrome@example.com', 'Chrome User', 'student');
    const safariUser = actor('66666666-6666-4666-8666-000000000002', 'safari@example.com', 'Safari User', 'student');
    const firefoxUser = actor('66666666-6666-4666-8666-000000000003', 'firefox@example.com', 'Firefox User', 'student');
    const macUser = actor('66666666-6666-4666-8666-000000000004', 'mac@example.com', 'Mac User', 'student');
    const tabletUser = actor('66666666-6666-4666-8666-000000000005', 'tablet@example.com', 'Tablet User', 'student');

    mod.recordMockLogin(chromeUser, UA_CHROME_ANDROID);
    mod.recordMockLogin(safariUser, UA_SAFARI_IPHONE);
    mod.recordMockLogin(firefoxUser, UA_FIREFOX_WINDOWS);
    mod.recordMockLogin(macUser, UA_SAFARI_MAC);
    mod.recordMockLogin(tabletUser, UA_CHROME_ANDROID_TABLET);

    mod.setActivityActor(councilActor);
    const chromeDevices = await mod.listUserDevices(chromeUser.user_id ?? '');
    expect(chromeDevices[0]?.browser).toBe('Chrome');
    expect(chromeDevices[0]?.os).toBe('Android');
    expect(chromeDevices[0]?.device_type).toBe('mobile');

    const safariDevices = await mod.listUserDevices(safariUser.user_id ?? '');
    expect(safariDevices[0]?.browser).toBe('Safari');
    expect(safariDevices[0]?.os).toBe('iOS');
    expect(safariDevices[0]?.device_type).toBe('mobile');

    const firefoxDevices = await mod.listUserDevices(firefoxUser.user_id ?? '');
    expect(firefoxDevices[0]?.browser).toBe('Firefox');
    expect(firefoxDevices[0]?.os).toBe('Windows');
    expect(firefoxDevices[0]?.device_type).toBe('desktop');

    const macDevices = await mod.listUserDevices(macUser.user_id ?? '');
    expect(macDevices[0]?.browser).toBe('Safari');
    expect(macDevices[0]?.os).toBe('macOS');
    expect(macDevices[0]?.device_type).toBe('desktop');

    const tabletDevices = await mod.listUserDevices(tabletUser.user_id ?? '');
    expect(tabletDevices[0]?.browser).toBe('Chrome');
    expect(tabletDevices[0]?.os).toBe('Android');
    expect(tabletDevices[0]?.device_type).toBe('tablet');
  });

  it('marks a login from a brand new device with severity 1 and counts logins per device', async () => {
    const mod = await loadFresh();
    const fresh = actor('77777777-7777-4777-8777-000000000001', 'newdevice@example.com', 'New Device', 'student');

    mod.recordMockLogin(fresh, UA_CHROME_ANDROID, makeClient('fresh-phone-0000001'));
    mod.recordMockLogin(fresh, UA_CHROME_ANDROID, makeClient('fresh-phone-0000001'));
    mod.recordMockLogin(fresh, UA_FIREFOX_WINDOWS, makeClient('fresh-desktop-00001'));

    mod.setActivityActor(councilActor);
    const devices = await mod.listUserDevices(fresh.user_id ?? '');
    expect(devices).toHaveLength(2);
    expect(devices.find((d) => d.device_id === 'fresh-phone-0000001')?.login_count).toBe(2);
    expect(devices.find((d) => d.device_id === 'fresh-desktop-00001')?.login_count).toBe(1);
    expect(devices.find((d) => d.device_id === 'fresh-phone-0000001')?.screen).toBe('412x915');

    const logins = await mod.listActivity({ user_id: fresh.user_id ?? undefined, event: 'login' });
    expect(logins).toHaveLength(3);
    expect(logins[0]?.severity).toBe(1);
    expect(logins[0]?.device.device_id).toBe('fresh-desktop-00001');
    expect(logins[1]?.severity).toBe(0);
    expect(logins[2]?.severity).toBe(0);
  });

  it('derives a stable device id from the user agent and ignores substrings', async () => {
    const mod = await loadFresh();
    const fresh = actor('77777777-7777-4777-8777-000000000002', 'derived@example.com', 'Derived Device', 'student');
    mod.recordMockLogin(fresh, UA_CHROME_ANDROID);
    mod.recordMockLogin(fresh, UA_CHROME_ANDROID);

    mod.setActivityActor(councilActor);
    const devices = await mod.listUserDevices(fresh.user_id ?? '');
    expect(devices).toHaveLength(1);
    expect(devices[0]?.login_count).toBe(2);
    expect(devices[0]?.device_id).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(devices[0]?.browser).toBe('Chrome');
  });
});

describe('portalMockActivity recording helpers', () => {
  it('records staff actions, document views and failed logins', async () => {
    const mod = await loadFresh();
    mod.recordMockStaffAction(councilActor, 'create_access_code', { target_id: 'code-row-1' });
    mod.recordMockDocView(saraActor, {
      id: '20000000-0000-4000-8000-000000000009',
      title: 'Calculus - Resit Exam 2024',
    });
    mod.recordMockLoginFailed('probe@example.com', 'rate_limited');

    mod.setActivityActor(councilActor);
    const staffActions = await mod.listActivity({ event: 'staff_action', limit: 500 });
    const mine = staffActions.find((e) => e.detail['action'] === 'create_access_code' && e.detail['target_id'] === 'code-row-1');
    expect(mine).toBeDefined();
    expect(mine?.email).toBe('council@example.com');
    expect(mine?.detail['action']).toBe('create_access_code');

    const docViews = await mod.listActivity({ search: 'probe@example.com' });
    expect(docViews).toHaveLength(1);
    expect(docViews[0]?.event).toBe('login_failed');
    expect(docViews[0]?.detail['reason']).toBe('rate_limited');

    const calculus = await mod.listActivity({ user_id: SARA_ID, event: 'doc_view', limit: 500 });
    const recorded = calculus.find((e) => e.doc_title === 'Calculus - Resit Exam 2024');
    expect(recorded).toBeDefined();
    expect(recorded?.doc_id).toBe('20000000-0000-4000-8000-000000000009');
    expect(recorded?.path).toBe('/view/20000000-0000-4000-8000-000000000009');
  });

  it('updates activity counters after a new device signs in', async () => {
    const mod = await loadFresh();
    mod.setActivityActor(councilActor);
    expect(mod.getActivityCounters().devices_total).toBe(12);
    expect(mod.getActivityCounters().alerts_open).toBe(2);
    expect(mod.getActivityCounters().client_errors_24h).toBe(3);

    const fresh = actor('77777777-7777-4777-8777-000000000003', 'counter@example.com', 'Counter User', 'student');
    mod.recordMockLogin(fresh, UA_CHROME_ANDROID, makeClient('counter-device-0001'));
    expect(mod.getActivityCounters().devices_total).toBe(13);
  });
});
