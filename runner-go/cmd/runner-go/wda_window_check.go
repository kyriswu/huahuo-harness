package main

import (
	"context"
	"errors"

	"huahuo.dev/harness/runner/platform/ios"
	"huahuo.dev/harness/runner/protocol"
	"huahuo.dev/harness/runner/runner"
)

// Restrict this diagnostic run to the exact CoreDevice tunnel. The node's usual
// endpoint (e.g. a loopback forward) cannot attest which transport carried it.
func (d iosDriver) ForWindowProbe(mode string) runner.Driver {
	d.windowCheck = mode
	d.raw.Endpoints = nil
	return d
}

func (d iosDriver) windowRoute(ctx context.Context, report protocol.Device) (ios.Device, error) {
	device, err := ios.WindowCheckRoute(ctx, report.ConnectionID, d.windowCheck)
	if err != nil {
		return ios.Device{}, err
	}
	if device.HardwareHash != report.HardwareHash {
		return ios.Device{}, runner.ErrDeviceDisconnected
	}
	device.WDAOptions, err = d.wdaOptions(device)
	if err == nil && device.WDAOptions.BundleID == "" {
		return ios.Device{}, errors.New("请先配置这台 iPhone 的签名 WDA，才能核对读窗使用的连接。")
	}
	return device, err
}
