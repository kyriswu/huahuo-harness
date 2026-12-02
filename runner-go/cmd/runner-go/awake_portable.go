//go:build !darwin || !cgo

package main

func nativeIdleSleepAssertion() func() { return nil }
