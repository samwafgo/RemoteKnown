//go:build windows

package privacyscreen

import (
	"syscall"
	"unsafe"
)

func newTopKeeper() *topKeeper {
	return newTopKeeperWithOps(topWindowOps{
		getPrev: func(h uintptr) uintptr {
			prev, _, _ := pGetWindow.Call(h, gwHwndPrev)
			return prev
		},
		isVisible: func(h uintptr) bool {
			v, _, _ := pIsWindowVisible.Call(h)
			return v != 0
		},
		hasArea: hasArea,
		className: windowClass,
		raiseTopmost: func(hwnd uintptr) {
			pSetWindowPos.Call(hwnd, hwndTopmost, 0, 0, 0, 0,
				swpNoMove|swpNoSize|swpNoActivate)
		},
	})
}

func windowClass(h uintptr) string {
	buf := make([]uint16, 128)
	n, _, _ := pGetClassNameW.Call(h, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if n == 0 {
		return "?"
	}
	return syscall.UTF16ToString(buf[:n])
}

func hasArea(h uintptr) bool {
	var rc rect
	pGetWindowRect.Call(h, uintptr(unsafe.Pointer(&rc)))
	return rc.R-rc.L > 0 && rc.B-rc.T > 0
}
