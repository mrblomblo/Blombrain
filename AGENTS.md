# AGENTS.md

Guidance for AI agents (and humans) working on Blombrain: a Svelte 5 + TypeScript frontend, a Node/Fastify/SQLite backend, and a Tauri 2 desktop shell. Read this before changing UI, routes, tools, or persistence. Most rules below exist because the opposite was found as a real bug in the v0.9.0 audit.

## 1. Repository map

| Path | Purpose |
| :--- | :--- |
| `frontend/` | Svelte 5 (runes) + Tailwind v4 + Vite. Entry: `src/App.svelte`. |
| `frontend/src/lib/components/ui/` | Shared primitives: `Button`, `Modal`, `Dropdown`, `ModelDropdown`, `ToggleSwitch`, `TextInputModal`, `ScrollFadeBox`, `ToastContainer`. Use these first. |
| `frontend/src/lib/stores/` | Rune-based stores (`chat`, `artifact`, `settings`, `subagents`, `toast`, `confirmStore`, `clock`, ...). |
| `frontend/src/lib/utils/` | Pure helpers with colocated `*.test.ts` (run by `node --test`). |
| `backend/src/routes/` | Fastify routes. Large routes are split into `routes/chat/*` and `routes/conversations/*`. |
| `backend/src/services/` | Agent loop, tools (`builtinTools/`), sandbox, MCP, memory, speech, subagents, compaction. |
| `backend/src/utils/` | `pathSafety.ts` (containment), `validation.ts` (zod helpers), `mediaTypes.ts`, `skillFrontmatter.ts`. |
| `backend/src/db.ts` | SQLite schema and ordered migrations (`user_version`). |
| `src-tauri/` | Rust desktop shell. Backend ships as a Node SEA sidecar. |
| `scripts/` | Version sync, sidecar, desktop and Arch packaging. |

## 2. Commands

```bash
npm --prefix backend run build && npm --prefix backend test      # tsc + node:test via tsx
npm --prefix frontend run check                                   # svelte-check + tsc, must be 0 errors / 0 warnings
npm --prefix frontend test                                        # node --test src/lib/utils/*.test.ts
npm --prefix frontend run build                                   # vite build
APPIMAGE_EXTRACT_AND_RUN=1 npm run build:desktop                  # AppImage
npm run build:arch -- --skip-build                                # pacman package (.pkg.tar.zst)
npm run version:set                                               # sync version across all manifests
```

- New backend test files must be added to the explicit list in `backend/package.json` `"test"`; they are not globbed.
- New frontend tests must live in `frontend/src/lib/utils/*.test.ts` to be picked up.
- Never weaken or delete a valid test to make a check pass. Fix the code, or fix the test only if it is genuinely invalid.
- Never auto-commit. Never write scratch files into the repo; use a temp dir.
- Do not read or print real `.env` files. Use `example.env` / `.env.example` variants.

## 3. UI styling rules

### 3.1 Use semantic theme tokens, never raw colors
All colors come from CSS variables in `frontend/src/app.css` exposed as Tailwind utilities: `bg-bg`, `bg-bg-elevated`, `bg-bg-inset`, `bg-bg-hover`, `text-fg`, `text-fg-muted`, `text-fg-subtle`, `border-line`, `border-line-strong`, `accent`, `danger`, `success`, `warning`, `info`, `important` and their `-fg` counterparts.

- Text on a colored surface must use the matching `-fg` token: `bg-accent text-accent-fg`, `bg-danger text-danger-fg`. Never `text-white`, `text-bg`, or `text-black` on tokens (this caused contrast as low as 1.77:1 on some themes).
- No hardcoded hex/rgb colors in components, and no `bg-black/90`-style literals. Use tokens or `color-mix(in srgb, var(--token) N%, transparent)`.
- There are 10+ themes including 4 light ones. Every new color decision must work in both light and dark. Test at least `autumn`, `ctp-latte`, `ctp-mocha`, `nord-polar-night`, and a light gruvbox/everforest theme.
- When editing theme tokens, every pair must meet WCAG 2.1 AA: 4.5:1 for normal text, 3:1 for large text and UI boundaries. Verify the math; do not eyeball it. Pairs that matter: `fg/bg`, `fg-muted/bg`, `fg-subtle/bg` and `/bg-elevated`, `accent-fg/accent`, `danger-fg/danger`, `success-fg/success`, `accent/bg`, `line-strong/bg-elevated` (toggle tracks).
- Anything reading theme colors from JS (xterm, iframes, canvas) must read the CSS variables after the theme attribute is applied. The theme attribute is set synchronously; do not depend on a later `$effect` ordering. Terminals need a light ANSI palette on light themes.

### 3.2 Tailwind v4 specifics
- Only use utilities that exist. E.g., `py-0.2` and `text-md` do not exist and silently produce nothing. Use `py-0.5`, `py-px`, or an arbitrary value like `py-[3px]`. Grep for typos before finishing.
- `animate-in`, `fade-in-50`, `slide-in-from-*` are not available (no tailwindcss-animate). Use Svelte transitions (`fade`, `fly`) or defined keyframes.
- Prefer `dvh` over `vh` for heights (mobile browser chrome shrinks the viewport): `max-h-[85dvh]`.

### 3.3 Reuse primitives
- Buttons: `ui/Button.svelte` (`variant`: default, accent, danger, ghost, dark; `outline`; `size`: sm, md, lg, icon). It defaults to `type="button"`. Raw `<button>` elements inside a `<form>` must set `type="button"` explicitly, or they submit the form.
- Dialogs: `ui/Modal.svelte` (focus trap, focus restore, Escape, scrollable body). Do not hand-roll overlays.
- Selects: `ui/Dropdown.svelte`. Toggles: `ui/ToggleSwitch.svelte`.
- Spinners: Lucide `Loader2` with `animate-spin`. Never Unicode glyphs like a rotating arrow.
- Every clickable element needs `cursor-pointer` (the base `Button` has it) and a visible hover and focus state.

### 3.4 Feedback and destructive actions
- Never call `alert()`, `confirm()`, or `prompt()`. Use `toastStore.show/error/success` for notices and `confirmStore.confirm({...})` for confirmation.
- Surface every failed async action to the user. A bare `console.error` or empty `catch` is a bug. Roll back optimistic state on failure.
- Destructive or irreversible actions (delete, dismiss, remove password, clear, replace) need `confirmStore` and a `danger` styled confirm button. Single-click permanent deletion is not acceptable.
- Settings saves must check the result of `settingsStore.update(...)` and show an error on failure. Do not render errors in a success color.

## 4. Responsiveness and mobile

Design mobile-first. Verify at **320x568**, **375x812**, **768x1024**, and **1280x800**. There must be zero horizontal page overflow and no clipped controls at 320px.

- Prefer container queries (`@container`, `@[540px]:`) for panels that live in resizable split panes (the chat column narrows when a side panel opens). A viewport breakpoint (`sm:`) and a container breakpoint must not disagree for the same control: if a trigger hides at `@[540px]`, its popover anchoring must use the same container logic, or the popover overflows.
- Crowded headers and input bars collapse secondary actions into a dropdown or drop-up instead of shrinking labels. Keep primary actions visible.
- On mobile, popovers and menus open nearly full width, centered, slightly above their trigger, and stack above other floating UI (the pattern used by the session overrides menu). Do not use `w-72 left-0` style fixed-width anchored panels that overflow 320px screens.
- Rows with several controls must `flex-wrap` or collapse. Mark icons and fixed controls `shrink-0`, and give text `min-w-0 truncate`. Check long values (model names, paths, rule patterns) at 320px.
- Anything stacked above the composer (approval bars, checklist, banners) must be height-bounded: `max-h-*` plus `overflow-y-auto`. Multiple concurrent items must not push the chat off-screen.
- Modal bodies must scroll on short viewports (`min-h-0 overflow-y-auto`). Never combine `justify-center` with `overflow-y-auto` on a scroll container; it clips the top. Use `my-auto` on the child.
- Touch targets should be at least 24x24px (prefer 32+). Hover-only affordances need a tap equivalent; do not pair `mouseenter` with `click` toggles on the same element.
- Do not use `pointer-events-none`/`opacity-0` alone to hide interactive content. Collapsed regions must also be `inert` (or `hidden`) so they leave the tab order.
- Restore persisted sizes (terminal height, panel widths) clamped to the current viewport.

## 5. Accessibility

- Keep visible keyboard focus. Never strip outlines globally; if you remove a default ring, replace it with `focus-visible:outline-2 focus-visible:outline-accent` (or a token border).
- Disclosure buttons need `aria-expanded`. Icon-only buttons need `aria-label`. Dialogs need `role="dialog"` and `aria-modal="true"`. Tab bars need `role="tablist"`/`tab` with `aria-selected`.
- Clickable `<div>`s are not allowed; use `<button>` (or add role, tabindex, and key handling).
- Escape closes only the topmost layer: call `stopPropagation()` in nested dropdowns/popovers so a parent modal does not also close.
- Hidden file inputs must be reachable through a real button.

## 6. State, streaming, and race conditions (frontend)

- Every `await` that writes to shared store state after a navigation-sensitive fetch (`loadConversation`, artifact loads, attachment text) must verify the target id is still current. Use a request token or compare ids after the await.
- Stream callbacks (`onDone`, `onError`, `onContextOverflow`) must be guarded by stream identity. `stop()` followed quickly by a new send must not let the old stream's late callback clobber the new stream's `isStreaming`/`abortController`.
- `onError` and `onDone` must not both flush the send queue after a failure.
- Reconnect replays the full accumulated content: reset the local buffer on `meta.isReconnect` and attach to the actual generating message id, not "the last message".
- Continuing an errored or aborted assistant message must keep that partial message in the history sent to the model.
- SSE parsing accepts both `\n\n` and `\r\n\r\n` framing and flushes a trailing frame at EOF.
- Never pass user or model text as a string replacement argument to `String.prototype.replace` (`$&`, `$$`, `` $` `` corrupt it). Use a replacer function: `s.replace(token, () => text)`.
- Clean up on unmount: object URLs, audio elements, `MediaStream` tracks, intervals, `requestAnimationFrame` handles, observers. Use the shared `clock` store instead of a `setInterval` per component.

## 7. Backend rules

### 7.1 Paths and files
- Any id or name used to build a filesystem path (conversation id, skill id, upload id, filename, backup entry) must be validated and contained using `utils/pathSafety.ts`. Reject `..`, separators, absolute paths, and reserved directory names (`avatars`, `staging`). Verify containment with a trailing `path.sep`, never a bare `startsWith`.
- Before any recursive delete, assert the target is strictly inside the intended managed root and is not the root itself.
- Strip directory components from client-supplied filenames with `path.basename()`.
- Several attachment rows can point at one physical file (message branching). Only delete the file when no other row references its `disk_path`.
- Write to the DB and disk together: if the insert fails, remove the file; if the file write fails, do not leave a row.
- Skill companion files are read-only to `edit_file`/`write_file` (`resolved.type === "skill"` must be rejected).

### 7.2 Auth, proxy, and web exposure
- `TRUST_PROXY` defaults to false. Only read `X-Forwarded-For` / `X-Forwarded-Proto` when explicitly enabled. Rate limits and "remote host shell blocked" checks must use the real peer address.
- Upload view tokens authorize `GET /api/uploads/:id` only. They never grant other methods, other sub-paths, or a desktop session cookie.
- Anything served from the app origin that can contain user HTML or SVG (`/raw`, `/api/preview/*`, artifacts) must carry a strict `Content-Security-Policy` with `sandbox`. Never interpolate a raw `Host` header into a CSP.
- Wrap `decodeURIComponent` in `try/catch`. Terminal WebSockets must validate `Origin`. Changing or removing the app password requires the current password.
- Do not pass `BLOMBRAIN_LAUNCH_SECRET` (or other secrets) into child process environments (MCP servers, backends, speech CLIs, scripts).
- Compare URLs by parsed `origin`, not `startsWith`, before attaching an API key.

### 7.3 Tools, subagents, and sandboxing
- Parse boolean tool arguments strictly (`true`/`"true"` only). Models emit the string `"false"`, and `Boolean("false")` is `true`. Use the shared helpers in `services/builtinTools/tools/argParsers.ts`. This applies to `allow_writes`, `overwrite`, `replace_all`, `allow_absolute`, and similar flags.
- Read-only subagents (`allow_writes: false`) must not get write tools, `execute_skill_script`, unsandboxed `workspace_run`, or mutating MCP tools. Update `SUBAGENT_WRITE_ONLY_TOOLS`/filters whenever you add a tool that can mutate state.
- User-supplied regexes (`text_utils`, `workspace_search`) must go through the ReDoS guards in `argParsers.ts` and be bounded in input size.
- Command allowlist suggestions must never be a bare interpreter or destructive binary (`python3`, `node`, `sh`, `rm`, `find`, `xargs`), and never a bare `git`/`npm`/`docker` when the command has leading flags.
- Compressed input (docx/pdf/zip) must be inflated with an output cap (`maxOutputLength`). Do not use sync blocking calls (`execFileSync`, `readFileSync` on large files) inside request paths.
- MCP and other long external calls need a timeout and must honor the abort signal. Stop and Break Loop must be able to cancel them.

### 7.4 Streaming and persistence
- `activeStreams` cleanup timers must compare identity (`activeStreams.get(id) === current`) before deleting. A follow-up turn started within the grace window must survive.
- Deleting a conversation (or its last message) must abort its active stream, stop subagents, clear pending approvals, remove command rules, uploads, and sandbox tmp, so a finishing stream cannot resurrect it.
- Strip provider-incompatible params (`num_ctx`, `top_k`, `min_p`, `repeat_penalty`) for official OpenAI endpoints. Normalize a trailing `/v1` once.
- Do not estimate base64 audio/video as text tokens in `contextWindow.ts`.
- Do not read binary artifacts as UTF-8; check binary-ness and size first.
- Decode streamed bytes with `StringDecoder`; never `chunk.toString()` per chunk for text that can split multi-byte characters.

### 7.5 Validation and errors
- Validate request `body`, `query`, and `params` with zod (see `utils/validation.ts`). Malformed input returns 400, never a 500 from a thrown cast.
- Check `typeof` before calling string methods on request fields.

### 7.6 Database and migrations
- Schema changes are new numbered migrations in `db.ts`. Never edit a shipped migration. Migrations must be idempotent and safe on existing data.
- Do not silently swallow `ALTER TABLE` errors except for "duplicate column"-style idempotency, and run `PRAGMA foreign_key_check` after structural changes.
- New tables that reference `messages` or `conversations` need foreign keys with an explicit `ON DELETE` policy and an index on the referencing column. Primary keys should be `NOT NULL`.
- Nullable comparisons use `IS` / `IS NOT`, not `=` / `!=`.
- Anything keyed by a backend prefix (model ids) must be migrated on prefix rename across all columns that store one (`cached_models`, `model_settings`, conversations, messages, global settings model fields, `subagent_runs.model`).

### 7.7 Backup and restore
- Export/import must round-trip binary artifacts (base64, not UTF-8), include every user-data table and setting, and in `replace` mode wipe all tables and the old disk files.
- Imported config that can execute code (stdio MCP servers, backend launch commands, approval rules) is imported disabled.
- Export files are `.json`; the download name and the import `accept` filter must agree.

## 8. Cross-cutting engineering conventions

- Keep files cohesive. If a file passes roughly 1,000 lines or mixes unrelated concerns, extract helpers into a sibling module (as done for `routes/chat/*`, `routes/conversations/*`, `chatStreamCoordinator.ts`, `sidebarHelpers.ts`). Keep public exports stable.
- Pure logic goes in `frontend/src/lib/utils` with a colocated test, not inside `.svelte` files.
- Add a regression test for every bug fixed. Existing audit-regression suites: `phase1Security`, `phase2Reliability`, `phase4Hardening` (backend) and the `utils/*.test.ts` files (frontend).
- Preserve existing comments and docstrings that your change does not affect.
- Version lives in one place: use `npm run version:set` (do not hand-edit manifests or leave stale fallbacks).
- Windows and macOS are supported targets: do not assume Linux-only binaries (`pw-record`, `arecord`), POSIX process groups, or `/tmp` without a platform check.
- Text rules for this project: no emojis and no em-dashes (or double-dash substitutes) in code, comments, UI copy, or docs.

## 9. Pre-merge checklist

1. `npm --prefix backend run build && npm --prefix backend test` pass.
2. `npm --prefix frontend run check` reports 0 errors and 0 warnings; `npm --prefix frontend test` and `npm --prefix frontend run build` pass.
3. Grep new UI code for: `alert(`, `py-0.2`, `text-white`/`text-black` on tokens, raw hex colors, `⟳`, `vh` without `dvh`, `<button` without `type` inside forms, `setInterval` without cleanup.
4. UI change: checked at 320, 375, and 1280px, in one dark and one light theme, keyboard-only, with no console errors.
5. New route or tool: input validated, paths contained, read-only subagent impact considered, regression test added and registered in `backend/package.json`.
6. Desktop-affecting change: AppImage and Arch package build (`build:desktop`, `build:arch -- --skip-build`).
