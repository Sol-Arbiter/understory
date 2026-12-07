import { useEffect, useState } from "react";

const QUERY = "(max-width: 1023px)"; // Tailwind's `lg` breakpoint

/**
 * True on phone/tablet-width viewports. The layout switches wholesale at
 * this boundary: desktop keeps the three-pane shell, mobile gets the
 * tab-bar shell (src/components/MobileLayout.tsx). Both share every
 * content component and the same visual identity.
 */
export function useIsMobile(): boolean {
  const [mobile, setMobile] = useState(() => window.matchMedia(QUERY).matches);
  useEffect(() => {
    const mql = window.matchMedia(QUERY);
    const onChange = (e: MediaQueryListEvent) => setMobile(e.matches);
    setMobile(mql.matches); // it may have changed between render and effect
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);
  return mobile;
}

/** True where the primary input is coarse (finger) — hit targets grow there. */
export function useIsTouch(): boolean {
  const [touch, setTouch] = useState(() => window.matchMedia("(pointer: coarse)").matches);
  useEffect(() => {
    const mql = window.matchMedia("(pointer: coarse)");
    const onChange = (e: MediaQueryListEvent) => setTouch(e.matches);
    setTouch(mql.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);
  return touch;
}
