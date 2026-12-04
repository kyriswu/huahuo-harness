import datetime
import runpy
import unittest
from pathlib import Path

checker = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts" / "check-ios-wda-signing.py"))


class DevelopmentProfileTest(unittest.TestCase):
    def setUp(self):
        self.team = "SAMPLETEAM"
        self.udid = "01020304-AABBCCDD01020304"
        self.bundle = "org.example.tests.xctrunner"
        self.app_id = "LEGACY0001." + self.bundle
        self.now = datetime.datetime(2026, 1, 30)
        self.signed = {"application-identifier": self.app_id, "com.apple.developer.team-identifier": self.team,
                       "get-task-allow": True}
        self.profile = {"TeamIdentifier": [self.team], "Platform": ["iOS"], "ApplicationIdentifierPrefix": ["LEGACY0001"],
                        "Entitlements": dict(self.signed), "DeveloperCertificates": [b"test-leaf"],
                        "CreationDate": self.now - datetime.timedelta(days=1),
                        "ExpirationDate": self.now + datetime.timedelta(days=1),
                        "ProvisionedDevices": [self.udid.replace("-", "").lower()]}

    def check(self, team=None, udid=None):
        return checker["check_profile"](self.profile, self.signed, b"test-leaf", self.bundle,
                                        team or self.team, udid or self.udid, self.now)

    def test_explicit_and_wildcard_authorizations_and_legacy_prefix(self):
        for grant in (self.app_id, "LEGACY0001.*", "LEGACY0001.org.example.*"):
            self.profile["Entitlements"]["application-identifier"] = grant
            self.assertEqual(self.check(), self.profile["ExpirationDate"])

    def test_team_mismatch(self):
        with self.assertRaisesRegex(checker["SigningError"], "Team ID"):
            self.check(team="OTHERTEAM1")
        self.signed["com.apple.developer.team-identifier"] = "OTHERTEAM1"
        with self.assertRaisesRegex(checker["SigningError"], "Team ID"):
            self.check()

    def test_missing_target_shows_profile_scope(self):
        with self.assertRaisesRegex(checker["SigningError"], "描述文件未包含.*核对登记状态"):
            self.check(udid="01020304-AABBCCDD01020305")

    def test_profile_validity_interval(self):
        self.profile["CreationDate"] = self.now + datetime.timedelta(hours=1)
        with self.assertRaisesRegex(checker["SigningError"], "未生效或已过期"):
            self.check()
        self.profile["CreationDate"] = self.now - datetime.timedelta(days=1)
        self.profile["ExpirationDate"] = self.now
        with self.assertRaisesRegex(checker["SigningError"], "未生效或已过期"):
            self.check()

    def test_app_id_mismatch(self):
        for grant in ("LEGACY0001.org.example.other", "LEGACY0001.org.other.*", "OTHERTEAM1.*", "*"):
            self.profile["Entitlements"]["application-identifier"] = grant
            with self.assertRaisesRegex(checker["SigningError"], "Bundle ID"):
                self.check()
        self.profile["Entitlements"]["application-identifier"] = "LEGACY0001.*"
        self.signed["application-identifier"] = "LEGACY0001.org.example.other"
        with self.assertRaisesRegex(checker["SigningError"], "Bundle ID"):
            self.check()

    def test_unauthorized_certificate_and_distribution_profile(self):
        self.profile["DeveloperCertificates"] = [b"different-leaf"]
        with self.assertRaisesRegex(checker["SigningError"], "签名证书"):
            self.check()
        self.profile["DeveloperCertificates"] = [b"test-leaf"]
        self.profile["Entitlements"]["get-task-allow"] = False
        with self.assertRaisesRegex(checker["SigningError"], "允许调试"):
            self.check()


if __name__ == "__main__":
    unittest.main()
