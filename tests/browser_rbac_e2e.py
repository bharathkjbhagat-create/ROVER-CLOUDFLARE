"""End-to-end real-browser Playwright test across all four DEFENX accounts (Desktop + Mobile)."""
from __future__ import annotations

import os
import sys
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

from playwright.sync_api import sync_playwright
from werkzeug.serving import make_server

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
sys.path.insert(0, str(ROOT / "tests"))
if (ROOT / "vendor").is_dir():
    sys.path.insert(0, str(ROOT / "vendor"))

os.environ["SESSION_SECRET"] = "defenx-e2e-browser-test-session-key"
os.environ["ADMIN_USERNAME"] = "ADMIN"
os.environ["ADMIN_DISPLAY_NAME"] = "Bharath K J"
os.environ["ADMIN_PASSWORD"] = "AdminPass-E2E-2026!"
os.environ["COOKIE_SECURE"] = "0"

import app as rover_app  # noqa: E402
import fleet as F  # noqa: E402
from test_rbac_complete import InMemoryPostgresMock  # noqa: E402


def run_e2e():
    rover_app.app.extensions["fleet_service"].master = "e2e-fleet-master-secret-0123456789abcdef"
    rover_app.app.extensions["fleet_service"].store = F.MemoryFleetStore()
    db = InMemoryPostgresMock()
    for uname, pw in (
        ("MAHANTESH", "Mahantesh-E2E-2026!"),
        ("DHANUSH", "Dhanush-E2E-2026!"),
        ("MAMALESHWAR", "Mamaleshwar-E2E-2026!"),
    ):
        uid = str(uuid.uuid4())
        db.users[uid] = {
            "id": uid, "username": uname, "display_name": uname,
            "password_hash": rover_app.generate_password_hash(pw), "role": "user",
            "enabled": True, "can_control": True, "can_manage_users": False,
            "auth_version": 0, "created_at": datetime.now(timezone.utc), "last_login_at": None,
        }

    with patch.dict(os.environ, {
        "DATABASE_URL": "postgresql://e2e-db/neondb",
        "FRIEND_MAHANTESH_PASSWORD": "Mahantesh-E2E-2026!",
        "FRIEND_DHANUSH_PASSWORD": "Dhanush-E2E-2026!",
        "FRIEND_MAMALESHWAR_PASSWORD": "Mamaleshwar-E2E-2026!",
    }, clear=False), \
         patch.object(rover_app, "DATABASE_URL", "postgresql://e2e-db/neondb"), \
         patch.object(rover_app, "_cf_hyperdrive", return_value=None), \
         patch.object(rover_app, "db_available", return_value=True), \
         patch.object(rover_app, "get_db", side_effect=lambda: db.conn()):

        rover_app._db_initialized = False
        rover_app.ensure_db()
        server = make_server("127.0.0.1", 0, rover_app.app, threaded=True)
        port = server.server_port
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{port}"

        try:
            with sync_playwright() as p:
                try:
                    browser = p.chromium.launch(headless=True)
                except Exception:
                    browser = p.chromium.launch(channel="msedge", headless=True)

                errors = []
                def attach_err(pg, label):
                    pg.on("pageerror", lambda err: errors.append(f"{label} pageerror: {err}"))

                # -------- 1. ADMIN Desktop Flow --------
                ctx = browser.new_context(viewport={"width": 1280, "height": 840})
                page = ctx.new_page()
                attach_err(page, "ADMIN")
                page.goto(base + "/", wait_until="domcontentloaded")
                assert "/login.html" in page.url, f"Unauthenticated '/' must redirect to login, got {page.url}"

                # Test password visibility toggle on login screen
                pw_input = page.locator("#desktop-password")
                eye_btn = page.locator("#desktop-eye")
                assert pw_input.get_attribute("type") == "password"
                eye_btn.click()
                assert pw_input.get_attribute("type") == "text"
                eye_btn.click()

                page.fill("#desktop-username", "ADMIN")
                pw_input.fill("AdminPass-E2E-2026!")
                page.click("#desktop-submit")
                page.wait_for_url("**/index.html", timeout=10000)
                page.wait_for_selector("#adminBtn:not(.hidden)", timeout=10000)

                assert page.locator("#eventLogSection").is_visible(), "ADMIN must see Event Log"
                page.wait_for_selector("#fleetSection", timeout=5000)
                assert page.locator("#fleetSection").is_visible(), "ADMIN must see Fleet & Autonomy"
                assert page.locator(".targetCard").is_visible(), "ADMIN must see Target Information"

                # Open Admin Control Panel and verify all 4 accounts exist cleanly
                page.click("#adminBtn")
                page.wait_for_selector("#userInspectorCard", timeout=8000)
                options_text = page.locator("#adminUserSelect").inner_text()
                for acct in ("ADMIN", "MAHANTESH", "DHANUSH", "MAMALESHWAR"):
                    assert acct in options_text, f"Missing {acct} in admin selector: {options_text}"
                assert "Bharath K J" in options_text, f"Missing Bharath K J display name: {options_text}"

                # Select MAHANTESH and disable camera + GPS permissions
                mah_val = page.locator("#adminUserSelect option", has_text="MAHANTESH").get_attribute("value")
                page.select_option("#adminUserSelect", mah_val)
                page.uncheck("#inspPermCamera")
                page.uncheck("#inspPermGps")
                page.click("#inspSaveBtn")
                page.wait_for_function("() => document.getElementById('userMsg')?.textContent?.includes('Permissions saved')", timeout=8000)

                # Select DHANUSH and reset password directly (no temporary onboarding gate)
                dha_val = page.locator("#adminUserSelect option", has_text="DHANUSH").get_attribute("value")
                page.select_option("#adminUserSelect", dha_val)
                page.click("#inspResetPwBtn")
                page.wait_for_selector("#defenxActionDialog input[type='password']", timeout=5000)
                pw_fields = page.locator("#defenxActionDialog input[type='password']")
                pw_fields.nth(0).fill("Dhanush-Direct-999!")
                pw_fields.nth(1).fill("Dhanush-Direct-999!")
                page.click("#defenxActionDialog button[type='submit']")
                page.wait_for_function("() => document.getElementById('userMsg')?.textContent?.includes('Password updated')", timeout=8000)

                # Verify Audit Log & CSV/Excel/PDF exports exist, then close Admin Panel & log out
                page.click("#auditTabBtn")
                page.wait_for_selector("#downloadFullAuditCsvBtn", timeout=5000)
                page.click("#adminModal [data-close='adminModal']")
                page.click("#logoutBtn")
                page.wait_for_url("**/login.html", timeout=10000)
                # Confirm reopening '/' cannot bypass login
                page.goto(base + "/", wait_until="domcontentloaded")
                assert "/login.html" in page.url
                ctx.close()

                # -------- 2. DHANUSH Desktop Direct Login (No Temporary Modal) + Standard View --------
                ctx2 = browser.new_context(viewport={"width": 1280, "height": 840})
                p2 = ctx2.new_page()
                p2.goto(base + "/login.html", wait_until="domcontentloaded")
                p2.fill("#desktop-username", "DHANUSH")
                p2.fill("#desktop-password", "Dhanush-Direct-999!")
                p2.click("#desktop-submit")
                p2.wait_for_selector("#controlPanel #emergencyStopBtn", timeout=10000)
                assert p2.locator("#forcePasswordModal").count() == 0, "Temporary onboarding modal must be removed"

                # Verify admin sections hidden completely
                assert not p2.locator("#adminBtn").is_visible()
                assert not p2.locator("#eventLogSection").is_visible()
                assert not p2.locator("#fleetMount").is_visible()
                assert not p2.locator("#fleetSection").is_visible()
                assert not p2.locator(".targetCard").is_visible()
                assert not p2.locator(".safetyStrip").is_visible()
                assert not p2.locator(".navItem[data-action='users']").is_visible()
                assert p2.locator("#liveCamera").is_visible()
                assert p2.locator("#deviceSection").is_visible()
                assert p2.locator(".recentCard").is_visible()

                # Test Rover Drive + Emergency Stop buttons
                p2.click("button[data-cmd='FORWARD']")
                p2.wait_for_function("() => document.getElementById('cmd')?.textContent === 'FORWARD'", timeout=5000)
                p2.click("#emergencyStopBtn")
                p2.wait_for_function("() => document.getElementById('cmd')?.textContent === 'EMERGENCY_STOP'", timeout=5000)
                p2.click("#logoutBtn")
                p2.wait_for_url("**/login.html", timeout=10000)
                ctx2.close()

                # -------- 3. MAHANTESH Camera/GPS Restricted Verification --------
                ctx3 = browser.new_context(viewport={"width": 1280, "height": 840})
                p3 = ctx3.new_page()
                p3.goto(base + "/login.html", wait_until="domcontentloaded")
                p3.fill("#desktop-username", "MAHANTESH")
                p3.fill("#desktop-password", "Mahantesh-E2E-2026!")
                p3.click("#desktop-submit")
                p3.wait_for_selector("#mapRestrictedBanner", timeout=10000)
                assert p3.locator("#camPlaceholderMsg").inner_text() == "CAMERA ACCESS DISABLED BY ADMIN"
                assert p3.locator("#phoneCameraBtn").is_disabled()
                assert p3.locator("#mapCoords").inner_text() == "GPS ACCESS DISABLED BY ADMIN"
                ctx3.close()

                # -------- 4. MAMALESHWAR Mobile Viewport (390x844) Flow --------
                ctx4 = browser.new_context(viewport={"width": 390, "height": 844})
                p4 = ctx4.new_page()
                p4.goto(base + "/login.html", wait_until="domcontentloaded")
                p4.fill("#mobile-username", "MAMALESHWAR")
                p4.fill("#mobile-password", "Mamaleshwar-E2E-2026!")
                p4.click("#mobile-submit")
                p4.wait_for_selector("#emergencyStopBtn", timeout=10000)
                assert not p4.locator("#adminBtn").is_visible()
                assert p4.locator("#liveMap").is_visible()
                assert p4.locator("#liveCamera").is_visible()
                assert p4.locator("#controlPanel").is_visible()
                # Open mobile hamburger navigation and confirm Admin nav items stay hidden, then log out via drawer button
                p4.click("#mobileMenuBtn")
                assert not p4.locator(".navItem[data-action='users']").is_visible()
                p4.click("#sideLogoutBtn")
                p4.wait_for_url("**/login.html", timeout=10000)
                ctx4.close()

                # -------- 5. ADMIN Panel Password Change Flow --------
                ctx5 = browser.new_context(viewport={"width": 1280, "height": 840})
                p5 = ctx5.new_page()
                attach_err(p5, "ADMIN_PW_CHANGE")
                p5.goto(base + "/login.html", wait_until="domcontentloaded")
                p5.fill("#desktop-username", "ADMIN")
                p5.fill("#desktop-password", "AdminPass-E2E-2026!")
                p5.click("#desktop-submit")
                p5.wait_for_url("**/index.html", timeout=10000)
                p5.click("#adminBtn")
                p5.wait_for_selector("#userTable table", timeout=10000)
                p5.select_option("#adminUserSelect", label="ADMIN — Bharath K J (ADMIN)")
                p5.wait_for_selector("#inspResetPwBtn", timeout=5000)
                assert "CHANGE ADMIN PASSWORD" in (p5.text_content("#inspResetPwBtn") or "")
                p5.click("#inspResetPwBtn")
                p5.wait_for_selector("#defenxActionDialog input[type='password']", timeout=5000)
                pw_fields = p5.locator("#defenxActionDialog input[type='password']")
                pw_fields.nth(0).fill("AdminPanelChanged-E2E-2026!")
                pw_fields.nth(1).fill("AdminPanelChanged-E2E-2026!")
                p5.click("#defenxActionDialog .defenxDialogOk")
                p5.wait_for_function(
                    "document.getElementById('userMsg')?.textContent.includes('ADMIN password updated')",
                    timeout=10000,
                )
                # Confirm current ADMIN session remains active after change, then sign out and test logins.
                assert p5.locator("#userTable table").is_visible()
                p5.click("#adminModal [data-close='adminModal']")
                p5.click("#logoutBtn")
                p5.wait_for_url("**/login.html", timeout=10000)
                p5.fill("#desktop-username", "ADMIN")
                p5.fill("#desktop-password", "AdminPass-E2E-2026!")
                p5.click("#desktop-submit")
                p5.wait_for_function(
                    "(document.getElementById('desktop-error')?.textContent || '').length > 0",
                    timeout=5000,
                )
                p5.fill("#desktop-password", "AdminPanelChanged-E2E-2026!")
                p5.click("#desktop-submit")
                p5.wait_for_url("**/index.html", timeout=10000)
                p5.wait_for_selector("#adminBtn:not(.hidden)", timeout=10000)
                ctx5.close()

                browser.close()
                assert not errors, f"Uncaught JS page errors: {errors}"
                print("DEFENX Playwright E2E across ADMIN, MAHANTESH, DHANUSH, MAMALESHWAR (desktop + mobile): PASS")
        finally:
            server.shutdown()


if __name__ == "__main__":
    run_e2e()
