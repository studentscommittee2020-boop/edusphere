# Anti-download plan (synthesis of the 10 web-researched notes)

Sources: `docs/research/ad01..ad10_*.md` (researched 2026-12-08 with live web access; every claim in them carries its URL). All ten agree on one point: **nothing a browser receives can be made undownloadable**; a phone camera always wins. The value is attribution, friction and detection. The old no-web notes are in `docs/research/v1-no-web/`.

## Keep (already built)
Per-request server-stamped PDF bytes with no signed URLs and `no-store`, the canvas viewer with overlay, view quota, activity log and abuse flags.

## Build next, in this order (cheap, high value)
1. **Per-view serial** (ad01, ad03, ad09): insert the `document_views` row first, then stamp its short id into the footer, the PDF metadata and the viewer overlay. A leaked copy then maps to one exact view, not just a day.
2. **One code per student** instead of one shared cohort code (ad07): the shared code is the biggest leak (one payment serves a cohort and a leak cannot be traced or killed). Add a soft cap of about 3 devices per 30 days with warn-then-throttle, never a hard single-device lock (shared phones).
3. **Terms acceptance, logged** (ad09): a one-time accept screen with the rules, then graduated and appealable sanctions (warn, throttle, revoke). Never auto-ban from one signal.
4. **Short-lived scoped delivery grant** plus a revocation check on `get-document` (ad06): reduces the replay window and gives audit. Do not add signed URLs or a shared cache of stamped files.
5. **Turnstile** on login and code redemption only (ad05; free plan has unlimited challenges per the fetched plans page) and a distinct-document velocity throttle on `get-document` against bulk scraping.

## Defer until measured abuse justifies it
Pre-rasterised page images in R2 served per page, then per-session encrypted page images (ad02, ad06, ad08). Real uplift against bulk copying but high mobile and complexity cost.

## Reject (theatre or harmful here)
EME/Widevine for PDFs, moire/flicker, PrintScreen and capture-API detection, WASM/JS obfuscation, PDF owner passwords, browser fingerprinting as identity, hunting codes in Telegram/WhatsApp by surveillance, signed URLs for stamped files, any cache shared across users.

## Cost (ad10, from fetched pricing pages)
Supabase alone is about 25 USD per month up to 1,000 students and rises with egress (about 178 USD at 50,000 students and 20 views of 2 MB each). Supabase Auth/DB plus R2 originals plus a Cloudflare Worker for stamping is about 30-41 USD at every size tested, because R2 has no egress fee. Move when egress passes the plan's included amount. Benchmark pdf-lib stamping CPU first: Workers Paid allows 30 s CPU, Supabase Edge 2 s.
