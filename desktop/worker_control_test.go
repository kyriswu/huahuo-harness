package main

import (
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestControlPathPreservesOtherFilesAndRecoversStaleSocket(t *testing.T) {
	path, err := workerSocketPath(filepath.Join(t.TempDir(), "test-config"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(path) })
	if err := os.WriteFile(path, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	start := func() (*workerHandle, error) {
		return openManagedWorker(path, exec.Command("/usr/bin/true"))
	}
	if _, err := start(); err == nil {
		t.Fatal("occupied control path allowed a launch")
	}
	if data, err := os.ReadFile(path); string(data) != "keep" || err != nil {
		t.Fatalf("occupied path was overwritten: %v", err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		worker, err := start()
		if err != nil || worker.cmd == nil {
			t.Fatalf("attempt %d: %v", i, err)
		}
		worker.wait()
	}
}

func TestAnUnrecognizedWatcherDoesNotStartAnotherWorker(t *testing.T) {
	path, err := workerSocketPath(filepath.Join(t.TempDir(), "test-config"))
	if err != nil {
		t.Fatal(err)
	}
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	done := make(chan error, 1)
	go func() {
		conn, err := listener.Accept()
		if err == nil {
			defer conn.Close()
			var command [6]byte
			_, err = io.ReadFull(conn, command[:])
			if err == nil && string(command[:]) == "WATCH\n" {
				_, err = io.WriteString(conn, "ERROR\n")
			}
		}
		done <- err
	}()
	cmd := exec.Command("/usr/bin/true")
	if _, err := openManagedWorker(path, cmd); err == nil || cmd.Process != nil {
		t.Fatal("unrecognized peer was replaced or reported healthy")
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestFailedStopCanBeRetriedOnTheSameWatcher(t *testing.T) {
	watch, peer := net.Pipe()
	defer watch.Close()
	if err := peer.Close(); err != nil {
		t.Fatal(err)
	}
	child := &runnerProcess{workerHandle: &workerHandle{watch: watch}, stop: make(chan struct{}), done: make(chan struct{})}
	s := &supervisor{current: child}
	for i := 0; i < 2; i++ {
		if err := s.stop(); err == nil {
			t.Fatal("closed watcher returned successful stop")
		}
	}
	if _, err := s.configure(settingsInput{}); err == nil || s.status().State != "stopping" {
		t.Fatal("unconfirmed stop released the worker")
	}
	if err := s.start(); err == nil {
		t.Fatal("allowed a new run while stop is unconfirmed")
	}
}
