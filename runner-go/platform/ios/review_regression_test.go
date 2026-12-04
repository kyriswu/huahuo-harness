package ios

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestLegacyInventoryHasOneBudgetAcrossAllPhones(t *testing.T) {
	const second = "00008020-001A2C881108003E"
	const third = "00008020-001A2C881108004E"
	calls := 0
	started := time.Now()
	devices, err := discoverLegacy(t.Context(), func(ctx context.Context, args ...string) ([]byte, error) {
		calls++
		deadline, bounded := ctx.Deadline()
		if !bounded || time.Until(deadline) > 2*time.Second {
			t.Fatal("inventory must have one short budget before list or device reads")
		}
		if strings.Join(args, " ") == "list" {
			return []byte(`{"deviceList":["` + legacyFixtureUDID + `","` + second + `","` + third + `"]}`), nil
		}
		if strings.Join(args, " ") != "lockdown get --udid="+legacyFixtureUDID {
			t.Fatalf("timed-out phone must not start another fallback or phone read: %v", args)
		}
		<-ctx.Done()
		return nil, ctx.Err()
	})
	if !errors.Is(err, context.DeadlineExceeded) || len(devices) != 0 || calls != 2 || time.Since(started) > 6*time.Second {
		t.Fatalf("slow legacy phone blocked the whole inventory beyond one budget: devices=%v calls=%d duration=%s error=%v", devices, calls, time.Since(started), err)
	}
}

func TestLegacyMergeDoesNotRunHelperForOnlyModernAttachments(t *testing.T) {
	const modernID = "00008110-1234ABCD5678EF00"
	core := []Device{{UDID: modernID, OSVersion: "18.5", Connection: Connected}}
	devices, err := withLegacyInventory(t.Context(), core, nil,
		func(context.Context) (muxTransports, error) {
			return muxTransports{muxTransport{udid: strings.ToLower(modernID), kind: "USB"}: true}, nil
		},
		func(context.Context, ...string) ([]byte, error) {
			t.Fatal("a verified modern phone must work without starting the legacy helper")
			return nil, nil
		},
		func(context.Context, string, string) (legacyMuxDevice, error) {
			t.Fatal("no legacy phone should be routed")
			return legacyMuxDevice{}, nil
		})
	if err != nil || !reflect.DeepEqual(devices, core) {
		t.Fatalf("healthy modern inventory changed: %+v %v", devices, err)
	}
}

func TestLegacyMergePreservesVerifiedModernInventoryOnHelperFailure(t *testing.T) {
	const modernID = "00008110-1234ABCD5678EF00"
	core := []Device{{UDID: modernID, OSVersion: "18.5", Connection: Connected}}
	for _, failure := range []string{"command failure", "malformed list", "inventory deadline"} {
		t.Run(failure, func(t *testing.T) {
			devices, err := withLegacyInventory(t.Context(), core, nil,
				func(context.Context) (muxTransports, error) {
					return muxTransports{muxTransport{udid: strings.ToLower(legacyFixtureUDID), kind: "USB"}: true}, nil
				},
				func(ctx context.Context, _ ...string) ([]byte, error) {
					switch failure {
					case "command failure":
						return nil, errors.New("legacy helper failed")
					case "malformed list":
						return []byte(`not JSON`), nil
					default:
						<-ctx.Done()
						return nil, ctx.Err()
					}
				},
				func(context.Context, string, string) (legacyMuxDevice, error) {
					t.Fatal("failed legacy evidence cannot become a routed phone")
					return legacyMuxDevice{}, nil
				})
			if err != nil || !reflect.DeepEqual(devices, core) {
				t.Fatalf("legacy helper failure removed verified modern inventory: %+v %v", devices, err)
			}
		})
	}
}

func TestLegacyMergeDoesNotHideParentCancellationAsModernSuccess(t *testing.T) {
	const modernID = "00008110-1234ABCD5678EF00"
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	core := []Device{{UDID: modernID, OSVersion: "18.5", Connection: Connected}}
	devices, err := withLegacyInventory(ctx, core, nil,
		func(context.Context) (muxTransports, error) {
			return muxTransports{muxTransport{udid: strings.ToLower(legacyFixtureUDID), kind: "USB"}: true}, nil
		},
		func(ctx context.Context, _ ...string) ([]byte, error) {
			cancel()
			return nil, ctx.Err()
		},
		func(context.Context, string, string) (legacyMuxDevice, error) {
			t.Fatal("cancelled discovery cannot route a phone")
			return legacyMuxDevice{}, nil
		})
	if !errors.Is(err, context.Canceled) || len(devices) != 0 {
		t.Fatalf("caller cancellation was swallowed by the modern fallback: %+v %v", devices, err)
	}
}

func TestLegacyMergeSkipsModernPhoneReadsAndKeepsExactOldIdentity(t *testing.T) {
	const modernID = "00008110-1234ABCD5678EF00"
	core := []Device{{UDID: modernID, OSVersion: "18.5", Connection: Connected}}
	var commands []string
	devices, err := withLegacyInventory(t.Context(), core, nil,
		func(context.Context) (muxTransports, error) {
			return muxTransports{muxTransport{udid: strings.ToLower(legacyFixtureUDID), kind: "USB"}: true}, nil
		},
		func(_ context.Context, args ...string) ([]byte, error) {
			command := strings.Join(args, " ")
			commands = append(commands, command)
			switch command {
			case "list":
				return []byte(`{"deviceList":["` + modernID + `","` + legacyFixtureUDID + `"]}`), nil
			case "lockdown get --udid=" + legacyFixtureUDID:
				return legacyInfoFixture(t, legacyFixtureUDID, "16.0"), nil
			default:
				t.Fatalf("confirmed modern phone was unnecessarily queried through legacy helper: %v", args)
				return nil, nil
			}
		},
		func(_ context.Context, udid, requested string) (legacyMuxDevice, error) {
			if udid != legacyFixtureUDID || requested != "current" {
				t.Fatalf("legacy route lost its physical identity: %s %s", udid, requested)
			}
			return legacyMuxDevice{id: 19, kind: "usb"}, nil
		})
	if err != nil || len(commands) != 2 || len(devices) != 2 || devices[0] != core[0] ||
		devices[1].UDID != legacyFixtureUDID || devices[1].DebugTransport != "usb" || !isConnectedDevice(devices[1]) {
		t.Fatalf("mixed inventory did not retain exact modern and old devices: %+v commands=%v error=%v", devices, commands, err)
	}
}

func TestLegacyInventoryPreservesParentCancellationWithoutFallback(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	calls := 0
	devices, err := discoverLegacy(ctx, func(ctx context.Context, args ...string) ([]byte, error) {
		calls++
		if strings.Join(args, " ") == "list" {
			return []byte(`{"deviceList":["` + legacyFixtureUDID + `"]}`), nil
		}
		if strings.Join(args, " ") != "lockdown get --udid="+legacyFixtureUDID {
			t.Fatalf("parent cancellation must not trigger a new info fallback: %v", args)
		}
		cancel()
		return nil, ctx.Err()
	})
	if !errors.Is(err, context.Canceled) || len(devices) != 0 || calls != 2 {
		t.Fatalf("parent cancellation was lost or caused a fallback: devices=%v calls=%d error=%v", devices, calls, err)
	}
}

func TestLegacyInventoryIsSkippedOnlyForVerifiedModernAttachments(t *testing.T) {
	const modernID = "00008110-1234ABCD5678EF00"
	core := []Device{{UDID: modernID, OSVersion: "18.5", Connection: Connected}}
	modernRoutes := muxTransports{
		muxTransport{udid: strings.ToLower(modernID), kind: "USB"}:     true,
		muxTransport{udid: strings.ToLower(modernID), kind: "Network"}: true,
	}
	if needsLegacyInventory(core, modernRoutes) {
		t.Fatal("confirmed modern phone must not depend on the legacy helper")
	}
	unknown := muxTransports{muxTransport{udid: strings.ToLower(legacyFixtureUDID), kind: "USB"}: true}
	for _, devices := range [][]Device{nil, {{UDID: legacyFixtureUDID, OSVersion: "16.0", Connection: Connected}}, {{UDID: legacyFixtureUDID, Connection: Unauthorized}}} {
		if !needsLegacyInventory(devices, unknown) {
			t.Fatalf("unclassified or old attachment was incorrectly treated as modern: %+v", devices)
		}
	}
	if needsLegacyInventory(nil, muxTransports{}) {
		t.Fatal("an empty attachment inventory does not require starting a helper")
	}
}
