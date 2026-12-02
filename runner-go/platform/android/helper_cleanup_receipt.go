package android

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
)

var errHelperReceipt = errors.New("无法核实 Android 测试助手的本机归属记录")

// Remember a launch intent before adb can create its detached instrumentation
// caller. A later case on the same node may then release that caller, after
// independently checking the live device and its exact process arguments.
func (s *Session) helperReceiptPath() string {
	state := s.driver.options.ReconnectStatePath
	if state == "" {
		return ""
	}
	scope := hardwareDigest(s.driver.options.NodeID + "\x00" + s.hardwareHash)
	return filepath.Join(filepath.Dir(state), "android-helper-"+scope+".receipt")
}

func (s *Session) signedReceipt(owner string) []byte {
	mac := hmac.New(sha256.New, s.driver.options.helperKey)
	mac.Write([]byte("huahuo/uia2/cleanup/v1\x00" + s.driver.options.NodeID + "\x00" + s.hardwareHash + "\x00" + owner))
	return []byte(owner + "\n" + hex.EncodeToString(mac.Sum(nil)) + "\n")
}

func (s *Session) pendingHelperOwner() (string, error) {
	s.driver.helperMu.Lock()
	defer s.driver.helperMu.Unlock()
	return s.readPendingOwner(s.helperReceiptPath())
}

// Called under helperMu. On disk the MAC also detects swapped device records.
func (s *Session) readPendingOwner(path string) (string, error) {
	if !hashPattern.MatchString(s.hardwareHash) {
		return "", errHelperReceipt
	}
	if path == "" {
		return s.driver.pendingOwners[s.hardwareHash], nil
	}
	file, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	defer file.Close()
	const size = 64 + 1 + 64 + 1
	raw, err := io.ReadAll(io.LimitReader(file, size+1))
	if err != nil {
		return "", err
	}
	if len(raw) != size || len(s.driver.options.helperKey) == 0 || !hashPattern.Match(raw[:64]) ||
		!hmac.Equal(raw, s.signedReceipt(string(raw[:64]))) {
		return "", errHelperReceipt
	}
	return string(raw[:64]), nil
}

func (s *Session) trackHelperOwner(owner string) error {
	if !hashPattern.MatchString(owner) {
		return errHelperReceipt
	}
	d := s.driver
	d.helperMu.Lock()
	defer d.helperMu.Unlock()
	path := s.helperReceiptPath()
	existing, err := s.readPendingOwner(path)
	if err != nil || existing == owner {
		return err
	}
	if existing != "" {
		return errForeignHelper
	}
	if path == "" {
		if d.pendingOwners == nil {
			d.pendingOwners = make(map[string]string)
		}
		d.pendingOwners[s.hardwareHash] = owner
		return nil
	}
	if len(d.options.helperKey) == 0 {
		return errHelperReceipt
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	file, err := os.CreateTemp(dir, ".android-helper-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	if _, err = file.Write(s.signedReceipt(owner)); err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err := os.Rename(file.Name(), path); err != nil {
		return err
	}
	folder, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer folder.Close()
	return folder.Sync()
}

func (s *Session) clearHelperOwner(owner string) error {
	if !hashPattern.MatchString(owner) {
		return errHelperReceipt
	}
	s.driver.helperMu.Lock()
	defer s.driver.helperMu.Unlock()
	path := s.helperReceiptPath()
	existing, err := s.readPendingOwner(path)
	if err != nil || existing != owner {
		return err
	}
	if path == "" {
		delete(s.driver.pendingOwners, s.hardwareHash)
		return nil
	}
	return os.Remove(path)
}
