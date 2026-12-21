/**
 * Keep the screen from dimming during a slideshow (pictures don't count as
 * playback, so phones would lock after 30 seconds). Returns a function that
 * lets it sleep again. Browsers without the API just behave as usual.
 */
export function keepScreenOn(): () => void {
  let lock: WakeLockSentinel | null = null;
  let done = false;
  const ask = async () => {
    if (done || document.visibilityState !== "visible") return;
    try {
      const got = await navigator.wakeLock?.request("screen");
      if (done) await got?.release();
      else lock = got ?? null;
    } catch {
      /* refused, for example in low power mode */
    }
  };
  // The browser drops the lock whenever the app goes to the background.
  const onVisible = () => void ask();
  document.addEventListener("visibilitychange", onVisible);
  void ask();
  return () => {
    done = true;
    document.removeEventListener("visibilitychange", onVisible);
    void lock?.release().catch(() => undefined);
  };
}
