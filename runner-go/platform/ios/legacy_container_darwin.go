//go:build darwin && cgo

package ios

/*
#cgo LDFLAGS: -framework CoreFoundation
#include <stdlib.h>
#include "legacy_container_darwin.h"
*/
import "C"

import (
	"errors"
	"fmt"
	"io/fs"
	"unsafe"
)

type appleWDAContainer struct{ handle unsafe.Pointer }

func openNativeWDAContainer(udid, bundle string) (wdaContainer, error) {
	id, app := C.CString(udid), C.CString(bundle)
	defer C.free(unsafe.Pointer(id))
	defer C.free(unsafe.Pointer(app))
	c := new(appleWDAContainer)
	status := C.hwOpenContainer(id, app, &c.handle)
	if status != 0 || c.handle == nil {
		return nil, fmt.Errorf("已配对的 Wi-Fi 无法打开签名测试助手的私有容器（%08x）：%w", uint32(status), ErrEndpointUnavailable)
	}
	return c, nil
}

func afcStatus(code C.int) error {
	switch code {
	case 0:
		return nil
	case 8:
		return fs.ErrNotExist
	case 12:
		return errAFCIOTimeout
	default:
		return fmt.Errorf("iPhone 文件服务连接失败（%08x）：%w", uint32(code), ErrEndpointUnavailable)
	}
}

func (c *appleWDAContainer) file(name string, mode uint64) (C.uint64_t, error) {
	p := C.CString(name)
	defer C.free(unsafe.Pointer(p))
	var file C.uint64_t
	err := afcStatus(C.hwOpenFile(c.handle, p, C.uint64_t(mode), &file))
	return file, err
}

func (c *appleWDAContainer) read(name string, limit int) ([]byte, error) {
	f, err := c.file(name, 1) // AFC_FOPEN_RDONLY does not create missing files.
	if err != nil {
		return nil, err
	}
	defer C.hwCloseFile(c.handle, f)
	buf := make([]byte, min(limit+1, 64<<10))
	var data []byte
	for len(data) <= limit {
		n := C.size_t(min(len(buf), limit+1-len(data)))
		code := C.hwReadFile(c.handle, f, unsafe.Pointer(&buf[0]), &n)
		if code == 14 {
			break
		} // AFC_E_END_OF_DATA
		if err := afcStatus(code); err != nil {
			return nil, err
		}
		if n == 0 {
			break
		}
		if n > C.size_t(len(buf)) {
			return nil, errors.New("invalid Apple file service read")
		}
		data = append(data, buf[:int(n)]...)
	}
	if len(data) > limit {
		return nil, errors.New("paired WDA response exceeds size limit")
	}
	return data, nil
}

func (c *appleWDAContainer) write(name string, data []byte) error {
	f, err := c.file(name, 3) // AFC_FOPEN_WRONLY | truncate
	if err != nil {
		return err
	}
	for len(data) > 0 {
		size := min(len(data), 64<<10)
		if err := afcStatus(C.hwWriteFile(c.handle, f, unsafe.Pointer(&data[0]), C.size_t(size))); err != nil {
			C.hwCloseFile(c.handle, f)
			return err
		}
		data = data[size:]
	}
	return afcStatus(C.hwCloseFile(c.handle, f))
}

func (c *appleWDAContainer) rename(from, to string) error {
	a, b := C.CString(from), C.CString(to)
	defer C.free(unsafe.Pointer(a))
	defer C.free(unsafe.Pointer(b))
	return afcStatus(C.hwRename(c.handle, a, b))
}

func (c *appleWDAContainer) remove(name string) {
	p := C.CString(name)
	defer C.free(unsafe.Pointer(p))
	C.hwRemove(c.handle, p)
}

func (c *appleWDAContainer) close() { C.hwCloseContainer(c.handle) }
