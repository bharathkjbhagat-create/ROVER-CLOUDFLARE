/* DEFENX pixel-region worker client. */
(() => {
  "use strict";
  let worker = null, sequence = 0;
  const pending = new Map();
  try {
    if (typeof Worker === "function") {
      worker = new Worker("/vision-pixel.worker.js");
      worker.onmessage = event => {
        const message = event.data || {}, task = pending.get(message.id);
        if (!task) return;
        pending.delete(message.id);
        if (message.error) task.reject(new Error(message.error));
        else task.resolve(message.results || []);
      };
      worker.onerror = () => {
        pending.forEach(task => task.reject(new Error("Pixel worker failed")));
        pending.clear();
        worker.terminate();
        worker = null;
      };
    }
  } catch (_) { worker = null; }

  const fallback = (frame, boxes, core) => boxes.map(box => ({
    index: box.index,
    border: core.borderScore(frame.img, box.bbox),
    graphic: core.graphicScore(frame.img, box.bbox)
  }));

  window.DEFENX_PIXEL_ANALYZER = (frame, detections, core) => {
    const boxes = detections.map((det, index) => ({
      index, bbox: det.bbox.map(value => value * frame.scale)
    }));
    if (!worker || !boxes.length) return Promise.resolve(fallback(frame, boxes, core));
    const id = ++sequence, copy = new Uint8ClampedArray(frame.img.data);
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      try {
        worker.postMessage({
          type: "analyze-pixels", id, width: frame.img.width,
          height: frame.img.height, pixels: copy.buffer, boxes
        }, [copy.buffer]);
      } catch (error) {
        pending.delete(id);
        reject(error);
      }
    }).catch(() => fallback(frame, boxes, core));
  };
})();
