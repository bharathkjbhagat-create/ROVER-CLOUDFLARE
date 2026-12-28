/* DEFENX fleet & autonomy panel. Everything displayed comes from /api/fleet/state (authenticated device
 * heartbeats). Missing data is shown as unavailable - never invented. Arrival is shown only when the
 * rover itself reports RTB_ARRIVED. Uses textContent only (no innerHTML with server data). */
(() => {
  "use strict";
  // "/demo" and ?demo=1 are the read-only simulation views; authenticated dashboard runs at / and /index.html.
  const demo = location.pathname === "/demo" || new URLSearchParams(location.search).get("demo") === "1";
  const mount = document.getElementById("fleetMount");
  const deviceProvisioningMount = document.getElementById("deviceProvisioningMount");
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
  // Admin-only one-time device provisioning. Secrets remain in memory and are never persisted.
  let deviceAdmin, secretPanel, secretValue, deviceAdminMessage;
  function deviceSay(text, tone) {
    if (!deviceAdminMessage) return;
    deviceAdminMessage.textContent = text;
    deviceAdminMessage.dataset.t = tone || "warn";
    deviceAdminMessage.classList.toggle("show", !!text);
  }
  function showProvisioningSecret(secret, deviceId) {
    secretPanel.hidden = false;
    secretPanel.replaceChildren();
    const heading = $("b", { textContent: "ONE-TIME DEVICE SECRET · " + deviceId });
    const warning = $("p", { textContent: "Copy this now. It will not be shown again. Rotating the key immediately invalidates the previous firmware secret." });
    const value = $("input", { type: "text", readOnly: true, value: secret, autocomplete: "off", spellcheck: false });
    value.setAttribute("aria-label", "One-time device secret");
    const copy = $("button", { type: "button", textContent: "COPY SECRET" });
    copy.addEventListener("click", async () => {
      try {
        if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(secret);
        else { value.focus(); value.select(); if (!document.execCommand("copy")) throw new Error("copy unavailable"); }
        deviceSay("Device secret copied. Store it securely and put it in the ESP32 local config.h.", "ok");
      } catch (_) { value.focus(); value.select(); deviceSay("Select and copy the secret manually. Do not share it.", "warn"); }
    });
    const setup = $("p", { textContent: "Next: copy the local config template, paste this secret into DEVICE_SECRET, add your Wi-Fi and trusted TLS CA, then compile and flash. TLS checks stay enabled." });
    const configCopy = $("button", { type: "button", textContent: "COPY DEVICE SETTINGS" });
    configCopy.addEventListener("click", async () => {
      const snippet = '#define DEVICE_ID ' + JSON.stringify(deviceId) + '\n#define DEVICE_SECRET ' + JSON.stringify(secret) + '\n#define DEFENX_HOST "defenx.bharathkj2906.workers.dev"\n#define DEFENX_PORT 443\n#define DEFENX_USE_TLS 1';
      try {
        if (!navigator.clipboard || !window.isSecureContext) throw new Error("clipboard unavailable");
        await navigator.clipboard.writeText(snippet);
        deviceSay("Device settings copied. Paste into your local config.h, then add Wi-Fi and TLS_ROOT_CA.", "ok");
      } catch (_) { deviceSay("Use COPY SECRET, then paste DEVICE_ID, DEVICE_SECRET, and host into local config.h. Add Wi-Fi and TLS_ROOT_CA there.", "warn"); }
    });
    const guide = $("a", { textContent: "Open ESP32 setup guide", href: "https://github.com/bharathkjbhagat-create/ROVER-CLOUDFLARE/blob/main/firmware/esp32_rover/BUILDING.md", target: "_blank", rel: "noopener noreferrer" });
    secretPanel.append(heading, warning, value, copy, configCopy, setup, guide);
  }
  function buildDeviceAdmin() {
    if (!deviceProvisioningMount) return;
    deviceAdmin = $("section", { className: "fleetDeviceAdmin" });
    const heading = $("b", { textContent: "ESP32 DEVICE PROVISIONING" });
    const help = $("p", { textContent: "1. Register a rover ID. 2. Copy its one-time key into local config.h. 3. Add Wi-Fi and trusted TLS CA, then flash the ESP32. Secrets are never saved in this browser." });
    const id = $("input", { type: "text", value: "ROVER-01", maxLength: 40, placeholder: "ROVER-01", autocomplete: "off" });
    id.setAttribute("aria-label", "Device ID");
    const name = $("input", { type: "text", value: "DEFENX Rover 01", maxLength: 80, placeholder: "Device name", autocomplete: "off" });
    name.setAttribute("aria-label", "Device name");
    const role = $("select", {});
    [["rover", "Rover"], ["phone", "Phone"]].forEach(([v, label]) => role.appendChild($("option", { value: v, textContent: label })));
    role.setAttribute("aria-label", "Device role");
    const register = $("button", { type: "button", textContent: "REGISTER DEVICE" });
    register.addEventListener("click", async () => {
      const deviceId = id.value.trim().toUpperCase();
      if (!/^[A-Z0-9][A-Z0-9_-]{2,39}$/.test(deviceId)) { deviceSay("Use a valid device ID (3–40 letters, numbers, _ or -).", "bad"); return; }
      register.disabled = true;
      try {
        const { r, j } = await api("/api/fleet/devices", { method: "POST", body: JSON.stringify({ id: deviceId, name: name.value.trim() || deviceId, role: role.value }) });
        if (!r.ok) throw new Error(j.error || "Registration failed (" + r.status + ")");
        showProvisioningSecret(j.secret, deviceId);
        deviceSay("Device registered. Copy the one-time secret below and provision the ESP32.", "ok");
        await poll(true);
      } catch (e) { deviceSay(e.message || "Device registration failed.", "bad"); }
      finally { register.disabled = false; }
    });
    deviceAdminMessage = $("div", { className: "fleetBanner", id: "deviceProvisioningMessage", role: "status" });
    const list = $("div", { className: "fleetDeviceAdminList" });
    secretPanel = $("div", { className: "fleetSecret fleetSecretPanel" }); secretPanel.hidden = true;
    deviceAdmin.append(heading, help, id, name, role, register, deviceAdminMessage, list, secretPanel);
    deviceProvisioningMount.replaceChildren(deviceAdmin);
    deviceAdmin.refresh = () => {
      list.replaceChildren();
      const devices = data && Array.isArray(data.devices) ? data.devices : [];
      if (!devices.length) { list.appendChild($("small", { textContent: "No ESP32 / fleet HMAC keys provisioned yet." })); return; }
      devices.forEach(d => {
        const item = $("div", { className: "fleetDev" });
        const details = $("span", { textContent: d.id + " · " + (d.role || "device") + " · " + (d.online ? "ONLINE" : "OFFLINE") + " · key v" + (d.key_version || 1) });
        const rotate = $("button", { type: "button", textContent: "ROTATE KEY" });
        rotate.addEventListener("click", async () => {
          if (!window.confirm("Rotate " + d.id + " key? Its currently installed secret will stop working immediately.")) return;
          rotate.disabled = true;
          try {
            const { r, j } = await api("/api/fleet/devices/" + encodeURIComponent(d.id) + "/rotate", { method: "POST", body: "{}" });
            if (!r.ok) throw new Error(j.error || "Key rotation failed (" + r.status + ")");
            showProvisioningSecret(j.secret, d.id);
            deviceSay("Key rotated. Update the ESP32 local config.h with the new secret before reconnecting.", "warn");
            await poll(true);
          } catch (e) { deviceSay(e.message || "Key rotation failed.", "bad"); }
          finally { rotate.disabled = false; }
        });
        const revoke = $("button", { type: "button", textContent: "REVOKE" });
        revoke.addEventListener("click", async () => {
          if (!window.confirm("Revoke " + d.id + "? This permanently blocks its current key.")) return;
          revoke.disabled = true;
          try {
            const { r, j } = await api("/api/fleet/devices/" + encodeURIComponent(d.id), { method: "DELETE" });
            if (!r.ok) throw new Error(j.error || "Device revoke failed.");
            deviceSay(d.id + " revoked.", "warn"); await poll(true);
          } catch (e) { deviceSay(e.message || "Device revoke failed.", "bad"); }
          finally { revoke.disabled = false; }
        });
        item.append(details, rotate, revoke); list.appendChild(item);
      });
    };
  }
  async function poll(now) {
    if (window.__defenxAuthRedirectHold) return;
    if (busy && !now) return; busy = true; clearTimeout(pollTimer);
    try {
      const { r, j } = await api("/api/fleet/state");
      if (!r.ok) throw new Error("http " + r.status);
      data = j; primary = j.primary || primary; fails = 0; setAttr(conn, "s", "online"); setTxt(conn, "SYNCED"); render(); if (deviceAdmin && deviceAdmin.refresh) deviceAdmin.refresh();
    } catch (_) { fails++; setAttr(conn, "s", fails > 2 ? "offline" : "reconnecting"); setTxt(conn, fails > 2 ? "API OFFLINE" : "RECONNECTING"); }
    busy = false;
    if (!window.__defenxAuthRedirectHold) {
      pollTimer = setTimeout(poll, document.hidden ? 20000 : 5000);
    }
  }
  buildActions();
  let fleetBooted = false;
  function startFleet(user) {
    if (fleetBooted) return;
    fleetBooted = true;
    me = user || null;
    actionsState(false);
    if (me && me.role === "admin") buildDeviceAdmin();
    poll(true);
  }
  const existingUser = window.__defenxAppBridge && window.__defenxAppBridge.getMe && window.__defenxAppBridge.getMe();
  if (existingUser) {
    startFleet(existingUser);
  } else {
    window.addEventListener("defenx-bootstrapped", ev => startFleet(ev && ev.detail), { once: true });
    setTimeout(() => {
      if (fleetBooted || window.__defenxAuthRedirectHold) return;
      const cur = window.__defenxAppBridge && window.__defenxAppBridge.getMe && window.__defenxAppBridge.getMe();
      if (cur) return startFleet(cur);
      fetch("/api/me", { credentials: "same-origin" }).then(r => r.json()).then(j => {
        startFleet(j.user || j);
      }).catch(() => {
        if (!window.__defenxAuthRedirectHold) startFleet(null);
      });
    }, 2500);
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && fleetBooted && !busy && !window.__defenxAuthRedirectHold) poll(true);
  });
  window.DEFENX_FLEET = { active, command, returnToBase, saveBase, get primary() { return primary; } };
})();
