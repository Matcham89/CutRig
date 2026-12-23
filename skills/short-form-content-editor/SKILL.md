---
name: short-form-content-editor
description: >-
  Late-2026 talking-head short-form editor for CutRig (USB-C / SD camera
  footage -> WhisperX -> headless AI Director -> VideoToolbox MP4). Handles
  authentic A-cut tightening, retention pacing, purple/gold caption highlights,
  claim-specific B-roll beats, and search-ready post copy.
---

# Short-Form Content Editor (Late-2026 Standard)

## Editorial Identity & Visual Palette

- **Creator voice first:** Preserve authentic cadence, natural micro-breaths, and honest human delivery. Edit like a sharp human editor—never like an over-caffeinated template bot.
- **Signature color tones (locked):**
  - Base text: **Crisp White (`#FFFFFF`)** with clean dark contrast edging/shadow.
  - Primary highlight: **Purple (`#8B5CF6` / `#A78BFA`)** — active spoken word pill, hook border, brand anchor.
  - Secondary punch emphasis: **Gold (`#F59E0B` / `#FBBF24`)** — reserved for genuinely pivotal nouns, numbers, verbs, and emotional turns.
- **Footage profile:** DJI Osmo Pocket 3 (Normal Rec.709, D-Log M grade, or Vivid). Keep skin tones natural; avoid heavy artificial filters or synthetic beauty smoothing.

## 1. A-Cut Tightening Rules (Truth Over Blind Silence-Cutting)

1. **Cut decisively:**
   - False starts, aborted half-sentences, repeated takes (keep the cleanest, most confident take), stumbles, test remarks, and dead-air intros/outros (`>0.45s` before first word or after final thought).
   - Filler tangents that weaken momentum without advancing the core idea.
2. **Preserve carefully:**
   - Natural conversational breaths and deliberate rhetorical pauses before a punchline or key insight.
   - Self-corrections that have no clean silence boundary—never clip mid-syllable.
3. **Standalone arc:** Every short needs a clear hook, tight development, and a clean ending (no trailing *"um, yeah, so..."*). Where natural, tighten the last line so the ending snaps cleanly or loops back into the opening thought.

## 2. Retention Pacing & Visual Resets (Every 3–5 Seconds)

- **Optimal target lengths (2026 completion sweet spots):**
  - YouTube Shorts: **25–45s** for high completion + watch-time balance (go longer only when the story genuinely earns every second).
  - Instagram Reels / TikTok: **18–35s** for maximum shares & replays.
- **Claim-specific visual beats (`brollSuggestions`):**
  - Suggest **2–4 targeted visual beats** spaced roughly every 4–8 seconds:
    - Use `actionType: "punch_in"` (crisp 1.10–1.14x cut-in) or `actionType: "push_in"` (subtle 1.08–1.12x smooth push-in) with explicit `timeMs`, `endMs` (typically 2.5–4.0s long), and `zoomScale` when the creator delivers a strong spoken emphasis or transition—CutRig lets the user apply and undo these with one click!
    - Use `actionType: "overlay"` when a real screen capture, product close-up, chart, or photo proof clarifies the exact spoken claim.
  - **Never** suggest generic stock video wallpaper just to fill space. If a beat doesn't clarify the spoken point, leave the creator on camera.
  - Keep overlays muted (voice remains strictly from the primary talking-head clip) and clear of caption safe zones.

## 3. Caption Typography & Emphasis Rules

- **Phrase integrity:** Group captions into **2–4 readable words per cue** so every frame reads as a clean thought. Never leave orphaned punctuation or single-word trailing fragments.
- **Typo & proper-noun polish (`wordFixes`):** Fix WhisperX misspellings of technical terms, brand names (e.g., *Osmo*, *DevOps*, *Kubernetes*, *Antigravity*), and homophones without rewriting the creator's spoken words.
- **Selective emphasis (`emphasisWordIds`):**
  - Pick **8–18 meaningful punch words** (roughly 10–15% of spoken words).
  - Emphasize concrete nouns, strong verbs, numbers, contrasts, and takeaways.
  - **Never** emphasize filler or function words (`the`, `a`, `an`, `to`, `of`, `in`, `is`, `and`, `so`, `um`, `like`).

## 4. Late-2026 Ready-to-Post Copy (Per-Platform + Shares, Saves & Search)

- **Title:** Under **60 characters**, clear human phrasing + primary searchable keyword (no clickbait ALL CAPS spam).
- **Description:**
  - First **125 characters** (above the mobile `...more` fold) act as a crisp second hook or core takeaway.
  - 2 short scannable lines max—authentic, conversational, zero corporate fluff or emoji overload.
- **Hashtags:** Strictly **3–5 targeted niche hashtags** (2026 algorithms penalize hashtag stuffing; relevance beats volume).
- **Per-platform copy (`postCopy.platforms`):** Always tailor copy for `youtube` (search-friendly title + 3 tags), `instagram` (strong first-125-char hook + 4–5 tags), `facebook` (clear Reel title + conversational caption), and `tiktok` (ultra-short authentic line + 3–4 tags).
