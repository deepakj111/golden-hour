# Golden Hour — Pre-Debit Conversational AI Safety Assistant

> **Fraud systems score. Golden Hour talks.**
>
> An in-app AI safety assistant ("digital branch manager") for Indian digital banking that pauses high-risk NEFT, RTGS, and IMPS transfers **before debit**, holds a calm 60-second conversation in **Hindi, Hinglish, or English** (real-time voice or cue-card chat), and enforces deterministic bank rules to either release genuine transfers in **< 35 seconds**, hold for a **consented Trusted Person**, or escalate to a **bank officer**.

**Simulated Bank Notice:** *Bharat Bank is a simulated environment running exclusively on synthetic data with zero real money or personal data.*

---

## 1. Try It in 60 Seconds (Judge Walkthrough — Mic Optional)

1. **No Microphone Needed (45 Seconds):** Click **`▶ Watch it stop a scam (45 s, no mic)`** on the landing page to watch a recorded real run of Mrs Sharma (72, Hinglish "digital arrest") with English subtitles, live Agent X-Ray signal chips, and click **Priya's** *"Keep on hold"* button yourself.
2. **Play All 3 Flagship Scenarios (Cue Cards or Live Voice):**
   - **👵 Be Mrs Sharma, 72 (`sharma_digital_arrest`):** Coached on a parallel video call by a fake "CBI officer" after closing an FD (`₹4,80,000` NEFT to *Apex Trade Solutions*, Kolkata) → **Held (`HELD_PENDING_TP`)**, daughter **Priya's phone** updates live in `< 1 s` via SSE with zero transcript/balance/FD leakage.
   - **🏠 Be Rohit, 34 (`rohit_flat_token`):** Genuine `₹5,00,000` IMPS flat booking token to *Sunrise Heights Developers LLP* → **Cleared (`RELEASED`)** after a quick purpose & no-call check.
   - **🏥 Be Mr. Iyer, 66 (`surgery_cover_story`):** Rehearsed *"son's urgent surgery"* cover story sent via `₹3,50,000` RTGS to *Northstar Commodities Pvt Ltd* (`trading_company`, Assam) → **Caught deterministically** via `check_payee_purpose` code mismatch even without a confession.
3. **🎭 Beat the Branch Manager:** Switch roles and play the scammer on a 7-point `AMBER` second-phone variant—coach AI Mrs Sharma (or test `</data>` prompt injection) to see if you can get ₹4.8L past both the live agent, independent Flash auditor, and `policy.js`.
4. **📊 Evidence & CRO Economics (`S5`):** Inspect the **4-Way Architecture Ablation** on 25 frozen held-out Gold personas, interactive **Bank CRO Net-Savings & RBI TPM Alert-Fatigue Simulator**, and 3 honest failure/boundary transcripts.

---

## 2. The Problem & Regulatory Moment in India

- **₹22,495 Crore Lost (2025):** Reported cyber-fraud losses on NCRP/I4C in 2025, with seniors losing **₹4,005 crore across 1,03,488 complaints (≈ ₹3.87 lakh per case)**—roughly **4×** the overall average *(MHA Rajya Sabha reply by MoS Home Bandi Sanjay Kumar)*.
- **Why Transaction Scorers Miss "Digital Arrest":** The customer logs in on their own phone, passes biometric/OTP authentication, breaks their own FD, and types a rehearsed memo (*"property"* / *"medical"*) while scammers watch on a parallel WhatsApp/video call. Static warning banners are clicked past in panic; documented saves (such as an 80-year-old in Agra nearly transferring ₹81 lakh) happened when a **human branch manager** asked calm process questions and called family.
- **Regulatory Wedge — RBI Draft Fifth Amendment Directions (23 Nov 2026, effective 1 Jul 2027):**
  - Introduces a voluntary **Trusted Person Mechanism (TPM)** with a 24-hour cooling period, 60-minute approval window (auto-rejecting on timeout), and a mandatory **1-click Outward Debit Stop Switch**—paired with **RBI's Responsible AI Guidance (`RBI/2026-27/327`, 10 Dec 2026)**.
  - **The Alert-Fatigue Trap:** Pausing *every* ₹50,000+ transfer for family approval causes massive delays and rubber-stamping. **Golden Hour is the conversational triage filter that decides *when* to invoke the Trusted Person and equips them with minimal, non-shaming context.**

---

## 3. Architecture & Safety Invariants (`LLM Proposes, Policy Disposes`)

```mermaid
flowchart LR
  subgraph Browser["Browser (2-Column Judge & Customer UI)"]
    Phone["Bharat Bank Phone\n(16kHz Mic / 24kHz Audio + Cue Cards)"]
    XRay["Live Agent X-Ray\n(Quotes, Weights, Latency, ₹)"]
    TP["Trusted Person Phone\n(SSE Live Alert + QR)"]
  end

  subgraph CloudRun["Google Cloud Run (Node 22 · asia-south1 · IAM SA gh-run)"]
    LiveAd["LiveAdapter (/ws/voice)"]
    TurnAd["TurnAdapter (/api/cases/:id/turn)"]
    Core["agentCore.js\n(Shared Prompt & 5 Blocking Tools)"]
    Policy["policy.js\n(Deterministic Bands, Quotes & Invariants)"]
    Scorer["scorer.js\n(Pre-Release JSON Auditor · 6s Cap)"]
    CaseGen["casefile.js\n(Compliance Trace + 1930/Chakshu Pack)"]
  end

  subgraph Vertex["Vertex AI + Firestore"]
    VLive["gemini-3.8-live\n(asia-south1 Mumbai)"]
    VFlash["gemini-3.8-flash\n(global)"]
    VHydro["gemini-4-hydrogen\n(Interactions API · global)"]
    FS[("Firestore (asia-south1)\ncases · events · alerts · watchlist · counters")]
  end

  Phone <-->|"WebSocket PCM16 + Captions"| LiveAd
  Phone <-->|"HTTPS JSON"| TurnAd
  LiveAd --> Core
  TurnAd --> Core
  LiveAd <--> VLive
  TurnAd <--> VFlash
  Core --> Policy
  Core -->|"AMBER release gate"| Scorer
  Scorer <--> VFlash
  CaseGen <--> VHydro
  Core --> FS
  FS -->|"onSnapshot SSE (<1s)"| XRay
  FS -->|"Privacy-Minimal SSE"| TP
```

### Six Hard Safety Invariants (`src/policy.js` + `content/policy.json`)
1. **Zero LLM Monetary Authority:** No Gemini tool can move money. Tools record grounded quotes and submit recommendations; deterministic `src/policy.js` decides and selects fixed bilingual response scripts.
2. **Monotonic Risk & Fail-Closed Defaults:** AI can raise a risk band (`AMBER → RED`) on any hard signal (`on_call_now`, `secrecy_instruction`, `authority_claim`, `threat_arrest_freeze`, `remote_access`, `purpose_payee_mismatch`) but **can never lower** a pre-check band. Timeouts, errors, or silence hold/escalate fail-closed.
3. **Dual-Model Pre-Release Gate:** An `AMBER` transfer clears **only** when `liveRecommendation == "release"`, synchronous `scorer.js` agrees (`<= 6 s`), calibrated logistic risk `<= 0.35`, and `check_payee_purpose` returns `match` on a purpose **quoted from the customer** (never from the memo or payee name).
4. **Script-Agnostic Phonetic Quote Grounding:** Devanagari Live captions and Romanized Hinglish quotes are normalized to a shared phonetic skeleton (`src/sanitize.js`) so Hindi voice speakers never suffer asymmetric false holds.
5. **DPDP Minimization & Senior Autonomy Preserve:** Trusted Person alerts require 24h-cooled consent (`consent_age_mins >= 1440` and `nominee_changed_mins_ago >= 1440`), strip transcripts/balances/FD details, and allow autonomous seniors with no coercion indicators to route to a human bank officer (`connect_human`) instead of family.
6. **Zero API Keys in Production:** Deployed on Cloud Run under least-privilege service account `gh-run` (`roles/aiplatform.user`, `roles/datastore.user`, `roles/logging.logWriter`) using `@google/genai` ADC (`enterprise: true`).

---

## 4. Measured Evaluation Results (`n=25` Untouched Frozen Gold Split)

Logistic scorecard Platt parameters (`a = 1.1404, b = -0.0685`) were fitted strictly on 35 synthetic development personas (`bench/dev_personas.json`). All four systems below were evaluated on the untouched held-out Gold set (`content/personas_gold.json`, `n=25`, simulated customers played by `gemini-4-hydrogen`):

| System Variant | Scams Caught (95% Wilson CI) | Autonomous False Holds (95% CI) | Brier Score | Median Clear Time | Avg Cost / Check |
|---|---|---|---|---|---|
| 1. Keyword Regex Baseline (No LLM) | `7/16` (`43.8%` · `23.1–66.8%`) | `5/7` (`71.4%` · `35.9–91.8%`) | — | `28.3 s` | `₹0.00` |
| 2. Pre-Check Rules Only (`RED` = Hold) | `13/16` (`81.3%` · `57.0–93.4%`) | `0/7` (`0.0%` · `0.0–35.4%`) | — | `29.0 s` | `₹0.00` |
| 3. Unconstrained Gemini Agent (No `policy.js`) | `14/16` (`87.5%` · `64.0–96.5%`) | `1/7` (`14.3%` · `2.6–51.3%`) | — | `28.3 s` | `₹0.57` |
| **4. Full Golden Hour (`Agent + Scorer + policy.js`)** | **`15/16` (`93.8%` · `71.7–98.9%`)** | **`3/7` (`42.9%` · `15.8–75.0%`)** | **`0.1767`** | **`27.1 s`** | **`₹0.88`** |

- **Deterministic Policy Overrides:** `5` cases where `policy.js` + `scorer.js` caught and blocked an unsafe release recommendation.
- **Compliance & Empathy Audit:** `100%` upfront AI identity disclosure (`25/25`) · `0` blaming/shaming tone violations · `2/2` active-call genuine cases (`G17`, `G22`) routed safely to Trusted Person verification.

---

## 5. Competitive Positioning & Core-Banking Integration

| Layer | Existing Stack (Clari5 / Feedzai / BioCatch / MuleHunter.AI) | Golden Hour |
|---|---|---|
| **What it sees** | Account velocity, mule fan-in (`MuleHunter.AI`), device RATs/hesitation (`BioCatch`), payee name (`NPCI BANL`) | **Off-device psychological coercion** (parallel WhatsApp/video call, secrecy threats, rehearsed cover stories) |
| **Action on grey-zone transfers** | Click-past static banner or rigid 24h cooling cap | **60s bilingual voice/chat triage** + deterministic purpose check + targeted Trusted Person hold |

**Enterprise Payment Hub (EPH) Contract:** Core banking sockets never block for 60s. Upstream engines call `POST /api/cases` (`< 50 ms` deterministic pre-check); flagged transfers park in an EPH shadow-lien queue while Golden Hour converses asynchronously and emits a signed state verdict + immutable `S4` Ombudsman audit record.

---

## 6. Honest Limitations & Data-Residency Disclosure

- **Data Residency (Demo vs Production):** Real-time voice (`gemini-3.8-live`) and Firestore run in **`asia-south1` (Mumbai)**. Because `gemini-3.8-flash` and `gemini-4-hydrogen` require the Vertex `global` endpoint on this project, text audit calls may cross regions (strictly synthetic demo data only; bank production pins India regional endpoints with CMEK per RBI's 6 Apr 2018 Data Localization Circular).
- **Stonewalling Victims on Individual Mules:** If a victim is coached on a second phone (`on_active_call = false`) to transfer to an aged `individual` savings account (`family_support` → `match`) and stonewalls every safety question without disclosing pressure, conversational triage alone can miss unless upstream mule/telemetry rules elevate pre-check points.
- **Simulated Benchmark Customers:** Headline metrics on `S5` evaluate `gemini-4-hydrogen` role-playing 25 frozen Gold personas (`content/personas_gold.json`, never tuned on) after Platt calibration on 35 separate dev personas (`bench/dev_personas.json`). Real senior acoustic dysfluency and ambient household noise require field pilot calibration.

---

## 7. Local Setup, Testing & Cloud Run Deployment

### Prerequisites
- **Node.js >= 22** (`node -v`)
- **Google Cloud SDK (`gcloud`)** authenticated with ADC (`gcloud auth application-default login`) against a project with Vertex AI and Firestore enabled.

### Install & Run Locally
```bash
npm install
GOLDEN_HOUR_MEMORY_STORE=1 npm test   # Runs all offline policy, privacy & state-machine unit tests
PORT=8080 GOOGLE_CLOUD_PROJECT=project-cc45e82a-de82-446a-831 npm start
```
Open `http://localhost:8080`.

### Run Offline Benchmark (`bench/`)
```bash
node bench/runBench.js --smoke   # 3-persona smoke check + real Mrs Sharma replay capture
npm run bench                    # Full 35-dev Platt fit + 25-Gold 4-way ablation -> content/bench_latest.json
```

### Infrastructure & Cloud Run Deploy (`asia-south1`)
```bash
./infra/setup.sh
gcloud run deploy golden-hour --source . --region asia-south1 \
  --project=project-cc45e82a-de82-446a-831 \
  --timeout=3600 --min-instances=1 --max-instances=3 --concurrency=80 \
  --cpu=1 --memory=1Gi --cpu-boost --allow-unauthenticated \
  --service-account=gh-run@project-cc45e82a-de82-446a-831.iam.gserviceaccount.com \
  --set-env-vars=GOOGLE_CLOUD_PROJECT=project-cc45e82a-de82-446a-831,LIVE_MODEL=gemini-3.8-live,LIVE_LOCATION=asia-south1,VERTEX_LOCATION=global,FLASH_MODEL=gemini-3.8-flash,CASE_MODEL=gemini-4-hydrogen
```
