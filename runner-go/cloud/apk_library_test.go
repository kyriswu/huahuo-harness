package cloud

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLibraryClientUsesPublisherRoutesWithoutRunningANode(t *testing.T) {
	token := strings.Repeat("p", 32)
	const content = "APK fixture"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token || r.Header.Get("X-Harness-Runner-Node") != "" {
			t.Error("unexpected credentials")
		}
		switch r.Method + " " + r.URL.RequestURI() {
		case "GET /api/harness/v1/android-builds":
			fmt.Fprint(w, `{"builds":[]}`)
		case "POST /api/harness/v1/apk?publish=1":
			body, _ := io.ReadAll(r.Body)
			if string(body) != content || r.Header.Get("Content-Type") != "application/octet-stream" {
				t.Error("invalid upload")
			}
			fmt.Fprintf(w, `{"build":{"apkId":"%s","appId":"com.example.app","versionName":"1.0","versionCode":7}}`, strings.Repeat("a", 64))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	var output bytes.Buffer
	file := filepath.Join(t.TempDir(), "release.apk")
	if err := os.WriteFile(file, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	if err := APKLibrary(context.Background(), server.URL, token, "", &output); err != nil || output.String() != "[]\n" {
		t.Fatalf("list: %v %q", err, output.String())
	}
	output.Reset()
	if err := APKLibrary(context.Background(), server.URL, token, file, &output); err != nil || !strings.Contains(output.String(), `"versionCode":7`) {
		t.Fatalf("publish: %v %q", err, output.String())
	}
}
