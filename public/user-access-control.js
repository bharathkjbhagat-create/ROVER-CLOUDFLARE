(() => {
  "use strict";

  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? "").replace(/[&<>"']/g, m => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[m]));
  const bridge = () => window.__defenxAppBridge || {};
  const api = (url, opt) => (bridge().api ? bridge().api(url, opt) : fetch(url, { credentials: "same-origin", cache: "no-store", ...(opt || {}) }));
  const setText = (id, text) => { const el = $(id); if (el) el.textContent = text; };

  let lastUsersList = [];
  let selectedUserId = "";
  let cachedAuditLogs = [];
  let auditFilterMode = "ALL";
  let auditFilterUser = "";
  let auditExtraHooked = false;
  let userActivityTimer = null;

  function eyeSvg(visible) {
    return visible
      ? '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M17.94 17.94A10.94 10.94 0 0 1 12 20C5 20 1 12 1 12a21.8 21.8 0 0 1 5.06-6.94"/><path d="M9.9 4.24A10.9 10.9 0 0 1 12 4c7 0 11 8 11 8a21.8 21.8 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>'
      : '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';
  }

  function attachPasswordToggle(input) {
    if (!input || input.dataset.pwEyeAttached === "1") return;
    input.dataset.pwEyeAttached = "1";
    const wrap = document.createElement("div");
    wrap.className = "defenxPwWrap";
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "defenxPwEye";
    btn.setAttribute("aria-label", "Show password");
    btn.setAttribute("aria-pressed", "false");
    btn.innerHTML = eyeSvg(false);
    btn.addEventListener("click", () => {
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      btn.setAttribute("aria-label", show ? "Hide password" : "Show password");
      btn.setAttribute("aria-pressed", String(show));
      btn.innerHTML = eyeSvg(show);
    });
    wrap.appendChild(btn);
  }

  function attachPasswordTogglesDeep(root) {
    (root || document).querySelectorAll('input[type="password"]').forEach(attachPasswordToggle);
  }

  function observeModalPasswords() {
    if (!window.MutationObserver) return;
    const obs = new MutationObserver(muts => {
      muts.forEach(m => m.addedNodes.forEach(n => {
        if (n.nodeType === 1) attachPasswordTogglesDeep(n);
      }));
    });
    obs.observe(document.body, { childList: true, subtree: true });
  }

  function ensureTopAdminButton() {
    const actions = document.querySelector(".topActions");
    if (!actions || $("adminBtn")) return;
    const logoutBtn = $("logoutBtn");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = "adminBtn";
    btn.className = "hidden utilityTop adminPanelTopBtn";
    btn.textContent = "ADMIN PANEL";
    btn.title = "Open DEFENX User Management & Audit Control Panel";
    btn.addEventListener("click", async () => {
      const b = bridge();
      $("adminModal")?.classList.remove("hidden");
      $("usersTab")?.classList.remove("hidden");
      $("auditTab")?.classList.add("hidden");
      $("faceTab")?.classList.add("hidden");
      await loadUsersPanel();
      if (b.loadAudit) await b.loadAudit();
    });
    if (logoutBtn) actions.insertBefore(btn, logoutBtn);
    else actions.appendChild(btn);
  }

  function ensureEmergencyStopControls() {
    const panel = $("controlPanel");
    if (!panel || $("emergencyStopBtn")) return;
    const drivePad = panel.querySelector(".drivePad");
    const row = document.createElement("div");
    row.className = "emergencyControlRow";
    row.innerHTML =
      '<button type="button" id="emergencyStopBtn" class="control emergencyStopBtn" data-cmd="EMERGENCY_STOP">' +
      '<span>⚠ EMERGENCY STOP</span></button>' +
      '<button type="button" id="resetEstopBtn" class="resetEstopBtn hidden">↺ RESET E-STOP</button>';
    if (drivePad) drivePad.insertAdjacentElement("afterend", row);
    else panel.appendChild(row);
    $("emergencyStopBtn")?.addEventListener("click", () => bridge().sendCommand?.("EMERGENCY_STOP"));
    $("resetEstopBtn")?.addEventListener("click", () => bridge().sendCommand?.("RESET_ESTOP"));
  }

  function enhanceProfileModal() {
    const modal = $("profileModal");
    const pass = $("profilePassword");
    const saveBtn = $("saveProfileBtn");
    if (!modal || !pass || !saveBtn || $("profileCurrentPassword")) return;

    const infoCard = document.createElement("div");
    infoCard.id = "profileAccountMeta";
    infoCard.className = "profileAccountMeta";
    const userLabel = modal.querySelector("label");
    if (userLabel) modal.querySelector(".modalbox").insertBefore(infoCard, userLabel);

    const curLabel = document.createElement("label");
    curLabel.textContent = "CURRENT PASSWORD ";
    const curSpan = document.createElement("span");
    curSpan.className = "muted";
    curSpan.textContent = "(required when changing password)";
    curLabel.appendChild(curSpan);

    const curInput = document.createElement("input");
    curInput.id = "profileCurrentPassword";
    curInput.type = "password";
    curInput.autocomplete = "current-password";
    curInput.placeholder = "Enter current password";

    const confLabel = document.createElement("label");
    confLabel.textContent = "CONFIRM NEW PASSWORD";
    const confInput = document.createElement("input");
    confInput.id = "profileConfirmPassword";
    confInput.type = "password";
    confInput.autocomplete = "new-password";
    confInput.placeholder = "Re-enter new password (min 10 chars)";

    const passLabel = pass.previousElementSibling;
    if (passLabel) passLabel.parentNode.insertBefore(curLabel, passLabel);
    if (passLabel) passLabel.parentNode.insertBefore(curInput, passLabel);
    modal.querySelector(".modalbox").insertBefore(confLabel, saveBtn);
    modal.querySelector(".modalbox").insertBefore(confInput, saveBtn);
    attachPasswordTogglesDeep(modal);
  }

  function enhanceAdminUserModal() {
    const usersTab = $("usersTab");
    if (!usersTab || $("userInspectorCard")) return;
    const userTable = $("userTable");
    const inspector = document.createElement("section");
    inspector.id = "userInspectorCard";
    inspector.className = "userInspectorCard";
    inspector.innerHTML =
      '<div class="inspectorHeader">' +
        '<div><b>USER PERMISSIONS &amp; ACCESS CONTROL</b><small>Changes take effect immediately on DB &amp; live sessions</small></div>' +
        '<select id="adminUserSelect" aria-label="Select user account"></select>' +
      '</div>' +
      '<div id="inspectorBody" class="inspectorBody"><div class="empty">Loading user accounts…</div></div>';
    if (userTable) usersTab.insertBefore(inspector, userTable);

    // Replace ADD USER checkboxes with full granular permissions & user-only role notice.
    const roleSelect = $("newRole");
    if (roleSelect) {
      roleSelect.innerHTML = '<option value="user">STANDARD USER</option>';
      roleSelect.value = "user";
    }
    const checks = usersTab.querySelector(".checks");
    if (checks && !$("newCamera")) {
      checks.innerHTML =
        '<label><input id="newControl" type="checkbox" checked> Rover control</label>' +
        '<label><input id="newCamera" type="checkbox" checked> Live camera</label>' +
        '<label><input id="newGps" type="checkbox" checked> GPS access</label>' +
        '<label><input id="newDevices" type="checkbox" checked> My Devices</label>' +
        '<label><input id="newActivity" type="checkbox" checked> Recent activity</label>' +
        '<label><input id="newMustChange" type="checkbox" checked> Require password change on first login</label>';
    }
    const hiddenLegacy = document.createElement("input");
    hiddenLegacy.type = "checkbox";
    hiddenLegacy.id = "newManage";
    hiddenLegacy.hidden = true;
    hiddenLegacy.checked = false;
    if (checks && !$("newManage")) checks.appendChild(hiddenLegacy);
    attachPasswordTogglesDeep(usersTab);

    // Wire Admin Tab switching cleanly including Face Tab.
    $("faceTabBtn")?.addEventListener("click", () => {
      $("usersTab")?.classList.add("hidden");
      $("auditTab")?.classList.add("hidden");
      $("faceTab")?.classList.remove("hidden");
    });
    $("usersTabBtn")?.addEventListener("click", () => {
      $("faceTab")?.classList.add("hidden");
      $("auditTab")?.classList.add("hidden");
      $("usersTab")?.classList.remove("hidden");
    });
    $("auditTabBtn")?.addEventListener("click", () => {
      $("faceTab")?.classList.add("hidden");
      $("usersTab")?.classList.add("hidden");
      $("auditTab")?.classList.remove("hidden");
    });

    // Wire Create User button override safely (detach old listener by clone if needed).
    const oldCreateBtn = $("createUserBtn");
    if (oldCreateBtn && oldCreateBtn.dataset.rbacBound !== "1") {
      const cloned = oldCreateBtn.cloneNode(true);
      cloned.dataset.rbacBound = "1";
      oldCreateBtn.replaceWith(cloned);
      cloned.addEventListener("click", submitCreateUser);
    }

    // Wire Save Profile button cleanly.
    const oldSaveBtn = $("saveProfileBtn");
    if (oldSaveBtn && oldSaveBtn.dataset.rbacBound !== "1") {
      const cloned = oldSaveBtn.cloneNode(true);
      cloned.dataset.rbacBound = "1";
      oldSaveBtn.replaceWith(cloned);
      cloned.addEventListener("click", submitProfileUpdate);
    }

    // Enhance Audit Tab with filter controls and full CSV export.
    const auditTools = $("detectionAuditTools");
    if (auditTools && !$("auditFilterBar")) {
      const bar = document.createElement("div");
      bar.id = "auditFilterBar";
      bar.className = "auditFilterBar";
      bar.innerHTML =
        '<select id="auditCategoryFilter" aria-label="Filter audit logs">' +
          '<option value="ALL">All Events (Logins, Changes, Commands, Alerts)</option>' +
          '<option value="AUTH">Logins, Logouts &amp; Failed Logins</option>' +
          '<option value="FAILED">Failed Login Attempts Only</option>' +
          '<option value="ADMIN">Admin &amp; Permission Changes</option>' +
          '<option value="ROVER">Rover Commands &amp; Modes</option>' +
        '</select>' +
        '<input id="auditUserSearch" type="search" placeholder="Filter by username…">' +
        '<button type="button" id="downloadFullAuditCsvBtn" class="mini">EXPORT FULL AUDIT CSV</button>';
      auditTools.insertAdjacentElement("afterend", bar);
      $("auditCategoryFilter")?.addEventListener("change", e => { auditFilterMode = e.target.value; renderFullAuditTable(); });
      $("auditUserSearch")?.addEventListener("input", e => { auditFilterUser = e.target.value.trim().toUpperCase(); renderFullAuditTable(); });
      $("downloadFullAuditCsvBtn")?.addEventListener("click", downloadAuditCsv);
    }
  }

  function applyUser(user) {
    const body = document.body;
    if (!body) return;
    if (!user) {
      body.classList.remove("defenx-role-admin", "defenx-role-user");
      return;
    }
    const isAdmin = user.role === "admin";
    body.classList.toggle("defenx-role-admin", isAdmin);
    body.classList.toggle("defenx-role-user", !isAdmin);

    const canCam = isAdmin || user.can_camera !== false;
    const canGps = isAdmin || user.can_gps !== false;
    const canCtrl = isAdmin || user.can_control !== false;
    const canDev = isAdmin || user.can_devices !== false;
    const canAct = isAdmin || user.can_activity !== false;

    const prevCam = window.__defenxCanCamera;
    const prevGps = window.__defenxCanGps;
    window.__defenxCanCamera = canCam;
    window.__defenxCanGps = canGps;
    window.__defenxCanControl = canCtrl;
    window.__defenxCanDevices = canDev;
    window.__defenxCanActivity = canAct;

    setText("topRole", isAdmin ? (user.display_name || "Bharath K J") + " · ADMIN" : (user.display_name || user.username) + " · USER");
    const pBtn = $("profileBtn");
    if (pBtn) pBtn.setAttribute("aria-label", isAdmin ? "ADMIN Account" : "My Account & Password");

    // Admin panel & alerts strictly ADMIN only.
    $("adminBtn")?.classList.toggle("hidden", !isAdmin);
    $("alertBtn")?.classList.toggle("hidden", !isAdmin);
    $("deviceBtn")?.classList.toggle("hidden", !isAdmin);
    $("settingsBtn")?.classList.toggle("hidden", !isAdmin);

    // Hide administrative nav & dashboard sections from non-admin accounts.
    [
      '.navItem[data-action="simlab"]',
      '.navItem[href="/face-lab"]',
      '.navItem[data-scroll="eventLogSection"]',
      '.navItem[data-action="users"]',
      '.navItem[data-action="settings"]',
      "#fleetMount", "#fleetSection", ".targetCard",
      "#eventLogSection", "#quickActionsSection", ".safetyStrip"
    ].forEach(sel => {
      document.querySelectorAll(sel).forEach(el => {
        el.hidden = !isAdmin;
        el.setAttribute("aria-hidden", String(!isAdmin));
      });
    });
    if (!isAdmin && $("simLabPage")) {
      $("simLabPage").hidden = true;
      $("simLabPage").setAttribute("aria-hidden", "true");
    }

    // Update Devices sidebar item for standard users vs Admin.
    const devNav = document.querySelector('.navItem[data-action="devices"]');
    if (devNav) {
      devNav.hidden = !isAdmin && !canDev;
      const span = devNav.querySelector("span");
      const iconHtml = span ? span.outerHTML : "<span>▦</span>";
      devNav.innerHTML = iconHtml + (isAdmin ? "Devices" : "My Devices");
    }

    // Update Profile Meta box cleanly.
    const meta = $("profileAccountMeta");
    if (meta) {
      const perms = [
        canCam ? "Camera" : "No Camera",
        canGps ? "GPS" : "No GPS",
        canCtrl ? "Control" : "View Only",
        canDev ? "Devices" : "No Devices",
        canAct ? "Activity" : "No Activity",
      ].join(" • ");
      meta.innerHTML =
        '<div><b>Role:</b> ' + (isAdmin ? "ADMIN (Unrestricted)" : "Standard User") + '</div>' +
        '<div><b>Status:</b> ' + (user.enabled === false ? "Disabled" : "Active") + '</div>' +
        '<div><b>Permissions:</b> ' + esc(perms) + '</div>' +
        (isAdmin ? '<small class="muted">Primary ADMIN credential is configured in Cloudflare Secrets; display name updates save to PostgreSQL.</small>' : "");
    }
    const curInp = $("profileCurrentPassword");
    if (curInp && curInp.previousElementSibling) {
      curInp.hidden = isAdmin;
      curInp.previousElementSibling.hidden = isAdmin;
      if (curInp.parentElement?.classList.contains("defenxPwWrap")) curInp.parentElement.hidden = isAdmin;
    }

    // Enforce camera access immediately.
    ["phoneCameraBtn", "phoneCameraFlipBtn", "camShotBtn", "camRecordBtn", "camFullscreenBtn", "camPlaceholderRetry", "aiVisionToggle", "faceScanToggle"].forEach(id => {
      const el = $(id);
      if (el) el.disabled = !canCam;
    });
    if (!canCam) {
      window.__defenxStopPhoneCamera?.();
      window.__defenxSetCameraPermission?.(false);
      const vid = $("roverRealCamera");
      if (vid) { try { vid.pause?.(); vid.srcObject = null; } catch (_) {} vid.remove(); }
      const ph = $("camPlaceholder"), msg = $("camPlaceholderMsg");
      if (ph && msg) { msg.textContent = "CAMERA ACCESS DISABLED BY ADMIN"; ph.hidden = false; }
      setText("cameraSceneLabel", "CAMERA ACCESS DISABLED BY ADMIN");
      setText("cameraStatus", "Restricted");
    } else if (prevCam === false) {
      window.__defenxSetCameraPermission?.(true);
      bridge().refreshCamera?.();
    }

    // Enforce GPS access immediately.
    ["recenterCrossBtn", "liveTrackBtn", "quickFitBtn"].forEach(id => {
      const el = $(id);
      if (el) el.disabled = !canGps;
    });
    let gpsBanner = $("mapRestrictedBanner");
    if (!canGps) {
      window.__defenxStopPhoneGps?.();
      bridge().clearMapGps?.();
      setText("lat", "RESTRICTED");
      setText("lon", "RESTRICTED");
      setText("mapCoords", "GPS ACCESS DISABLED BY ADMIN");
      setText("gpsHeader", "GPS");
      setText("gpsHeaderSub", "Restricted by ADMIN");
      setText("gpsSignalText", "GPS ACCESS DISABLED BY ADMIN");
      setText("deviceGpsState", "RESTRICTED");
      if (!gpsBanner && $("liveMap")) {
        gpsBanner = document.createElement("div");
        gpsBanner.id = "mapRestrictedBanner";
        gpsBanner.className = "mapRestrictedBanner";
        gpsBanner.textContent = "GPS & Location coordinates are disabled for your account by ADMIN.";
        $("liveMap").querySelector(".mapArea")?.appendChild(gpsBanner);
      }
      if (gpsBanner) gpsBanner.hidden = false;
    } else if (gpsBanner) {
      gpsBanner.hidden = true;
    }

    // Enforce rover movement & Emergency Stop.
    document.querySelectorAll(".control, #emergencyStopBtn, .modeBtn").forEach(btn => {
      btn.disabled = !canCtrl;
    });
    if ($("emergencyStopBtn")) $("emergencyStopBtn").disabled = !canCtrl;
    if (!canCtrl) setText("permissionNotice", "Rover control disabled by ADMIN (View Only)");

    // Enforce My Devices section visibility.
    const devSection = $("deviceSection");
    if (devSection) {
      devSection.hidden = !canDev;
      devSection.setAttribute("aria-hidden", String(!canDev));
    }

    // Enforce Recent Activity visibility & loading.
    const recentCard = document.querySelector(".recentCard");
    if (recentCard) {
      recentCard.hidden = !canAct;
      recentCard.setAttribute("aria-hidden", String(!canAct));
    }
    if (!isAdmin && canAct && !user.must_change_password) {
      refreshRecentActivity();
    } else if (!canAct && userActivityTimer) {
      clearInterval(userActivityTimer);
      userActivityTimer = null;
    }

    // Force Password Change Modal on temporary passwords.
    if (user.must_change_password) showForcePasswordModal(user);
    else $("forcePasswordModal")?.remove();
  }

  function showForcePasswordModal(user) {
    if ($("forcePasswordModal")) return;
    const modal = document.createElement("div");
    modal.id = "forcePasswordModal";
    modal.className = "modal forcePasswordModal";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.innerHTML =
      '<div class="modalbox">' +
        '<div class="modalhead"><b>PASSWORD CHANGE REQUIRED</b></div>' +
        '<p class="forcePwNote">You signed in with a temporary password for <b>' + esc(user.username) + '</b>. You must set a new personal password (10+ characters) before accessing DEFENX.</p>' +
        '<label>CURRENT / TEMPORARY PASSWORD</label>' +
        '<input id="forceCurPw" type="password" autocomplete="current-password" placeholder="Enter temporary password">' +
        '<label>NEW PASSWORD (MIN 10 CHARACTERS)</label>' +
        '<input id="forceNewPw" type="password" autocomplete="new-password" placeholder="Choose a strong new password">' +
        '<label>CONFIRM NEW PASSWORD</label>' +
        '<input id="forceConfPw" type="password" autocomplete="new-password" placeholder="Confirm new password">' +
        '<div id="forcePwMsg" class="formmsg"></div>' +
        '<div class="forcePwActions">' +
          '<button type="button" id="forcePwSubmitBtn">SET NEW PASSWORD &amp; CONTINUE</button>' +
          '<button type="button" id="forcePwLogoutBtn" class="mini dangerMini">SIGN OUT</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(modal);
    attachPasswordTogglesDeep(modal);
    $("forcePwLogoutBtn")?.addEventListener("click", async () => {
      await fetch("/api/logout", { method: "POST", credentials: "same-origin" });
      sessionStorage.removeItem("rover_user");
      location.replace("/login.html");
    });
    $("forcePwSubmitBtn")?.addEventListener("click", async () => {
      const btn = $("forcePwSubmitBtn");
      const cur = $("forceCurPw").value;
      const npw = $("forceNewPw").value;
      const cpw = $("forceConfPw").value;
      if (!cur) { setText("forcePwMsg", "Enter your temporary password."); return; }
      if (npw.length < 10) { setText("forcePwMsg", "New password must be at least 10 characters."); return; }
      if (npw !== cpw) { setText("forcePwMsg", "Passwords do not match."); return; }
      if (npw === cur) { setText("forcePwMsg", "New password must differ from temporary password."); return; }
      btn.disabled = true;
      btn.textContent = "SAVING…";
      setText("forcePwMsg", "");
      window.__defenxAuthRedirectHold = true;
      try {
        const r = await api("/api/password/change", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ display_name: user.display_name || user.username, current_password: cur, new_password: npw }),
        });
        const d = await r.json();
        if (!r.ok || !d.ok) {
          window.__defenxAuthRedirectHold = false;
          setText("forcePwMsg", d.error || "Could not update password.");
          btn.disabled = false;
          btn.textContent = "SET NEW PASSWORD & CONTINUE";
          return;
        }
        try { sessionStorage.setItem("defenx_tab_auth", "1"); } catch (_) {}
        if (d.user) bridge().setMe?.(d.user);
        setText("forcePwMsg", "Password updated. Loading dashboard…");
        location.replace("/");
      } catch (_) {
        window.__defenxAuthRedirectHold = false;
        setText("forcePwMsg", "Connection error. Please retry.");
        btn.disabled = false;
        btn.textContent = "SET NEW PASSWORD & CONTINUE";
      }
    });
  }

  async function submitProfileUpdate() {
    const me = bridge().getMe?.();
    const btn = $("saveProfileBtn");
    const display_name = ($("profileName")?.value || "").trim();
    const current_password = $("profileCurrentPassword")?.value || "";
    const new_password = $("profilePassword")?.value || "";
    const confirm_password = $("profileConfirmPassword")?.value || "";
    if (!display_name) { setText("profileMsg", "Display name is required."); return; }
    if (new_password) {
      if (new_password.length < 10) { setText("profileMsg", "New password must be at least 10 characters."); return; }
      if (new_password !== confirm_password) { setText("profileMsg", "New passwords do not match."); return; }
      if (me?.role !== "admin" && !current_password) { setText("profileMsg", "Enter your current password to change password."); return; }
    }
    btn.disabled = true;
    const orig = btn.textContent;
    btn.textContent = "SAVING…";
    try {
      const r = await api("/api/profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ display_name, current_password, new_password }),
      });
      const d = await r.json();
      setText("profileMsg", d.ok ? (new_password ? "Password & profile saved." : "Profile saved.") : (d.error || "Could not save profile."));
      if (d.ok && d.user) {
        bridge().setMe?.(d.user);
        if ($("profileCurrentPassword")) $("profileCurrentPassword").value = "";
        if ($("profilePassword")) $("profilePassword").value = "";
        if ($("profileConfirmPassword")) $("profileConfirmPassword").value = "";
        if (d.user.role !== "admin" && d.user.can_activity !== false) refreshRecentActivity();
        setTimeout(() => $("profileModal")?.classList.add("hidden"), 700);
      }
    } catch (_) {
      setText("profileMsg", "Network error while saving profile.");
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  }

  async function refreshRecentActivity() {
    const me = bridge().getMe?.();
    if (!me || me.role === "admin" || me.can_activity === false || me.must_change_password) return;
    const el = $("recentActivity");
    if (!el) return;
    try {
      const r = await api("/api/activity/recent?limit=15");
      if (!r.ok) return;
      const d = await r.json();
      const logs = Array.isArray(d.logs) ? d.logs : [];
      if (!logs.length) {
        el.innerHTML = '<div class="empty">No recent activity for your account yet.</div>';
        return;
      }
      el.innerHTML = logs.slice(0, 8).map(item =>
        '<div class="recentItem"><span class="recentIcon">•</span><div><b>' + esc(item.action) +
        '</b><span>' + esc(item.details || "") + '</span></div><time>' +
        esc(item.created_at ? new Date(item.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "--") +
        '</time></div>'
      ).join("");
    } catch (_) {}
  }

  async function openRecentActivity() {
    const me = bridge().getMe?.();
    if (!me) return;
    if (me.role === "admin") {
      $("adminModal")?.classList.remove("hidden");
      $("usersTab")?.classList.add("hidden");
      $("faceTab")?.classList.add("hidden");
      $("auditTab")?.classList.remove("hidden");
      bridge().loadAudit?.();
      return;
    }
    if (me.can_activity === false) return;
    let modal = $("myActivityModal");
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "myActivityModal";
      modal.className = "modal";
      modal.innerHTML =
        '<div class="modalbox wide"><div class="modalhead"><b>MY PERMITTED ACTIVITY</b><button type="button" id="closeMyActivityBtn">×</button></div>' +
        '<div id="myActivityTable" class="tablewrap"></div></div>';
      document.body.appendChild(modal);
      $("closeMyActivityBtn")?.addEventListener("click", () => modal.classList.add("hidden"));
    }
    modal.classList.remove("hidden");
    const box = $("myActivityTable");
    box.innerHTML = '<div class="empty">Loading your activity…</div>';
    try {
      const r = await api("/api/activity/recent?limit=50");
      const d = await r.json();
      if (!r.ok) { box.innerHTML = '<div class="empty">' + esc(d.error || "Access disabled") + '</div>'; return; }
      const logs = Array.isArray(d.logs) ? d.logs : [];
      box.innerHTML = logs.length
        ? '<table><tr><th>Time</th><th>Action</th><th>Details</th></tr>' + logs.map(x =>
            '<tr><td>' + esc(x.created_at ? new Date(x.created_at).toLocaleString() : "—") + '</td><td><b>' + esc(x.action) + '</b></td><td>' + esc(x.details || "—") + '</td></tr>'
          ).join("") + '</table>'
        : '<div class="empty">No permitted activity recorded yet.</div>';
    } catch (_) {
      box.innerHTML = '<div class="empty">Could not load activity.</div>';
    }
  }

  async function openUserDevicesModal() {
    const me = bridge().getMe?.();
    if (!me || (me.role !== "admin" && me.can_devices === false)) return;
    let modal = $("myDevicesModal");
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "myDevicesModal";
      modal.className = "modal";
      modal.innerHTML =
        '<div class="modalbox wide"><div class="modalhead"><b>MY PERMITTED DEVICES</b><button type="button" id="closeMyDevicesBtn">×</button></div>' +
        '<div id="myDevicesTable" class="tablewrap"></div></div>';
      document.body.appendChild(modal);
      $("closeMyDevicesBtn")?.addEventListener("click", () => modal.classList.add("hidden"));
    }
    modal.classList.remove("hidden");
    const box = $("myDevicesTable");
    box.innerHTML = '<div class="empty">Loading devices…</div>';
    try {
      const r = await api("/api/devices");
      const d = await r.json();
      if (!r.ok) { box.innerHTML = '<div class="empty">' + esc(d.error || "Device access disabled") + '</div>'; return; }
      const devs = Array.isArray(d.devices) ? d.devices : [];
      box.innerHTML = devs.length
        ? '<table><tr><th>Code</th><th>Name</th><th>Type</th><th>Status</th><th>Notes</th></tr>' + devs.map(dv =>
            '<tr><td><b>' + esc(dv.device_code) + '</b></td><td>' + esc(dv.name) + '</td><td>' + esc(dv.type) + '</td><td>' + (dv.enabled ? "ACTIVE" : "DISABLED") + '</td><td>' + esc(dv.notes || "—") + '</td></tr>'
          ).join("") + '</table>'
        : '<div class="empty">No devices registered.</div>';
    } catch (_) {
      box.innerHTML = '<div class="empty">Could not load devices.</div>';
    }
  }

  function renderUserInspector(user, dbConnected) {
    const body = $("inspectorBody");
    if (!body) return;
    if (!user) {
      body.innerHTML = '<div class="empty">Select a user account to inspect and configure access.</div>';
      return;
    }
    const isAdminUser = user.role === "admin";
    const dis = dbConnected === false || user.database_pending ? " disabled" : "";
    const statusLabel = user.temporarily_disabled
      ? "TEMP DISABLED UNTIL " + new Date(user.disabled_until).toLocaleString()
      : (user.enabled ? "ACTIVE" : "DISABLED");
    const lastLogin = user.last_login_at ? new Date(user.last_login_at).toLocaleString() : "Never";
    const activeSessions = Number(user.active_sessions || 0);

    body.innerHTML =
      '<div class="inspectorMetaGrid">' +
        '<div><small>USERNAME</small><b>' + esc(user.username) + '</b></div>' +
        '<div><small>ROLE</small><b>' + esc(isAdminUser ? "ADMIN (UNRESTRICTED)" : "STANDARD USER") + '</b></div>' +
        '<div><small>STATUS</small><b class="' + (user.enabled && !user.temporarily_disabled ? "statusGood" : "statusWarn") + '">' + esc(statusLabel) + '</b></div>' +
        '<div><small>LAST LOGIN</small><b>' + esc(lastLogin) + '</b></div>' +
        '<div><small>LIVE SESSIONS</small><b>' + activeSessions + '</b></div>' +
        '<div><small>PASSWORD STATUS</small><b>' + (user.must_change_password ? "TEMP RESET PENDING" : (user.password_configured === false ? "NOT SET" : "CONFIGURED")) + '</b></div>' +
      '</div>' +
      (isAdminUser
        ? '<p class="muted">ADMIN has unrestricted access across all systems and cannot be disabled or deleted. Edit display name in My Profile.</p>'
        : (
          '<div class="inspectorEditRow">' +
            '<label>DISPLAY NAME <input id="inspDisplayName" value="' + esc(user.display_name || user.username) + '"' + dis + '></label>' +
          '</div>' +
          '<div class="inspectorPermGrid">' +
            '<label><input type="checkbox" id="inspPermCamera"' + (user.can_camera !== false ? " checked" : "") + dis + '> Camera Access</label>' +
            '<label><input type="checkbox" id="inspPermGps"' + (user.can_gps !== false ? " checked" : "") + dis + '> GPS &amp; Location</label>' +
            '<label><input type="checkbox" id="inspPermControl"' + (user.can_control !== false ? " checked" : "") + dis + '> Rover Control</label>' +
            '<label><input type="checkbox" id="inspPermDevices"' + (user.can_devices !== false ? " checked" : "") + dis + '> My Devices Access</label>' +
            '<label><input type="checkbox" id="inspPermActivity"' + (user.can_activity !== false ? " checked" : "") + dis + '> Recent Activity</label>' +
          '</div>' +
          '<div class="inspectorActions">' +
            '<button type="button" id="inspSaveBtn" class="mini"' + dis + '>SAVE PERMISSIONS &amp; NAME</button>' +
            '<button type="button" id="inspToggleBtn" class="mini"' + dis + '>' + (user.enabled ? "DISABLE ACCOUNT" : "ENABLE ACCOUNT") + '</button>' +
            '<button type="button" id="inspResetPwBtn" class="mini"' + dis + '>RESET PASSWORD</button>' +
            '<button type="button" id="inspRevokeBtn" class="mini dangerMini"' + dis + '>REVOKE SESSIONS</button>' +
            '<button type="button" id="inspDeleteBtn" class="mini dangerMini"' + dis + '>DELETE ACCOUNT</button>' +
          '</div>' +
          '<div class="tempDisableGroup">' +
            '<select id="inspTempMins"' + dis + '>' +
              '<option value="15">Temp disable: 15 minutes</option>' +
              '<option value="60">Temp disable: 1 hour</option>' +
              '<option value="1440">Temp disable: 24 hours</option>' +
              '<option value="0">Clear temporary disable</option>' +
            '</select>' +
            '<button type="button" id="inspTempApplyBtn" class="mini"' + dis + '>APPLY TEMP DISABLE</button>' +
          '</div>'
        ));

    if (!isAdminUser) {
      $("inspSaveBtn")?.addEventListener("click", async () => {
        const name = ($("inspDisplayName")?.value || "").trim() || user.username;
        await patchUser(user.id, {
          display_name: name,
          can_camera: $("inspPermCamera").checked,
          can_gps: $("inspPermGps").checked,
          can_control: $("inspPermControl").checked,
          can_devices: $("inspPermDevices").checked,
          can_activity: $("inspPermActivity").checked,
        }, "Permissions saved for " + user.username + ".");
      });
      $("inspToggleBtn")?.addEventListener("click", async () => {
        await patchUser(user.id, { enabled: !user.enabled }, (user.enabled ? "Disabled " : "Enabled ") + user.username + ".");
      });
      $("inspTempApplyBtn")?.addEventListener("click", async () => {
        const mins = Number($("inspTempMins").value || 0);
        await patchUser(user.id, { disable_minutes: mins }, mins > 0 ? ("Temporarily disabled " + user.username + " for " + mins + " min.") : ("Cleared temporary disable for " + user.username + "."));
      });
      $("inspResetPwBtn")?.addEventListener("click", () => promptResetPassword(user));
      $("inspRevokeBtn")?.addEventListener("click", () => revokeUserSessions(user));
      $("inspDeleteBtn")?.addEventListener("click", () => deleteUserAccount(user));
    }
  }

  async function patchUser(userId, body, okMessage) {
    setText("userMsg", "Updating…");
    try {
      const r = await api("/api/users/" + encodeURIComponent(userId), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const d = await r.json();
      setText("userMsg", r.ok ? okMessage : (d.error || "Update failed."));
      await loadUsersPanel();
      await bridge().loadAudit?.();
    } catch (_) {
      setText("userMsg", "Network error updating user.");
    }
  }

  async function promptResetPassword(user) {
    const showActionModal = bridge().showActionModal;
    if (!showActionModal) return;
    const res = await showActionModal({
      title: "Reset Password for " + user.username,
      message: "Set a temporary password (min 10 characters). User will be required to change it on next login.",
      fields: [
        { name: "password", label: "New Temporary Password", type: "password", autocomplete: "new-password", validate: v => v.length >= 10 ? "" : "Minimum 10 characters required." },
        { name: "confirm", label: "Confirm Temporary Password", type: "password", autocomplete: "new-password", validate: (v, all) => v === all.password ? "" : "Passwords do not match." },
      ],
      confirmText: "Reset Password",
    });
    if (!res) return;
    const r = await api("/api/users/" + encodeURIComponent(user.id) + "/reset-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: res.password, must_change_password: true }),
    });
    const d = await r.json();
    setText("userMsg", r.ok ? ("Temporary password set for " + user.username + ". Active sessions revoked.") : (d.error || "Password reset failed."));
    if (r.ok) {
      user.must_change_password = d.must_change_password !== false;
      user.password_configured = true;
      renderUserInspector(user, d.db_connected !== false);
      await loadUsersPanel();
      await bridge().loadAudit?.();
    }
  }

  async function revokeUserSessions(user) {
    const showActionModal = bridge().showActionModal;
    if (showActionModal) {
      const ok = await showActionModal({
        title: "Revoke Active Sessions",
        message: "Force-logout all active HTTP and WebSocket sessions for " + user.username + " immediately?",
        confirmText: "Force Logout",
      });
      if (!ok) return;
    }
    const r = await api("/api/users/" + encodeURIComponent(user.id) + "/revoke-session", { method: "POST" });
    const d = await r.json();
    setText("userMsg", r.ok ? ("Revoked active sessions for " + user.username + ".") : (d.error || "Could not revoke session."));
    if (r.ok) { await loadUsersPanel(); await bridge().loadAudit?.(); }
  }

  async function deleteUserAccount(user) {
    const showActionModal = bridge().showActionModal;
    if (showActionModal) {
      const ok = await showActionModal({
        title: "Delete User Account",
        message: "Permanently delete user " + user.username + "? Existing audit history will be preserved.",
        confirmText: "Delete User",
      });
      if (!ok) return;
    }
    const r = await api("/api/users/" + encodeURIComponent(user.id), { method: "DELETE" });
    const d = await r.json();
    setText("userMsg", r.ok ? ("Deleted account " + user.username + ".") : (d.error || "Could not delete account."));
    if (r.ok) {
      if (selectedUserId === String(user.id)) selectedUserId = "";
      await loadUsersPanel();
      await bridge().loadAudit?.();
    }
  }

  async function submitCreateUser() {
    const btn = $("createUserBtn");
    const username = ($("newUsername")?.value || "").trim().toUpperCase();
    const display_name = ($("newDisplayName")?.value || "").trim() || username;
    const password = $("newPassword")?.value || "";
    const body = {
      username, display_name, password, role: "user",
      can_control: $("newControl")?.checked !== false,
      can_camera: $("newCamera")?.checked !== false,
      can_gps: $("newGps")?.checked !== false,
      can_devices: $("newDevices")?.checked !== false,
      can_activity: $("newActivity")?.checked !== false,
      must_change_password: $("newMustChange")?.checked !== false,
    };
    if (btn) btn.disabled = true;
    try {
      const r = await api("/api/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const d = await r.json();
      setText("userMsg", d.ok ? ("Created user " + username + ".") : (d.error || "Could not create user."));
      if (d.ok) {
        ["newUsername", "newDisplayName", "newPassword"].forEach(id => { if ($(id)) $(id).value = ""; });
        selectedUserId = d.id || "";
        await loadUsersPanel();
        await bridge().loadAudit?.();
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function loadUsersPanel() {
    const table = $("userTable");
    if (!table) return;
    const r = await api("/api/users");
    const d = await r.json();
    if (!r.ok) {
      table.innerHTML = '<div class="empty">' + esc(d.error || "Could not load users") + '</div>';
      return;
    }
    const users = Array.isArray(d.users) ? d.users : [];
    lastUsersList = users;
    const dis = d.db_connected === false ? " disabled" : "";

    const sel = $("adminUserSelect");
    if (sel) {
      if (!selectedUserId || !users.some(u => String(u.id) === String(selectedUserId))) {
        selectedUserId = String((users.find(u => u.role !== "admin") || users[0] || {}).id || "");
      }
      sel.innerHTML = users.map(u =>
        '<option value="' + esc(u.id) + '"' + (String(u.id) === String(selectedUserId) ? " selected" : "") + '>' +
        esc(u.username) + " — " + esc(u.display_name) + " (" + esc(u.role.toUpperCase()) + ")</option>"
      ).join("");
      if (sel.dataset.bound !== "1") {
        sel.dataset.bound = "1";
        sel.addEventListener("change", () => {
          selectedUserId = sel.value;
          const chosen = lastUsersList.find(u => String(u.id) === String(selectedUserId));
          renderUserInspector(chosen, d.db_connected);
        });
      }
    }
    renderUserInspector(users.find(u => String(u.id) === String(selectedUserId)), d.db_connected);

    const statusNote = d.warning ? '<p class="formmsg">' + esc(d.warning) + '</p>' : "";
    table.innerHTML = statusNote +
      '<table><tr><th>User</th><th>Role</th><th>Status</th><th>Permissions</th><th>Last Login</th><th>Live</th><th>Actions</th></tr>' +
      users.map(u => {
        const isAdm = u.role === "admin";
        const permPills = isAdm
          ? '<span class="permPill on">ALL (ADMIN)</span>'
          : [
              ["CAM", u.can_camera !== false],
              ["GPS", u.can_gps !== false],
              ["CTRL", u.can_control !== false],
              ["DEV", u.can_devices !== false],
              ["ACT", u.can_activity !== false],
            ].map(([lbl, on]) => '<span class="permPill ' + (on ? "on" : "off") + '">' + lbl + '</span>').join(" ");
        const st = u.temporarily_disabled ? "TEMP DISABLED" : (u.enabled ? "ENABLED" : "DISABLED");
        const last = u.last_login_at ? new Date(u.last_login_at).toLocaleString() : "Never";
        const btns = isAdm
          ? '<button class="mini" data-select-user="' + esc(u.id) + '">INSPECT</button>'
          : '<button class="mini" data-select-user="' + esc(u.id) + '">MANAGE</button> ' +
            '<button class="mini"' + dis + ' data-quick-toggle="' + esc(u.id) + '">' + (u.enabled ? "OFF" : "ON") + '</button> ' +
            '<button class="mini dangerMini"' + dis + ' data-quick-revoke="' + esc(u.id) + '">REVOKE</button>';
        return '<tr><td><b>' + esc(u.display_name) + '</b><small>' + esc(u.username) + '</small></td>' +
          '<td>' + esc(u.role.toUpperCase()) + '</td><td>' + esc(st) + '</td><td>' + permPills + '</td>' +
          '<td>' + esc(last) + '</td><td>' + Number(u.active_sessions || 0) + '</td><td>' + btns + '</td></tr>';
      }).join("") + '</table>';

    table.querySelectorAll("[data-select-user]").forEach(btn => btn.addEventListener("click", () => {
      selectedUserId = btn.dataset.selectUser;
      if (sel) sel.value = selectedUserId;
      renderUserInspector(lastUsersList.find(u => String(u.id) === String(selectedUserId)), d.db_connected);
      $("userInspectorCard")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }));
    table.querySelectorAll("[data-quick-toggle]").forEach(btn => btn.addEventListener("click", () => {
      const target = lastUsersList.find(u => String(u.id) === String(btn.dataset.quickToggle));
      if (target) patchUser(target.id, { enabled: !target.enabled }, (target.enabled ? "Disabled " : "Enabled ") + target.username + ".");
    }));
    table.querySelectorAll("[data-quick-revoke]").forEach(btn => btn.addEventListener("click", () => {
      const target = lastUsersList.find(u => String(u.id) === String(btn.dataset.quickRevoke));
      if (target) revokeUserSessions(target);
    }));
  }

  function renderFullAuditTable() {
    const container = $("dashboardAuditTable");
    const extraWrap = $("fullAuditEventsWrap");
    let logs = cachedAuditLogs.slice();
    if (auditFilterMode === "AUTH") logs = logs.filter(x => ["LOGIN", "LOGOUT", "LOGIN_FAILED"].includes(String(x.action).toUpperCase()));
    else if (auditFilterMode === "FAILED") logs = logs.filter(x => String(x.action).toUpperCase() === "LOGIN_FAILED");
    else if (auditFilterMode === "ADMIN") logs = logs.filter(x => ["PERMISSION_UPDATED", "PASSWORD_RESET", "USER_CREATED", "USER_UPDATED", "USER_DISABLED", "USER_DELETED", "SESSION_REVOKED"].includes(String(x.action).toUpperCase()));
    else if (auditFilterMode === "ROVER") logs = logs.filter(x => ["COMMAND", "MODE_CHANGE", "FLEET_COMMAND", "FLEET_COMMAND_REFUSED"].includes(String(x.action).toUpperCase()));
    if (auditFilterUser) logs = logs.filter(x => String(x.username || "").toUpperCase().includes(auditFilterUser));

    const html = logs.length
      ? '<table><tr><th>Time</th><th>User</th><th>Role</th><th>Action</th><th>Details</th><th>IP</th></tr>' +
        logs.slice(0, 200).map(x =>
          '<tr><td>' + esc(x.created_at ? new Date(x.created_at).toLocaleString() : "—") + '</td>' +
          '<td><b>' + esc(x.display_name || x.username || "—") + '</b><small>' + esc(x.username || "") + '</small></td>' +
          '<td>' + esc(x.role || "—") + '</td><td><span class="auditActionBadge">' + esc(x.action) + '</span></td>' +
          '<td>' + esc(x.details || "—") + '</td><td>' + esc(x.ip_address || "—") + '</td></tr>'
        ).join("") + '</table>'
      : '<div class="empty">No matching audit events found.</div>';

    if (extraWrap) extraWrap.innerHTML = html;
    if (container && bridge().getMe?.()?.role === "admin") {
      container.innerHTML = html;
    }
  }

  async function refreshAuditCacheAndDashboard(useSharedSnapshot) {
    const me = bridge().getMe?.();
    if (!me || me.role !== "admin") return;
    const snap = useSharedSnapshot ? window.__defenxLatestAuditLogs : null;
    if (snap && Array.isArray(snap.logs) && (Date.now() - Number(snap.at || 0)) < 5000) {
      cachedAuditLogs = snap.logs;
      renderFullAuditTable();
      return;
    }
    try {
      const r = await api("/api/audit?limit=1000");
      const d = await r.json();
      if (r.ok && Array.isArray(d.logs)) {
        cachedAuditLogs = d.logs;
        renderFullAuditTable();
      }
    } catch (_) {}
  }

  async function downloadAuditCsv() {
    const r = await api("/api/audit?limit=5000");
    const d = await r.json();
    if (!r.ok || !Array.isArray(d.logs)) return;
    const cols = ["Timestamp", "Username", "Display Name", "Role", "Action", "Details", "IP Address", "Session ID"];
    const cell = v => '"' + String(v ?? "").replace(/\s+/g, " ").trim().replace(/"/g, '""') + '"';
    const lines = [cols.map(cell).join(",")];
    d.logs.forEach(x => {
      lines.push([x.created_at, x.username, x.display_name, x.role, x.action, x.details, x.ip_address, x.session_id].map(cell).join(","));
    });
    const url = URL.createObjectURL(new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "defenx-full-audit-log.csv";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2500);
  }

  function hookAuditModalView() {
    if (auditExtraHooked) return;
    const auditTable = $("auditTable");
    if (!auditTable || !window.MutationObserver) return;
    auditExtraHooked = true;
    const wrap = document.createElement("div");
    wrap.id = "fullAuditEventsSection";
    wrap.innerHTML = '<div class="panelTitle">ALL SYSTEM &amp; SECURITY AUDIT EVENTS</div><div id="fullAuditEventsWrap" class="tablewrap"></div>';
    auditTable.parentNode.appendChild(wrap);
    new MutationObserver(() => refreshAuditCacheAndDashboard(true)).observe(auditTable, { childList: true });
  }

  function syncEstop(d) {
    const resetBtn = $("resetEstopBtn");
    const eStopBtn = $("emergencyStopBtn");
    const me = bridge().getMe?.();
    const isAdmin = me?.role === "admin";
    const active = d?.estop === true || String(d?.last_command || "").toUpperCase() === "EMERGENCY_STOP";
    if (resetBtn) {
      resetBtn.classList.toggle("hidden", !(isAdmin && active));
      resetBtn.disabled = !isAdmin;
    }
    if (eStopBtn) eStopBtn.classList.toggle("active", active);
  }

  function handleWsMessage(msg) {
    if (!msg) return false;
    if (msg.type === "session-revoked") {
      sessionStorage.removeItem("rover_user");
      location.replace("/login.html");
      return true;
    }
    if (msg.type === "permissions-updated" && msg.user) {
      bridge().setMe?.(msg.user);
      return true;
    }
    return false;
  }

  function onBoot(user) {
    initStaticUiUpgrades();
    applyUser(user);
    if (user?.role === "admin") {
      refreshAuditCacheAndDashboard();
    } else if (user && user.can_activity !== false && !user.must_change_password) {
      refreshRecentActivity();
      if (!userActivityTimer) userActivityTimer = setInterval(refreshRecentActivity, 15000);
    }
  }

  function initStaticUiUpgrades() {
    ensureTopAdminButton();
    ensureEmergencyStopControls();
    enhanceProfileModal();
    enhanceAdminUserModal();
    hookAuditModalView();
    attachPasswordTogglesDeep(document);
    observeModalPasswords();
  }

  window.DEFENX_ACCESS_CONTROL = {
    applyUser,
    onBoot,
    loadUsersPanel,
    loadDashboardAudit: refreshAuditCacheAndDashboard,
    openRecentActivity,
    refreshRecentActivity,
    openUserDevicesModal,
    handleWsMessage,
    syncEstop,
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      initStaticUiUpgrades();
      const cur = bridge().getMe?.();
      if (cur) onBoot(cur);
    }, { once: true });
  } else {
    initStaticUiUpgrades();
    const cur = bridge().getMe?.();
    if (cur) onBoot(cur);
  }
})();
