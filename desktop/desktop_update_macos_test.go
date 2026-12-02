//go:build darwin && cgo

package main

import (
	"strings"
	"testing"
)

func TestDesktopInstallerIdentityMustMatchLeafTeam(t *testing.T) {
	const report = `Package "release.pkg":
    Status: signed by a developer certificate issued by Apple for distribution
    Signed with a trusted timestamp on: Jan 8, 2026
    Certificate Chain:
        1. Developer ID Installer: Existing Team (ABC123DE45)
        2. Developer ID Certification Authority (ZYX987WV65)
        3. Apple Root CA
`
	if !installerSignedBy([]byte(report), "ABC123DE45") || installerSignedBy([]byte(report), "ZYX987WV65") ||
		installerSignedBy([]byte(strings.ReplaceAll(report, "Developer ID Installer:", "Developer ID Application:")), "ABC123DE45") {
		t.Fatal("installer signer did not require matching Developer ID Installer leaf")
	}
}

func TestDesktopUpdaterRequiresNotarizedGatekeeperVerdict(t *testing.T) {
	const report = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>assessment:authority</key><dict><key>assessment:authority:source</key><string>Notarized Developer ID</string></dict>
<key>assessment:verdict</key><true/>
</dict></plist>`
	if !isNotarizedDesktopPackage([]byte(report)) {
		t.Fatal("valid notarized Gatekeeper verdict rejected")
	}
	for _, replaced := range [][2]string{
		{"<true/>", "<false/>"},
		{"<true/>", "<integer>1</integer>"},
		{"Notarized Developer ID", "Developer ID"},
		{"assessment:authority:source", "assessment:source"},
		{"<plist version=", "<array version="},
	} {
		if isNotarizedDesktopPackage([]byte(strings.ReplaceAll(report, replaced[0], replaced[1]))) {
			t.Fatalf("invalid assessment accepted: %v", replaced)
		}
	}
}

func TestDesktopPackageIdentityAndVersionAreExact(t *testing.T) {
	const info = `<pkg-info identifier="com.hangzhouchuda.huahuo-runner.pkg" version="1.2.3" install-location="/Applications">
    <bundle id="com.hangzhouchuda.huahuo-runner" CFBundleShortVersionString="1.2.3" CFBundleVersion="1.2.3"/>
    <bundle-version><bundle id="com.hangzhouchuda.huahuo-runner"/></bundle-version>
</pkg-info>
`
	if !desktopPackageMatches([]byte(info), "1.2.3") {
		t.Fatal("repository package metadata was rejected")
	}
	for _, test := range []struct{ info, version string }{
		{info, "1.2.4"},
		{strings.Replace(info, "com.hangzhouchuda.huahuo-runner.pkg", "com.example.other.pkg", 1), "1.2.3"},
		{strings.Replace(info, "com.hangzhouchuda.huahuo-runner\"", "com.example.other-app\"", 1), "1.2.3"},
		{strings.Replace(info, "CFBundleVersion=\"1.2.3\"", "CFBundleVersion=\"1.2.2\"", 1), "1.2.3"},
		{info + info, "1.2.3"},
	} {
		if desktopPackageMatches([]byte(test.info), test.version) {
			t.Fatal("mismatched package identity accepted")
		}
	}
}
