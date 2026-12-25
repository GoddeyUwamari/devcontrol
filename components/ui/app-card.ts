/**
 * The app's card frame on the white page (Services polish, locked Dec 25 2026): a 1 px line, 12 px corners and a soft
 * two-layer shadow, so a card stays distinct without a grey page behind it. The values are app-only tokens with dark
 * pairs (app/globals.css, APP SURFACE block). The surface colour is the caller's (bg-card, bg-white).
 */
export const APP_CARD = 'rounded-[12px] border border-[var(--app-card-line)] shadow-[shadow:var(--app-card-shadow)]'
