package cloud

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
)

type menuTransport func(*http.Request) (*http.Response, error)

func (t menuTransport) RoundTrip(r *http.Request) (*http.Response, error) { return t(r) }
func TestMenuPackageAuthenticationIntegrityAndChannel(t *testing.T) {
	c, err := New("https://internal.example", "node", strings.Repeat("a", 32))
	if err != nil {
		t.Fatal(err)
	}
	pkg := "xar!test"
	m := MacRelease{"0.1.17", "arm64", "HuahuoRunner-0.1.17-preview-macos-arm64.pkg", int64(len(pkg)), fmt.Sprintf("%x", sha256.Sum256([]byte(pkg))), false}
	redirect := false
	c.http.Transport = menuTransport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host != "internal.example" || r.Header.Get("X-Harness-Runner-Node") != "node" || r.Header.Get("Authorization") != "Bearer "+c.token {
			t.Fatal("unexpected host or credential")
		}
		status := 200
		body := ""
		switch {
		case r.URL.Path == "/api/harness/v1/runner/desktop-release":
			status = 204
		case r.URL.Path == "/api/harness/v1/runner/menu-preview/package":
			if r.URL.Query().Get("version") != m.Version {
				t.Fatal("unversioned download")
			}
			body = pkg
		case r.URL.Path == "/api/harness/v1/runner/menu-preview":
			raw, _ := json.Marshal(m)
			body = string(raw)
		default:
			t.Fatal("unexpected route")
		}
		h := http.Header{}
		if redirect {
			status = 302
			h.Set("Location", "https://other.example/pkg")
		}
		return &http.Response{Header: h, StatusCode: status, Body: io.NopCloser(strings.NewReader(body)), ContentLength: int64(len(body))}, nil
	})
	ordinary, err := c.LatestMacRelease(context.Background(), "arm64", false)
	if err != nil || ordinary != nil {
		t.Fatal(ordinary, err)
	}
	release, err := c.LatestMacRelease(context.Background(), "arm64", true)
	if err != nil || release == nil {
		t.Fatal(release, err)
	}
	var out bytes.Buffer
	if err := c.DownloadMacRelease(context.Background(), *release, &out); err != nil || out.String() != pkg {
		t.Fatal(err)
	}
	pkg = "bad!test"
	if err := c.DownloadMacRelease(context.Background(), *release, &out); err == nil {
		t.Fatal("accepted different package")
	}
	redirect = true
	if _, err := c.LatestMacRelease(context.Background(), "arm64", true); err == nil {
		t.Fatal("accepted redirect")
	}
	redirect = false
	m.Arch = "amd64"
	if _, err := c.LatestMacRelease(context.Background(), "arm64", true); err == nil {
		t.Fatal("accepted other arch")
	}
}

func TestMenuReleasePrefersHighestAndSignedOnTies(t *testing.T) {
	for _, test := range []struct {
		signed, preview, want string
		wantPreview, legacy   bool
	}{
		{"0.10.0", "0.9.9", "0.10.0", false, false},
		{"0.1.17", "0.1.17", "0.1.17", false, false},
		{"1.1.99", "1.2.0", "1.2.0", true, false},
		{"0.1.18", "", "0.1.18", false, true},
	} {
		c, err := New("https://team.example", "mac", strings.Repeat("a", 32))
		if err != nil {
			t.Fatal(err)
		}
		c.http.Transport = menuTransport(func(req *http.Request) (*http.Response, error) {
			status := 200
			v, channel := test.signed, ""
			if strings.HasSuffix(req.URL.Path, "/menu-preview") {
				v, channel = test.preview, "-preview"
				if test.legacy {
					status = 404
				}
			}
			b, _ := json.Marshal(MacRelease{Version: v, Arch: "arm64", Size: 6, SHA256: strings.Repeat("a", 64), Filename: "HuahuoRunner-" + v + channel + "-macos-arm64.pkg"})
			return &http.Response{StatusCode: status, Body: io.NopCloser(bytes.NewReader(b))}, nil
		})
		got, err := c.LatestMacRelease(context.Background(), "arm64", true)
		if err != nil || got == nil || got.Version != test.want || got.preview != test.wantPreview {
			t.Fatalf("selection for %+v: %+v %v", test, got, err)
		}
	}
}
