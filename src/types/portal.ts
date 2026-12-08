/**
 * Shared portal contract types.
 *
 * These shapes are the single client-side contract between the UI, the
 * service layer in `src/services/portalApi.ts`, and the Supabase schema /
 * Edge Functions described in `supabase/migrations/100_student_portal.sql`.
 * Keep field names and optionality in sync with that migration.
 */

export type Role = 'student' | 'council' | 'owner';

export type Track = 'french' | 'english' | 'arabic';

export type DocKind = 'past_exam' | 'mock_exam' | 'guide' | 'notes' | 'other';

export type ExamType = 'midterm' | 'final' | 'resit' | 'other';

export interface PortalDocument {
  id: string;
  title: string;
  semester: string;
  track: Track;
  course: string;
  kind: DocKind;
  exam_type: ExamType | null;
  year: number | null;
  /** File size in bytes. */
  file_size: number;
  created_at: string;
}

export interface DocumentAccess {
  data: ArrayBuffer;
  title: string;
  kind: DocKind;
  watermark: {
    name: string;
    email: string;
    /** Per-view serial stamped into the PDF and drawn by the viewer (v4). */
    viewCode?: string;
  };
}

export interface StudentRow {
  user_id: string;
  full_name: string;
  email: string;
  status: 'active' | 'revoked';
  created_at: string;
  last_login_at: string | null;
  login_count: number;
}

export interface AccessCodeRow {
  id: string;
  label: string;
  active: boolean;
  expires_at: string | null;
  created_at: string;
  /** null = shared group code (any number of students); 1 = one student. */
  max_students: number | null;
  /** How many students are bound to this code right now. */
  students_used: number;
  /** When set, only this email may sign in with the code. */
  bound_email: string | null;
}

export interface CreatedAccessCode {
  id: string;
  label: string;
  /** Plain code, returned exactly once. */
  code: string;
  email: string | null;
  max_students: number | null;
}

export interface BatchCodeInput {
  name: string;
  email: string;
}

export type SignInWarning = 'device_limit';

export interface SignInResult {
  role: Role;
  /** Set when a student is over the soft device allowance (v4). */
  warning?: SignInWarning;
  devices_30d?: number;
}

export interface TermsStatus {
  version: string;
  accepted: boolean;
}

export interface CouncilMember {
  user_id: string;
  email: string;
  created_at: string;
}

export interface PortalStats {
  students_total: number;
  students_active: number;
  students_revoked: number;
  logins_today: number;
  logins_7d: number;
  active_students_7d: number;
  documents_total: number;
  documents_by_kind: {
    past_exam: number;
    mock_exam: number;
    guide: number;
    notes: number;
    other: number;
  };
  views_7d: number;
  /** Open abuse flags with severity 2 in the last 24 hours. */
  alerts_open: number;
  /** Client-side errors reported in the last 24 hours. */
  client_errors_24h: number;
  /** Distinct devices seen (owner devices excluded for a council caller). */
  devices_total: number;
  recent_logins: RecentLogin[];
}

/** Device facts captured at sign-in or on an event. Every field may be null. */
export interface DeviceInfo {
  device_id: string | null;
  browser: string | null;
  os: string | null;
  device_type: 'mobile' | 'tablet' | 'desktop' | 'bot' | 'unknown' | null;
  ip: string | null;
  country: string | null;
  city: string | null;
  screen: string | null;
  language: string | null;
  timezone: string | null;
  user_agent: string | null;
}

export interface RecentLogin {
  full_name: string;
  email: string;
  role: string;
  logged_at: string;
  /** Null for older login payloads that did not carry a user id. */
  user_id: string | null;
  /** Null for login rows recorded before device capture existed. */
  device: DeviceInfo | null;
}

export type ActivityEventType =
  | 'login'
  | 'login_failed'
  | 'logout'
  | 'page'
  | 'doc_view'
  | 'doc_open'
  | 'doc_close'
  | 'violation'
  | 'client_error'
  | 'staff_action'
  | 'consent';

export interface ActivityEvent {
  id: number;
  at: string;
  user_id: string | null;
  email: string | null;
  full_name: string | null;
  role: string | null;
  event: ActivityEventType;
  doc_id: string | null;
  doc_title: string | null;
  path: string | null;
  session_id: string | null;
  /** 0 info, 1 notable, 2 suspicious. */
  severity: 0 | 1 | 2;
  detail: Record<string, string | number | boolean | null>;
  device: DeviceInfo;
}

export interface ActivityQuery {
  user_id?: string;
  event?: ActivityEventType;
  severity_min?: 0 | 1 | 2;
  /** ISO timestamp, inclusive lower bound. */
  since?: string;
  /** Case-insensitive match on email, full name, path or IP. */
  search?: string;
  /** Keyset pagination: return events with id < before_id. */
  before_id?: number;
  /** Service layer default 100, clamped to 1..500. */
  limit?: number;
}

export interface UserDeviceRow {
  user_id: string;
  device_id: string;
  first_seen: string;
  last_seen: string;
  login_count: number;
  last_ip: string | null;
  last_country: string | null;
  browser: string | null;
  os: string | null;
  device_type: DeviceInfo['device_type'];
  screen: string | null;
  language: string | null;
  timezone: string | null;
}

export type AbuseFlagKind =
  | 'many_devices'
  | 'many_ips'
  | 'many_countries'
  | 'heavy_viewing'
  | 'many_documents'
  | 'violations'
  | 'failed_logins'
  | 'shared_device';

export interface AbuseFlag {
  user_id: string | null;
  email: string | null;
  full_name: string | null;
  flag: AbuseFlagKind;
  /** 1 watch, 2 act. */
  severity: 1 | 2;
  count: number;
  /**
   * Window the flag was computed over, in hours. The abuse_flags RPC
   * does not return this field; the service layer fills in the clamped
   * requested window (1..720) when it is absent.
   */
  window_hours: number;
  last_at: string;
  detail: Record<string, string | number | boolean | null>;
}

export interface ClientErrorSummary {
  message: string;
  count: number;
  users: number;
  last_at: string;
  path: string | null;
  browser: string | null;
  os: string | null;
}

/** Events the browser may report through the `track` edge function. */
export type TrackEventType =
  | 'page'
  | 'doc_open'
  | 'doc_close'
  | 'violation'
  | 'client_error'
  | 'logout'
  | 'consent';

export interface TrackEvent {
  event: TrackEventType;
  path?: string;
  doc_id?: string;
  /** Flat primitives only; the server truncates and drops anything else. */
  detail?: Record<string, string | number | boolean | null>;
}

/** Client facts sent with sign-in, `track` and as headers on other calls. */
export interface ClientInfo {
  device_id: string;
  session_id: string;
  screen: string;
  language: string;
  timezone: string;
  platform: string;
}

export interface DocumentFilters {
  /** Page size, default 200, max 500. */
  limit?: number;
  /** Rows to skip (for Load more). */
  offset?: number;
  exam_type?: ExamType;
  semester?: string;
  track?: Track;
  course?: string;
  kind?: DocKind;
  year?: number;
  search?: string;
}

export interface UploadMeta {
  title: string;
  semester: string;
  track: Track;
  course: string;
  kind: DocKind;
  exam_type?: ExamType | null;
  year?: number | null;
}
