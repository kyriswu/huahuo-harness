//go:build !darwin || !cgo

package ios

func hostNetworkChanged() bool { return false }
