package ios

import (
	"context"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// CoreDeviceAvailable avoids invoking the developer-tools launcher on Macs
// without full Xcode. Respect the selected installation, including Xcode betas.
func CoreDeviceAvailable(ctx context.Context) bool {
	dir := os.Getenv("DEVELOPER_DIR")
	if dir == "" {
		ctx, cancel := context.WithTimeout(ctx, time.Second)
		defer cancel()
		value, err := exec.CommandContext(ctx, "/usr/bin/xcode-select", "-p").Output()
		if err != nil {
			return false
		}
		dir = strings.TrimSpace(string(value))
	}
	if !filepath.IsAbs(dir) {
		return false
	}
	if filepath.Ext(dir) == ".app" {
		dir = filepath.Join(dir, "Contents", "Developer")
	}
	tool, err := os.Stat(filepath.Join(dir, "usr", "bin", "devicectl"))
	return err == nil && tool.Mode().IsRegular() && tool.Mode().Perm()&0111 != 0
}

type wifiMetadata struct {
	name, model, version string
	address              netip.Addr
	checkedAt            time.Time
}

// The system inventory supplies the current UDID-to-address binding on every
// call. Only display metadata is reused between heartbeats.
type PairedWiFiInventory struct {
	mu       sync.Mutex
	metadata map[string]wifiMetadata
}

func (w *PairedWiFiInventory) Discover(ctx context.Context) ([]Device, error) {
	devices, err := discoverPairedWiFi(ctx)
	if err != nil {
		return nil, err
	}
	return w.identify(ctx, devices, readPairedWiFiMetadata)
}

func (w *PairedWiFiInventory) identify(ctx context.Context, devices []Device, read func(context.Context, *Device)) ([]Device, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	checkedAt := make([]time.Time, len(devices))
	var todo []int
	for i, device := range devices {
		entry, ok := w.metadata[device.UDID]
		if ok && entry.address == device.pairedAddress {
			// usbmuxd still lists this exact route. A slow display read must not drop the phone.
			devices[i].Name, devices[i].Model, devices[i].OSVersion = entry.name, entry.model, entry.version
			checkedAt[i] = entry.checkedAt
			if time.Since(entry.checkedAt) < time.Minute {
				continue
			}
		}
		todo = append(todo, i)
	}
	budget, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	var pending sync.WaitGroup
	work := make(chan int, len(todo))
	for _, i := range todo {
		work <- i
	}
	close(work)
	for range min(4, len(todo)) {
		pending.Add(1)
		go func() {
			defer pending.Done()
			for i := range work {
				if budget.Err() != nil {
					return
				}
				read(budget, &devices[i])
				checkedAt[i] = time.Now()
			}
		}()
	}
	pending.Wait()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	next := make(map[string]wifiMetadata, len(devices))
	found := devices[:0]
	for i, d := range devices {
		if d.Model != "" {
			next[d.UDID] = wifiMetadata{name: d.Name, model: d.Model, version: d.OSVersion,
				address: d.pairedAddress, checkedAt: checkedAt[i]}
		}
		if physicalProduct.MatchString(d.Model) {
			found = append(found, d)
		}
	}
	w.metadata = next
	return found, nil
}
