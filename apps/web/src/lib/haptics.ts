type VibratePattern = number | number[];

function navigatorWithVibrate(): Navigator | null {
  try {
    return typeof navigator === "undefined" ? null : navigator;
  } catch {
    return null;
  }
}

export function prefersReducedMotion(): boolean {
  try {
    return typeof window !== "undefined"
      && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/** Capability-checked vibration. Unsupported devices and reduced-motion users
 *  get a strict no-op; the boolean return exists only so tests can observe the
 *  boundary without mocking side effects deep inside callers. */
export function haptic(pattern: VibratePattern): boolean {
  if (prefersReducedMotion()) return false;
  const nav = navigatorWithVibrate();
  if (!nav || typeof nav.vibrate !== "function") return false;
  const ua = (nav as Navigator & { userActivation?: { hasBeenActive?: boolean } }).userActivation;
  if (ua && ua.hasBeenActive === false) return false;
  try {
    return nav.vibrate(pattern);
  } catch {
    return false;
  }
}

export function hapticTap(): boolean {
  return haptic(8);
}

export function hapticSuccess(): boolean {
  return haptic([10, 24, 10]);
}

export function hapticWarning(): boolean {
  return haptic([24, 32, 24]);
}
