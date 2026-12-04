package cloud

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"unicode/utf16"
	"unicode/utf8"

	"huahuo.dev/harness/runner/protocol"
)

type transport func(*http.Request) (*http.Response, error)

func TestHeartbeatAfterRestartUsesFreshScanAboveCloudRevision(t *testing.T) {
	client, err := New("https://harness.example.test", "qa-runner", strings.Repeat("t", 32))
	if err != nil {
		t.Fatal(err)
	}
	client.inventoryRevision.Store(0)
	calls := 0
	client.http.Transport = transport(func(req *http.Request) (*http.Response, error) {
		calls++
		revision, _ := strconv.Atoi(req.Header.Get("X-Harness-Inventory-Revision"))
		if calls == 1 && revision == 1 {
			return &http.Response{StatusCode: 409, Header: http.Header{"X-Harness-Inventory-Revision": {"42"}}, Body: http.NoBody}, nil
		}
		if calls != 2 || revision != 43 {
			t.Fatalf("heartbeat %d revision %d", calls, revision)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("{}"))}, nil
	})
	if _, err := client.Heartbeat(context.Background(), protocol.Heartbeat{}); err == nil || calls != 1 {
		t.Fatal("stale snapshot must not be retried")
	}
	if _, err := client.Heartbeat(context.Background(), protocol.Heartbeat{}); err != nil {
		t.Fatal(err)
	}
}

func (f transport) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func TestClaimUsesTheExistingCloudProtocol(t *testing.T) {
	token := strings.Repeat("t", 32)
	client, err := New("https://harness.example.test", "qa-runner", token)
	if err != nil {
		t.Fatal(err)
	}
	client.http.Transport = transport(func(req *http.Request) (*http.Response, error) {
		if req.URL.Path != "/api/harness/v1/runner/claim" || req.Header.Get("Authorization") != "Bearer "+token || req.Header.Get("X-Harness-Runner-Name") != "" {
			t.Fatalf("unexpected claim request: %s", req.URL)
		}
		var body struct {
			NodeID  string `json:"nodeId"`
			Version int    `json:"protocolVersion"`
			protocol.Claim
		}
		if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		if body.NodeID != "qa-runner" || body.Version != 1 || body.HardwareHashes == nil || body.BuildScope != "installed" {
			t.Fatalf("claim body = %+v", body)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"assignment":null,"serverTime":1}`))}, nil
	})
	if _, err := client.Claim(context.Background(), protocol.Claim{BuildScope: "installed"}); err != nil {
		t.Fatal(err)
	}
}

func TestHeartbeatNameIsOptionalHeaderOnOldCloudPayload(t *testing.T) {
	client, err := New("https://harness.example.test", "qa-runner", strings.Repeat("t", 32))
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"研发 Mac + QA", "", "qa\nbad", strings.Repeat("a", 129)} {
		client.http.Transport = transport(func(req *http.Request) (*http.Response, error) {
			if req.Header.Get("X-Harness-Incomplete-Platforms") != "android,ios" {
				t.Fatal("missing partial scan metadata")
			}
			header := req.Header.Get("X-Harness-Runner-Name")
			if name == "研发 Mac + QA" && header != url.PathEscape(name) || name != "研发 Mac + QA" && header != "" {
				t.Fatalf("name header = %q for %q", header, name)
			}
			var fields map[string]json.RawMessage
			if err := json.NewDecoder(req.Body).Decode(&fields); err != nil {
				t.Fatal(err)
			}
			if len(fields) != 3 || string(fields["devices"]) != "[]" || string(fields["nodeId"]) != `"qa-runner"` || string(fields["protocolVersion"]) != "1" {
				t.Fatalf("strict v1 heartbeat body changed: %v", fields)
			}
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"ok":true}`))}, nil
		})
		if _, err := client.Heartbeat(context.Background(), protocol.Heartbeat{NodeName: name, FailedPlatforms: []string{"android", "ios"}}); err != nil {
			t.Fatal(err)
		}
	}
}

func TestUnconfirmedIdentityUsesHeartbeatHeaderWithoutAuthorizingHardware(t *testing.T) {
	client, err := New("https://harness.example.test", "qa-runner", strings.Repeat("t", 32))
	if err != nil {
		t.Fatal(err)
	}
	hash := strings.Repeat("a", 64)
	client.http.Transport = transport(func(req *http.Request) (*http.Response, error) {
		if req.Header.Get("X-Harness-Unconfirmed-Hardware") != hash {
			t.Fatal("missing device hint")
		}
		var body struct{ Devices []map[string]any }
		if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		d := body.Devices[0]
		if d["id"] != hash || d["connectionId"] != "usb-phone" || d["hardwareHash"] != nil || d["identityUnconfirmed"] != nil {
			t.Fatal("unconfirmed report changed verified identity or strict wire format", d)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"ok":true}`))}, nil
	})
	_, err = client.Heartbeat(t.Context(), protocol.Heartbeat{Devices: []protocol.Device{{ID: hash, ConnectionID: "usb-phone", IdentityUnconfirmed: true}}})
	if err != nil {
		t.Fatal(err)
	}
}

func TestRunnerDoesNotFollowCredentialRedirects(t *testing.T) {
	client, err := New("https://harness.example.test", "qa-runner", strings.Repeat("t", 32))
	if err != nil {
		t.Fatal(err)
	}
	requests := 0
	client.http.Transport = transport(func(req *http.Request) (*http.Response, error) {
		requests++
		return &http.Response{
			StatusCode: http.StatusTemporaryRedirect, Body: io.NopCloser(strings.NewReader("")),
			Header: http.Header{"Location": []string{"https://other.example.test/collect"}},
		}, nil
	})
	_, err = client.Heartbeat(context.Background(), protocol.Heartbeat{})
	var status *StatusError
	if !errors.As(err, &status) || status.Status != http.StatusTemporaryRedirect || requests != 1 {
		t.Fatalf("unexpected redirect outcome: %v, requests=%d", err, requests)
	}
}

func TestClaimDowngradesExternalCompletionOnlyAfterProtocolRejection(t *testing.T) {
	client, err := New("https://harness.example.test", "qa-runner", strings.Repeat("t", 32))
	if err != nil {
		t.Fatal(err)
	}
	attempts := 0
	client.http.Transport = transport(func(r *http.Request) (*http.Response, error) {
		var fields map[string]any
		if err := json.NewDecoder(r.Body).Decode(&fields); err != nil {
			t.Fatal(err)
		}
		attempts++
		if attempts == 1 && fields["supportsExternalCompletion"] == true {
			return &http.Response{StatusCode: 400, Body: io.NopCloser(strings.NewReader("{}"))}, nil
		}
		if _, present := fields["supportsExternalCompletion"]; present || fields["supportsHandoff"] != true {
			t.Fatalf("unexpected fallback %v", fields)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"assignment":null}`))}, nil
	})
	if _, err := client.Claim(context.Background(), protocol.Claim{SupportsExternalCompletion: true, SupportsHandoff: true}); err != nil || attempts != 2 {
		t.Fatal(err, attempts)
	}
	if _, err := client.Claim(context.Background(), protocol.Claim{SupportsHandoff: true, SupportsExternalCompletion: true}); err != nil || attempts != 3 {
		t.Fatal("repeated incompatible negotiation", err, attempts)
	}
}

func TestHandoffObservationSendsOriginalReceiptAndFallsBackOnlyOnOldSchema(t *testing.T) {
	for _, status := range []int{200, 400, 409, 503} {
		t.Run(strconv.Itoa(status), func(t *testing.T) {
			client, err := New("https://harness.example.test", "node", strings.Repeat("t", 32))
			if err != nil {
				t.Fatal(err)
			}
			proof := protocol.HandoffObservation{RequestID: "6fa3159b-7624-4727-bdab-20cbf1900474", ObservedAt: 123456}
			calls := 0
			client.http.Transport = transport(func(req *http.Request) (*http.Response, error) {
				calls++
				var wire struct {
					Mode, StepID, Challenge, PreviousRequestID string
					Observation                                *protocol.HandoffObservation
				}
				if err := json.NewDecoder(req.Body).Decode(&wire); err != nil {
					t.Fatal(err)
				}
				if wire.Mode != "observe" || wire.StepID != "screen" || wire.Challenge != "permission" || wire.PreviousRequestID != "previous" {
					t.Fatal(wire)
				}
				code := status
				if calls == 1 {
					if wire.Observation == nil || *wire.Observation != proof {
						t.Fatal(wire)
					}
				} else {
					if calls != 2 || status != 400 || wire.Observation != nil {
						t.Fatal(calls, wire)
					}
					code = 200
				}
				return &http.Response{StatusCode: code, Body: io.NopCloser(strings.NewReader(`{"handoff":{"state":"completed"},"serverTime":125000}`))}, nil
			})
			h, _, err := client.ObserveHandoff(context.Background(), protocol.Lease{}, "screen", "permission", "previous", proof)
			if status == 400 || status == 200 {
				if err != nil || h.State != "completed" {
					t.Fatal(h, err)
				}
			} else if err == nil || calls != 1 {
				t.Fatal(status, calls, err)
			}
		})
	}
}

func TestEventBoundsOldJournalMessagesAtTheWire(t *testing.T) {
	client, err := New("https://harness.example.test", "qa-runner", strings.Repeat("t", 32))
	if err != nil {
		t.Fatal(err)
	}
	for _, message := range []string{strings.Repeat("中", 2000), strings.Repeat("时", 2218), strings.Repeat("中", 1999) + "📱", strings.Repeat("📱", 1000), strings.Repeat("📱", 1001)} {
		event := protocol.Event{Sequence: 2, Kind: "recovery", StepID: "choose", Message: message}
		client.http.Transport = transport(func(req *http.Request) (*http.Response, error) {
			var received struct{ Event protocol.Event }
			if err := json.NewDecoder(req.Body).Decode(&received); err != nil {
				t.Fatal(err)
			}
			got := received.Event
			if got.Sequence != 2 || got.StepID != "choose" || !utf8.ValidString(got.Message) || len(utf16.Encode([]rune(got.Message))) > 2000 {
				t.Fatal("invalid event or string length")
			}
			if len(utf16.Encode([]rune(message))) <= 2000 {
				if got.Message != message {
					t.Fatal("changed a valid event")
				}
			} else if !strings.HasSuffix(got.Message, "…") || !strings.HasPrefix(message, strings.TrimSuffix(got.Message, "…")) {
				t.Fatal("invalid truncated prefix")
			}
			return &http.Response{StatusCode: 200, Body: http.NoBody}, nil
		})
		if err := client.Event(t.Context(), protocol.Lease{}, event); err != nil {
			t.Fatal(err)
		}
	}
}

func TestLongHandoffCapabilityOnClaimAndAcceptance(t *testing.T) {
	client, err := New("https://harness.example.test", "qa-runner", strings.Repeat("t", 32))
	if err != nil {
		t.Fatal(err)
	}
	client.http.Transport = transport(func(req *http.Request) (*http.Response, error) {
		if req.Header.Get("X-Harness-Long-Handoff") != "1" || req.Header.Get("X-Harness-Live-Navigation") != "1" {
			t.Fatalf("missing capability on %s", req.URL.Path)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("{}"))}, nil
	})
	if _, err := client.Claim(t.Context(), protocol.Claim{SupportsHandoff: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := client.AcceptClaim(t.Context(), protocol.Lease{}, "phone", "usb"); err != nil {
		t.Fatal(err)
	}
}

func TestTransitionReceiptDowngradesOnlyAfterSchemaRejection(t *testing.T) {
	for _, tc := range []struct {
		source        string
		status, calls int
	}{
		{"observed-transition", 200, 1},
		{"observed-transition", 400, 2},
		{"observed-transition", 409, 1},
		{"observed-state", 400, 1},
	} {
		t.Run(tc.source+"/"+strconv.Itoa(tc.status), func(t *testing.T) {
			client, err := New("https://harness.example.test", "qa-runner", strings.Repeat("t", 32))
			if err != nil {
				t.Fatal(err)
			}
			event := protocol.Event{Kind: "step", StepID: "pair", Sequence: 3, Message: "已记录本步现场", CompletionSource: tc.source}
			calls := 0
			client.http.Transport = transport(func(r *http.Request) (*http.Response, error) {
				var wire struct{ Event protocol.Event }
				if err := json.NewDecoder(r.Body).Decode(&wire); err != nil {
					t.Fatal(err)
				}
				want, code := event, tc.status
				if calls > 0 {
					want.CompletionSource, code = "", 200
				}
				if wire.Event != want {
					t.Fatalf("unexpected receipt: %+v", wire.Event)
				}
				calls++
				return &http.Response{StatusCode: code, Body: http.NoBody}, nil
			})
			err = client.Event(t.Context(), protocol.Lease{}, event)
			if calls != tc.calls || (err == nil) != (tc.status == 200 || tc.calls == 2) {
				t.Fatalf("calls=%d err=%v", calls, err)
			}
		})
	}
}
