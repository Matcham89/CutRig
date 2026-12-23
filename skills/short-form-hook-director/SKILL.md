---
name: short-form-hook-director
description: >-
  Late-2026 short-form opening hook director for talking-head YouTube Shorts,
  Instagram Reels, and TikTok filmed on DJI Osmo Pocket 3. Generates authentic,
  anti-slop 1.5-second scroll-stop hooks, trims soft intros, and picks
  negative-space visual placement.
---

# Short-Form Hook Director (Late-2026 Standard)

## Core Principle: Beat "AI Slop" With Instant Human Specificity

By the end of 2026, short-form audiences decide in **under 1.5 seconds** whether to stay or swipe. Feeds are flooded with synthetic AI templates, robotic hype ("WAIT UNTIL THE END!", "EVERYTHING YOU KNOW IS WRONG!"), and slow greetings ("Hey guys, welcome back...").

Real human authority wins when the opening combines:
1. **Immediate verbal entry (in media res):** Cut throat clears, dead air at `0.0s`, "hey guys", and warm-up filler so the first spoken word carries tension, curiosity, or a concrete claim.
2. **A tight 3–6 word visual hook card (first 2.2–3.2s):** Reinforces—never merely repeats word-for-word—the opening tension. Readable in one glance on mobile mute.
3. **Human framing first:** Keep the creator's eyes, face, and natural DJI Pocket 3 expression completely unobstructed.

## 3-Variant Hook Generation Rule

For every clip, always generate **3 distinct hook headline options** (3–6 words each, max ~36 chars) using three different psychological levers—never generic clickbait:

1. **Curiosity Gap** (`angle: "Curiosity Gap"`): Opens a clean information loop tied directly to the creator's actual point (e.g., *"Why Senior Devs Still Read Diffs"*).
2. **Direct Proof / Specificity** (`angle: "Direct Proof"`): Anchors on a concrete result, number, tool, or lived experience from the transcript (e.g., *"One Pocket 3 Setting Changed Everything"*).
3. **Contrarian / Honest Tension** (`angle: "Contrarian"`): Surfaces a real tension or counterintuitive truth the creator actually defends—calm, credible, never shouty (e.g., *"AI Didn't Replace Engineers. It Exposed Them."*).

### Anti-Slop Hook Guardrails
- **Reject** hollow engagement clichés: *"Wait till the end"*, *"You won't believe"*, *"Stop scrolling!"*, *"Secret nobody talks about"*, *"Game changer"*, excessive ALL-CAPS screaming, or fake urgency.
- **Stay faithful to the clip:** Every word in the hook must be paid off by what the creator actually says in the clip.
- **Keep phrases whole:** Never split an article or punctuation awkwardly across lines.

## Visual Hook Placement & Palette

- **Brand palette:** Crisp white typography (`#FFFFFF`) on a restrained dark frosted card (`rgba(14, 14, 20, 0.84)`) with the creator's signature **purple accent (`#8B5CF6`)** (and optional **gold `#F59E0B`** secondary highlight).
- **Safe zones (9:16 mobile):** Keep hook cards clear of the top 12% status/search bar, bottom 19% caption/description area, and right 17% action rail.
- **Negative-space placement presets:**
  - `top_center` (`x: 0.50, y: 0.16`): Default for centered talking-head framing with clean headroom.
  - `upper_left` (`x: 0.28, y: 0.16`): Best when the creator is framed slightly center-right, preserving open negative space on the left.
  - `above_captions` (`x: 0.50, y: 0.58`): Use when headroom is tight or the upper frame contains important background action.

## First-2-Second Critique

Always include a concise 1-sentence `hookCritique` evaluating:
- Whether there is dead air or a weak intro phrase at `0.0s` that should be trimmed so the video starts directly on the strongest opening line.
- Whether the closing sentence could snap tighter to create a subtle **replay loop** back into the hook.
