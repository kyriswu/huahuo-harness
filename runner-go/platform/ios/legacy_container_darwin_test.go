//go:build darwin && cgo

package ios

import (
	"context"
	"errors"
	"io/fs"
	"testing"
)

func TestNativeAFCDistinguishesTimeoutFromLostDeviceService(t *testing.T) {
	if err := afcStatus(12); !errors.Is(err, context.DeadlineExceeded) || errors.Is(err, ErrEndpointUnavailable) {
		t.Fatalf("native file timeout changed session identity: %v", err)
	}
	if err := afcStatus(11); !errors.Is(err, ErrEndpointUnavailable) {
		t.Fatalf("lost native connection was hidden: %v", err)
	}
	if err := afcStatus(8); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("not-yet-published response counted as transport failure: %v", err)
	}
}
