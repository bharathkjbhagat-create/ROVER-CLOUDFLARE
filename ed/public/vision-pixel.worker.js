/* DEFENX pixel-analysis worker.
 * Runs CPU-heavy frame-region heuristics away from the dashboard main thread.
 * It does not perform identity recognition or make authentication decisions.
 */
"use strict";
importScripts("/vision-core.js");

const core = self.DEFENX_VISION_CORE;
if (!core) throw new Error("DEFENX vision core failed to load");

self.onmessage = event => {
  const message = event.data || {};
  if (message.type !== "analyze-pixels") return;
  try {
    const pixels = new Uint8ClampedArray(message.pixels);
    const image = { data: pixels, width: message.width, height: message.height };
    const results = (message.boxes || []).map(box => ({
      index: box.index,
      border: core.borderScore(image, box.bbox),
      graphic: core.graphicScore(image, box.bbox)
    }));
    self.postMessage({ id: message.id, results });
  } catch (error) {
    self.postMessage({
      id: message.id,
      error: String(error && error.message || error)
    });
  }
};
