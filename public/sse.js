/* Reads one generation response.
 *
 * Fast jobs come back as ordinary JSON. Long jobs switch to Server-Sent
 * Events once they pass the proxy window; comments (": ping") are ignored and
 * the single "data:" frame carries the complete result JSON.
 *
 * Exposed as window.readGenerationResult because app.js is a classic script.
 */
(function () {
  async function readGenerationResult(res) {
    const type = res.headers.get("content-type") || "";
    if (!type.includes("text/event-stream") || !res.body) {
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
      return data;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let payload = "";
    let sawData = false;
    const consume = (block) => {
      for (const line of block.split("\n")) {
        if (!line.startsWith("data:")) continue;
        sawData = true;
        payload += line.slice(5).replace(/^ /, "") + "\n";
      }
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n\n")) !== -1) {
        consume(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 2);
      }
    }
    buffer += decoder.decode();
    if (buffer) consume(buffer);
    if (!sawData) throw new Error("The server stream ended without a result.");
    return JSON.parse(payload);
  }

  window.readGenerationResult = readGenerationResult;
})();
