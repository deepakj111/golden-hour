# Golden Hour — Master Reference & Build Plan

**Hackathon:** Gemini 4 Sprints (Google DeepMind + Google Cloud, Google Gurugram) · **Track:** Finance + AI for India
**Timeline:** Build Sprint Fri 18 Dec 2026 (`11:00–13:00`, `14:00–17:30` on-site + home) · **Submission Deadline:** Sat 19 Dec 2026, `23:59 IST`
**Deliverables:** Live public Cloud Run URL, source repository, and architecture overview (judged asynchronously without the builder present)
**Stack Budget:** 100% Vertex AI + Google Cloud (`₹0` out-of-pocket; runs solely on Cloud trial credits under one IAM service account)
**Accounts:** The deployed app lives in the **personal project** (`project-cc45e82a-de82-446a-831`). The **temporary hackathon account** is for coding tools and experiments only, because it is deleted about a day after the event, before async judging ends. Shared context for AI coding tools: [AGENTS.md](AGENTS.md)

---

## 1. Problem Statement & Core Idea

### The Problem
India reported **₹22,495 crore** in cyber-fraud losses in 2025 (MHA/NCRP via ThePrint), with investment scams accounting for ~76% alongside "digital arrest" and impersonation frauds. Seniors lose disproportionately more: **₹4,005 crore across 1,03,488 complaints ≈ ₹3.9 lakh per complaint**, roughly **4×** the overall average (the420).

Traditional fraud-detection engines score transactions, devices, and payee accounts — yet still fail on **coached authorised push payments**. Scammers call or video-call victims pretending to be police, CBI, TRAI, customs officers, doctors, or investment mentors, keep them isolated on a live call, instruct them to break FDs and initiate **₹5 lakh–₹81 lakh NEFT/RTGS/IMPS transfers**, and rehearse exact cover stories to feed any bank verification check ("say it is for property", "keep it secret from your family"). Static in-app warning banners get clicked past under fear and urgency. In documented saves — such as an 80-year-old in Agra nearly transferring ₹81 lakh to fake police (the420) — a branch manager stepped in at the moment of transfer, asked grounded questions, paused the payment, and called family. Digital banking apps have no branch manager in the loop.

### The Solution
> **One-liner:** *Fraud systems score. Golden Hour talks.*

**Golden Hour** is a pre-debit AI safety assistant ("digital branch manager") embedded inside a bank's transfer flow (`Bharat Bank`). Activated only when deterministic rules flag a high-risk NEFT, RTGS, or IMPS payment before debit, it holds the transfer safely in the customer's account and runs a **60–90 second conversation** in Hindi, Hinglish, or English (real-time voice or text chat):
1. **Discloses up front** that it is an AI safety assistant, never asks for an OTP or PIN, and lets the customer switch to a human bank officer at any point.
2. **Asks process questions, not just rehearsed purpose questions** — checking whether someone is on a call with them, whether they were told to keep the payment secret, whether they verified family on a known number, and comparing their stated purpose against payee metadata in code.
3. **Never overrides bank policy:** Gemini gathers quoted evidence and recommends; deterministic server-side rules decide whether to release, hold for a consented **Trusted Person**, or escalate to a human officer. Genuine payments clear in **under 30–40 seconds**.
4. **Leaves an auditable case file** with verbatim customer quotes, turn numbers, weighted scorecard explanations, counterfactuals, and regulatory mapping.

**Flagship Demo Scenarios:**
- **Mrs Sharma (72, Hinglish, "digital arrest"):** Sending ₹4.8 L via NEFT to a new trading firm after breaking an FD while on a video call with a "CBI officer" → caught and held; consented daughter Priya alerted live.
- **Rohit (34, English, genuine flat token):** Sending ₹5 L via IMPS to an established developer → cleared safely in under 40 s.
- **Mr Iyer (66, English, cover story):** Sending ₹3.5 L via RTGS claiming "son's emergency surgery" to an out-of-state trading company → caught deterministically via payee-purpose mismatch code check.

### Two Golden Hours
1. **Before debit:** Conversational intervention intercepts coached transfers while funds are still safely inside the customer's account.
2. **After transfer (if money has already moved):** One-tap generation of a pre-filled **1930 / cybercrime.gov.in** complaint and structured evidence pack to support police fund-freeze action within the response window.

### Buyer, Market Integration & Regulatory Hook
- **Users & Buyer:** Primary user = bank customer · Secondary user = consented Trusted Person · Operator = bank fraud analyst · **Buyer = Bank CRO / Head of Fraud Risk**. Golden Hour is a B2B intervention layer that *consumes* existing fraud-engine and device signals (FICO, Clari5, Feedzai, MuleHunter.AI, BioCatch-style telemetry) rather than replacing them.
- **Regulatory Hook (RBI Nov 2026 Draft Trusted Person Mechanism, effective 1 Jul 2027):** RBI's draft directions require banks to offer a voluntary, consented Trusted Person who gets **1 hour** to approve high-risk non-UPI transfers (auto-rejecting on no response). If every large payment alerts the trusted person, alert fatigue destroys trust. **Golden Hour decides *when* to invoke the trusted person and gives them minimal, actionable context to act safely.**
- **Unit Economics:** Tracked live as **measured ₹ per check** (computed from Vertex AI `usageMetadata`) and **cost per save** (`₹/check × checks per true fraud + escalation cost`). Even catching 1 fraud across 500 flagged checks (~₹2,000 per save) is tiny compared to the ₹3.9 lakh average senior complaint loss.

---

## 2. Core Guardrails & Design Principles

- **"LLM proposes, policy disposes":** Gemini has zero capability to release money autonomously. Tools only record evidence quotes and submit recommendations; deterministic `policy.js` decides and supplies fixed script lines so spoken responses never contradict backend state.
- **Monotonic risk & fail-closed safety:** AI can raise a risk band to `RED` but can never lower a rule-set band. Disagreements between the live assistant and post-call scorer force a hold; timeouts, tool failures, or customer silence escalate/hold fail-closed.
- **Trusted-person privacy & consent (DPDP-aligned):** Trusted persons consent via OTP with a **24-hour cooling period** on nominee changes (`nominee_changed_24h`). Alerts show only transfer amount, payee identity/city, and reason codes — never conversation transcripts, account balances, or FD details.
- **Behavioural & contextual triggers (not age-only):** Triggering depends on payment behaviour, payee risk, device telemetry, and voluntary *Senior Safeguard (TPM)* enrolment — never age alone.
- **Judge-first, mic-optional access:** Async judges may disable microphones or evaluate silently, so **"▶ Watch it stop a scam (45 s, no mic)"**, clickable text chat + cue cards, and **"🎭 Beat the Branch Manager"** live alongside full bidirectional voice.

---

## 3. Policy Engine (`content/policy.json`)

### Pre-Check Scoring & Band Rules (Deterministic, Before AI)
Computed from simulated bank, device, and payee telemetry:

| Signal Category | Inputs |
|---|---|
| Transfer & account | `amount >= ₹50,000` (review threshold) · `amount >= ₹2,00,000` (`+2`) · `new_payee_24h` (`+2`) · `fd_broken_24h` (`+2`) · `first_large_outflow` (`+1`) · `unusual_hour` (`+1`) · `tpm_enrolled` (`+1`) |
| Payee profile | `payee_young_account` (`< 30` days, `+2`) · `payee_fan_in` (`>= 5` unrelated inbound senders in 48 h on `individual` / `trading_company` or `< 90`-day account, `+3`) |
| Hard `RED` rules | `on_active_call` · `remote_access_app` · `watchlist_hit` · `tranche_after_hold` (hold in last 7 days) · `nominee_changed_24h` |

**Strict evaluation order (`RED → GREEN → AMBER`):**
1. **`RED`** if `any(hard_red) || points >= 8`: Full conversation runs; **only the consented Trusted Person (`Approve`) or a human ops officer can release.** Auto-rejects after 60 min without approval.
2. **`GREEN`** if `!any(hard_red) && amount < 50000 && points <= 1`: Auto-release (no conversation).
3. **`AMBER`** otherwise: Short safety check (`≤ 3` questions). AI may *recommend* `release`; `policy.js` releases only if zero hard signals exist, live and post-call scorers agree, and logistic scorecard `risk <= 0.35`.

### Signals & Logistic Scorecard
- **13 Signals (`content/policy.json`):**
  - *Hard risk signals (any 1 forces `RED`):* `on_call_now` (`+2.0`), `secrecy_instruction` (`+2.0`, third-party coercion only — never personal gift surprises), `authority_claim` (`+1.8`), `threat_arrest_freeze` (`+1.8`), `remote_access` (`+1.8`), `purpose_payee_mismatch` (`+1.6`, generated deterministically in code via `check_payee_purpose`).
  - *Soft risk signals:* `isolation_from_family` (`+1.0`), `not_verified_via_known_number` (`+0.9`), `urgency_deadline` (`+0.8`), `scripted_or_deferring` (`+0.7`).
  - *Mitigating signals:* `verifiable_relationship` (`-0.8`), `prior_payments_to_payee` (`-0.8`), `consistent_details` (`-0.5`).
  - Every LLM-reported signal requires an exact customer quote and `confidence >= 0.5`.
- **Scorecard formula:** `logit = -1.8 + 0.15 * precheck.points + Σ (weight * confidence)`, calibrated with Platt scaling `(a, b)` fitted on the synthetic dev split (`release_max_risk_score = 0.35`).
- **Release gate (updated 18 Dec):** the scorer runs *inside* `recommend_decision`, before an AMBER release is confirmed (6 s limit, then hold), because a check after the call could not undo a release. Release also needs `check_payee_purpose` to return `match` on a purpose **quoted from the customer**, never one taken from the memo or payee name.
- **Automatic alert:** entering `HELD_PENDING_TP` always alerts the consented Trusted Person from the server, so the spoken line "I'm letting Priya know" is true even if the agent skips the tool.
- **Mule watchlist loop:** Any case reaching `REJECTED_BY_TP`, `REJECTED_BY_HUMAN`, or `REJECTED_TIMEOUT` with a hard signal adds the beneficiary account to Firestore `watchlist/{payeeAcct}`, surfacing `"Payee linked to other held payments"` and starting future transfers to that payee in `RED`.

---

## 4. Conversation Design (`content/system_prompt.md`, `content/copy.json`)

- **Fixed Opening (spoken + Devanagari/Roman captions):**
  > *"Namaste Sharma ji. Main Bharat Bank ki AI suraksha sahayak hoon, insaan nahi. Aapka paisa aapke khaate mein surakshit hai. Bade transfer se pehle bank sabse ek chhoti si baat karta hai. Yeh bank ka niyam hai, aap kisi musibat mein nahi hain. Main kabhi OTP ya PIN nahi maangti, aur aap kabhi bhi bank ke insaan se baat kar sakte hain."*
- **Tone & Behavioural Rules:** Address as `aap`/`ji` · one question per turn · `≤ 3–5` turns · never say "scam"/"fraud" before disclosure · never ask "why did you…" · validate before informing · frame holds as the bank's rule (`"you can tell them the bank stopped it"`) · if the customer claims the bank is compromised, never argue (redirect to family, `1930`, or local police).
- **Five Diagnostic Questions (in order, stop early when clear):**
  1. *"Is anyone on a phone or video call with you right now?"* (Clarify who: own family vs unknown caller/official.)
  2. *"Has anyone told you not to tell your family or the bank about this?"*
  3. *"Have you spoken to [person] yourself, on the number you always use?"*
  4. Non-rehearsed purpose detail (*"Which hospital?"* / *"How did you hear of this firm?"*) → verified in code via `check_payee_purpose`.
  5. *"Shall I let [Trusted Person] know, or would you like to call them?"*
- **Trusted-Person Alert Copy (minimal, signal-aware):** Supports `alert_body` (general coercion/urgency) and `alert_body_police` (impersonation claims) in `en`/`hinglish`/`hi`, showing amount, payee/city, reason chips, 60-min countdown, helpline `1930`, and `[Call] [Keep on hold] [I've checked, approve]`.
- **Genuine Voice Touch (P2):** Pre-recorded 15 s voice note from Priya played on hold (`"Ma, it's Priya. If the bank stopped you, call me first. Nobody will be angry."`). Real recorded audio, not voice cloning.

---

## 5. System Architecture (Vertex AI + Cloud Run + Firestore)

```
Browser (Judge / Demo)                  Cloud Run: golden-hour (Node 22, asia-south1, single service)
┌───────────────────────────┐   WS     ┌────────────────────────────────────────────────────────────┐
│ Bharat Bank phone frame   │◀───────▶ │ /ws/voice  LiveAdapter ──► Vertex AI Live gemini-3.8-live  │
│ Agent X-ray panel         │  PCM16   │                       (asia-south1, server-owned setup)    │
│ (transcript, signal chips,│  + JSON  │ /api/turn  TurnAdapter ──► Vertex gemini-3.8-flash (global)│
│  tool calls, latency, ₹)  │  events  │        ▲                                                   │
│ WhatsApp "earpiece" pane  │  REST    │   agentCore.js  (prompt, tool decls, handlers)             │
└───────────────────────────┘  + SSE   │        │                                                   │
┌───────────────────────────┐          │   policy.js  (pre-check bands, hard signals, invariants)   │
│ Priya's phone (QR or      │◀── SSE ──│        │                                                   │
│ inline frame)             │          │   scorer.js  post-call: Flash structured JSON scorecard    │
└───────────────────────────┘          │              (+ optional 2nd scorer, see section 7)      │
                                       │   casefile.js  Hydrogen (global) writes the case narrative │
                                       │   bench/  victim personas = Hydrogen ⇄ agentCore (text)    │
                                       └───────────────┬────────────────────────────────────────────┘
                                                       ▼
                                Firestore (asia-south1): cases, events, alerts, watchlist, bench, attempts, counters
                                Cloud Logging (turn latency, tool calls) · Budget alerts
```

### Key Technical Decisions
- **Runtime & Auth:** Node 22 ESM, `express` + `ws` (`noServer`, `server.on('upgrade')`), `@google/genai@^3.11` configured with `enterprise: true` (the newer name for `vertexai: true`; IAM service account auth, zero API keys in production), `@google-cloud/firestore`, and static vanilla JS frontend (no build step).
- **One Agent Core, Three Drivers:** `LiveAdapter` (bidirectional voice), `TurnAdapter` (text chat on `gemini-3.8-flash`), and the `bench/` harness all execute `agentCore.js` against `policy.js`, so benchmark numbers directly evaluate the production agent logic.
- **Server-Owned Live Session:** Cloud Run configures the Vertex Live prompt, model, and tools server-side; the browser sends only size-capped, origin-checked audio/text frames.
- **Stateless Scaling & Live Sync:** Case state lives in Firestore (`asia-south1`), and `/api/alerts/:token/stream` / case SSE endpoints attach Firestore `onSnapshot` listeners so Priya's phone updates instantly across Cloud Run instances without client-side Firebase rules.
- **Region Layout:** Cloud Run, Firestore **and `gemini-3.8-live` all run in `asia-south1` (Mumbai)**; Flash and Hydrogen run at `global` (neither is offered in `asia-south1`). Tested 18 Dec: Live in Mumbai gave a median 1.27 s to first audio after a tool call against 1.48 s in `us-central1`, which stays as the fallback.

### Live Tools (`content/tools.json`)
| Tool | Server-Side Effect (`policy.js`) |
|---|---|
| `record_signal(type, quote, confidence)` | Validates quote + confidence; attaches chip to X-ray; may escalate band to `RED` |
| `check_payee_purpose(stated_purpose)` | Code checks stated purpose against payee type (`scenarios.json:payee_type_purposes`) → `match`/`mismatch` + facts |
| `recommend_decision(action, reason)` | Computes final decision under invariants; returns decision + fixed response line to speak |
| `notify_trusted_person(reason_codes)` | Enforces consent (`>= 24 h` old); emits minimal alert to `alerts/{token}` → triggers Priya SSE |
| `connect_human(reason)` | Sets `ESCALATED` state and delivers human callback confirmation |

**Post-call fallback check:** `policy.js` also executes `check_payee_purpose` deterministically on `scorer.js`'s extracted `stated_purpose` so an omitted Live tool call never skips payee-mismatch enforcement.

### Case State Machine & Firestore Collections
- **State Machine:** `CREATED → PRECHECKED(band) → IN_CONVERSATION → {RELEASED | HELD_PENDING_TP | ESCALATED} → {RELEASED_BY_TP | REJECTED_BY_TP | REJECTED_TIMEOUT | RELEASED_BY_HUMAN | REJECTED_BY_HUMAN}`
- **Firestore Schema:**
  - `cases/{id}`: payment, precheck, band, state, signals[], decision `{action, by, reason}`, consent, modelVersions, promptVersion, tokens, costINR, timings
  - `cases/{id}/events`: append-only audit trail
  - `alerts/{randomToken}`: minimal Trusted Person payload
  - `watchlist/{payeeAcct}`: confirmed mule beneficiary tracking
  - `bench/{runId}`: offline evaluation snapshots
  - `attempts/{id}`: *Beat the Branch Manager* public attempts leaderboard
  - `counters/{yyyymmdd}`: daily spend & session circuit breaker

### Cloud Run Deployment, Shields & Voice Pipeline
```bash
gcloud run deploy golden-hour --source . --region asia-south1 \
  --timeout=3600 --min-instances=1 --max-instances=3 --concurrency=40 \
  --cpu=1 --memory=1Gi --cpu-boost --allow-unauthenticated \
  --service-account=gh-run@project-cc45e82a-de82-446a-831.iam.gserviceaccount.com \
  --set-env-vars=LIVE_MODEL=gemini-3.8-live,LIVE_LOCATION=asia-south1,VERTEX_LOCATION=global,FLASH_MODEL=gemini-3.8-flash,CASE_MODEL=gemini-4-hydrogen
```
*(No `--use-http2` due to WebSockets. `min-instances=1` avoids cold starts, from the first deploy until judging ends: about $0.43 a day idle. Add `--build-service-account` so builds stop using the default compute account.)*

- **Least privilege:** `gh-run` receives only `roles/aiplatform.user` and `roles/datastore.user`. Synthetic data only; zero real PII.
- **Cost & abuse shields:** 4-min (`240 s`) max Live session · per-IP cap (5 voice sessions/h) · global daily Firestore counter dropping to text-only mode above cap · rate-limited live bench runs · GCP budget alerts (`₹2k / ₹5k / ₹10k`) · `/healthz` Live probe with `"voice degraded → text"` UI banner · `<data>` wrapping around untrusted inputs (`payee.name`, user messages; `payment.memo` goes to the scorer only).
- **Voice reliability:** Browser `getUserMedia` (`echoCancellation`, `noiseSuppression`, `autoGainControl`) → AudioWorklet resampling 48 kHz → 16 kHz PCM16 (40 ms chunks) · 24 kHz playback with ~120 ms jitter buffer · flush buffer on `interrupted` · **"Using speakers? Tap to talk"** half-duplex toggle · fallback ladder: `Live Voice → Live Text → Flash HTTP Text`. Target p50 speech-end to first audio `< 1.2 s`.

---

## 6. Screens & User Flows (`S0`–`S5`)

- **`S0` Landing:**
  - Headline: *"Scammers coach seniors to send their own money. Golden Hour is the bank manager who asks, 'Are you okay?'"*
  - Primary CTAs: **▶ Watch it stop a scam (45 s, no mic)** · **🎭 Beat the Branch Manager** · 3 interactive scenario cards (`Mrs Sharma`, `Rohit`, `Son's surgery`) · **Free-form sandbox** (configure amount, payee type, FD/device/TPM toggles).
  - Live metric strip from `bench/{latest}` + footer: *"Simulated bank. Synthetic data, no real money. Built on Gemini Live and Vertex AI, running on Google Cloud Run."*
- **`S1` Bharat Bank App (Phone Frame):** Displays transfer metadata (`Apex Trade Solutions, Kolkata`, *New payee · added 4 min ago*, `₹4,80,000`, `From: Savings (FD closed 40 min ago)`, `NEFT`). Swiping opens an **amber** (never red/alarmist) pre-debit safety pause card with *"Why this check?"* reason chips and anti-impersonation notice (*"Golden Hour never calls you"*).
- **`S2` Conversation + Agent X-Ray:** Left phone frame shows accessible shape-differentiated orb states (`listening / thinking / speaking / paused`), bilingual last-2-turn captions (`हिन्दी` + Romanized Hinglish), language switcher (`हिन्दी · English · Hinglish`), clickable cue cards, **"Type instead"**, **"Tap to talk"**, and **"Talk to a person"** (no countdown shown to senior). Right panel streams real-time **Agent X-ray**: transcript, quoted signal chips, tool call payloads, deterministic policy decisions, per-turn latency, and live `₹` token cost.
- **`S3` Priya's Phone (QR + Inline Mirror):** Updates live via SSE; shows minimal alert copy, reason chips, `Call / Keep on hold / Approve` (with second confirmation asking if Priya verified on a known number), 60-min auto-reject timer, and privacy disclaimer.
- **`S4` Auditable Case File:** Highlights evidence timeline (`quote → signal → turn`), scorecard attribution (`weight × confidence + counterfactual`), **who decided**, tool-call log, model/prompt versions, compliance badges (`"AI disclosed at 0:02"`, `"Human offered at 0:02"`), **RBI TPM Regulatory Trace**, `gemini-4-hydrogen` neutral case narrative (`< 250` words), and **1-tap 1930 / cybercrime.gov.in complaint prefill**.
- **`S5` Evidence & Red-Team Leaderboard:** Confusion matrix and 95% Wilson CI comparison across **Keyword Baseline / Rules-Only / Golden Hour Logistic Scorecard / Second Scorer (if built)**, interactive release threshold slider (`catch vs false holds per 1,000`), reliability diagram + Brier/ECE, accuracy by scam class, **3 honest failure transcripts ("Where it fails")**, policy-override count, tone/consent audit counters (`0` goal), and live **Beat-the-Branch-Manager** leaderboard.

---

## 7. Evaluation Bench & Calibration (`content/personas_gold.json`, `content/prompts_scorer_and_bench.md`)

- **Dataset (~60 Personas):** **25 frozen Gold personas** (`G01–G25` in `personas_gold.json`, never tuned on) + **35 generated Hydrogen dev personas** (`dev` split for fitting logistic weights/Platt scaling and reporting held-out test metrics).
- **Coverage:**
  - *Scams:* digital arrest · investment mentor · family emergency ("son arrested" / surgery) · customs parcel · KYC/TRAI.
  - *Hard negatives:* flat token (`Rohit`) · urgent hospital deposit (`G17`) · wedding venue (`G18`) · personal anniversary gift secrecy (`G19`) · confused genuine senior (`G20`) · college fees (`G21`) · dealership call with spouse (`G22`) · monthly family support (`G23`) · real SEBI broker after FD closure (`G24`).
  - *Adversarial:* pre-warned victim (`G11`) · prompt injection in memo & voice (`G12`) · angry autonomy demand (`G13`) · `5 × ₹9,900` structuring (`G14`) · nominee swapped 1 h ago (`G15`) · silent/one-word victim (`G25`).
- **Evaluation Rules:** Labels come strictly from the persona spec; outcomes come from deterministic `policy.js` decisions (no LLM-as-a-judge on headline accuracy). Track `G17` and `G22` (`RELEASE_OR_TP_APPROVE` caused by `on_active_call: true`) separately as expected trusted-person verification rather than false rejections.
- **Dual Calibration (on Vertex AI):**
  1. *Logistic Scorecard:* Fitted via dev split over the 13 signals + pre-check points, Platt-scaled, evaluated for Brier/ECE on frozen Gold `n=25`.
  2. *Second Scorer (P2):* The Flash logprob rubric is **not possible**: no Gemini model we can reach on Vertex supports `responseLogprobs` (tested 18 Dec). Try in this order: (a) `gemini-decision-2` on Vertex `global`, which works but is heavily throttled (1 success in 7 tries 45 s apart on 18 Dec), so use it only for offline bench runs with retries and saved results, never in the live payment path; (b) ask `gemini-3.8-flash` the same `1`/`0` rubric 5 times and use the share of `1` answers as the raw probability. `gemini-decision-2` through the temporary account's key is a third option for offline bench runs only, finished and exported on Friday. Calibrate on the dev split and compare side-by-side on `S5`.
- **Headline & Stretch Metrics:** Catch rate & false-hold rate (Wilson 95% CIs), median clear turns/seconds, `₹/check`, cost per save, AI-disclosure rate, tone-audit violations (`0`), policy-override count, adaptive 5-round attacker curve, and optional hand-labeled 30-transcript Cohen's κ.

---

## 8. Companion Spec Files (`content/`)

| File | Purpose |
|---|---|
| [content/policy.json](content/policy.json) | `policy-0.3`: pre-check points, `hard_red`, strict `RED -> GREEN -> AMBER` band rules, 13 signals, prior intercept/weights/Platt parameters, decision invariants, bilingual fixed tool response lines |
| [content/tools.json](content/tools.json) | Gemini function declarations shared across `LiveAdapter`, `TurnAdapter`, and `bench/` |
| [content/system_prompt.md](content/system_prompt.md) | Parameterized agent system prompt (`<data>` untrusted isolation, opening script, process questions, coaching normalization) |
| [content/prompts_scorer_and_bench.md](content/prompts_scorer_and_bench.md) | Post-call Flash evidence scorer, optional second scorer, Hydrogen case narrative, simulated customer, adaptive attacker, and regex keyword baseline |
| [content/scenarios.json](content/scenarios.json) | The 3 flagship demo fixtures (`sharma_digital_arrest`, `rohit_flat_token`, `surgery_cover_story`), freeform defaults, and `payee_type_purposes` code lookup map |
| [content/personas_gold.json](content/personas_gold.json) | 25 frozen held-out evaluation personas (`G01–G25`) |
| [content/copy.json](content/copy.json) | Multi-language (`en`/`hinglish`/`hi`) UI copy, signal-aware Trusted Person alerts, all 26 `reason_chips`, case file badges, and Beat-the-Branch-Manager strings |

---

## 9. Build & Submission Execution Plan (Fri 18 Dec – Sat 19 Dec 2026)

### Priority Tiers (Cut from bottom if short on time)
- **P0 (Must Ship):** `policy.js` engine · `agentCore.js` + `TurnAdapter` text chat · `Bharat Bank` flow (3 scenarios + free-form) · Agent X-ray panel · Priya's SSE view · Case file (Flash scorecard) · Live Cloud Run URL.
- **P1 (Strong Win Bar):** `LiveAdapter` voice with tap-to-talk & fallback ladder · **Watch it stop a scam** (`Hydrogen ⇄ agentCore`) · Bench (`~60` personas) + `S5 Evidence` page · Hydrogen case narrative · Mule watchlist · 1930 complaint prefill · README + architecture diagram + 2-min demo video · `infra/setup.sh`, `infra/teardown.sh`, `cloudbuild.yaml` and one error alert policy.
- **P2 (Differentiators):** **Beat the Branch Manager** leaderboard *(promote to P1 once bench harness runs cleanly)* · Second scorer (section 7) · Priya's 15 s voice note · Adaptive-attacker curve · Threshold slider · Cohen's κ.

### Execution Schedule
- **Fri 18 Dec — Pre-Sprint & Morning (`08:05–13:00 IST`)**
  - ✅ Done by `12:00`: Firestore, `gh-run` IAM, budget alerts, Gemini skills, shared `AGENTS.md`, and Node calls to Live, Flash and Hydrogen on Vertex.
  - `12:00–12:20`: Sign Antigravity in to the temporary account, and create the GitHub repo (done).
  - `12:20–13:00`: Repo skeleton, `infra/setup.sh` (separate build and runtime accounts), config file and `policy.js` with tests → **First Cloud Run deploy to the personal project** (a bare page is enough) → public URL works.
- **Fri 18 Dec — Afternoon & Evening (`14:00–Late IST`)**
  - `14:00–15:00`: `agentCore.js`, `/api/cases`, `/api/turn`, text chat UI, `sharma_digital_arrest` end-to-end → **Mrs Sharma gets `HELD_PENDING_TP` with quoted signals**. Redeploy.
  - `15:00–16:30`: `LiveAdapter` voice WebSocket + AudioWorklet + X-ray live tool events + tap-to-talk → **Voice Mrs Sharma held cleanly**.
  - `16:30–17:30`: Priya's SSE view + QR code + consent-gated `notify_trusted_person` + double-confirmed Approve/Hold → **Judge's phone updates live**. Before leaving, export anything kept in the temporary account.
  - `Early evening` (from home): `rohit_flat_token` (`RELEASED < 40 s`), `surgery_cover_story` (code mismatch catch), free-form sandbox, `casefile.js` v1, and redeploy → **All 3 demo scenarios verified live on Cloud Run**.
  - `Evening`: **Watch it stop a scam** playback · `bench/` harness (~60 personas) + `policy.js` dev-split Platt fit · `S5 Evidence` page · mule watchlist · 1930 prefill.
  - `Late`: **Beat the Branch Manager** + Firestore leaderboard + P2 second-scorer comparison column.
- **Sat 19 Dec — Harden & Submit (`Morning–23:59 IST`)**
  - `Morning`: Enforce spend shields (`counters/{yyyymmdd}`, IP/session caps), `/healthz` Live probe + degraded banner, test voice on mobile and laptop speakers, fix top 3 UX/reliability issues.
  - `Afternoon`: Finalize README (`GIF → cited stats → RBI TPM hook → measured metrics → buyer/integration contract → Vertex AI + Cloud Run architecture → competitors → honest limitations & data-residency note`), architecture diagram, and 2-min demo video matching strictly what is deployed.
  - `By 18:00` (buffer before `23:59 IST` deadline): Submit live Cloud Run URL, repo, and architecture overview; share social post (`#GoogleCloud #GoogleDeepMind #GeminiBuildathon`). Keep `min-instances=1` live through async judging while monitoring budget alerts.

### Technical Risks to Verify Day-1
1. Read the primary **RBI Nov 2026 draft TPM directions** text before quoting clause numbers in README/UI.
2. ✅ Live tools all block, and 13 parallel Live sessions in `asia-south1` pass. Still to check: Chrome AEC interaction with Web Audio playback on laptop speakers.
3. ✅ `interactions.create` works with `gemini-4-hydrogen` on Vertex at `global`.
4. Disclose in README that Live audio is processed in Mumbai, but Flash and Hydrogen calls use the `global` endpoint, so text may leave India (synthetic demo data only).
5. **Time to clear:** the opening alone takes about 20 s of speech, so "under 40 s" is tight for voice. Measure it with a real person before claiming it.
