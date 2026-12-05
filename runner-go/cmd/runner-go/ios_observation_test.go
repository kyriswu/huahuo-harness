package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"

	"huahuo.dev/harness/runner/platform/ios"
	"huahuo.dev/harness/runner/protocol"
	"huahuo.dev/harness/runner/runner"
)

func TestIOSMissingRequiresReadableContentAndDisconnectedTapResumes(t *testing.T) {
	const app = "com.example.app"
	const udid = "00008030-0000000000000001"
	for _, scenario := range []string{"matched", "delayed-match", "appeared-during-probe", "empty-window", "readable-page", "lost-tap-reply"} {
		t.Run(scenario, func(t *testing.T) {
			var clicks, targetReads, contentProbes atomic.Int32
			var receipt atomic.Bool
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				path := r.URL.Path
				switch {
				case path == "/status":
					fmt.Fprint(w, `{"value":{"ready":true,"os":{"name":"iOS"},"build":{"productBundleIdentifier":"example.wda"}}}`)
				case path == "/session":
					fmt.Fprint(w, `{"value":{"sessionId":"audit"}}`)
				case path == "/session/audit/element/ui-element/rect":
					fmt.Fprint(w, `{"value":{"x":24,"y":52,"width":60,"height":36}}`)
				case strings.HasSuffix(path, "/activeAppInfo"):
					fmt.Fprint(w, `{"value":{"bundleId":"com.example.app"}}`)
				case strings.HasSuffix(path, "/alert/text"):
					w.WriteHeader(http.StatusNotFound)
					fmt.Fprint(w, `{"value":{"error":"no such alert"}}`)
				case strings.HasSuffix(path, "/element"):
					contentProbes.Add(1)
					var selector map[string]string
					if err := json.NewDecoder(r.Body).Decode(&selector); err != nil || selector["using"] != "predicate string" || !strings.Contains(selector["value"], "XCUIElementTypeStaticText") {
						t.Errorf("unexpected content query: %v %v", selector, err)
					}
					if scenario == "readable-page" || scenario == "appeared-during-probe" {
						fmt.Fprint(w, `{"value":{"ELEMENT":"another-label"}}`)
					} else {
						w.WriteHeader(http.StatusNotFound)
						fmt.Fprint(w, `{"value":{"error":"no such element"}}`)
					}
				case strings.HasSuffix(path, "/elements"):
					var selector map[string]string
					if err := json.NewDecoder(r.Body).Decode(&selector); err != nil {
						t.Error(err)
					}
					count := targetReads.Add(1)
					appeared := scenario == "delayed-match" && count >= 2 || scenario == "appeared-during-probe" && contentProbes.Load() > 0
					if scenario == "matched" || appeared || scenario == "lost-tap-reply" && (selector["value"] == "submit" || receipt.Load()) {
						fmt.Fprint(w, `{"value":[{"ELEMENT":"ui-element"}]}`)
					} else {
						fmt.Fprint(w, `{"value":[]}`)
					}
				case strings.HasSuffix(path, "/displayed"):
					fmt.Fprint(w, `{"value":true}`)
				case strings.HasSuffix(path, "/text"):
					fmt.Fprint(w, `{"value":"ok"}`)
				case strings.HasSuffix(path, "/click"):
					clicks.Add(1)
					receipt.Store(true)
					// The device performed the tap, but its acknowledgement never arrived.
					connection, _, err := w.(http.Hijacker).Hijack()
					if err != nil {
						t.Error(err)
						return
					}
					_ = connection.Close()
				default:
					t.Errorf("unexpected WDA request %s", path)
				}
			}))
			defer server.Close()
			phone := ios.Device{UDID: udid, HardwareHash: ios.HardwareHash(udid), Connection: ios.Connected}
			platform := ios.Driver{Endpoints: map[string]string{udid: server.URL}}
			raw, err := platform.OpenSession(t.Context(), phone, app)
			if err != nil {
				t.Fatal(err)
			}
			session := iosSession{Session: raw}
			step := protocol.Step{ID: "s1", Action: "assertVisible", Target: protocol.Locator{Using: "accessibility id", Value: "target"}, TimeoutMs: 350}
			if scenario == "delayed-match" {
				step.TimeoutMs = 2000
			}
			if scenario == "lost-tap-reply" {
				step.Action = "tap"
				step.Target.Value = "submit"
				step.After = &protocol.Locator{Using: "accessibility id", Value: "receipt"}
			}
			job := protocol.Job{RunID: "test", CaseID: "case", Platform: protocol.IOS, AppID: app, Steps: []protocol.Step{step}}
			j := runner.Journal{Assignment: protocol.Assignment{Job: job, DeviceID: phone.HardwareHash, HardwareHash: phone.HardwareHash, ConnectionID: udid, LeaseToken: "392da001-1d1b-4bae-a731-afccd3137132"}}
			store, err := runner.NewJournalStore(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			executor := runner.Executor{Store: store}
			result, err := executor.Execute(t.Context(), session, &j)
			if scenario == "lost-tap-reply" {
				if result != nil || !errors.Is(err, runner.ErrDeviceDisconnected) || j.PendingStep != step.ID || !j.PendingTapProof {
					t.Fatalf("checkpoint=%+v result=%+v err=%v", j, result, err)
				}
				saved, err := store.Load()
				if err != nil || len(saved) != 1 {
					t.Fatal(saved, err)
				}
				result, err = executor.Execute(t.Context(), session, &saved[0])
				if err != nil || result == nil || result.Verdict != "passed" || clicks.Load() != 1 || saved[0].Checkpoint != 1 {
					t.Fatal(result, err, clicks.Load())
				}
				return
			}
			want := "failed"
			probes := int32(1)
			if scenario == "matched" || scenario == "delayed-match" {
				want = "passed"
				probes = 0
			} else if scenario == "appeared-during-probe" {
				want = "passed"
			} else if scenario == "empty-window" {
				want = "inconclusive"
			}
			if err != nil || result == nil || result.Verdict != want || contentProbes.Load() != probes || clicks.Load() != 0 {
				t.Fatal(result, err, contentProbes.Load(), clicks.Load())
			}
		})
	}
}

func TestIOSTransportLossExcludesOrdinaryTimeoutAndCommandErrors(t *testing.T) {
	for _, err := range []error{io.EOF, io.ErrUnexpectedEOF, syscall.ECONNRESET, syscall.ECONNREFUSED} {
		if !errors.Is(mapIOSError(err), runner.ErrDeviceDisconnected) {
			t.Fatal(err)
		}
	}
	if err := mapIOSError(&url.Error{Op: "Get", Err: ios.ErrWDABridgeMissing}); err != ios.ErrWDABridgeMissing {
		t.Fatal("missing signed helper channel must preserve its actionable cause", err)
	}
	if err := mapIOSError(ios.ErrEndpointUnavailable); !errors.Is(err, runner.ErrSessionLost) || errors.Is(err, runner.ErrDeviceDisconnected) {
		t.Fatal("unavailable WDA endpoint must retry the session while device discovery remains independent", err)
	}
	for _, err := range []error{context.DeadlineExceeded, context.Canceled, &ios.CommandError{Code: "no such element", Status: 404}} {
		if errors.Is(mapIOSError(err), runner.ErrDeviceDisconnected) {
			t.Fatal(err)
		}
	}
}
