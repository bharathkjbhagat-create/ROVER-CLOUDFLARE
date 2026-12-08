/* DEFENX fleet & autonomy panel. Everything displayed comes from /api/fleet/state (authenticated device
 * heartbeats). Missing data is shown as unavailable - never invented. Arrival is shown only when the
 * rover itself reports RTB_ARRIVED. Uses textContent only (no innerHTML with server data). */
(() => {
  "use strict";
  // "/demo" and ?demo=1 are the read-only simulation views; authenticated dashboard runs at / and /index.html.
  const demo = location.pathname === "/demo" || new URLSearchParams(location.search).get("demo") === "1";
  const mount = document.getElementById("fleetMount");
  if (!mount || demo) { if (mount) mount.hidden = true; return; }
  const $ = (t, props, kids) => { const e = document.createElement(t); Object.assign(e, props || {}); (kids || []).forEach(k => e.appendChild(k)); return e; };
  let data = null, fails = 0, pollTimer = null, me = null, primary = "ROVER-01", busy = false;
  const FLEET_CMDS = new Set(["FORWARD", "REVERSE", "LEFT", "RIGHT", "STOP", "EMERGENCY_STOP", "RESET_ESTOP", "RETURN_TO_BASE", "CANCEL_RETURN"]);

  const conn = $("span", { className: "fleetConn", textContent: "FLEET SYNC" }); conn.dataset.s = "connecting";
  const banner = $("div", { className: "fleetBanner" });
  const cells = {}; const grid = $("div", { className: "fleetGrid fleetPrimaryGrid" });
  ["STATE", "AUTONOMY"].forEach(k => {
    const b = $("b", { textContent: "—" }); cells[k] = b; grid.appendChild($("div", {}, [$("span", { textContent: k }), b]));
  });
  const msg = $("div", { className: "fleetBanner", id: "fleetMsg" });
  const actions = $("div", { className: "fleetActions" });
  const btn = (label, cls, fn) => { const b = $("button", { type: "button", textContent: label, className: cls || "" }); b.addEventListener("click", async () => { b.disabled = true; try { await fn(); } finally { b.disabled = false; } }); return b; };
  mount.className = "card fleetCard"; mount.id = "fleetSection";
  mount.append($("div", { className: "cardHeader" }, [$("b", { textContent: "FLEET & AUTONOMY" }), conn]), banner, grid, msg, actions);

  async function api(path, opts) {
    const r = await fetch(path, Object.assign({ credentials: "same-origin", cache: "no-store" }, opts || {}, opts && opts.body ? { headers: { "Content-Type": "application/json" } } : {}));
    let j = {}; try { j = await r.json(); } catch (_) {}
    return { r, j };
  }
  const rover = () => data && data.devices.find(d => d.id === primary);
  const active = () => !!(data && data.enabled && rover());
  function say(text, tone) { msg.textContent = text; msg.dataset.t = tone || "warn"; msg.classList.toggle("show", !!text); }
  async function command(cmd) {
    cmd = String(cmd).toUpperCase(); if (!FLEET_CMDS.has(cmd)) return { ok: false, message: "Unsupported fleet command" };
    try {
      const { r, j } = await api("/api/fleet/command", { method: "POST", body: JSON.stringify({ device_id: primary, command: cmd }) });
      if (!r.ok) { const m = (j.reasons && j.reasons.length) ? j.reasons.join("; ") : (j.error || "refused"); say(cmd + " refused: " + m, "bad"); return { ok: false, message: m }; }
      say(cmd + " sent - waiting for rover acknowledgement", "warn"); poll(true); return { ok: true };
    } catch (_) { say("Command not sent: server unreachable", "bad"); return { ok: false, message: "server unreachable" }; }
  }
  async function saveBase(lat, lon) {
    const { r, j } = await api("/api/fleet/base", { method: "POST", body: JSON.stringify({ lat, lon }) });
    say(r.ok ? "Base saved on server" : "Base not saved: " + (j.error || r.status), r.ok ? "ok" : "bad"); poll(true); return r.ok;
  }
  let baseConfirmUntil = 0, resetConfirmUntil = 0;
  async function saveBaseFromRover() {
    const s = rover() && rover().status;
    if (!s || !s.gps_valid || s.accuracy_m === undefined || s.accuracy_m > 15) { say("Cannot save base: rover has no valid, accurate GPS fix right now", "bad"); return; }
    const now = Date.now();
    if (now > baseConfirmUntil) {
      baseConfirmUntil = now + 5000;
      if (baseBtn) baseBtn.textContent = "CONFIRM SAVE BASE?";
      say("Click CONFIRM SAVE BASE? within 5 seconds to save the rover's current GPS position as base.", "warn");
      setTimeout(() => { if (Date.now() >= baseConfirmUntil && baseBtn) baseBtn.textContent = "SAVE BASE = ROVER GPS"; }, 5100);
      return;
    }
    baseConfirmUntil = 0;
    if (baseBtn) baseBtn.textContent = "SAVE BASE = ROVER GPS";
    await saveBase(s.lat, s.lon);
  }
  async function returnToBase() {
    const res = await command("RETURN_TO_BASE");
    return res;
  }
  const setTxt = (el, val) => { const s = String(val ?? ""); if (el && el.textContent !== s) el.textContent = s; };
  const setAttr = (el, k, val) => { const s = String(val ?? ""); if (el && el.dataset[k] !== s) el.dataset[k] = s; };
  const set = (k, text, tone) => { setTxt(cells[k], text); setAttr(cells[k], "t", tone || ""); };
  function updateMyDeviceMetrics(s) {
    const obstacle = document.getElementById("obstacleDistanceValue");
    const queue = document.getElementById("offlineQueueValue");
    const front = s && s.obstacle && s.obstacle.front;
    setTxt(obstacle, front && front.valid && Number.isFinite(Number(front.cm))
      ? Math.round(Number(front.cm)) + " cm" : "Not available");
    setTxt(queue, s && Number.isInteger(s.pending_events)
      ? String(s.pending_events) + " pending event(s)" : "Not available");
  }
  function updateReturnBaseStatus(s) {
    const el = document.getElementById("returnBaseStatus");
    if (!el) return;
    const fsm = s && typeof s.fsm === "string" ? s.fsm : "";
    if (fsm === "RTB_ARRIVED") {
      setTxt(el, "ARRIVED · DEVICE CONFIRMED");
      return;
    }
    if (/^RTB/.test(fsm)) {
      const distance = s && s.rtb && Number.isFinite(Number(s.rtb.distance_m))
        ? " · " + Math.round(Number(s.rtb.distance_m)) + " m" : "";
      setTxt(el, "RETURN-TO-BASE ACTIVE" + distance);
      return;
    }
    if (/FAILED|PAUSED/.test(fsm)) {
      setTxt(el, "STOPPED · " + (s.fsm_reason || fsm).replace(/_/g, " "));
      return;
    }
    const base = data && data.base;
    setTxt(el, base && Number.isFinite(Number(base.lat)) && Number.isFinite(Number(base.lon))
      ? "BASE SAVED ON SERVER · " + Number(base.lat).toFixed(5) + ", " + Number(base.lon).toFixed(5)
      : "BASE NOT SET");
  }
  function render() {
    const r = rover(), s = r && r.status;
    updateMyDeviceMetrics(s);
    updateReturnBaseStatus(s);
    if (!data.enabled) {
      if (banner.className !== "fleetBanner show") banner.className = "fleetBanner show";
      setAttr(banner, "t", "warn");
      setTxt(banner, "Fleet service not configured: set FLEET_MASTER_SECRET on the server.");
    } else if (!r) {
      if (banner.className !== "fleetBanner show") banner.className = "fleetBanner show";
      setAttr(banner, "t", "warn");
      setTxt(banner, "No rover registered as " + primary + ". Use the DEVICES control to register it.");
    } else {
      if (banner.className !== "fleetBanner") banner.className = "fleetBanner";
    }
    if (!r || !s) { set("STATE", r ? "NO DATA YET" : "—", "warn"); set("AUTONOMY", "NOT AVAILABLE", "warn"); actionsState(false); return; }
    const online = r.online, fsm = s.fsm || "UNKNOWN";
    set("STATE", s.estop ? "EMERGENCY STOP" : fsm.replace(/_/g, " "), s.estop || /FAILED|PAUSED/.test(fsm) ? "bad" : (/RTB/.test(fsm) ? "warn" : "ok"));
    set("AUTONOMY", s.offline_autonomy ? "OFFLINE AUTONOMY" : (s.caps && s.caps.autonomous_navigation === true ? "AVAILABLE" : "NOT CONFIRMED"), s.offline_autonomy ? "warn" : (s.caps && s.caps.autonomous_navigation === true ? "ok" : "warn"));
    actionsState(online);
  }
  let baseBtn, cancelBtn, resetBtn, estopBtn; // RETURN TO BASE lives only on the Return card (#returnToBaseBtn); a second button here duplicated it
  function buildActions() {
    estopBtn = btn("■ EMERGENCY STOP", "estop", () => command("EMERGENCY_STOP"));
    resetBtn = btn("RESET E-STOP", "", async () => {
      const now = Date.now();
      if (now > resetConfirmUntil) {
        resetConfirmUntil = now + 5000;
        resetBtn.textContent = "CONFIRM RESET E-STOP?";
        say("Click CONFIRM RESET E-STOP? within 5 seconds. The rover stays stopped until given a new command.", "warn");
        setTimeout(() => { if (Date.now() >= resetConfirmUntil && resetBtn) resetBtn.textContent = "RESET E-STOP"; }, 5100);
        return;
      }
      resetConfirmUntil = 0;
      resetBtn.textContent = "RESET E-STOP";
      await command("RESET_ESTOP");
    });
    baseBtn = btn("SAVE BASE = ROVER GPS", "", saveBaseFromRover);
    cancelBtn = btn("CANCEL RETURN", "", () => command("CANCEL_RETURN"));
    actions.append(estopBtn, resetBtn, cancelBtn, baseBtn);
  }
  function actionsState(online) {
    const canControl = !!(me && (me.role === "admin" || me.can_control !== false));
    if (estopBtn.disabled !== false) estopBtn.disabled = false; /* E-STOP is never disabled; server queues it even offline */
    const admin = me && me.role === "admin";
    const adminDis = !admin || !online;
    if (resetBtn.disabled !== adminDis) resetBtn.disabled = adminDis;
    if (baseBtn.disabled !== adminDis) baseBtn.disabled = adminDis;
    const cancelDis = !canControl || !online;
    if (cancelBtn.disabled !== cancelDis) cancelBtn.disabled = cancelDis;
  }
  async function poll(now) {
    if (busy && !now) return; busy = true; clearTimeout(pollTimer);
    try {
      const { r, j } = await api("/api/fleet/state");
      if (!r.ok) throw new Error("http " + r.status);
      data = j; primary = j.primary || primary; fails = 0; setAttr(conn, "s", "online"); setTxt(conn, "SYNCED"); render();
    } catch (_) { fails++; setAttr(conn, "s", fails > 2 ? "offline" : "reconnecting"); setTxt(conn, fails > 2 ? "API OFFLINE" : "RECONNECTING"); }
    busy = false; pollTimer = setTimeout(poll, document.hidden ? 10000 : 4000);
  }
  buildActions();
  fetch("/api/me", { credentials: "same-origin" }).then(r => r.json()).then(j => { me = j.user || j; actionsState(false); poll(true); }).catch(() => poll(true));
  window.DEFENX_FLEET = { active, command, returnToBase, saveBase, get primary() { return primary; } };
})();

