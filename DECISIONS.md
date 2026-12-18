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
