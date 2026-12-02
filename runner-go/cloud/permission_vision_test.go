package cloud

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"

	"huahuo.dev/harness/runner/protocol"
)

func TestClaimNegotiatesPermissionSupportWithoutDroppingOtherCapabilities(t *testing.T) {
	client, err := New("https://harness.example.test", "qa-runner", strings.Repeat("t", 32))
	if err != nil {
		t.Fatal(err)
	}
	request := protocol.Claim{SupportsHandoff: true, SupportsExternalCompletion: true, SupportsPermissionChoice: true}
	var observed []bool
	client.http.Transport = transport(func(r *http.Request) (*http.Response, error) {
		var claim protocol.Claim
		if err := json.NewDecoder(r.Body).Decode(&claim); err != nil || !claim.SupportsHandoff || !claim.SupportsExternalCompletion {
			t.Fatalf("lost earlier capabilities: %v %+v", err, claim)
		}
		observed = append(observed, claim.SupportsPermissionChoice)
		if claim.SupportsPermissionChoice {
			return &http.Response{StatusCode: 400, Body: http.NoBody}, nil
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"assignment":null}`))}, nil
	})
	for range 2 {
		if _, err := client.Claim(t.Context(), request); err != nil {
			t.Fatal(err)
		}
	}
	if len(observed) != 3 || !observed[0] || observed[1] || observed[2] {
		t.Fatalf("unexpected negotiation: %v", observed)
	}
}

func TestPermissionVisionOnlyReturnsOneExactNativeButton(t *testing.T) {
	token := strings.Repeat("t", 32)
	client, err := New("https://harness.example.test", "qa-runner", token)
	if err != nil {
		t.Fatal(err)
	}
	lease := protocol.Lease{RunID: "camera-case", LeaseToken: "fixture-lease"}
	req := protocol.PermissionVisionRequest{StepID: "open", DeviceID: strings.Repeat("a", 64), CapturedAt: 1000,
		ScreenScope: "system-permission", Screenshot: []byte("png"), Buttons: []string{"Allow Once", "Don't Allow"}}
	var response string
	client.http.Transport = transport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Path != protocol.Prefix+"permission-vision" || r.Header.Get("Authorization") != "Bearer "+token {
			t.Fatal("request missing authenticated permission route")
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		if body["nodeId"] != "qa-runner" || body["leaseToken"] != lease.LeaseToken || body["screenScope"] != "system-permission" ||
			body["deviceId"] != req.DeviceID || body["stepId"] != req.StepID || body["screenshot"] != "cG5n" || body["permission"] != nil {
			t.Fatal("invalid permission request envelope")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(response))}, nil
	})
	for _, tc := range []struct {
		reply, want string
		invalid     bool
	}{
		{`{"assessment":{"decision":"select","buttonLabel":"Allow Once"}}`, "Allow Once", false},
		{`{"assessment":{"decision":"abstain"}}`, "", false},
		{`{"assessment":{"decision":"select","buttonLabel":"allow once"}}`, "", true},
		{`{"assessment":{"decision":"select","buttonLabel":"Always Allow"}}`, "", true},
		{`{"assessment":{"decision":"navigate","buttonLabel":"Allow Once"}}`, "", true},
		{`{"assessment":{"decision":"select","x":10,"y":43}}`, "", true},
	} {
		response = tc.reply
		got, err := client.PermissionVision(t.Context(), lease, req)
		if got != tc.want || (err != nil) != tc.invalid {
			t.Fatalf("assessment %s: %q, %v", response, got, err)
		}
	}
	req.Buttons = append(req.Buttons, "Allow Once")
	response = `{"assessment":{"decision":"select","buttonLabel":"Allow Once"}}`
	if label, err := client.PermissionVision(t.Context(), lease, req); label != "" || err == nil {
		t.Fatal("accepted duplicate button")
	}
}
