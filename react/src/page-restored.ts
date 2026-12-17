import { useEffect, useRef } from "react";

// A "Continue with Google" button stays busy on purpose after the press, because the browser is
// leaving for Google's page. Press Back there and the browser can restore this page from its
// back/forward cache with the React state exactly as it was, so the button is still busy and
// nothing will ever turn it off. No component mounts and no promise settles. `pageshow` is the one
// event that says the page came back.

/**
 * Runs `onRestored` when the person comes back with Back or Forward and the browser shows this
 * page from its back/forward cache, frozen as they left it.
 *
 * Use it to turn off a busy state you left on because the browser was leaving: a sign-in with
 * another site, a checkout, an account to connect. It does not run on a normal load. There the
 * state starts fresh, and `pageshow` fires as well, so `persisted` is what tells the two apart.
 *
 * An inline function is fine: the latest one runs, and the listener is added once.
 */
export function usePageRestored(onRestored: () => void): void {
  const latest = useRef(onRestored);
  useEffect(() => {
    latest.current = onRestored;
  }, [onRestored]);

  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) latest.current();
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);
}
