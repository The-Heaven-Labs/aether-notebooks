---
name: Aether Notebooks
description: Self-hosted collaborative SQL notebooks and dashboards — dark frame, light workspace, one quiet accent.
colors:
  accent: "#7c6faa"
  accent-strong: "#6a5e96"
  canvas: "#f5f5f5"
  panel: "#f9f9f9"
  surface: "#ffffff"
  cell-code: "#f7f7f7"
  ink: "#111111"
  ink-secondary: "#555555"
  ink-muted: "#6e6e6e"
  hairline: "#e8e8e8"
  hairline-light: "#efefef"
  chrome: "#1a1814"
  chrome-text: "#e8e4dc"
  chrome-muted: "#9e9690"
  chrome-border: "#2e2a24"
  success: "#2e7d32"
  danger: "#b85c5c"
  danger-strong: "#c0392b"
  warning: "#b89a4a"
  logo-navy: "#0b0f1a"
  chart-indigo: "#6366f1"
  chart-cyan: "#06b6d4"
  chart-emerald: "#10b981"
  chart-amber: "#f59e0b"
  chart-rose: "#f43f5e"
  chart-violet: "#8b5cf6"
  chart-sky: "#0ea5e9"
  chart-lime: "#84cc16"
typography:
  display:
    fontFamily: "DM Sans, -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: "40px"
    fontWeight: 700
    lineHeight: 1.15
    letterSpacing: "-0.5px"
  headline:
    fontFamily: "DM Sans, -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: "22px"
    fontWeight: 700
    lineHeight: 1.3
    letterSpacing: "-0.3px"
  title:
    fontFamily: "DM Sans, -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: "18px"
    fontWeight: 700
    lineHeight: 1.35
    letterSpacing: "-0.2px"
  body:
    fontFamily: "DM Sans, -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "JetBrains Mono, Fira Code, ui-monospace, monospace"
    fontSize: "10px"
    fontWeight: 700
    lineHeight: 1.4
    letterSpacing: "0.08em"
  reading:
    fontFamily: "JetBrains Mono, Fira Code, ui-monospace, monospace"
    fontSize: "clamp(20px, 9cqw, 32px)"
    fontWeight: 700
    lineHeight: 1.1
    letterSpacing: "-0.5px"
  code:
    fontFamily: "JetBrains Mono, Fira Code, ui-monospace, monospace"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.5
rounded:
  xs: "3px"
  sm: "4px"
  md: "6px"
  lg: "8px"
  pill: "10px"
  circle: "50%"
spacing:
  xxs: "4px"
  xs: "8px"
  sm: "12px"
  md: "16px"
  lg: "24px"
  page: "32px"
components:
  button-primary:
    backgroundColor: "{colors.accent-strong}"
    textColor: "#ffffff"
    rounded: "{rounded.sm}"
    padding: "7px 16px"
  button-secondary:
    backgroundColor: "transparent"
    textColor: "{colors.ink-secondary}"
    rounded: "{rounded.sm}"
    padding: "7px 16px"
  button-icon:
    backgroundColor: "transparent"
    textColor: "{colors.ink-secondary}"
    rounded: "{rounded.sm}"
    padding: "3px 7px"
  field:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.sm}"
    padding: "8px 12px"
  card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.sm}"
    padding: "24px"
  chip:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.ink-secondary}"
    rounded: "{rounded.sm}"
    padding: "1px 5px"
  nav-item:
    backgroundColor: "transparent"
    textColor: "{colors.chrome-muted}"
    rounded: "{rounded.md}"
    padding: "8px 12px"
  nav-item-active:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.accent}"
    rounded: "{rounded.md}"
    padding: "8px 12px"
---

# Design System: Aether Notebooks

<!-- impeccable:design-map -->
Name: Aether Notebooks
Colors: primary: accent #7c6faa; tertiary: chart-indigo #6366f1; neutral: canvas #f5f5f5; semantic: success #2e7d32; brand: logo-navy #0b0f1a; primary: accent-strong #6a5e96 (+22 more in the sidecar)
Fonts: DM Sans (display, headline, title, body); JetBrains Mono (label, reading, code)
Spacing: xxs 4px, xs 8px, sm 12px, md 16px, lg 24px, page 32px
Radius: xs 3px, sm 4px, md 6px, lg 8px, pill 10px, circle 50%
North Star: "The Observatory"
Rules:
- The One Voice Rule. The Dusty Amethyst accent covers at most ~10% of any screen.
- The Dark Frame Rule. The navigation chrome is always the darkest surface in view — #1a1814 in light mode, #0a0a0a in dark.
- The Electric-Indigo Rule. #6366f1 belongs to the mark and the chart series.
- The Two Scripts Rule. If a human reads it as language, it is DM Sans.
- The Instrument Label Rule. Micro-labels are engraved, not spoken: 10–11px, uppercase, letter-spaced mono.
- The Flat-By-Default Rule. Surfaces are flat at rest.
- The Three-Radius Rule. Surfaces, buttons, and fields 4px; sidebar rows 6px; floating layers 8px.
- The Calibration Rule. Onboarding dims the page around a 4px cutout with corner brackets; one 340px popover, 0.15s, never a spotlight on an invisible control.
- (+1 more)
Elevation:
- Floating mid: 0 2px 16px rgba(0,0,0,0.10)
- Floating large: 0 8px 32px rgba(0,0,0,0.18)
- Scrim: --bg-overlay
Don't:
- Don't introduce gradient panels, glassmorphism, neon glow, or decorative blobs — confirmed anti-reference; flat + hairline is the identity.
- Don't use electric indigo #6366f1 for buttons, links, or focus states; it belongs to the mark and the chart series.
- Don't add a new radius per component: no rounded-full buttons, no 10px cards "because they look softer".
- Don't give resting cards or cells a shadow, and don't replace a structural hairline with one.
- Don't animate state changes longer than 0.2s or use scale/bounce/spring effects on hover.
- Don't use off-palette colors for state feedback (the #3b82f6 blue in the cell-flash keyframe is legacy drift — use the amethyst family).
- Don't mix scripts: no mono prose, no sans code, no serif in the interface.
- Don't fill status badges with color; state status with colored text + icon, and reserve washes for message surfaces.
Map: web/src/styles/theme.css
Map: web/src/charts/palettes.ts
Map: web/public/favicon.svg
Map: web/src/utils/chapterFilters.ts
Map: web/src/app-builder/fieldHelp.ts
Map: web/src/onboarding/TourOverlay.tsx
Map: internal/agent/guide/guide.md
Full: .impeccable/design-full.md (read a section when you need its detail)
