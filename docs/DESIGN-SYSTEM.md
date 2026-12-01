# Muhandes Manager design system (web)

One file, `web/src/design.css`, is the system's last layer. It defines the tokens and restyles every shared component, so every screen follows it without per-screen styling.

**Tokens** (`:root`): spacing `--s-1..7` (4-pt scale), radius `--r-sm..xl`, type `--fs-xs..3xl` and weights, motion `--dur-fast/base/slow` and `--ease-out/io`, control heights `--ctl-h`, elevation `--elev-1..3` (separate values for light and dark), `--ring` (focus), `--hair` (hairline borders), `--hover`/`--press`. Colours come from the existing theme and accent tokens (`--bg`, `--accent`, ...), so the 9 accents, light/dark and the 5 sidebar colours keep working. Per-user preferences (theme, accent, sidebar, density, font, motion) are stored per user, never per company.

**Components restyled through the tokens:** buttons (primary / ghost / danger / small / busy), fields and focus ring, cards, KPI cards, badges, banners, tables (hover, sticky header), tabs, sidebar and top bar, popovers, modals, drawers, toasts, skeletons, hero.

**Motion rules:** motion explains a change (entering, hovering, pressing, opening) and never loops; durations 120 / 200 / 360 ms; cards enter with a short stagger; `prefers-reduced-motion` and the in-app "motion off" switch cut every animation to ~0.

**Responsive:** below 820 px the menu becomes a scrolling row, tables scroll inside their card, controls grow to 44 px touch targets, KPI grids go to two columns. The e2e suite opens the dashboard, projects, settings and finance at 390, 820, 1280 and 1920 px, in Arabic (RTL) and English, and fails on any sideways overflow.

**Not yet done:** every individual screen has not been redesigned one by one; this layer changes how all of them look and behave, but screens such as finance, payroll, documents and the platform studio still keep their own layouts. Next steps are listed in `docs/ENTERPRISE-ROADMAP.md`.
