/* DEFENX pixel-region worker client. */
(() => {
  "use strict";
  let worker = null, sequence = 0;
  const pending = new Map();
  const WORKER_TIMEOUT_MS = 2500;

  const stopWorker = error => {
    if (worker) {
      worker.terminate();
      worker = null;
    }
    pending.forEach(task => {
      clearTimeout(task.timeout);
      task.reject(error);
    });
    pending.clear();
  };

  try {
    if (typeof Worker === "function") {
      worker = new Worker("/vision-pixel.worker.js");
      worker.onmessage = event => {
        const message = event.data || {}, task = pending.get(message.id);
        if (!task) return;
        pending.delete(message.id);
        clearTimeout(task.timeout);
        if (message.error) task.reject(new Error(message.error));
        else task.resolve(Array.isArray(message.results) ? message.results : []);
      };
      worker.onerror = () => stopWorker(new Error("Pixel worker failed"));
      worker.onmessageerror = () => stopWorker(new Error("Pixel worker message could not be decoded"));
    }
  } catch (_) {
    worker = null;
  }

  const fallback = (frame, boxes, core) => boxes.map(box => ({
    index: box.index,
    border: core.borderScore(frame.img, box.bbox),
    graphic: core.graphicScore(frame.img, box.bbox)
  }));

  window.DEFENX_PIXEL_ANALYZER = (frame, detections, core) => {
    const boxes = detections.map((det, index) => ({
      index, bbox: det.bbox.map(value => value * frame.scale)
    }));
    if (!boxes.length) return Promise.resolve([]);
    if (!worker) return Promise.resolve(fallback(frame, boxes, core));

    const id = ++sequence, copy = new Uint8ClampedArray(frame.img.data);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        const task = pending.get(id);
        if (!task) return;
        pending.delete(id);
        stopWorker(new Error("Pixel worker timed out"));
      }, WORKER_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timeout });
      try {
        worker.postMessage({
          type: "analyze-pixels", id, width: frame.img.width,
          height: frame.img.height, pixels: copy.buffer, boxes
        }, [copy.buffer]);
      } catch (error) {
        const task = pending.get(id);
        if (task) {
          pending.delete(id);
          clearTimeout(task.timeout);
        }
        reject(error);
      }
    }).catch(() => fallback(frame, boxes, core));
  };
})();
