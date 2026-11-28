/**
 * The decision half of the BB_SMOKE_OUT test hook (BBR-108). The hook renders the window and writes
 * <prefix>.json; release.yml smokes the AppImage with it on every tag. It used to reject unhandled when
 * a page script failed (a renderer whose module graph did not load), so nothing was written and the app
 * sat for ever. This always ends: the JSON is written either way, and the exit code says which.
 *
 * Electron-free so it runs under node --test; src/main.js only wires `steps`, `writeJson`, `quit`, `exit`.
 */

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });

/**
 * Run the smoke steps to an end.
 *
 * `steps(progress)` resolves with the JSON object to write; it calls `progress(name)` as it enters each
 * stage so a failure can name where it stopped. `partial()` is what was collected so far (the console
 * errors); it is merged into the JSON of a failed run, with an `error` field.
 *
 * Success: write the JSON, then `quit()` (bounded by `quitTimeoutMs`); the process exits 0 by itself when
 * quit completes, and through `exit(0)` when quit throws or hangs. Failure (a rejected step, or no end within
 * `timeoutMs`): write the JSON with `error`, try the same bounded quit, then `exit(1)`. Resolves with { json, code }.
 */
export async function runSmoke({ steps, partial = () => ({}), writeJson, quit, exit, timeoutMs = 60_000, quitTimeoutMs = 10_000 }) {
  let stage = 'start';
  const progress = (name) => { stage = name; };
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
    timer.unref?.();
  });
  let json;
  let code = 0;
  try {
    json = await Promise.race([steps(progress), timeout]);
  } catch (err) {
    code = 1;
    json = { ...partial(), error: `smoke failed during "${stage}": ${err?.message ?? err}` };
  } finally {
    clearTimeout(timer);
  }
  try {
    writeJson(json);
  } catch (err) {
    code = 1;
    json = { ...json, error: `could not write the smoke JSON: ${err?.message ?? err}` };
  }
  // quit() is the app's normal stop (hosts, then app.quit). It must not be able to hold the exit.
  const quitDone = await Promise.race([
    Promise.resolve().then(quit).then(() => true, () => false),
    wait(quitTimeoutMs).then(() => false),
  ]);
  if (code !== 0 || !quitDone) exit(code);
  return { json, code };
}
