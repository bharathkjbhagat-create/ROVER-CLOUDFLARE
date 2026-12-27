"""Regression tests for per-tab dashboard visibility after login."""

from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]
PUBLIC = ROOT / "public"


class TabSessionGuardTests(unittest.TestCase):
    def test_dashboard_hides_before_render_when_tab_has_no_login_marker(self):
        html = (PUBLIC / "index.html").read_text(encoding="utf-8")
        guard = 'sessionStorage.getItem("defenx_tab_auth")==="1"'
        self.assertIn(guard, html)
        self.assertIn('location.replace("/login.html?reason=tab-session")', html)
        self.assertLess(html.index(guard), html.index('src="/refresh-logout.js'))

    def test_successful_login_sets_marker_in_current_tab(self):
        html = (PUBLIC / "login.html").read_text(encoding="utf-8")
        self.assertIn('sessionStorage.removeItem("defenx_tab_auth")', html)
        self.assertIn('sessionStorage.setItem("defenx_tab_auth","1")', html)
        self.assertLess(
            html.index('sessionStorage.setItem("defenx_tab_auth","1")'),
            html.index('window.location.replace("/index.html")'),
        )

    def test_unauthorized_api_response_clears_tab_marker(self):
        source = (PUBLIC / "app.js").read_text(encoding="utf-8")
        self.assertIn('sessionStorage.removeItem("defenx_tab_auth")', source)
        self.assertIn('location.replace("/login.html")', source)


if __name__ == "__main__":
    unittest.main()
