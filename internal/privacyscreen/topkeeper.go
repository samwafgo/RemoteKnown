package privacyscreen

import (
	"sort"
	"strings"
	"sync"
)

// topKeeper 维持遮罩处在 z-order 顶端，并追踪当前真正压在遮罩之上、普通权限抢不过的窗口。
//
// 四个要点：
//  1. 沿 GW_HWNDPREV 从遮罩往上走，不能只看紧挨着的那一个（避免被长期置顶窗口挡住视线）。
//  2. 跳过不可见或零尺寸窗口，以及短暂的系统悬停提示气泡（tooltips_class32 / SysShadow）。
//  3. 反复抢不过的窗口拉入 unbeatable，避免每帧与任务管理器等高权限窗口死循环互抢。
//  4. 窗口一旦关闭、最小化或取消置顶落到遮罩下方，立即从 unbeatable 中清理，
//     保证角落状态角标能自动恢复为「正常生效」。
type topKeeper struct {
	mu         sync.Mutex
	ops        topWindowOps
	unbeatable map[uintptr]string // hwnd -> 类名，当前仍压在上面且抢不过的窗口
	lastTarget uintptr
	sameCount  int
}

type topWindowOps struct {
	getPrev      func(hwnd uintptr) uintptr
	isVisible    func(hwnd uintptr) bool
	hasArea      func(hwnd uintptr) bool
	className    func(hwnd uintptr) string
	raiseTopmost func(hwnd uintptr)
}

// giveUpAfter 连续对同一个窗口抢这么多次仍没解决，就认定抢不过
const giveUpAfter = 5

// isIgnoredOverlayClass 过滤掉短暂的系统悬停气泡和阴影窗口：
// 鼠标划过任务栏/托盘图标时 Windows 会在高层弹出 tooltips_class32，
// 它只显示 1 行提示字且很快消失，不应作为高权限遮挡告警一直打扰用户。
func isIgnoredOverlayClass(cls string) bool {
	switch strings.ToLower(strings.TrimSpace(cls)) {
	case "tooltips_class32", "sysshadow":
		return true
	default:
		return false
	}
}

func newTopKeeperWithOps(ops topWindowOps) *topKeeper {
	return &topKeeper{
		ops:        ops,
		unbeatable: make(map[uintptr]string),
	}
}

func (k *topKeeper) reset() {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.unbeatable = make(map[uintptr]string)
	k.lastTarget, k.sameCount = 0, 0
}

func (k *topKeeper) pruneInvisibleLocked() {
	for target, cls := range k.unbeatable {
		if isIgnoredOverlayClass(cls) || !k.ops.isVisible(target) || !k.ops.hasArea(target) {
			delete(k.unbeatable, target)
		}
	}
}

// uncovered 返回当前仍可见且盖不住的窗口类名（去重并排序，避免状态抖动）。
func (k *topKeeper) uncovered() []string {
	k.mu.Lock()
	defer k.mu.Unlock()
	if len(k.unbeatable) == 0 {
		return nil
	}
	k.pruneInvisibleLocked()
	if len(k.unbeatable) == 0 {
		return nil
	}
	seen := make(map[string]bool, len(k.unbeatable))
	out := make([]string, 0, len(k.unbeatable))
	for _, cls := range k.unbeatable {
		if !seen[cls] {
			seen[cls] = true
			out = append(out, cls)
		}
	}
	sort.Strings(out)
	return out
}

// ensure 检查并在需要时重新置顶，返回是否真的抢了一次。
func (k *topKeeper) ensure(hwnd uintptr) bool {
	k.mu.Lock()
	defer k.mu.Unlock()

	seenAbove := make(map[uintptr]bool)
	reachedTop := false
	h := hwnd
	for i := 0; i < 64; i++ {
		prev := k.ops.getPrev(h)
		if prev == 0 {
			reachedTop = true
			k.lastTarget, k.sameCount = 0, 0
			break
		}
		if !k.ops.isVisible(prev) || !k.ops.hasArea(prev) {
			h = prev
			continue
		}
		if cls, ok := k.unbeatable[prev]; ok {
			if isIgnoredOverlayClass(cls) {
				delete(k.unbeatable, prev)
			} else {
				seenAbove[prev] = true
			}
			h = prev
			continue
		}

		cls := k.ops.className(prev)
		if isIgnoredOverlayClass(cls) {
			h = prev
			continue
		}

		if prev == k.lastTarget {
			k.sameCount++
		} else {
			k.lastTarget, k.sameCount = prev, 1
		}
		if k.sameCount >= giveUpAfter {
			k.unbeatable[prev] = cls
			seenAbove[prev] = true
			k.lastTarget, k.sameCount = 0, 0
			h = prev
			continue
		}

		k.ops.raiseTopmost(hwnd)
		k.pruneInvisibleLocked()
		return true
	}

	if reachedTop {
		// 已经一路走到 z-order 顶端：不在 seenAbove 里的记录说明窗口已关闭、最小化或落到遮罩下方。
		for target := range k.unbeatable {
			if !seenAbove[target] {
				delete(k.unbeatable, target)
			}
		}
	} else {
		k.pruneInvisibleLocked()
	}
	return false
}
