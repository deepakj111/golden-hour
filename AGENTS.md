# Golden Hour: context for AI coding agents

Shared memory for every coding tool on this project (Antigravity, Gemini CLI and others).
Last updated: Fri 18 Dec 2026, 12:50 IST.

**Never write passwords, API keys, or account emails in this file. It goes into a repo that will be public.**

## Status

- The event is live: Gemini 4 Sprints, Google Gurugram, Fri 18 Dec 2026. **Submission: Sat 19 Dec 2026, 23:59 IST** (public Cloud Run URL, repo, architecture overview). Judging happens later, without the builder present.
- **Full end-to-end application is built, tested, benchmarked, and deployed live on Cloud Run (`asia-south1`):** `https://golden-hour-2zeu2ayipq-el.a.run.app` (also `https://golden-hour-851742212112.asia-south1.run.app`).
- Unit tests (`16/16`), 60-persona benchmark (`35` dev Platt fit + `25` untouched Gold 4-way ablation -> `content/bench_latest.json`), recorded 45s scam-save replay (`content/replay_sharma.json`), Firestore + Trusted Person SSE alerts, and Mumbai `gemini-3.8-live` WebSocket voice streaming are all verified live.
- Only one coding tool edits this folder at a time. Commit at the end of every phase.
- Solo builder. Goal: win. The core idea is fixed; improvements around it are welcome.

## What we are building

Golden Hour is a pre-debit AI safety assistant inside a simulated bank app. When rules flag a risky transfer, it pauses the payment, talks to the customer for 60-90 seconds in Hindi, Hinglish or English, and either releases it, holds it for a consented Trusted Person, or passes it to a human officer.

| Read this | For |
|---|---|
| `PLAN.md` | Master plan: policy rules, architecture, screens, priorities, schedule |
| `content/policy.json` | Risk points, bands, signals, weights, fixed lines |
| `content/tools.json` | Gemini function declarations |
| `content/system_prompt.md` | Agent prompt template |
| `content/prompts_scorer_and_bench.md` | Scorer, case narrative and bench prompts |
| `content/scenarios.json`, `content/copy.json` | Demo scenarios and UI text |
| `DECISIONS.md` | Choices and trade-offs. Add a row whenever one is made |
| `content/personas_gold.json` | 25 frozen test personas. **Never tune on these** |

Rules that must survive any refactor:

1. **The LLM proposes, the policy disposes.** Gemini records quoted evidence and recommends. Only `policy.js` decides. No tool can release money.
2. Gemini can raise a risk band, never lower it. Timeouts, errors and silence hold the payment.
3. Before any release, the scorer must agree and the purpose must match, quoted from the customer. Never take the purpose from the memo or payee name.
4. Trusted Person alerts contain the amount, payee and reason codes only. Never the transcript or balances.
5. Synthetic data only. The bank is simulated and the UI says so.
6. Report only numbers the bench actually measured.

## Two Google accounts, two jobs

| | Personal project | Temporary hackathon account |
|---|---|---|
| Project | `project-cc45e82a-de82-446a-831` | In `.env` as `HACKATHON_PROJECT` |
| Gemini route | Vertex AI through IAM, no key | AI Studio key, Tier 3 |
| Use it for | **The deployed app**: Cloud Run, Firestore, all runtime Gemini calls | Coding tools (Antigravity, AI Studio Build), experiments, models missing on Vertex |
| Lifetime | Stays up through judging | **Deleted about a day after the event, with all its data** |

- **The submitted app must never depend on the temporary account**, including its key. It would break before judges open it.
- Using the temporary account is optional under the event guide. It is only for this project, during event hours. Do not share it or run unusually large request volumes.
- Keys live in `.env` (gitignored), never in code, logs, the browser or a commit. A leaked key gets the account closed. If one leaks, delete it in AI Studio and create a new one; a new commit is not enough.
- Export anything worth keeping from the temporary account before Friday ends.

`.env` names: `GOOGLE_CLOUD_PROJECT` (personal), `GEMINI_API_KEY` (personal AI Studio key, had no prepaid balance on 17 Dec; unused), `HACKATHON_PROJECT`, `HACKATHON_GEMINI_API_KEY` (builder pastes it in).

## Models: tested on the personal Vertex project

Tested 18 Dec with `@google/genai` 3.11.1 unless noted. Trust this table over general docs and skills: the AI Studio and Vertex catalogues differ.

| Model | Location | Result |
|---|---|---|
| `gemini-3.8-live` | `asia-south1` | **Works, use this.** Tool call correct in 5 of 5 runs. Median 1.27 s to first audio after a tool call (0.88-3.06 s). 5 parallel sessions fine |
| `gemini-3.8-live` | `us-central1` | Works, fallback. Median 1.48 s (1.43-1.85 s). Not available at `global` |
| `gemini-3.8-flash` | `global` | Works. Not in `asia-south1` |
| `gemini-4-hydrogen` | `global` | Works, including `interactions.create`. Not in `asia-south1` |
| `gemini-3.5-flash-lite` | `global`, `asia-south1` | Works in `asia-south1` |
| `gemini-decision-2` | `global` | Works through `decisions.create`, but heavily throttled: 1 success in 7 tries 45 s apart, the rest 429. Offline bench with retries only, never in the live payment path |
| Any model with `responseLogprobs` | `global` | **Not supported**: 3.5, 3.7, 3.8 Flash, 3.1 and 3.5 Flash-Lite, 3.1 Pro, 4 Hydrogen all return 400 |
| `gemini-4-neon` | `global` | 403, not allowed on this billing account |
| `gemini-4-live`, `gemini-decision-1` | - | Not on Vertex (`gemini-4-live` checked 17 Dec) |

Latency was measured with text input from a laptop in India, so treat it as a comparison, not the app's real voice latency.

Temporary account's AI Studio key, tested 18 Dec: `gemini-4-hydrogen` and `gemini-decision-2` both work, the second without throttling on one call. Listed in the skills but untested: `gemini-live-1`, `gemini-live-duplex-1`, `gemini-transcribe-1`. Fine for experiments and offline bench runs, not for the deployed app.

## Skills

Installed in `.agents/skills/`. **Read the matching skill before writing Gemini code.**

| Skill | Use it for | Source |
|---|---|---|
| `gemini-live-api` | Voice on Vertex: **main reference for our app** | google/skills |
| `gemini-api` | Flash and Hydrogen on Vertex, function calling, JSON output | google/skills |
| `gemini-interactions-api` | Interactions API on Vertex | google/skills |
| `cloud-run-basics` | Deploying | google/skills |
| `gemini-api-dev`, `gemini-live-api-dev` | Same topics on the **AI Studio key** route, plus the Decisions API | google-gemini/gemini-skills |
| `gemini-api-cli`, `gemini-embeddings-rag`, `gemini-omni-flash-api`, `genie-4-live-world` | Not needed for this app | google-gemini/gemini-skills |

`gemini-live-api-dev` calls `gemini-3.8-live` a legacy model. That applies to the AI Studio route. On Vertex it is the recommended one and `gemini-live-1` is not listed.

## Gemini coding rules for this project

- Pin `@google/genai@^3.11`. On Node 20, a plain `npm install` silently picks the old 2.32.0.
- Client: `new GoogleGenAI({ enterprise: true, project, location })`. (`vertexai: true` is the older name and still works.) Use one client per location.
- Live responses arrive as `AUDIO`. Turn on input and output transcription for captions.
- End a turn on `turnComplete`, not `generationComplete`. On `interrupted`, clear the playback buffer at once.
- Use a female preset voice (tested with `Kore`): the Hindi script uses feminine forms ("sahayak hoon", "maangti"). Set a language code such as `en-IN` or `hi-IN`, and keep temperature at 0.7 or higher.
- Keep the Live system instruction under 2,000 tokens, in plain sentences. Send only the text below the line in `content/system_prompt.md` (about 1,300 tokens).
- Make every tool `BLOCKING`. The `gemini-live-api` skill suggests `SILENT` responses for background tools, but that made our agent go quiet mid-call in 3 of 3 tests. Settings are in `content/tools.json`.
- Every tool response needs a `status` and `retryable: false`. Live may repeat a call after an empty one.
- A Live connection lasts about 10 minutes. Our 4-minute cap stays inside that.
- 429: back off and retry, then check the spend cap. 503: the model is overloaded, retry or use an older one.

## Code conventions

Do not name any AI coding assistant in commit messages, code or comments, and add no co-author or "generated by" lines.

From the event guide: one file per feature; a header comment on every file; a docstring on every function; model names and locations only in one config file; log every tool call and Gemini call with inline audio/image data removed; keep `Design.md` current with the UI decisions.

From the plan: Node 22, ES modules, `express` + `ws`, plain JavaScript frontend with no build step, one Cloud Run service, listen on `0.0.0.0:$PORT`.

## Guidance from the event mentor

A mentor shared a "Build on Google Cloud" master prompt. It is a general template, not the judging rules. What we take from it:

- **Work in phases** and stop for the builder's go-ahead after each: design (done), infra, build, test, deploy, operate. After each one, report what was done, how to check it, what it costs and what is next.
- **Infra as scripts:** `infra/setup.sh` (safe to re-run) and `infra/teardown.sh`, plus `cloudbuild.yaml`. Use only real, current gcloud commands, and flag anything in Preview.
- **Least privilege:** never use the default compute service account or the Owner role, at runtime or for builds. Builds need their own service account.
- **Secrets:** Secret Manager if the deployed app ever needs one. Today it needs none.
- **Tests:** normal cases, edge cases and bad input. The AI eval set needs at least 15 cases including prompt injection; ours has 25.
- **Human approval** before anything irreversible or external. Validate all input and treat messages and payee fields as untrusted.
- **Cost:** the template's $5 cap does not apply to the personal project (builder's decision, 18 Dec). Spend what development needs; it comes from Cloud trial credits, with budget alerts on. Choose models for quality and speed first. Keep one Cloud Run instance warm from the first deploy (about $0.43 a day idle). The public app still needs its rate limits and daily cap, because strangers can run up usage.
- **Operate:** logs, an alert policy for errors, budget alerts.
- **Docs:** keep `README.md` (setup, run, deploy, architecture, demo steps) and `DECISIONS.md` current.
- Load a skill only when its phase starts.

Its ADK advice is to use ADK for agentic apps. We use the Gen AI SDK directly; the reason is in `DECISIONS.md`.

## Safety when running commands

- `gcloud` on this machine is signed in with full rights to the builder's personal project. Always pass `--project`, and get the builder's OK before anything that creates, changes or deletes a cloud resource.
- Never delete Firestore data, change billing, or touch other projects.
- Never print `.env` or a key.

## Cloud setup (done, personal project)

- Cloud Run and Firestore `(default)` in `asia-south1`. Source deploys work. Buildpacks need Node 22 or newer.
- Runtime service account `gh-run` has Vertex, Firestore and log-writing roles.
- Deploy command: `PLAN.md` section 5. Budget alerts are on.
- `hello-check` is a leftover test service.

## Not settled yet

- Real voice latency in the browser (mic, server, Live, speaker).
- The RBI draft's exact wording. Read the original before quoting clause numbers.
