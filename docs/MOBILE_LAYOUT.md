# Mobile layout: no page zoom, no sideways scrolling

How the phone layout stops pinch-zoom, double-tap zoom and sideways panning, written so the same recipe can be reused in other web apps. It describes what PR #7 (v0.5.1, merge commit `728c677`, decision TD-027) added. All line numbers below are at `728c677`. As of v0.13.0 the viewport tag, `lib/mobile.ts` and the zoom and overflow rules are unchanged on `main`, but later work moved them to other lines in `index.css` (the `html` rule is now at line 98). v0.8.0 (TD-038) also added an `.elastic-y` rule for touch screens, so short lists keep the phone's own bounce inside the list while the page itself still doesn't bounce.

Labels used below:
- **Read:** taken straight from the code or comments at the lines given.
- **Inferred:** general browser knowledge or a reading of intent. It was not tested in this repo and the code does not say so.

## Short answer

Four layers, each covering a browser the others miss:

1. **Viewport tag** stops zoom on Android and in the home-screen app.
2. **`touch-action: pan-x pan-y` on `<html>`** stops pinch and double-tap zoom in iOS Safari, which ignores `user-scalable=no`.
3. **A small script** cancels Safari's `gesture*` events and any two-finger `touchmove`, as a backstop for iOS versions that still let a pinch through.
4. **`overflow-x: clip` on `<html>` and `<body>`** stops sideways panning, and **`overscroll-behavior: none`** stops rubber-banding and pull-to-refresh.

Also, text fields are at least 16px on touch screens so iOS never zooms in when one gets focus.

## 1. Viewport meta tag

`frontend/index.html:5` (read)

```html
<meta name="viewport" content="width=device-width, initial-scale=1, minimum-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover, interactive-widget=resizes-content" />
```

- `minimum-scale=1, maximum-scale=1, user-scalable=no`: locks the scale. Per TD-027, Android and the home-screen app respect it; iOS Safari does not. (Read in `docs/TECHNICAL_DECISIONS.md`, TD-027.)
- `viewport-fit=cover`: lets the page draw under the notch and home indicator. You must then pad with `env(safe-area-inset-*)` (section 5). This was already set before PR #7.
- `interactive-widget=resizes-content`: the on-screen keyboard shrinks the layout instead of covering it. (Inferred: supported by Chrome on Android, not by Safari; see the [caniuse entry](https://caniuse.com/mdn-html_elements_meta_name_viewport_interactive-widget_resizes-content) and the [Chrome blog post](https://developer.chrome.com/blog/viewport-resize-behavior).)

## 2. CSS on the root

`frontend/src/index.css:73-121` (read; comment block at 73-84 explains each rule)

```css
html {
  touch-action: pan-x pan-y;          /* line 86: one-finger panning only, no pinch or double-tap zoom */
  overflow-x: clip;                   /* line 87: a stray wide element can't make the page pan sideways */
  overscroll-behavior: none;          /* line 88: no rubber-band, swipe-back or pull-to-refresh */
  -webkit-text-size-adjust: 100%;     /* lines 89-90: iOS doesn't enlarge text on rotation */
  text-size-adjust: 100%;
  -webkit-tap-highlight-color: transparent; /* line 91: no grey flash on tap */
}

body {
  overflow-x: clip;                   /* line 95 */
  overscroll-behavior: none;          /* line 96 */
  max-width: 100vw;                   /* line 97 */
}

/* lines 101-104: scrolling inside a list doesn't drag the page */
.overflow-y-auto,
.overflow-auto {
  overscroll-behavior: contain;
}

/* lines 108-111: keep clear of the notch and home indicator */
#root {
  padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
  box-sizing: border-box;
}

/* lines 115-121: iOS zooms into any focused field under 16px */
@media (pointer: coarse) {
  input:not([type="checkbox"]):not([type="radio"]):not([type="range"]),
  textarea,
  select {
    font-size: max(16px, 1em) !important;
  }
}
```

Notes:
- `clip` rather than `hidden` (inferred): `overflow-x: hidden` still makes the element a scroll container, so a script or a focus jump can scroll it sideways; `clip` does not create a scroll container, so it can't. `clip` needs Safari 16 or later; older Safari ignores the rule and falls back to normal overflow.
- Pull-to-refresh is blocked on purpose in this app: a reload relocks unlocked folders (read, comment at `index.css:82`). In another app you may want to keep it.
- `.overflow-y-auto` / `.overflow-auto` are Tailwind class names. In an app without Tailwind, put `overscroll-behavior: contain` on your own scroll containers.

## 3. Script backstop

`frontend/src/lib/mobile.ts:10-20` (read), called once at start-up in `frontend/src/main.tsx:10-12` (read)

```ts
export function blockPageZoom(doc: Document = document): void {
  const cancel = (e: Event) => e.preventDefault();
  for (const type of ["gesturestart", "gesturechange", "gestureend"]) doc.addEventListener(type, cancel, { passive: false });
  doc.addEventListener(
    "touchmove",
    (e: TouchEvent) => {
      if (e.touches.length > 1) e.preventDefault();
    },
    { passive: false },
  );
}
```

- `{ passive: false }` is required, or `preventDefault()` is ignored.
- Only touches with two or more fingers are cancelled, so one-finger scrolling and the viewer's swipe-to-next keep working.
- Covered by `frontend/src/lib/mobile.test.ts` (read): it checks that a `gesturestart` and a two-finger `touchmove` are cancelled and a one-finger `touchmove` is not.

## 4. Layout changes so nothing is wider than the phone

These stop the header from overflowing in the first place; the CSS in section 2 is the safety net. All in `frontend/src/pages/BrowserPage.tsx` at `728c677` (read):

- Header: back button plus only the current folder name instead of the full breadcrumb (`Breadcrumbs`, around line 849-858); the filter box hides behind a search button and opens across the header (around lines 436-489); one list/grid toggle instead of two (around 509-512); Refresh hidden on phones (line 529).
- `shrink-0` on header buttons and `min-w-0` + `truncate` on the folder name, so a long name shortens rather than pushing buttons off screen.
- The search button uses `flushSync` before `focus()` (line 443) because iOS only opens the keyboard if focus happens inside the tap.
- Grid uses 130px minimum columns on phones, so two fit (line 987).

## 5. Safe areas for the home-screen app

Because of `viewport-fit=cover`, fixed panels pad themselves with `env(safe-area-inset-*)` (read):
- side menu `BrowserPage.tsx:332`, details panel `BrowserPage.tsx:1149`
- viewer `frontend/src/components/Viewer.tsx:97`
- activity panel `frontend/src/components/ActivityPanel.tsx:17`
- dialogs `frontend/src/components/Dialogs.tsx:29`, which also use `max-h-[90dvh]` (line 35) so the keyboard doesn't push them off screen.

## Trade-offs

- **No pinch-zoom on photos.** The page-wide block also stops zooming an image in the viewer (read, TD-027). PDFs keep their +/− buttons. To allow it in another app you would need a custom zoom inside the viewer (for example a pinch handler that scales the image with a CSS transform), with `touch-action: none` on that element only. (Inferred: not built here.)
- **Accessibility.** Blocking zoom stops people with low vision from enlarging text, and accessibility checkers such as Lighthouse flag `user-scalable=no` (inferred; see [Adrian Roselli, "Don't Disable Zoom"](https://adrianroselli.com/2015/10/dont-disable-zoom.html) and [eBay's accessibility notes](https://opensource.ebay.com/evo-web/accessibility/anti-patterns/disabling-pinch-to-zoom)). The system text size setting still works if your fonts use relative sizes. For a private app with one user this was an accepted choice; for a public site it usually isn't.
- **iOS is the hard case.** WebKit has ignored `user-scalable=no` since iOS 10 ([WebKit blog](https://webkit.org/?p=7367)), which is why layers 2 and 3 exist. Test on a real iPhone, in Safari and as a home-screen app, after each iOS update. (Inferred.)
- **Hidden content.** `overflow-x: clip` hides anything wider than the screen instead of letting you scroll to it, so a layout bug shows up as cut-off content rather than a sideways scroll. Wide tables need their own `overflow-x: auto` wrapper. (Inferred.)
- **No pull-to-refresh**, so the app needs its own way to refresh. Here lists refresh when the app comes back to the front (read, comment at `BrowserPage.tsx:528`).

## Checklist to copy into another app

1. Viewport tag from section 1 (drop `interactive-widget` if you don't care about the keyboard on Android, drop `viewport-fit=cover` if you don't want to handle safe areas).
2. The `html` and `body` rules from section 2.
3. `overscroll-behavior: contain` on inner scroll areas.
4. Fields at least 16px on touch screens.
5. `blockPageZoom()` from section 3, called once at start-up.
6. `env(safe-area-inset-*)` padding on anything fixed to an edge, if you kept `viewport-fit=cover`.
7. Check the header and any toolbars at 320px wide.
