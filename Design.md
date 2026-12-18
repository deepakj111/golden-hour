# Golden Hour — UI & Interaction Design (`Design.md`)

## 1. Core Design Philosophy
- **Calm, Non-Alarmist Indian Banking Palette:** Deep slate-navy chrome (`#0F2942`), warm ivory paper surfaces (`#FAF8F5`), and high-contrast amber (`#B45309` / `#FEF3C7`) for safety pauses. **Never** use alarmist bright red or the word `"FRAUD"` on customer-facing transfer or conversation screens (`S1`/`S2`).
- **Senior-First Cognitive & Motor Ergonomics (WCAG AAA Contrast):**
  - Body text minimum `17px–18px` inside the Bharat Bank phone frame (`>= 7:1` contrast ratio).
  - Single-tap `56px` touch targets (`Tap / Swipe to Pay` works with a single click or tap—never requiring fine-motor drag gestures).
  - Shape + text + motion state indicators on the voice orb (`Listening` = breathing circle, `Thinking` = soft pulse ring, `Speaking` = vertical waveform bars, `Paused` = rounded amber square) so color-vision-deficient seniors never rely on hue alone.
  - Bilingual captions (`हिन्दी` Devanagari + Romanized Hinglish + muted English subtitle glosses on cue cards for non-Hindi judges).
- **Judge-First 2-Column Stage (`max 2 columns` on `1280px+` laptops, stacked tabs on mobile):**
  - **Explicit Role Banner** pinned above every frame:
    - `👤 PLAYING AS: Customer (Kamla Sharma, 72)`
    - `👨‍👩‍👧 ACTING AS: Consented Trusted Person (Priya, Daughter)`
    - `🏦 VIEWING AS: Bank Fraud Operations`
    - `🎭 PLAYING AS: Red-Team Scammer`
  - **Left Column (`390px`):** Bharat Bank mobile frame + collapsible Scammer WhatsApp / Video-Call Coaching strip above the frame.
  - **Right Column (`flex-1`):** Tabbed Inspector switching cleanly between **Live Agent X-Ray** (real-time transcript, verbatim signal chips, tool calls, deterministic `policy.js` verdict, turn latency, `₹` cost, NPCI BANL / MuleHunter telemetry) and **Trusted Person Phone** (live SSE alert, 60-min countdown, 2-step known-number confirmation, optional QR modal for second-screen mobile scan).
- **Silent-First Async Judge Entry:**
  - `S0` features a **45-second Interactive Scam-Save Replay** requiring zero microphone permissions, pausing at Priya's phone so the judge clicks `"Keep on hold"` themselves.
  - `S1` Amber Safety Sheet presents **`💬 Chat with Cue Cards (No Mic)`** and **`🎙️ Speak Live`** side-by-side so browsers never fire surprise `getUserMedia` prompts.
  - `S2` offers **🔇 Eavesdrop-Safe Discreet Mode** when `context.on_active_call` is true, plus **"Tap to talk"** for laptop speakers and instant **1-click switch to text chat** on the same `caseId`.
