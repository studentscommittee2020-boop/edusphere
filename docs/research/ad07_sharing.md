# Research Note ad07: Account and Access-Code Sharing Prevention

**Product:** paid student exam portal (React + Supabase + Cloudflare Pages); server-stamped PDF per request, pdf.js canvas viewer, device-id cookie, activity log, 120 views/hour quota. **Audience constraint:** Lebanese university students, weak/mobile connections, shared devices, near-free budget.

## 1) Verdict in 5 lines

1. **No web technique stops a determined owner** who logs in for friends or photographs the screen with a second phone; at best you get attribution (your existing stamped PDF) and friction.
2. **Highest value is boring identity:** one single-use, revocable code per paying Supabase user, not one shared cohort code — leaks become traceable and killable.
3. **Device/session caps work only if soft and generous** (e.g. 3 devices/30 days, warn-then-throttle); hard single-device locks will punish honest students on shared/replaced phones.
4. **Fingerprinting is a risk signal, not identity:** useful to spot a *new* browser, easily reset by a determined user, and the most privacy-expensive option here.
5. **Hunting codes in Telegram/WhatsApp is mostly theatre** for a near-free team; a report-and-revoke path plus anomaly data beats surveillance.

## 2) Techniques ranked by value-for-effort

### 1. Per-student unique code bound to one account — DETERS casual sharing, enables revocation (does not stop the owner)

**How:** At offline payment, admin issues a high-entropy code; only its hash is stored, bound to a named student record. First redemption creates/activates that student's Supabase Auth user and burns the code. Every `get-document` call already stamps name+email, so any leaked PDF traces to that student.
**Stops:** anonymous redistribution of one class-wide code; "everyone use CODE-EXAM1". A leaked code now identifies exactly one payer, who can be warned/revoked. **Bypass (cite):** the owner simply posts their own code or logs in on friends' phones — no technique in the browser prevents credential lending; Supabase states by default "a user can have an unlimited number of active sessions on as many devices" [https://supabase.com/docs/guides/auth/sessions], i.e. the platform does not prevent this for you. Determined sharing becomes a *policy* enforcement problem (revoke the payer), not a technical block.
**Mobile:** excellent — code entry once, then normal login/cookie. Use a short human-typable format for redemption (e.g. 2 groups of 5–6 chars) with server-side hash lookup, rate-limited attempts.
**Cost:** near-free in Supabase Postgres/Auth; one admin function.
**Privacy/legal:** code hash + name/email are personal data relating to an identifiable person [https://gdpr-info.eu/art-4-gdpr/]. Store hashes only, never plaintext codes. Lawful basis can be contract performance and/or legitimate interests [https://gdpr-info.eu/art-6-gdpr/]; apply data minimisation and storage limitation [https://gdpr-info.eu/art-5-gdpr/].

### 2. Soft device registry + session cap in app layer — DETERS posting a code to a group

**How:** On each authenticated call (extend existing `_shared/device.ts` / `get-document`), upsert a `student_devices` row keyed by hash of the existing device-id cookie + Supabase `session_id` (Supabase access tokens contain a `session_id` correlating to `auth.sessions` [https://supabase.com/docs/guides/auth/sessions]). Allow e.g. 3 active devices per rolling 30 days; a 4th triggers warning + anomaly flag, >5 triggers throttle/re-auth, not instant ban. Let the student revoke other devices themselves.
**Stops:** the common case — one code posted in a class group used by 30 strangers on 30 phones. They hit the cap fast, and their device fingerprints land in your activity log.
**Bypass (cite):** clearing cookies/storage creates a "new" device — EFF notes cookies "lose all value if they're knocked off or discarded" when a user deletes them [https://coveryourtracks.eff.org/learn]; copying the cookie/session to other phones defeats counting; and the owner can relay one login at a time. It raises effort and leaves evidence; it does not make sharing impossible. Do **not** rely on Supabase's native single-session: it is "only available on Pro Plans and up" and "the effect will only be noticed at intervals of the JWT expiration time" on refresh, not immediately [https://supabase.com/docs/guides/auth/sessions].
**Mobile:** good if generous. Bad if hard: cache-clearing Android browsers, OS updates, shared family phones, and a second-hand phone all look like new devices. Enforce on *next* document fetch, never mid-view.
**Cost:** near-free; indexed Postgres upserts. **Privacy/legal:** device-id and coarse UA/IP are online identifiers [https://gdpr-info.eu/art-4-gdpr/]; hash them, truncate IP to /24, retain ~90 days, disclose in privacy notice (fairness/transparency, minimisation, storage limitation [https://gdpr-info.eu/art-5-gdpr/]).

### 3. Velocity / concurrency anomaly detection on top of your 120/hour quota — DETERS scraping and blitz-sharing

**How:** Flag (soft) when one account shows: many distinct `session_id`s viewing the same document concurrently; >N distinct devices/day; rapid traversal of the whole library; repeated failed redemptions.
**Stops:** automated bulk download by a code-buyer and "whole class opens it at once" surges. **Bypass:** slow down, one-at-a-time relay, VPN/IP rotation, or screenshot-sharing — which your watermark is designed to attribute, not prevent.
**Mobile:** moderate false-positive risk: weak connections cause token refresh/retry churn (Supabase warns clients are unreliable on networks and handles refresh-token reuse leniently for this reason [https://supabase.com/docs/guides/auth/sessions]); campus Wi-Fi/CGNAT puts honest students behind shared IPs. Use as flags for human review, never auto-ban on IP alone.
**Cost:** near-free (SQL aggregates over existing `document_views`/activity log). **Privacy:** behavioural profiling about identifiable students — keep thresholds documented, purpose-limited, reviewable [https://gdpr-info.eu/art-5-gdpr/]; avoid automated punitive decisions without human review (GDPR Art. 22 principles are part of the same regulation text [https://gdpr-info.eu/]).

### 4. Lightweight first-party fingerprint as a *risk signal only* — weak DETERRENT, highest privacy cost

**How:** Compute a small hash from browser-visible signals (UA family, screen, timezone, canvas/WebGL rendering) once per new device; store the hash, compare on later visits. Vendor literature claims fingerprinting "aggregates dozens of weak signals into a probabilistic identifier that remains stable even when cookies are blocked or cleared," including canvas/WebGL/font/timezone signals [https://fingerprint.com/blog/browser-fingerprinting-techniques/]; EFF likewise describes fingerprints as "harder to change and impossible to delete" compared with cookies [https://coveryourtracks.eff.org/learn].
**Stops:** casual escape by merely deleting cookies/incognito (EFF notes Chrome Incognito "does not provide protection against trackers or fingerprinters" [https://coveryourtracks.eff.org/learn]).
**Bypass (cite):** a different browser/profile/device, privacy browsers, or spoofing — EFF warns fingerprint-resistant browsers und Tor/Brave reduce uniqueness, and altering single metrics can paradoxically make a user *more* identifiable [https://coveryourtracks.eff.org/learn]; the vendor itself lists Tor/Brave countermeasures [https://fingerprint.com/blog/browser-fingerprinting-techniques/]. Determined attackers rotate profiles trivially via devtools/secondary devices.
**Mobile:** poor precision — thousands of students share identical Android models; OS/browser updates shift signals and create false "new device" alarms on weak phones. Extra JS on every load hurts low-end devices.
**Cost:** DIY hash is free but maintenance-heavy; commercial fingerprinting is per-identity priced (not fetched/verified here — treat as unverified for tens of thousands of students) and sends signals to a third party.
**Privacy/legal:** this is the sensitive one. The vendor argues security use may rest on legitimate interests rather than marketing consent, while noting disclosure/consent duties depend on use [https://fingerprint.com/blog/browser-fingerprinting-techniques/]. Under GDPR you still need an Art. 6 basis, minimisation, transparency and retention limits [https://gdpr-info.eu/art-6-gdpr/][https://gdpr-info.eu/art-5-gdpr/]. **Lebanese Law 81/2018: UNVERIFIED in this research** — the statutory text could not be fetched (search returned no usable text; candidate URLs returned 403/unrelated documents), so do not ship third-party fingerprinting or group monitoring on assumed Lebanese-law compliance; get local counsel first. Ship v1 without it.

### 5. Detecting codes posted in Telegram/WhatsApp — mostly THEATRE (for this budget)

**How people imagine it:** bots/scrapers searching groups for your code format. **Reality:** Telegram's Bot API is an HTTP interface for bots you add/control [https://core.telegram.org/bots/api], with bot settings including privacy mode and ability to be added to groups [https://core.telegram.org/bots/api] — a bot generally only sees what group members/admins let it see; WhatsApp group monitoring capability was **not verified** from fetched sources and should be assumed unavailable (unverified).
**Stops:** only public, lazy posts in groups your bot is invited to. **Bypass:** private groups, screenshots, voice notes, codes with spaces inserted, or verbal sharing — all trivial.
**Mobile/cost:** ongoing human/ops labour, bot hosting, false alarms; poor value. **Privacy/legal:** covert monitoring of student chats is purpose-creep and hard to square with transparency/minimisation [https://gdpr-info.eu/art-5-gdpr/]. Better: a "report a leaked code" channel + canary codes per cohort + the device-cap evidence in §2.

### 6. Hard single-device / hardware binding — THEATRE, net harmful

Browser cannot read IMEI/MAC; any "hardware ID" is just fingerprinting with worse consent problems. It would lock out shared-device and phone-replacement cases that are normal in your audience, generate support load you cannot staff near-free, and still fall to the owner logging friends in. Reject.

## 3) Concrete recommendation for THIS stack

**Posture: per-student codes + soft device caps + flags-first enforcement. No fingerprint vendor, no chat surveillance in v1.**

Data (Supabase Postgres, service-role only):

- `access_codes(code_hash PK, student_id FK→students, status active|redeemed|revoked|expired, issued_at, redeemed_at, expires_at, source)` — plaintext shown to admin once at issuance.
- `students(id, auth_user_id unique, full_name, email, status active|suspended|revoked)`
- `student_devices(id, student_id, device_hash, session_id, first_seen_at, last_seen_at, ua_family, ip24_hash, revoked_at)`; unique `(student_id, device_hash)`; index `(student_id, last_seen_at desc)`
- reuse existing `document_views` + activity log; add `abuse_flags(student_id, kind, detail jsonb, created_at, reviewed_at)`

Functions/endpoints:

- `POST supabase/functions/issue-code` (admin only): create student + `access_codes` row with `hash(code)` (server-side HMAC pepper from env), return plaintext once for offline handover.
- `POST supabase/functions/redeem-code` `{code}`: rate-limit attempts → hash lookup → if active, create/confirm Auth user, bind `auth_user_id`, mark redeemed, return session. Never reusable; reissue = new code.
- Modify `supabase/functions/_shared/device.ts`: `registerDevice(req, user, session_id)` upserts `student_devices`, returns `{devices_active_30d, is_new_device}`; log coarse UA/IP/24 hashed.
- Modify `supabase/functions/get-document/index.ts`: after existing ban checks and before stamping, call `registerDevice`; thresholds: `>3 devices/30d` → flag `device_cap_soft`; `>5` or concurrent-session anomaly → flag + require email step-up on next login (not mid-PDF). Keep 120/hour quota. Fail open on device-registry errors, fail closed on revoked student.
- `GET supabase/functions/list-devices` (student, own rows) and `POST supabase/functions/revoke-device` `{device_hash}` — self-service "remove other devices" cuts support tickets.
- Admin actions (existing admin UI + service role): `revoke-student` → set `students.status='revoked'`, revoke code, sign out/delete their Auth sessions, preserve flagged views as evidence; `reset-devices` for honest phone loss (requires proof of offline payment identity, e.g. payment receipt name) — this is your appeal path.

Privacy pack: update privacy notice (purposes: account security + licence enforcement; bases: contract/legitimate interests [https://gdpr-info.eu/art-6-gdpr/]; retention: devices/IP hashes 90 days, flags until reviewed + 90 days; rights contact). Hash/pepper all identifiers; no third-party fingerprinting in v1.

## 4) Risks, false positives, what to measure

**False positives that hurt honest students:** shared family phones; phone replaced/lost/stolen; browser cache clear on low-storage Android; two tabs/browsers = two sessions; campus NAT making a dorm look like botnet; mid-exam lockout. Mitigate: 3-device allowance, 7-day grace before step-up, enforce only on next fetch, one-tap admin device reset during payment/support hours, never auto-revoke on a single flag.

**Residual risk (say it plainly):** screenshots/photos of stamped pages will circulate. Your defence is attribution + payer revocation, which deters *sellers*, not determined leakers.

**Measure weekly:** redemptions & failed attempts per code; distribution of devices/student (median, p95); % students hitting soft cap; flags per 1,000 students by kind; admin resets/appeals per 1,000 (your false-positive gauge — budget: if >2–3%, loosen thresholds); revoked students and confirmed leaked-code reports; blocked/throttled views; support tickets mentioning login/device; conversion from payment to first view. Review thresholds monthly against these; tighten only when flags are overwhelmingly confirmed abuse.

**Open question requiring counsel:** exact obligations under Lebanese Law 81/2018 for device identifiers, log retention, and any future fingerprinting (unverified here — text not fetched). Until confirmed, keep §2/§3 data minimal, hashed, short-retention, and EU-GDPR-aligned as above.

## 5) Sources

- https://supabase.com/docs/guides/auth/sessions — Default unlimited sessions/many devices; `session_id` in JWT; single-session is Pro-only and only enforced at refresh/JWT-expiry intervals; refresh-token reuse handling for unreliable clients.
- https://gdpr-info.eu/art-5-gdpr/ — Principles: lawfulness/fairness/transparency, purpose limitation, minimisation, storage limitation, integrity/confidentiality, accountability.
- https://gdpr-info.eu/art-6-gdpr/ — Lawful bases including contract necessity and legitimate interests balancing.
- https://gdpr-info.eu/art-4-gdpr/ — "Personal data" includes online identifiers and factors of identity; profiling defined.
- https://gdpr-info.eu/ — Regulation index/context for rights incl. automated decision-making provisions referenced.
- https://fingerprint.com/blog/browser-fingerprinting-techniques/ — Vendor view: signals aggregated into stable identifiers; security/legitimate-interest compliance argument; Tor/Brave countermeasures.
- https://coveryourtracks.eff.org/learn — EFF: cookies lost when deleted, fingerprints harder to remove, protections can backfire, Chrome Incognito limits.
- https://core.telegram.org/bots/api — Telegram Bot API is HTTP for bots; settings include privacy mode/group presence — basis for limited group-visibility claim.
- Lebanese Law 81/2018 text: could not be fetched/verified this round (unverified) — no article-level claims made.
Researched: 2026-12-08
