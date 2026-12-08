# Research Note: Deterrence, Policy and Response Process

## 1) Verdict

- Nothing here stops a determined student who can photograph a screen; policy raises identifiability, friction and consequences for casual redistribution.
- Best value: your existing per-student stamp plus a logged issuance ID, explicit terms acceptance, and graduated, appealable sanctions.
- Takedowns work mainly as platform processes (Google/YouTube/Telegram), not as a guaranteed Lebanese remedy; Lebanese law was not verifiable in this run.
- Canary variants are useful corroboration, never sole proof for punishment.
- The biggest self-inflicted risk is accusing or banning the wrong student on a shared phone and creating a privacy/reputation incident.

No external bypass write-up was successfully fetched in this run (several searches returned no results; some pages 404/429). Bypasses below are therefore deduced from your delivery model — stamped PDF bytes and canvas pixels reach the student's handset — and are labelled as such.

## 2) Techniques ranked by value-for-effort

### 1. Overt per-student stamp + issuance record (already built — extend it)

**How:** `stamp.ts` draws name/email diagonally and in the footer on every page; `WatermarkedPdf.tsx` adds canvas/CSS overlays. Add a short per-issuance licence code (e.g. `LB-XXXXXX`, derived from a UUID) to the footer and PDF Subject/Keywords, and store that issuance ID with student, document and timestamp. Your `get-document` edge function already logs a view after successful stamping; extend that record.
**Stops:** casual forwarding/screenshots, because a leaked copy names an account. Removing licence information can, in certain circumstances, raise US CMI issues — the DMCA makes providing false CMI or removing/altering it unlawful in certain circumstances [https://www.copyright.gov/dmca/]. That is deterrence, not a technical lock.
**Bypassed (architecture-derived):** photographing the screen, cropping margins/footer, retyping/OCR, or two students diffing copies. A photo of your own viewer necessarily captures the content.
**Mobile:** none; reuses existing viewers. **Cost:** near-zero marginal. **Privacy/legal:** a leak exposes the student's email to viewers — necessary for tracing, but never republish unredacted leaks. Note a grounding risk from your code: the server stamp replaces non-WinAnsi characters (including Arabic) with `?`, so for Arabic names the *canvas* overlay is the legible evidence, while the server stamp may be weak. Fixing that (transliteration or an embedded font) matters more than any legal wording.

### 2. Versioned clickwrap acceptance at code redemption

**How:** Before first document view, show a short Arabic/French/English notice with an *unchecked* box: personal, non-transferable licence; no sharing, uploading, screenshotting for redistribution; copies are individually stamped and logged; graduated sanctions and appeal route stated. Store student ID, terms version, timestamp, device ID.
**Stops:** “I didn't know”, and casual group-chat sharing after a reminder.
**Bypassed:** clicking without reading, or a classmate using an already-logged-in session — acceptance binds the account holder, not whoever holds the shared phone.
**Mobile:** one-time 44px-target screen; remember per terms version, not per document. **Cost:** near-zero. **Privacy/legal:** store minimal acceptance metadata. Lebanese enforceability is **UNVERIFIABLE** here — no Lebanese statute text was fetched — so do not threaten specific Lebanese penalties until counsel confirms.

### 3. Graduated sanctions with appeal (the policy teeth)

**How:** Level 0 reminder; Level 1 written inquiry quoting the exact stamp/URL/date and asking for explanation within 7 days; Level 2 view-throttle or temporary view suspension; Level 3 permanent revocation only with corroborated evidence (issuance match **plus** a distribution URL/file **plus** no credible innocent explanation, or repeat conduct). Offer a low-bandwidth appeal form.
**Stops:** repeat/casual sharing by the account holder.
**Bypassed:** sacrificial or another student's account; shared devices make attribution contestable.
**Mobile:** notice and appeal by email/in-app form; no heavy payloads. **Cost:** human moderation time. **Privacy/legal:** proportionate, private, never public naming/shaming. Neutral wording: “A copy bearing your licence code was found at [URL] on [date]. Please explain by [date]; access is limited pending review.” Not: “you stole our exams.”

### 4. Covert canary variants (corroboration only)

**How:** Per-issuance footer/metadata code as above. For summaries (not exam answers), optionally one meaning-preserving variant per student (synonym/spacing/order of non-critical bullets), with the variant→student mapping logged server-side. Tell students copies are individually traceable; keep the exact mechanism secret.
**Stops:** identifying a source copy even if the overt name is cropped (metadata/code) or a unique variant survives in text.
**Bypassed:** OCR/retyping, photographing cropped content, or colluding students diffing copies.
**Mobile/cost:** none for students; small dev + logging cost. **Privacy/legal:** highest false-accusation risk of any technique. Never sanction on a canary alone; variants must never change exam meaning, answers or difficulty.

### 5. Leak monitoring (public only)

**How:** Daily during exam season, a named human: searches by university/course/exam title, joins known *public* Telegram channels, checks Google results and Drive/YouTube links reported by students, tries reverse-image search on a watermarked page thumbnail. Log URL, date (UTC), platform, screenshot, file hash.
**Stops:** early detection of *public* redistribution; creates takedown targets.
**Bypassed:** private groups/chats, coded file names, photographed pages. Telegram public groups can reach 200,000 members [https://telegram.org/faq], so coverage is inherently partial.
**Mobile:** none for students. **Cost:** human time, roughly 15 min/day in season (operating estimate). **Privacy/legal:** monitor public spaces only; do not infiltrate private groups under false identities. Reverse-image efficacy is unverified — the TinEye FAQ fetch returned only a title.

### 6. DMCA-style takedown packets to US-hosted platforms

**How:** For each URL, send the six Section 512 elements: signature; identification of the copyrighted work; infringing material location reasonably sufficient to locate it; contact information; good-faith-belief statement; accuracy/authorization statement under penalty of perjury [https://www.copyright.gov/512/]. YouTube additionally requires direct links, those two statements verbatim, and the owner's full legal name as signature [https://support.google.com/youtube/answer/2807622]. Google requires a separate report per product and distinguishes legal from policy paths [https://support.google.com/legal/troubleshooter/1114905].
**Stops:** public copies on cooperating platforms. Google removes for local-law illegality typically only in that country, but globally for policy violations [https://support.google.com/legal/troubleshooter/1114905]; YouTube Studio submission can request prevention of future copies [https://support.google.com/youtube/answer/2807622].
**Bypassed:** counter-notice (restoration after 10–14 business days unless you file court action) [https://www.copyright.gov/512/], re-uploads elsewhere, private chats. Copyright is territorial and a foreign provider is never obligated to comply with a DMCA notice; compliance is voluntary for safe-harbour benefit [https://www.copyright.gov/512/].
**Mobile:** none. **Cost:** 10–20 min per URL (estimate). **Privacy/legal:** your name/email may be shared with the uploader [https://support.google.com/youtube/answer/2807622]; knowingly false notices create liability [https://www.copyright.gov/512/]. Confirm ownership/authorization and consider exceptions before sending [https://support.google.com/youtube/answer/2807622]. For Telegram, use in-app Report or `abuse@telegram.org` with `t.me/...` links [https://telegram.org/faq].

### 7. Lebanon/Arab-region enforcement (verify before relying on it)

WIPO Lex lists Lebanon as a member jurisdiction [https://www.wipo.int/wipolex/en/members], but the specific Lebanese law page returned 404 and searches returned no results in this run: statute, penalties, notice procedure and data-protection duties are **UNVERIFIABLE** here. Practical consequence: use DMCA-style packets for US platforms, contract/terms + access revocation for students, and get Lebanese counsel before citing local civil/criminal/privacy law in any notice. Reporting a student to their university is a separate decision requiring rights-holder authority and strong evidence; as a private portal you have no academic sanction power.

## 3) Concrete recommendation for this stack

1. **Migration** `legal_process.sql`: tables `terms_acceptances(student_id, version, accepted_at, device_id)`, `leak_reports(doc_id, platform, url, discovered_at, status, reported_by)`, `leak_evidence(leak_id, file_sha256, licence_code, stamp_transcription, screenshot_path)`, `sanctions(student_id, level, evidence_id, decided_by, decided_at, appeal_deadline)`, `sanctions_appeals(sanction_id, text, outcome)`. RLS: students see only their own sanctions/appeals; evidence readable only via admin-checked edge functions.
2. **`_shared/stamp.ts`:** add `licenceCode` option; footer gains `Licensed to … · <code> · not for distribution`; set Subject to the code + email. Fail-closed behaviour unchanged.
3. **`get-document/index.ts`:** generate `issuance_id`, pass stamp options, insert into existing `document_views` (extended with `issuance_id`, `licence_code`) before returning bytes.
4. **`src/components/TermsAcceptance.tsx`:** gate before the first `get-document` call; unchecked checkbox; POST to new authenticated `record-terms-acceptance` edge function; store version `v1.0-lb`.
5. **Admin:** `src/pages/AdminLeaks.tsx` + service-role functions `list-leaks`/`create-sanction` following your existing admin pattern; upload evidence to a private Supabase bucket.
6. **Runbook** `docs/legal/runbook.md`: daily monitoring queries, DMCA packet template with the six [https://www.copyright.gov/512/] elements, Telegram/Gmail/Drive instructions per §2.6, student-notice and appeal templates (Arabic + English), evidence checklist (URL, UTC timestamp, hash, screenshot, licence-code transcription, issuance-log extract).

## 4) Risks, false positives, what to measure

**False positives that hurt honest students:** shared/family phones with a logged-in session; a classmate borrowing the device; account compromise; a student screenshotting for private study; OCR misreading a stamp (worse for Arabic names degraded by the WinAnsi `?` replacement); a cropped canary_code matched to the wrong issuance. Mitigations: inquiry before sanction, two-identifier corroboration, human review, appeal with real reversal rate, no public naming.
**Retention/privacy:** keep leak evidence only while a case/appeal is live plus a counsel-set period (proposal: review after 12 months); restrict to admins; honour access/deletion requests subject to legal hold. Do not publish leakers' names in Telegram groups.
**Measure:** leaks found per 1,000 views; median time detection→takedown request→removal; repeat-leak rate; sanctions by level; appeal rate and % overturned (target: watch any rise); quota-hit rate per student (shared-device signal); % leaks from public vs private sources. Review monthly; if overturned appeals exceed ~10% of sanctions, pause Level 3.

## 5) Sources

- https://www.copyright.gov/dmca/ — DMCA overview; §512 notice-and-takedown, §1201 anti-circumvention, §1202 CMI protection in certain circumstances.
- https://www.copyright.gov/512/ — Six required notice elements; expeditious removal; counter-notice 10–14 business days; foreign/OS P compliance voluntary, territorial law.
- https://support.google.com/legal/troubleshooter/1114905 — Google legal reporting per product; legal (country) vs policy (global) removal distinction.
- https://support.google.com/youtube/answer/2807622 — YouTube removal requirements, verbatim statements, full-name signature, contact-sharing, prevent-copies option.
- https://telegram.org/faq — In-app Report, `abuse@telegram.org` with `t.me/...` links; groups up to 200,000 members.
- https://www.wipo.int/wipolex/en/members — Lebanon listed; individual law text not fetched (404 in this run), so Lebanese law remains unverified. Clickwrap (Cornell) and TinEye pages also failed to yield usable text and support no claim above.

Researched: 2026-12-08
