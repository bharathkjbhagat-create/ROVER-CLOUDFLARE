"""Static checks for the admin-only ESP32 provisioning UI."""
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]


class Esp32ProvisioningUiTests(unittest.TestCase):
    def test_admin_ui_uses_registration_rotation_and_revocation_apis(self):
        source = (ROOT / "public/fleet-panel.js").read_text(encoding="utf-8")
        self.assertIn('me.role === "admin"', source)
        self.assertIn('"/api/fleet/devices"', source)
        self.assertIn('"/api/fleet/devices/" + encodeURIComponent(d.id) + "/rotate"', source)
        self.assertIn('"/api/fleet/devices/" + encodeURIComponent(d.id)', source)
        self.assertIn("showProvisioningSecret(j.secret", source)

    def test_provisioning_card_is_mounted_in_devices_dialog_not_fleet_panel(self):
        html = (ROOT / "public/index.html").read_text(encoding="utf-8")
        source = (ROOT / "public/fleet-panel.js").read_text(encoding="utf-8")
        modal = html.split('<div id="deviceModal"', 1)[1].split('<div id="adminModal"', 1)[0]
        self.assertIn('class="deviceModalLayout"', modal)
        self.assertIn('id="deviceProvisioningMount"', modal)
        self.assertIn("deviceProvisioningMount.replaceChildren(deviceAdmin)", source)
        self.assertNotIn("mount.appendChild(deviceAdmin)", source)
        self.assertIn("deviceSay(\"Select and copy the secret manually.", source)

    def test_one_time_secret_is_not_persisted(self):
        source = (ROOT / "public/fleet-panel.js").read_text(encoding="utf-8")
        self.assertIn("never persisted", source)
        self.assertIn("navigator.clipboard.writeText(secret)", source)
        self.assertNotIn("localStorage.setItem(\"device_secret", source)

    def test_asset_cache_versions_are_bumped(self):
        html = (ROOT / "public/index.html").read_text(encoding="utf-8")
        self.assertIn("fleet-panel.js?v=20261214-esp32-provisioning-02", html)
        self.assertIn("fleet-panel.css?v=20261214-esp32-provisioning-02", html)


if __name__ == "__main__":
    unittest.main()
