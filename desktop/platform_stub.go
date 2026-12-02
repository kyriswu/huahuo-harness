//go:build !darwin || !cgo

package main

func showAdmin(string)        {}
func loginStatus() string     { return "unavailable" }
func setLogin(bool) bool      { return false }
func openLoginSettings() bool { return false }
func requestNotifications()   {}
func notify(string, string)   {}

func desktopBundleVersion() string { return "" }
