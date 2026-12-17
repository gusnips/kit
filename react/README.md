# @gusnips/react

The layer under a Vite + React SPA: the fetch client, the auth store, the route guards, the error
boundary, the query rules. No styling, no brand, nothing that decides how your app looks.

```bash
bun add @gusnips/react
```

```ts
const user = await api.get<User>("/me");
```

That is the whole call. `user` is a `User`: not a `Response`, not `res.json()`, not a null
check. The client attached the token, unwrapped the envelope, and threw a typed `ApiError`
carrying the code and the request id if the server refused.

When the refusal brought no sentence of its own (a gateway's HTML page, an empty body),
`error.message` is the client's `Request failed (502)`, written for a log, and `error.hasMessage`
is `false`. Check it before you put `message` on a screen.

You build `api` once, wherever you keep that sort of thing:

```ts
import { createApiClient } from "@gusnips/react";

const api = createApiClient({
  baseUrl: "https://api.example.com",
  session: mySession,
  onSessionDead: () => window.location.replace("/sign-in"),
});
```

## The client knows three things people learn the hard way

**Six queries firing at once send one refresh, not six.** The auth server rotates the refresh
token when you use it, so the losers of that race each invalidate the winner, and the person is
signed out in the middle of a load that was working. Three separate codebases arrived at
single-flight refresh independently. This is that.

**Only auth ANSWERING is a "no".** Dropping a packet tells you nothing about whether a session is
good, and neither does a 500. That is auth failing, not auth answering. So `refresh()` answers
`{ token, reachedAuth }`, and only a real refusal signs anyone out. Before that split, a Wi-Fi
blip logged people out mid-load; without the second half, one bad minute at the auth server signs
out everybody whose token happened to need refreshing.

**A sign-out has a fail-safe timer.** Awaiting `signOut()` before redirecting covers a rejection,
not a hang, and a hang leaves someone signed out in name only: every request 401ing, nothing
left that could redirect it.

### Supabase sessions

```ts
import { createSupabaseSessionAdapter } from "@gusnips/react/supabase";

const session = createSupabaseSessionAdapter(supabase.auth);
```

Pass `session` to `createApiClient`. The adapter reads the current token, refreshes it and signs
out. More importantly, it keeps a network failure separate from GoTrue refusing the refresh token,
so losing Wi-Fi does not become a logout. It lives behind a subpath because it imports
`@supabase/supabase-js`; the main entry does not.

The test it makes that decision with is exported, because a refresh is not the only place an app
asks it:

```ts
import { isAuthOutage } from "@gusnips/react/supabase";

// A callback that just failed to trade its one-use link.
if (isAuthOutage(error)) showRetry(); // the link was never spent: the same one still works
else showLinkSpent(); // auth said no: only a new link helps
```

`isAuthOutage` is true when auth FAILED rather than answered: a request that never landed, or a
5xx. Only a real refusal is an answer, and only an answer may end a session or a link. Use it
anywhere that decision is made; the sentence you show is a separate question, and a narrower one:
"check your connection" is true of a request that never landed and false of a 502, which is
ours. auth-js marks "nothing came back", and only that, with status 0.

It is safe to hand it the `error` from a `{ data, error }` result without checking it first:
`null` answers false. That is worth stating because `null` is the SUCCESS value of every
supabase-js auth call, so the obvious `if (isAuthOutage(error))` is written against it constantly.

Two errors carry a 500 and still answer false: `AuthImplicitGrantRedirectError` and
`AuthPKCEGrantCodeExchangeError`. auth-js raises both itself while it reads a callback URL, before
it sends anything, when the URL says the person denied consent, the link is spent, or there is no
code. Trying again reads the same URL, so they are answers, not an outage.

An error that does not come from auth-js answers **true**. auth-js returns its refusals in
`{ error }` and throws only when something under it broke, so such an error can only come from a
`catch`, and it says nothing about the session. On a browser or a phone, where this decides whether
someone is signed out, the doubt keeps them signed in. A server asks the same question about a
`catch` around its own database lookup, where that error is not auth failing at all, so
`isAuthOutage` from `@gusnips/server/supabase` answers false there. If you keep one copy for both
sides of an app, it can only be right for one of them: take each side's from its package.

A sign-out that cannot reach auth leaves the person signed in. When the token has expired and the
network is down, `auth.signOut()` returns an error and keeps the stored session. That held on every
auth-js version measured, 2.106.2 to 2.117.2, and before 2.110.2 it does the same with a good
token. A reload then signs them back in, and on a shared computer that is the next person.
`signOutEvenOffline` removes the session from this device either way, and never waits on auth for
more than 3 seconds:

```ts
import { signOutEvenOffline, supabaseAuthStorage } from "@gusnips/react/supabase";

export const authStorage = supabaseAuthStorage(supabaseUrl);
export const supabase = createClient(supabaseUrl, supabaseKey, { auth: authStorage });

await signOutEvenOffline(supabase.auth, authStorage);
```

Two rules come with it:

- **Build one `{ storage, storageKey }` object and pass it to both `createClient` and the helper.**
  The helper clears the key it is given, so a second copy that drifts leaves the session where it
  was. `supabaseAuthStorage` returns the storage and key supabase-js already picks, so switching
  signs nobody out. Where `localStorage` is missing or blocked, such as a prerender, it keeps the
  session in memory, as supabase-js does, instead of throwing. On React Native, take
  `supabaseAuthStorage` from `@gusnips/native/supabase`, which is the same object on AsyncStorage.
- **If your screen does not reload after signing out, clear your own store when the helper
  resolves.** The session is out of storage by then, but auth-js sends `SIGNED_OUT` only once it
  has finished the first call: a moment later, or up to 22 seconds on auth-js 2.106.

`error` is `null` when auth ended the session on the server too. Otherwise the person is signed
out on this device, and that session may still be live on the server.

It signs out this device only. auth-js's own default ends every session the person has, so signing
out of a laptop also signed them out of their phone, and a tab left open there failed its next
refresh with "Invalid Refresh Token". To end the others on purpose, give account settings a button
that calls `signOutOtherDevices`. It keeps this device signed in, so it can be pressed again when
it fails:

```ts
import { signOutOtherDevices } from "@gusnips/react/supabase";

const { error } = await signOutOtherDevices(supabase.auth);
```

`error` is `null` once auth has ended the other sessions. Like the sign-out, it waits on auth for
3 seconds at most.

Pass the same object to `createSupabaseSessionAdapter(supabase.auth, authStorage)` and the API
client's sign-out goes through the helper too.

### Sign-in errors in the describer

`createErrorDescriber` reads anything that is not an `ApiError` as a request that never landed, so
a wrong password handed to it as it is says "check your connection". `apiErrorFromAuth` turns a
supabase-js auth error into an `ApiError` first, and the same arms, retry rule and recovery control
then cover sign-in too:

```ts
import { apiErrorFromAuth, type AuthErrorCode } from "@gusnips/react/supabase";

const codes: Partial<Record<AuthErrorCode, ErrorArm>> = {
  invalid_credentials: () => ({ cause: t("auth.wrongPassword") }),
  email_not_confirmed: () => ({ cause: t("auth.confirmEmail"), fix: t("auth.resend") }),
  over_email_send_rate_limit: () => ({ cause: t("auth.tooManyEmails") }),
};

const { error } = await supabase.auth.signInWithPassword({ email, password });
if (error) show(describe(apiErrorFromAuth(error)));
```

- It keeps auth-js's `code` and the status, so a 429 is retried like a 429 and a 5xx like a 5xx.
- `AuthErrorCode` is read off the installed auth-js's own type, so an arm for a code it does not
  name is a compile error. A newer server can still send one it lacks; `fallback` covers that.
- It puts back two codes auth-js moves: `session_not_found`, and the code an email link's callback
  URL names (`otp_expired` for a spent link).
- `weak_password` keeps its `reasons` in `details`, because they say what to change.
- It drops GoTrue's `message`. That text is English only, often names the wrong cause, and would
  reach the screen through the built-in arm. A code with no arm shows your `unexpected` copy.
- When nothing came back at all, the error is returned as it is, and the describer calls it a
  connection problem, which is what it is.

Supabase email links have two complete patterns. Keep either one, never half of each:

- A link carrying `token_hash` needs one explicit `verifyOtp` call. Guard it against React
  StrictMode because the hash is single-use.
- A link carrying `ConfirmationURL` needs `detectSessionInUrl` enabled. That reader consumes an
  implicit `#access_token` or a PKCE `?code`; it does not consume `token_hash`.

Either pattern can carry a destination: the `token_hash` one has to be asked. GoTrue hands every
template a `{{ .RedirectTo }}`: the `redirectTo` the app passed, already checked against the
allowlist, falling back to the Site URL when it was absent or not on it. A `{{ .ConfirmationURL }}`
link carries it for you. A template that writes its own landing drops it unless it asks:

```
{{ .SiteURL }}/auth/callback?token_hash={{ .TokenHash }}&type=recovery&next={{ .RedirectTo }}
```

Leave that parameter off and `redirectTo` and `emailRedirectTo` do nothing on every e-mail flow,
however carefully the app sets them: four of the codebases this came from pass one that the
template throws away, so a person bounced off a protected page signs in and lands on the front
door. Nothing reports it: the app's call is correct, the link works, and the destination was
dropped in an HTML file hosted somewhere else.

`{{ .RedirectTo }}` arrives as an absolute URL rather than a path, so the landing reads it as one:

```ts
const raw = new URLSearchParams(location.search).get("next");
const url = raw ? new URL(raw, location.origin) : null;
const next = url?.origin === location.origin ? safeInternalPath(url.pathname + url.search) : null;
```

Validate it on arrival even though GoTrue already did: that check is against a list of origins,
so it says the link may come back here, not which page it may open.

Recovery and invite links continue to the new-password screen after the session opens. A callback
must also tell a used or expired link apart from a request that never landed, or one that landed
and came back 5xx: the first needs a new link, and the other two can retry the same one, because
the hash was never spent.

`parseAuthCallback` reads a callback address and says what arrived:

```ts
import { parseAuthCallback } from "@gusnips/react/supabase";

parseAuthCallback("?token_hash=abc&type=recovery");
// → { kind: "email-link", tokenHash: "abc", type: "recovery" }
```

There are four kinds. `email-link` needs your one `verifyOtp` call. `session` is a PKCE `code` or
implicit-flow tokens; in a browser the client has already taken it, so wait for the session, and on
React Native hand `credential` to `exchangeCodeForSession` or `setSession`. `error` is a failure
GoTrue wrote into the address. `invalid` is a link that was cut short or edited.

Pass the fragment too: `parseAuthCallback(location.search, location.hash)`. GoTrue writes a
failure into the fragment every time and into the query only sometimes: after an implicit-flow
email link it is in the fragment alone, so a query-only reader shows nothing to somebody whose
link expired.

Choose the words by `code` (GoTrue's `error_code`, such as `otp_expired`), not by `error`.
`access_denied` covers an expired link, a banned user and a disabled signup as well as a person
pressing Cancel at Google; only the last one arrives with no code, and that is what `cancelled`
means. A cancel was their choice, so say nothing or offer the button again.

A handler you mount for Google's refusals also receives every email link's. An expired magic link
or reset link comes back with the same parameters, to whatever page `redirectTo` named. If that
handler only knows Google copy, the person whose link ran out is told Google failed. Check `code`
before you reach for provider copy: `otp_expired` is a link, never a provider.

Every email link type is accepted, `invite` included, even if your templates never send it. An
operator can still send one from Studio. Name a destination for each with
`Record<EmailLinkType, string>`, so a new type is a compile error rather than a wrong page.

There is also a deadline on every request, which none of the codebases this came from had. A
request with no timeout is a spinner with no end.

## A security check on a human form

```ts
const token = await check.take(); // One token for one request.
```

`useTurnstile` loads Cloudflare's script once per page and keeps each form's tokens separate:

```tsx
import { useTurnstile } from "@gusnips/react/turnstile";

const check = useTurnstile({ siteKey: publicSiteKey, action: "contact", language: "en" });

return <div ref={check.container} />;
```

Place that container near the submit button. It shows a challenge only when Cloudflare needs one.
It uses a compact box below 300 px and follows the system theme unless you pass `theme`.
Nothing loads until the first `take()` or `retry()`. A check runs only because a press asked for
one, so set the button pending when it is pressed and let the request wait for the token.
`eager: true` starts one check on mount instead, for a form whose first press must not wait.

- `state` is `off` without a site key, `idle` before starting, then `loading`, `interactive` or
  `ready`. Explain `loading` beside the button and `interactive` beside the box.
- `failed` means the check failed or timed out. `unavailable` means its script could not load.
  Explain what happened, suggest checking the connection or blocker and offer `check.retry()`.
- `unsupported` means this browser cannot run the check. Ask the person to update it or use another
  browser. `take()` rejects with that reason and `retry()` does not restart the same browser.
- Set the submit button pending as soon as pressed, before awaiting `take()`. Keep the form's input
  on any failure. `take()` waits at most 60 seconds and rejects with a `TurnstileError`; its
  `reason` is `failed`, `unavailable`, `unsupported`, `busy` or `cancelled`. A second pending acquisition is
  `busy`. A changed form or unmount is `cancelled`, not a result for the new form.
- Each token is handed out once and expires after five minutes. No check runs in the background:
  once a token is taken, or expires unused, nothing starts until the next `take()`, which runs a
  new check. One press shows the person at most one challenge. Never retry a request with an old
  token; take another one.

Send the token to your own endpoint, where `createTurnstileVerifier` from `@gusnips/server` checks
it, **or** pass it as GoTrue's `options.captchaToken`. Do not verify it twice: verification consumes
it. Password reset uses its own `captchaToken` option. Each email send and resend needs a fresh
one; verifying an emailed sign-in code is a separate operation.

An unset site key returns `undefined`, not a solved check. This lets a web build ship before
GoTrue enforcement changes, but proves no server protection is active. Deploy every affected
client first, including native clients, before enabling GoTrue's global CAPTCHA setting. Keep
OAuth, API keys, MCP, webhooks and CLI flows out of this check.

Restrict the widget to your product's hostnames. Allow `https://challenges.cloudflare.com` in the
page's CSP `script-src`, `frame-src` and `connect-src`. Only the public site key belongs in the
browser; the secret stays on the server. This subpath is browser-only and does not enter the main
barrel used by React Native. Importing it during prerender reads no browser globals.

A phone app uses `@gusnips/native/turnstile` instead. It follows the same rules for tokens because
both run `createTurnstileMachine` from `@gusnips/react/turnstile-machine`, which holds the states,
the single-use token and the expiry, and reads no browser global. Import that subpath only to drive
the check from another kind of widget.

## Never retry what waiting cannot fix

```ts
import { queryDefaults } from "@gusnips/react";

new QueryClient({
  defaultOptions: queryDefaults({ durableLimitCodes: ["QUOTA_EXCEEDED", "PAYMENT_REQUIRED"] }),
});
```

Retries 408, 425, a transient 429, 5xx, and no-response-at-all. Nothing else: every other 4xx is
an answer, and a second attempt just says it again. The rule itself is
[`@gusnips/http/retry`](../http#should-this-request-be-tried-again), so an SDK with no React in it
can retry the same way.

Writes are never retried, and a write pressed offline fails at once (`networkMode: "always"`).
React Query's own mode would hold it and send it by itself when the connection comes back, even
after the screen that sent it is gone. So the person sees the error where they pressed, and
nothing runs later with nobody looking.

`durableLimitCodes` is the part a status code cannot tell you. A spent monthly quota and a burst
limit both arrive as 429, but one clears by waiting and the other clears by buying. Retrying the
second burns another request against the limiter to hear the same thing three times, so you name
those codes and they are never retried.

You only need that list where your API stays quiet. If it answers `Retry-After: 2`, the wait is
sat out; past `maxRetryWaitSecs` (10 seconds by default) the wait is the answer and the screen
says so instead of holding a spinner. And if it sends `details.retryAfterSecs: null`, it is
saying waiting will never fix this: a cap that frees only when somebody deletes something, a
slot that frees when another job ends. That `null` is read as the claim it is, not as a field
somebody forgot, so the code never reaches your list.

## A failed refresh is not a failed page

```tsx
import { queryView } from "@gusnips/react";

const view = queryView(numbers); // what useQuery returned

if (view.state === "waiting") return <Spinner />;
if (view.state === "failed") return <ErrorScreen error={view.error} />;
return <Numbers data={view.data} />;
```

Don't write `isError ? <ErrorScreen /> : <Numbers />`. `isError` is also true when a refresh fails
in the background while the numbers are already on screen: the window gets focus back, a poll
runs, a save reloads the list. One dropped request then swaps a working screen for an error.
`queryView` shows the error only when there is nothing else to show.

When a refresh fails, the view stays `ready` and `refreshError` holds the error. Use it to say the
numbers may be out of date, with a button to try again.

`waiting` also covers a query that is switched off until something else loads. `isLoading` is
false there, so `isLoading ? <Spinner /> : <List />` shows an empty list, as if the answer were
"nothing".

It reads only `data` and `error`, so a test can pass `{ data: 2, error: null }`. Which button to
offer comes from `describeError(view.error).recover`, below.

## Survives your deploys

An app with `lazy()` routes serves chunks by hashed filename. Deploy while someone has a tab
open, and their next click asks for a file that no longer exists: a white screen on a button
that worked a minute ago. The same deploy breaks a second way that looks nothing like the first:
the old bundle reads a field your API just renamed, and throws a plain `TypeError` with nothing
in it about a deploy.

**Fix the cause in your host config first.** This package cannot do it for you and it is worth
more than everything below. A static host answers a missing `/assets/x.js` with your SPA
fallback (`index.html`, at a 200, as `text/html`), and that is what the browser's "MIME type
text/html" module-script refusal actually is. Hosts then match cache rules against the _request
path_ rather than the outcome, so the `immutable, max-age=31536000` rule you wrote for hashed
assets lands on that HTML body: one poisoned asset URL, at the edge and in every browser that
touched it, for a year. Keep the fallback off `/assets/`, and answer a miss there with a real,
uncacheable 404.

Then two detectors, for the two failures:

```ts
if (await isStaleBuild()) reloadOnce();
```

`isStaleBuild` asks the server instead of reading the error: it compares the entry script this
document loaded against the one the live page names. That is the only thing that catches the
renamed-field crash, where the message carries no signal at all. It asks for the page, not for
the asset: a CDN serves assets with a long `s-maxage`, so a bundle retired an hour ago still
answers 200 from the edge and would report "current" during exactly the window when skew is most
likely. Anything ambiguous (offline, a non-200, a timeout) answers `false`, because dressing a
real bug up as an update hides it from you too.

```ts
if (isChunkLoadError(error) && reloadOnce()) return null;
```

`isChunkLoadError` matches the message, which is all you have for a failure that never reaches a
boundary: an `unhandledrejection`, or a listener. Every browser's phrasing is in there.

`reloadOnce` reloads at most once a minute, and there is **one** stamp for every reason to
reload. A tab can reload because a chunk 404'd, because the server says it is behind, or from a
guard inlined in `index.html` that runs before any module does. Three detectors, one predicament:
give each its own key and a broken deploy gets three reloads a minute to take turns with. That
inline guard cannot import anything, so the key it has to copy is exported as `RELOAD_GUARD_KEY`.

And in your browser entry:

```ts
import { installPreloadErrorHandler } from "@gusnips/react";

installPreloadErrorHandler();
```

It is narrower than it looks: it swallows Vite's CSS _preload hint_ failure and nothing else. A
hint that fails is harmless: the import runs straight after and usually works. Taking Vite's
`preventDefault()` for every preload error instead resolves the dynamic import with `undefined`,
`React.lazy` reads `.default` off nothing, and you get a crash screen plus a TypeError with only
React frames in it, naming no chunk.

## Guards that can tell "no" from "I don't know"

```tsx
import { createRequireProfile } from "@gusnips/react/guards";

const requireProfile = createRequireProfile(useMe, { loading: <Spinner /> });

const RequireStaff = requireProfile(
  (me) => me.isStaff,
  <NotFound />,
  (error) => <ErrorScreen error={error} />,
);
```

`onDenied` and `onError` are separate because `!me?.isStaff` reads a 500 as "not staff". An
operator arriving while `/auth/me` is down gets told the page does not exist: the wrong cause, no
retry, and no request id to quote. A guard has three answers (wait, fail, refuse) and only a
real `false` reaches the refusal.

`createRequireAuth` sends an anonymous visitor to `?next=`, carrying path, query and hash. A hash
that carries a sign-in token (`#access_token=…`, as an OAuth callback does) is left off, so the
token never lands in the address, the logs or the history. The URL survives reloads, OAuth and
email links; router state does not. Read it through the main entry's
validator before navigating yourself:

```ts
import { safeInternalPath } from "@gusnips/react";

const next = safeInternalPath(new URLSearchParams(location.search).get("next")) ?? "/";
```

`createRequireAnonymous` already performs that check and falls back to the home path you gave it.

Writing a return target down is the other direction, and it has its own hazard. A Supabase client
with no `flowType` is on the **implicit** flow (the default), so a callback comes back as
`#access_token=…&refresh_token=…`. A guard renders exactly when there is no session yet, which is
that callback's own state while the client parses the fragment: point an OAuth `redirectTo` at a
guarded route and a concatenated `pathname + search + hash` puts a refresh token into a query
string, where it rides in `Referer`, lands in access logs and stays in history.

```ts
import { returnPathFromLocation } from "@gusnips/react";

// Takes anything shaped like the current page: `window.location`, or `useLocation()`.
const returnTo = returnPathFromLocation(window.location);
```

It keeps the page and drops only a fragment carrying a credential, because the page is the part
worth returning to. `createRequireAuth` uses it; use it anywhere else you record where someone was:
a dead-session redirect is the common one.

## Keep the email between sign-in screens

```tsx
import { recallAuthEmail, rememberAuthEmail } from "@gusnips/react";

<input
  name="email"
  type="email"
  defaultValue={recallAuthEmail()}
  onChange={(event) => rememberAuthEmail(event.currentTarget.value)}
/>;
```

Sign in, "use a code instead", forgot password and create account are separate screens, and each
one used to open with an empty email field. Put those two props on every one of them and the
address follows the person. Call `forgetAuthEmail()` where your app learns a session exists, so the
next person at this browser starts empty.

It is kept in `localStorage` for 30 minutes after the last keystroke, and never in a URL, where it
would reach `Referer`, access logs, history and analytics. It is `localStorage` and not
`sessionStorage` because an emailed link opens in a new tab, and a new tab does not inherit
`sessionStorage`. That tab is where a person lands on sign-in after confirming an account. Where
the browser blocks site data, or on React Native, the address lasts in memory until the page or the
app is left.

- Read it once, when the screen opens. It is not a store: nothing re-renders when it changes. On a
  prerendered page, read it after hydration, never while rendering.
- Leave the field uncontrolled. A `defaultValue` and a change handler are enough. Also call
  `rememberAuthEmail(value)` where you read the field at submit, because some password managers fill
  a form without firing events.
- Never put a password, a code or a token here.

## Never dead-end anyone

```ts
import type { ErrorStateProps } from "@gusnips/react";
```

No component ships: seven codebases have an `ErrorState.tsx` and they overlap 9–37%, because one
draws a tinted icon, one an illustration, one a mascot. What they share is the prop shape, and
the prop shape _is_ the rule: `problem`, `cause`, `fix`, and `action`. **`fix` and `action` are
required.** A required prop is the only version of "always offer a way out" that a caller in a
hurry cannot skip.

`createErrorDescriber` turns a thrown `ApiError` into the `cause` and `fix` to put in it, plus
which control to offer, and the request id to print under it:

```ts
const { cause, fix, recover, reference } = describeError(error);
// recover: "retry" | "signin" | "wait" | "none"
```

Build it once. An app in one language writes its four sentences out:

```ts
const inTime = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

export const describeError = createErrorDescriber({
  copy: {
    network: "We could not reach the server.",
    networkHint: "Check your connection, then try again.",
    unexpected: "Something went wrong on our side.",
    retrySoon: "Try again in a moment.",
  },
  formatWait: (secs) => inTime.format(secs, "second"),
});
```

An app that translates passes `t`, `copyPrefix`, `messageKeyPrefix` and `knownMessageKeys`
instead. Its catalog holds those four under `copyPrefix`, and when the server names a sentence
the catalog has, the reader gets it in their own language.

The field is `fix`, the same word as the prop above. It was `hint` until 0.6.0, which left every
adopter writing `fix={hint}` at every error surface.

`recover` is derived from `shouldRetry` (the same rule react-query retries on), so the button a
reader sees and the retry that actually happens cannot disagree. Give it the same
`durableLimitCodes` list you give `queryDefaults`, and a spent quota offers no button instead of
one that cannot work. The words follow it too: "try again in a moment" appears only on a 5xx that
react-query would retry by itself, so never beside a durable refusal or a long countdown.

`formatWait` says how a stated wait becomes words:

```ts
formatWait: (secs) => humanizeWait(t, secs, "errors."); // three ICU plural keys
formatWait: (secs) => formatIn(secs, locale); // or your own Intl formatter
```

It is required because the default hid its price: `humanizeWait` reads `waitSeconds`,
`waitMinutes` and `waitHours` out of your catalog, so an app that already formats relative time
with `Intl` had to add six entries per language before it would compile.

An error your `codes` map does not name falls back to the server's own `message`. Pass `fallback`
when that message is written for a log rather than for a person:

```ts
fallback: ({ says, wait }) => ({
  cause: says ?? t("errors.invalid"),
  fix: wait ? t("errors.retryIn", { when: wait }) : undefined,
});
```

Some APIs write `message` for whoever reads the screen. Some write it for whoever reads the log,
in English, in an app that ships three languages. Your arm also gets the stated wait, which the
default has nowhere to put.

## Light, dark, or the system's

```ts
const { mode, resolved, setMode } = useTheme();
```

`mode` is what the person picked: `"light"`, `"dark"` or `"system"`. `resolved` is what is on
screen. `setMode("dark")` switches, saves the choice, and every other open tab follows.

You make `useTheme` once, with the storage key your app already uses:

```ts
// src/theme.ts
import { createTheme, type ThemeOptions } from "@gusnips/react/theme";

export const THEME = { key: "app.theme" } satisfies ThemeOptions;
export const { useTheme } = createTheme(THEME);
```

Then give the same options to the Vite plugin, which paints the page in the right theme before
its first frame. Without it, a reader who chose dark sees one light frame on every load.

```ts
// vite.config.ts
import { themeScript } from "@gusnips/vite/theme";
import { THEME } from "./src/theme";

export default defineConfig({ plugins: [themeScript(THEME)] });
```

What it does that the copies it replaced each missed at least once:

- A browser that blocks site data throws when you touch `localStorage`. Here that is not a white
  page: the default applies, and a choice made after that lasts until the page is left.
- The script that runs before paint is not a second copy. The plugin writes this function's own
  source into a file, so the two cannot disagree about a stale value or blocked storage.
- That file is a real file, not an inline script, so a `script-src 'self'` policy lets it run.
  An inline one under that policy never runs, and nothing tells you.
- `"system"` follows the OS live, even when the person switched to it mid-page. A laptop that
  turns dark at sunset takes the page with it.
- It writes to the page only when the theme changes. A page that removes `dark` for as long as
  it is open, like a booking page that is always light, stays light until the theme really
  changes.
- `themeColor: { light: "#fff", dark: "#111" }` moves `<meta name="theme-color">` too, so the
  browser toolbar matches the page instead of the OS.
- `attribute: "data-theme"` writes `data-theme="dark"` instead of the `dark` class, and
  `defaultMode` picks what an empty key means (`"system"` unless you say otherwise).

In jsdom tests, mock `window.matchMedia`, which jsdom does not have, and run
`delete window.__frontkitTheme` between tests. There is one controller per page, and a jsdom
window lasts the whole file.

## A copy button that says when it failed

```tsx
import { useCopy } from "@gusnips/react";

const { state, copy } = useCopy();

<button onClick={() => void copy(apiKey)} aria-live="polite">
  {state === "copied" ? "Copied" : state === "failed" ? "Select it and copy it yourself" : "Copy"}
</button>;
```

Of eight copy buttons we read, five failed without a word, so the reader pasted whatever was
already on the clipboard. Two more threw on a page served without https, where there is no
clipboard API. `useCopy` shows `"copied"` for 2 seconds or `"failed"` for 6, then goes back to
`"idle"`, and a second copy restarts the clock. `copy` resolves `false` instead of throwing, so a
toast needs no `catch`. Outside a component, `copyText(text)` does the write on its own.

The words are yours, and so is the live region: a label that changes needs `aria-live` to be
heard.

## A busy button a person can see

```tsx
import { BusyRing, useHeldPending } from "@gusnips/react";

function SaveButton({ saving, ...props }: { saving: boolean } & ButtonProps) {
  const busy = useHeldPending(saving);
  return (
    <button {...props} disabled={busy} aria-busy={busy} className="relative rounded-md ...">
      Save
      {busy && <BusyRing />}
    </button>
  );
}
```

```css
@import "@gusnips/tokens/busy-ring.css";
```

A refresh that answers in 80 ms turns its pending flag on and off inside a frame. Nothing was
painted, so the reader pressed "Reload", saw nothing change, and decided the press was ignored.
A louder spinner cannot fix that, because the spinner never shows. `useHeldPending(pending)`
keeps the flag on for at least 400 ms once it turns on. It is `true` on the very render
`pending` turns true, so the busy look is there on the press and not a frame later, and a slow
request is not made slower. Pass a second argument to change the 400.

`<BusyRing />` is a ring that runs round the button's edge. It paints in `currentColor`, so it
contrasts with every variant in both themes and adds nothing to your palette. The button needs
`position: relative` and a disabled style that does not dim it (`disabled:opacity-100`), or the
ring shows at half strength. It copies the button's `border-radius`.

Tune it in your own CSS: `--busy-ring-width` (2px), `--busy-ring-duration` (900ms) and
`--busy-ring-duration-reduced` (2400ms). Under reduced motion the ring turns slower and does not
stop, because a frozen ring reads as a hang. The `@gusnips/tokens` base rules clamp every
animation to one pass under reduced motion, and the ring wins that fight on purpose.

There is no shared `Button`, so the two lines above live in your button once. That is also the
place to change the look later: swap the ring for an icon or a label there, or edit the CSS for a
different ring everywhere.

## A button that stops waiting when the person comes back

```tsx
import { usePageRestored } from "@gusnips/react";

usePageRestored(() => setPending(false));
```

A "Continue with Google" button stays busy after the press, because the browser is leaving for
Google's page. If the person presses Back there, the browser can show your page again exactly as
they left it, with the button still spinning and nothing left to stop it. `usePageRestored(fn)`
runs `fn` at that moment, so you can turn the busy state off. It does the same for a checkout or
any other page you send people to.

It does not run on a normal load. An inline function is fine: the latest one runs, and the hook
does not listen again on every render. It is safe in a page you prerender.

## Slash commands in a text field

A slash command is text like `/help` that picks an action instead of sending a message.

```ts
import { parseCommand } from "@gusnips/react/commands";

parseCommand("/help");
// { name: "help" }
```

Names have no leading slash. Give each command other names (`aliases`) and search words (`tags`):

```ts
const commands = [
  {
    name: "help",
    description: "See commands",
    aliases: ["commands", "shortcuts"],
    tags: ["keyboard", "guide"],
  },
];
```

`/commands` runs `/help`. Searching for `keyboard` finds its menu row, but `/keyboard` is not an
executable name. `matchCommands(commands, query)` searches names, aliases, tags and descriptions,
ignoring case and accents. Exact names rank first, then aliases, name prefixes, alias prefixes,
tags and descriptions. Equal ranks keep registry order; each name gets one row.

`resolveCommand(commands, name)` answers `matched`, `unknown` or `ambiguous`. An exact name wins
over an alias. Two commands sharing an alias are ambiguous, not a reason to run the first one.

For a controlled text field, use the hook:

```tsx
import { useSlashCommands } from "@gusnips/react/commands";

const slash = useSlashCommands({
  text,
  commands,
  onChange: setText,
  onExecute: runCommand,
  onError: showCommandError,
});

function submit() {
  if (slash.submit()) return;
  sendMessage(text);
}
```

The functions in that example belong to your app. `runCommand(command, arg, altKey)` gets the
original command object, the argument and whether Alt was held. It owns permissions and action
errors. Supply only commands allowed in this field, with descriptions and tags in the current
language. Changing those commands or the language refreshes the menu even if `text` stays the same.

Call `slash.handleKeyDown(event)` first in the field's key handler. If it returns `true`, stop
your own handler. Arrows move the selection; Enter picks it. Tab completes the name without
running it. Escape hides the menu until the query changes. Shift+Enter stays yours. During IME
composition (when a keyboard combines keystrokes into a character), the hook lets the browser
finish that character without running or sending anything.

Render the rows in your own menu. Keep focus in the field with the browser's `preventDefault`
on mouse down; use click for the action so keyboard and screen-reader clicks work too:

```tsx
return slash.open ? (
  <div id={slash.listId} role="listbox" aria-label="Commands">
    {slash.items.map((command, index) => (
      <button
        key={command.name}
        id={slash.itemId(command)}
        type="button"
        role="option"
        tabIndex={-1}
        aria-selected={slash.index === index}
        onMouseEnter={() => slash.highlight(index)}
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => slash.pick(command, event.altKey)}
      >
        /{command.name}: {command.description}
      </button>
    ))}
  </div>
) : null;
```

Give the field `role="combobox"`, `aria-autocomplete="list"`, `aria-expanded={slash.open}`,
`aria-controls={slash.open ? slash.listId : undefined}` and `aria-activedescendant={slash.activeId}`.
Translate the menu label too. If there are no rows, explain how to find commands and offer a
"See commands" button that calls `slash.showAll()`. It opens the full list, even after Escape.
`onError` is required: show what was not recognized, or which names share an alias, with the
same way back to the list.

Set `takesArg: true` when a command accepts an argument. Selecting it, or submitting its bare
alias, completes `/name ` without running it. Completion keeps arguments already typed.
`parseCommand` leaves multiline text as a normal message.

Call `submit()` before every normal send, queue or quota check, including button and imperative
paths. It returns `true` for commands it ran, completed or rejected, so unknown commands never
silently become model messages. It returns `false` for ordinary text. The hook never sends a
message, clears a draft or changes attached files; those stay with the app. It also has no timer
or scheduler: offer a repeat command only when your app has real scheduling behind it.

## Signing an agent in

When Claude or ChatGPT connects to your API, it sends the person to your consent page. When one of
your scripts signs in on a machine with no browser, it prints a short code, and the person types
it on your device page. `@gusnips/server/oauth` is the server half. These two hooks are the
logic for the two pages. The pages themselves are yours.

```ts
import { createOAuthConsoleApi } from "@gusnips/react/oauth";

export const oauthApi = createOAuthConsoleApi(api, "/auth/oauth");
```

That is both pages' calls to the server's `oauthConsoleRoutes`, mounted at `/auth/oauth` behind
your sign-in. `api` is your `createApiClient` client, or any object with its typed `get` and `post`
methods, including their `RequestOptions` argument.

Both hooks require `scope`, captured from your app's identity store:

```ts
import type { OAuthScope } from "@gusnips/react/oauth";

const scope: OAuthScope = {
  key: ["identity", accountId, workspaceId, generation],
  isCurrent: () => identityStore.getState().generation === generation,
};
```

Those ids, `generation` and `identityStore` belong to your app. Read them from the same snapshot.
Advance the generation whenever the account or workspace changes, including sign-out and signing
back into the same account. Do not use an access token: refreshing a token is not a new identity.
`isCurrent` compares that captured generation with the live store, not another render's copy.

Query keys start with `scope.key`, followed by `"@gusnips/react/oauth"`, the hook kind and the
request without its leading `?` or the device code's eight uppercase letters. Equal requests can
share data within one scope, never across identities. Keep your app's normal query cancellation
and cache clearing at identity boundaries; clearing a cache alone does not stop a running write.

This required argument is a breaking API change. It needs a new React 0.x minor and a paired Vite
minor before publication. Existing callers must pass a scope when adopting that release.

```tsx
import { useConsentRequest } from "@gusnips/react/oauth";

const consent = useConsentRequest(oauthApi.consent, useLocation().search, scope);

if (consent.state.status === "ready")
  return (
    <Button onClick={() => consent.approve(workspaceId)} loading={consent.leaving}>
      Allow {consent.state.view.clientName}
    </Button>
  );
```

If your routes are your own, pass your own two calls instead: `describe(query, options)` and
`approve(query, choice, options)`. `options` is `RequestOptions` from `@gusnips/react`. Forward it
to your HTTP client, including its `signal`. Reads receive TanStack Query's cancellation signal;
writes receive a signal owned by the initiating operation. For an identity-aware adapter, capture
the same account and workspace used in `scope` when building the adapter. Do not read a different
identity's headers at dispatch time. The choice is anything your page adds, such as a workspace,
and it reaches the server's approver. With no choice, call `approve()`.

When your server adds fields to the view, type them after the choice:
`createOAuthConsoleApi<string, { spaces: Space[] }>(api, "/auth/oauth")`, and
`state.view.spaces` is typed on the consent page. A third type does the same for the device page.
With your own calls, it is `ConsentApi<Choice, { spaces: Space[] }>`.

`state.status` is `loading`, `refused`, `failed` or `ready`:

- **`refused`** means the request is not one to answer: an unknown app, or a return address it
  never registered. Show `refusal.message` (or your own words for `refusal.reason`) and a link
  home. Never a link back to the app, because sending the browser anywhere on a bad request is
  how an open redirect is built.
- **`failed`** means the request didn't arrive or answer. Show what failed and `state.retry`.
- **`ready`** has the app's name and `redirectHost`, where the browser goes after the yes. Show
  both: anyone can register any name, and the host is the part a stranger can't pick.

`leaving` stays `true` from the press until the browser has left, so the button never comes back
for a second press. Approve sends the browser on with `window.location.assign`, which also opens
an app's own scheme such as `cursor://`.

A decision captures its API calls, request and identity when pressed. A changed scope, request,
code or unmounted page invalidates it. Late answers reject with `OAuthOperationChangedError`
before successful data can enter the mutation cache. Consent checks again before redirecting.
Transport is aborted on code/request changes or cleanup, but the generation check still applies
if an adapter ignores cancellation. Aborting cannot undo a decision the server already made.
Show request errors beside the button with `approveError` or `decideError`, and let the person
press again. A stale decision does not become the new page's result or error.

Both hooks set `retry: false` and `refetchOnWindowFocus: false` for reads, even if your client's
defaults say otherwise. Writes also set `retry: false` and `networkMode: "always"`: an offline
press tries once and can fail, but it is never queued to run when the connection returns.

```tsx
import { useDeviceApproval, useDeviceCodeField } from "@gusnips/react/oauth";

const device = useDeviceApproval(oauthApi.device, useLocation().search, scope);
const field = useDeviceCodeField(device);

<label htmlFor={field.inputProps.id}>Code</label>
<input {...field.inputProps} />
<p {...field.statusProps}>{device.invalidLetter ? "Codes have no vowels." : null}</p>
```

`useDeviceCodeField` is the field's wiring: the input's id, value and change handler, the
attributes a typed code needs (no autocomplete, capitals, no spell check), `aria-invalid`, and the
status line as the input's description, read out when it changes. It focuses the field only when it
starts empty. It also keeps the code in the address as `?code=`, so a reload or a shared link comes
back to the same code. It replaces the address and never pushes, so Back still leaves the page.
Once the person decides, the code leaves the address, because the server no longer knows it.

The link the script prints carries `?code=`, so the field usually starts full. The field shows
what was typed as `WDJB-MJHT`, however it was typed. `invalidLetter` turns on as soon as a letter
no code uses (a vowel) is typed, so you can say so before all eight are in. `state.status` adds
three to the consent page's four: `typing` until the code is complete, then `approved` or
`denied`. When it is `ready`, show `view.userCode` and say: go on only if you started this
sign-in yourself, just now, and this is the code on your screen. Somebody can run the real script
and send a stranger the link, and that sentence is the only guard against it. Once decided, the
page stays decided: it never asks the server again, because the server no longer knows the code,
and asking on the next focus would tell someone who just said yes that their code is wrong.

`approve(choice)` sends a choice with the yes, as on the consent page; `deny()` sends none.
For your own routes, the calls are `describe(code, options)` and
`decide(code, decision, choice, options)`, with the same `RequestOptions` forwarding as consent.
A new link's code replaces the field; editing a code starts a new operation. Approved and denied
states last only for that code in that scope.
`pending` is `"approve"` or `"deny"` from the press until the server answers, so the spinner goes
on the button that was pressed.

## A new API key, shown once

```ts
import { createKeyLifecycle } from "@gusnips/react/keys";

export const apiKeys = createKeyLifecycle<ApiKey>();
```

Make it once, beside your query client, outside every route. It keeps each new key's secret in
memory until the person presses Done. A second key never replaces the first, and a trip to your
docs and back loses neither.

Tell it who is signed in, and where, from the code that already hears about sign-in and workspace
changes:

```ts
apiKeys.setScope(user ? `${user.id}:${workspaceId}` : null);
```

A new scope forgets every unread secret. A request started before the change rejects with
`KeyScopeChangedError` instead of showing its secret, even when the same account signs straight
back in. Build the scope from ids, never from an access token: a token refresh is not a new person.

Send your create request through it:

```ts
const create = useMutation({
  mutationFn: (name: string) =>
    apiKeys.create(async () => {
      const { key, ...record } = await api.post<NewApiKey>("/keys", { name });
      return { record, key };
    }),
  onSuccess: () => queryClient.invalidateQueries({ queryKey: ["keys"] }),
});
```

`create` keeps the secret and resolves only the record. In three products we read, `mutation.data`
held the whole answer, so the secret stayed in react-query's cache for as long as the cache kept
the mutation. A record that still contains the secret is refused, so that mistake shows on the
first try. The reveal lands even when the page that asked has unmounted.

Show what is unread, and let the person say they saved it:

```tsx
const reveals = useKeyReveals(apiKeys);

return reveals.map(({ record, key }) => (
  <KeyReveal key={record.id} secret={key} onDone={() => apiKeys.dismiss(record.id)} />
));
```

Copy with `useCopy`, and keep Done separate: a copy can fail, and the secret must stay on screen
when it does. Revoke goes through the same object:

```ts
mutationFn: (id: string) => apiKeys.revoke(id, () => api.delete(`/keys/${id}`)),
```

Only a successful revoke forgets that key's secret. A failed one leaves it on screen, because the
key still works.

Nothing is written to storage or the URL, so a reload loses an unread secret. While one is unread
the tab asks before it closes, and the listener goes away with the last one, because a page with
a `beforeunload` listener is kept out of some browsers' back-forward cache. Draw the list through
`queryView`, so a failed refresh keeps the rows instead of saying there are no keys. Forms,
permissions, plan limits and every word on the page stay yours.

## Also here

`ErrorBoundary`, an SSE reader split into a platform-free parser and a stream wrapper,
`i18nInitOptions`, `useHeldPending` and `BusyRing` (above), and `cn`.

Pass `storageWriter: "app"` to `i18nInitOptions` when your own language control writes the stored
locale. Leave it out and the detector writes it, which is right until you offer "follow the
browser": going back to that means clearing the key and detecting again, and a detector that
writes on every change puts the language it just detected straight back in. One writer per key.

Detection walks the browser's language list in the reader's order, exact tag first, then the base
subtag: `[pt-PT, en]` gets `pt-BR` when that is what you ship, and `[en-GB, pt-BR]` gets `en`.
`localeGateScript` uses the same rule, so the gate and the app agree about a reader.

`createAuthStore` is at `@gusnips/react/store`: a zustand store whose `isLoading` starts `false`
where there is no window. A session bootstrap can only be in flight in a browser, and `true`
during a build is a wait that never ends: it once shipped a spinner as the indexable body of a
page whose whole job was to be found.

When your store needs more than those flags, `authSlice` in the same place gives you them as a
plain object to spread, so `create` stays yours, and with it `persist`, your own actions, and
fields of your own:

```ts
const useAuthStore = create<AuthState<User> & { isAnonymous: boolean }>((set) => ({
  ...authSlice<User, { isAnonymous: boolean }>(set, (user) => ({
    isAnonymous: !!user?.isAnonymous,
  })),
}));
```

The second argument is what makes this more than spreading extra keys in yourself: a field read
off the user has to be rewritten whenever the user changes, and `setUser` and `clear` are the two
writes you no longer own.

`hydrateOrMount` is at `@gusnips/react/hydrate`, and the guards are at `@gusnips/react/guards`.

## On a phone

The main entry works in React Native. It imports `react` and nothing else you would have to go
find (no `react-dom`, no router, no store), so the fetch client, the retry rule and the SSE
parser all come along, and the four things that need a browser stay behind the subpaths above.
`useCopy` imports fine there but has no `navigator.clipboard` to write to, so every copy answers
`"failed"`: use the platform's clipboard on a phone. `usePageRestored` is for web pages only,
because a phone app has no `pageshow` event to listen for.

## The Base UI wrappers

```ts
import { Dialog, Drawer, Select, Combobox, Menu, Tabs, Input } from "@gusnips/react/ui";
```

Seven, behind a subpath, so an app on Radix or on nothing never resolves `@base-ui/react`.

They are seven because the audit that produced them started with 27 and the hypothesis was wrong:
no wrapper added scroll lock, focus trap, ESC, outside-dismiss, focus return, roving focus or
typeahead. Base UI already does all of that, and a wrapper "adding" them is a second
implementation of something that works. Twenty were dropped.

What the remaining seven buy is composition you cannot skip (no caller can ship a scrimless
dialog), required a11y props expressed as types, and a handful of facts that each cost somebody
an afternoon. z-index goes on the Viewport, not the Popup, because `position: fixed` makes a
stacking context. A drawer _ties_ with dialog rather than beating it, or a modal opened from
inside a drawer never paints. A wrapper earns its place by knowing something, not by styling
something.

## Subpaths, and what each one costs you

`@gusnips/react` itself needs `react` and nothing else. Anything that needs another runtime peer
lives behind a subpath, so you install a dependency only if you import the thing that uses it:

| Import from                        | What is in it                            | What you must have    |
| ---------------------------------- | ---------------------------------------- | --------------------- |
| `@gusnips/react`                   | the client and rest                      | react                 |
| `@gusnips/react/store`             | `createAuthStore`, `authSlice`           | zustand               |
| `@gusnips/react/guards`            | the route guards                         | react-router-dom      |
| `@gusnips/react/hydrate`           | `hydrateOrMount`                         | react-dom             |
| `@gusnips/react/supabase`          | the session adapter, `parseAuthCallback` | @supabase/supabase-js |
| `@gusnips/react/ui`                | the seven wrappers                       | @base-ui/react        |
| `@gusnips/react/contract`          | two prerender names                      | nothing               |
| `@gusnips/react/theme`             | `createTheme`, `startTheme`              | react                 |
| `@gusnips/react/commands`          | slash matching and `useSlashCommands`    | react                 |
| `@gusnips/react/oauth`             | the consent and device page hooks        | @tanstack/react-query |
| `@gusnips/react/turnstile`         | `useTurnstile`, single-use form tokens   | react, a browser      |
| `@gusnips/react/turnstile-machine` | the token rules, with no widget          | nothing               |
| `@gusnips/react/keys`              | `createKeyLifecycle`, `useKeyReveals`    | react                 |

The rule behind that table: **a peer marked optional must not be reachable from the main entry
point.** An optional peer the barrel imports anyway is not optional: it is a required one whose
error moved from install time to your first build, which is the worse of the two places to learn
about it.

`@tanstack/react-query`, `i18next` and `react-i18next` are optional and stay in the main entry,
because only their types are used and types erase.

MIT · part of [kit](https://github.com/gusnips/kit)
