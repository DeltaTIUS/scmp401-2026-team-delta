# 4. Accessibility: WCAG 2.1 Level AA

| Item | Value |
|---|---|
| Target | WCAG 2.1 Level AA for every screen in section 3 |
| Checked against | Prototype v1.0 front end (`prototype/public/`): `css/styles.css`, `js/ui.js`, `js/app.js`, `js/views-*.js` |
| Related | Wireframes W01 to W16 (section 3), whose legends carry a WCAG note per component |

## 4.1 Why accessibility matters for a bank

Banking is an essential service: a customer who cannot read a balance, understand an error or confirm a transfer without help is excluded from their own money. Errors in this domain also cost money, so the same techniques that make the interface accessible (clear labels, explicit confirmations, messages that do not rely on colour) also prevent user mistakes during critical transactions, which is the main UI goal of this milestone.

## 4.2 Colour contrast (1.4.3 and 1.4.11)

Ratios are computed with the WCAG relative-luminance formula from the exact colours in `styles.css`. Level AA requires 4.5:1 for normal text, 3:1 for large text and 3:1 for user-interface components and focus indicators.

| Element | Foreground | Background | Ratio | Required | Result |
|---|---|---|---|---|---|
| Body text | #1a202c | #ffffff | 16.32:1 | 4.5:1 | Pass |
| Body text on page background | #1a202c | #f4f6f9 | 15.07:1 | 4.5:1 | Pass |
| Muted text (hints, captions) | #4b5563 | #ffffff | 7.56:1 | 4.5:1 | Pass |
| Muted text on page background | #4b5563 | #f4f6f9 | 6.98:1 | 4.5:1 | Pass |
| Links, secondary button text | #1d4ed8 | #ffffff | 6.70:1 | 4.5:1 | Pass |
| Primary button text | #ffffff | #1d4ed8 | 6.70:1 | 4.5:1 | Pass |
| Danger button text ("Freeze customer") | #ffffff | #b91c1c | 6.47:1 | 4.5:1 | Pass |
| Warning button text ("Use overdraft and send") | #ffffff | #92400e | 7.09:1 | 4.5:1 | Pass |
| Header navigation link | #dbeafe | #0b2545 | 12.61:1 | 4.5:1 | Pass |
| Header link, current page | #ffffff | #324863 | 9.36:1 | 4.5:1 | Pass |
| Header brand and user name | #ffffff | #0b2545 | 15.39:1 | 4.5:1 | Pass |
| Error banner text | #7f1d1d | #fef2f2 | 9.16:1 | 4.5:1 | Pass |
| Warning banner text | #78350f | #fffbeb | 8.75:1 | 4.5:1 | Pass |
| Success banner text | #166534 | #f0fdf4 | 6.81:1 | 4.5:1 | Pass |
| Info banner text | #1e3a8a | #eff6ff | 9.52:1 | 4.5:1 | Pass |
| Inline field error, negative balance, modal error code | #b91c1c | #ffffff | 6.47:1 | 4.5:1 | Pass |
| Credit amount in tables | #15803d | #ffffff | 5.02:1 | 4.5:1 | Pass |
| Badge ACTIVE / COMPLETED | #14532d | #dcfce7 | 8.30:1 | 4.5:1 | Pass |
| Badge FROZEN / FAILED | #7f1d1d | #fee2e2 | 8.20:1 | 4.5:1 | Pass |
| Badge LOCKED / PENDING | #78350f | #fef3c7 | 8.15:1 | 4.5:1 | Pass |
| Input border (component) | #6b7280 | #ffffff | 4.83:1 | 3:1 | Pass |
| Focus outline (component) | #1d4ed8 | #ffffff | 6.70:1 | 3:1 | Pass |
| Focus outline on page background | #1d4ed8 | #f4f6f9 | 6.19:1 | 3:1 | Pass |
| Focus outline in the dark header | #fbbf24 | #0b2545 | 9.22:1 | 3:1 | Pass |

The "current page" header background is white at 16% opacity over navy, which composes to #324863.

## 4.3 Colour is never the only signal (1.4.1)

| Information | Colour | Non-colour signal |
|---|---|---|
| Account or transaction status | green, red, amber badges | The status word in the badge (ACTIVE, FROZEN, COMPLETED, FAILED) |
| Negative balance | red | Minus sign and an "In overdraft" tag |
| Debit or credit in tables | red or green | "−" or "+" before the amount; "⇄" for own-account transfers |
| Error, warning, success | red, amber, green | Icon (⛔, ⚠, ✓) plus the error code and a sentence |
| Invalid field | red border and background | 2 px border, stop icon, message text, `aria-invalid="true"` |
| Password rules met | green | Tick "✓" instead of "○", and an `aria-label` "done / not yet" per rule |

## 4.4 Keyboard navigation and focus (2.1.1, 2.1.2, 2.4.1, 2.4.3, 2.4.7)

- Every control is a native element (`a`, `button`, `input`, `select`, `textarea`, `details`), so everything works with Tab, Shift+Tab, Enter and Space without custom key handling.
- A **skip link** "Skip to main content" is the first focusable element on every page and becomes visible when focused.
- **Tab order** follows the visual order: header (brand, navigation, Log out), then the page from top to bottom, left to right on the 12-column grid. No positive `tabindex` is used.
- After every page change the focus moves to the page `h1`, so keyboard and screen-reader users start at the top of the new content.
- **Visible focus**: a 3 px outline with 2 px offset (`:focus-visible`), blue on light backgrounds and yellow in the dark header.
- Scrollable tables are focusable regions (`tabindex="0"`, `role="region"`, labelled), so they can be scrolled with the keyboard.

## 4.5 Modal dialogs

Implemented once in `openModal()` (`js/ui.js`) and used for every confirmation and error modal:

- `role="dialog"` for neutral confirmations, `role="alertdialog"` for warnings, errors and destructive actions; `aria-modal="true"`; labelled by the title and described by the body.
- The page behind is hidden from assistive technology (`aria-hidden="true"` on `#app`) while the modal is open.
- **Focus trap**: Tab and Shift+Tab cycle inside the dialog only.
- **Esc** cancels and closes the dialog.
- **Initial focus** goes to the first input if the dialog has one (the freeze reason), otherwise to the first button, which is always the safe action (Cancel, or "Change amount" in the error modal).
- **Focus returns** to the element that opened the dialog when it closes.
- The main button names the consequence ("Use overdraft and send", "Freeze customer", "Save change"), so the choice is understandable out of context (2.4.6).

## 4.6 Forms and errors (1.3.1, 3.3.1, 3.3.2, 3.3.3, 3.3.4)

- Every input has a visible `<label>` bound with `for`/`id`; radio groups use `fieldset` and `legend`.
- Hints (format of the phone number, allowed parameter range, "Up to 2 decimals") are linked with `aria-describedby`, so they are read together with the label.
- Inputs declare their purpose: `type="email"`, `type="tel"`, `inputmode="numeric"` and `autocomplete="one-time-code"` for codes, `inputmode="decimal"` for amounts, and `autocomplete="username"`, `current-password`, `new-password`, `name`, `email`, `tel` (1.3.5).
- On a validation error the field gets `aria-invalid="true"`, the message appears under it and is linked by `aria-describedby`, and the focus moves to the first wrong field. A summary banner with the error code is announced.
- Error messages say how to fix the problem ("Enter 8 to 15 digits, optionally starting with +", "Enter the 10-digit account number"), and ERR_INSUFFICIENT_FUNDS states the most the customer can send (3.3.3).
- Error prevention for financial data (3.3.4): every transfer is reviewed in a confirmation modal with the balance after the transfer, can be cancelled, and is protected against double submission.

## 4.7 Status messages and live regions (4.1.3)

| Region | Attribute | What is announced |
|---|---|---|
| Banner region | `aria-live="assertive"`; error banners `role="alert"`, others `role="status"` | Errors, success messages, session expiry |
| Dashboard card grid | `aria-live="polite"`, `aria-busy` while loading | New balances after the 30-second refresh |
| Transfer availability line | `aria-live="polite"` | Available amount when the source account changes |
| History, users and audit results | `aria-live="polite"` | The new result count after filtering |
| Buttons waiting for the server | `aria-busy="true"`, label "Checking…", "Verifying…", "Sending…" | That the action is in progress |

The brief balance highlight after a refresh is switched off when the user prefers reduced motion (`prefers-reduced-motion`).

## 4.8 Zoom, reflow and touch (1.4.4, 1.4.10)

- Sizes are in `rem` and relative units on a 16 px base, so text scales to 200% with browser zoom.
- Below 760 px CSS width the layout becomes one column (W16): the header wraps, the cards stack and wide tables scroll inside their own region, so the page does not scroll horizontally.
- Buttons and inputs are at least 44 px high (the AAA target size), except the compact row buttons in admin tables (Freeze, Unfreeze, Save), which are 36 px high.

## 4.9 Session timeout (2.2.1)

The session ends after 15 minutes without activity (SRS 5.1), and the user is returned to the login screen with an info banner (ERR_SESSION_EXPIRED) explaining why. The time limit is a security requirement for a banking application. The prototype does not yet warn before the timeout; a warning dialog with a "Stay logged in" button about two minutes before the end is planned for the production front end, and is noted here as an open item.

## 4.10 Success criteria checklist

| Criterion | Level | How the design meets it |
|---|---|---|
| 1.1.1 Non-text content | A | Decorative icons are `aria-hidden`; every icon is paired with text |
| 1.3.1 Info and relationships | A | Landmarks (`header`, `nav`, `main`, `footer`), headings, labelled fields, fieldsets, tables with `th scope="col"` and captions, description lists for receipts |
| 1.3.2 Meaningful sequence | A | DOM order equals visual order on the grid |
| 1.3.5 Identify input purpose | AA | `autocomplete` and `inputmode` on personal and credential fields |
| 1.4.1 Use of colour | A | Section 4.3 |
| 1.4.3 Contrast (minimum) | AA | Section 4.2, all text pairs ≥ 5.02:1 |
| 1.4.4 Resize text | AA | Relative units; usable at 200% zoom |
| 1.4.10 Reflow | AA | One-column layout below 760 px (W16) |
| 1.4.11 Non-text contrast | AA | Input borders 4.83:1, focus outlines ≥ 6.19:1 |
| 2.1.1 Keyboard | A | Native controls only; modals and tables keyboard operable |
| 2.1.2 No keyboard trap | A | The modal trap always has Esc and Cancel as exits |
| 2.2.1 Timing adjustable | A | Security timeout explained on return; warning before timeout is an open item (4.9) |
| 2.4.1 Bypass blocks | A | Skip link to the main content |
| 2.4.2 Page titled | A | `document.title` set per screen ("Transfer money · SecureBank") |
| 2.4.3 Focus order | A | Focus to `h1` on page change; logical tab order; focus returns after modals |
| 2.4.6 Headings and labels | AA | Descriptive headings, labels and button texts |
| 2.4.7 Focus visible | AA | 3 px `:focus-visible` outline on every control |
| 3.1.1 Language of page | A | `<html lang="en">` |
| 3.2.2 On input | A | Changing a filter reloads results but never moves focus or changes the page |
| 3.3.1 Error identification | A | Inline errors with `aria-invalid`, banners with error codes |
| 3.3.2 Labels or instructions | A | Visible labels and hints for every input |
| 3.3.3 Error suggestion | AA | Messages say how to fix the input; the funds error states the maximum |
| 3.3.4 Error prevention (financial) | AA | Review and confirm before every transfer; overdraft warning; no double submit |
| 4.1.2 Name, role, value | A | Native elements; `aria-pressed`, `aria-current`, `aria-modal`, `aria-busy` where state changes |
| 4.1.3 Status messages | AA | Live regions in section 4.7 |

## 4.11 How to verify

1. Keyboard only: complete login, 2FA, a transfer with the overdraft warning, and an admin freeze without a mouse.
2. Screen reader (NVDA on Windows): confirm that banners, modal titles, new balances and result counts are announced.
3. Browser zoom to 200% and a 390 px wide window: no horizontal page scrolling (W16).
4. Lighthouse or axe DevTools accessibility audit on each screen; fix any new finding before release.
