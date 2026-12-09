/* Helpers for SenseNova upstream calls.
 *
 * Errors share one envelope: { error: { type, code, message } }. Some CDN /
 * gateway failures are HTML or plain text, so never dump a whole error page
 * into the UI — fall back to a short status message instead.
 */

export function upstreamErrorMessage(text, status) {
  const fallback = `SenseNova returned HTTP ${status}.`;
  const raw = String(text || "").trim();
  if (!raw) return fallback;

  try {
    const data = JSON.parse(raw);
    const err = data?.error;
    const message =
      (typeof err === "string" && err) ||
      err?.message ||
      data?.message ||
      data?.msg ||
      data?.detail ||
      "";
    if (!message) return fallback;
    const requestId = data?.request_id || err?.request_id || "";
    const clean = String(message).replace(/\s+/g, " ").trim().slice(0, 500);
    return requestId ? `${clean} (request id: ${requestId})` : clean;
  } catch {
    /* Plain-text errors are useful only when short and not an HTML page. */
    if (raw.length <= 300 && !raw.startsWith("<")) return raw;
    return fallback;
  }
}
