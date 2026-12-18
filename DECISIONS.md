# Design decisions and trade-offs

| Decision | Why | Trade-off |
|---|---|---|
| A rules engine (`policy.js`) decides; Gemini only gathers evidence and recommends | A language model must never be able to release money | Some genuine payments wait for a person |
| Google Gen AI SDK with our own small agent core, not ADK | One prompt, one tool set and one policy gate must run the same way in voice, text chat and the bench. The flow is a short fixed check, not open-ended planning | We write our own tool loop and logging |
| One Cloud Run service | Voice, chat, alerts and pages share case state and deploy together | Parts cannot scale separately |
| Vertex AI through a service account | No API keys in the deployed app | Fewer models than the AI Studio route |
| `gemini-3.8-live` in `asia-south1` | Faster than `us-central1` in our tests, and voice stays in Mumbai | Flash and Hydrogen still use the `global` endpoint |
| A second model call checks the transcript before any release | Catches a live agent that was talked round. A later check could not undo a release | Adds a short wait for genuine customers |
| The purpose must be quoted from the customer | In tests the agent copied it from the payment memo, which a scammer can dictate | One extra question |
| Trusted Person alerts are sent without a fresh approval | The customer consented earlier, with a 24-hour cooling period, and the alert carries minimal detail | Depends on consent being set up in advance |
| All live tools block | With silent background tools the agent went quiet in 3 of 3 test calls | A small pause per tool call |
| Firestore for all state | Free tier, live updates, no server to run | Less suited to heavy analytics |
| No login | The bank is simulated and judges need instant access | Public endpoints need rate limits and a daily cap |
| Synchronous scorer runs only on `AMBER` release recommendations | `RED` and `hold`/`escalate` cannot release money, so blocking Live audio for 2–6 s adds dead air with zero safety benefit | Post-call scorer runs asynchronously on holds to populate the audit dossier |
| Devanagari-to-phonetic normalization for quote checks | Vertex Live often transcribes Hindi speech in Devanagari while tool quotes arrive in Roman Hinglish | Slightly looser substring matching than raw UTF-8 equality |
| Session-scoped public watchlist and `6`-point `AMBER` red-team fixture | Prevents one public visitor from poisoning demo payee accounts for later judges, and makes Beat the Branch Manager genuinely solvable if a cover story fools the live agent, scorer, and purpose check | Cross-customer mule sharing is demonstrated per session or via toggle |
| Spoken Turn 1 shortened to ~32 words with pinned written notice | Fits senior working memory and clears genuine `AMBER` checks under 35 s while keeping all four disclosures | Detailed policy notes live on the S1/S2 visual pause banner |
| Time-boxed narrative generation (`4.5 s` cap, zero internal SDK retries) with regional Flash fallback | Prevents `429` retry storms on preview endpoints from stalling the `S4` audit dossier | Under heavy preview quota contention, case notes fall back to `gemini-3.8-flash` |
