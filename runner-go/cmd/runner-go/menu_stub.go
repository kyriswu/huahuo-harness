//go:build !darwin || !cgo

package main

func menuCommand([]string) (bool, error) { return false, nil }
