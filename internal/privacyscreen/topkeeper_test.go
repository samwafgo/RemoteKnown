package privacyscreen

import (
	"reflect"
	"testing"
)

type fakeWin struct {
	cls     string
	visible bool
	area    bool
}

type fakeZOrder struct {
	order   []uintptr // 从顶到底（index 0 是最顶层窗口）
	windows map[uintptr]*fakeWin
	raises  int
	onRaise func()
}

func (z *fakeZOrder) ops() topWindowOps {
	return topWindowOps{
		getPrev: func(h uintptr) uintptr {
			for i, id := range z.order {
				if id == h && i > 0 {
					return z.order[i-1]
				}
			}
			return 0
		},
		isVisible: func(h uintptr) bool {
			w := z.windows[h]
			return w != nil && w.visible
		},
		hasArea: func(h uintptr) bool {
			w := z.windows[h]
			return w != nil && w.area
		},
		className: func(h uintptr) string {
			w := z.windows[h]
			if w == nil {
				return "?"
			}
			return w.cls
		},
		raiseTopmost: func(hwnd uintptr) {
			z.raises++
			if z.onRaise != nil {
				z.onRaise()
			}
		},
	}
}

func TestTopKeeperIgnoresTransientTooltips(t *testing.T) {
	const mask, tip, shadow = 1, 2, 3
	z := &fakeZOrder{
		order: []uintptr{tip, shadow, mask},
		windows: map[uintptr]*fakeWin{
			tip:    {cls: "tooltips_class32", visible: true, area: true},
			shadow: {cls: "SysShadow", visible: true, area: true},
		},
	}
	k := newTopKeeperWithOps(z.ops())
	for i := 0; i < 10; i++ {
		if k.ensure(mask) {
			t.Fatal("不应与系统悬停气泡/阴影窗口互抢置顶")
		}
	}
	if z.raises != 0 {
		t.Fatalf("误触发抢置顶 %d 次", z.raises)
	}
	if got := k.uncovered(); len(got) != 0 {
		t.Fatalf("系统悬停气泡不应报成未遮盖窗口: %v", got)
	}
}

func TestTopKeeperPrunesClosedAndLoweredWindows(t *testing.T) {
	const mask, taskmgr, regedit = 1, 2, 3
	z := &fakeZOrder{
		order: []uintptr{taskmgr, regedit, mask},
		windows: map[uintptr]*fakeWin{
			taskmgr: {cls: "TaskManagerWindow", visible: true, area: true},
			regedit: {cls: "RegEdit_RegEdit", visible: true, area: true},
		},
	}
	k := newTopKeeperWithOps(z.ops())

	// 两个高权限窗口都抢不过，连续失败 giveUpAfter 次后记录进 uncovered
	for i := 0; i < giveUpAfter*2+2; i++ {
		k.ensure(mask)
	}
	if got, want := k.uncovered(), []string{"RegEdit_RegEdit", "TaskManagerWindow"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("uncovered = %v, 期望 %v", got, want)
	}

	// 情况 1：用户关闭/最小化任务管理器 -> uncovered 立刻只剩 RegEdit_RegEdit
	z.windows[taskmgr].visible = false
	if got, want := k.uncovered(), []string{"RegEdit_RegEdit"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("关闭任务管理器后未及时清除: %v", got)
	}

	// 情况 2：注册表编辑器取消置顶落到遮罩下方（仍可见） -> ensure 走到顶后自动清除
	z.order = []uintptr{mask, regedit}
	k.ensure(mask)
	if got := k.uncovered(); len(got) != 0 {
		t.Fatalf("落到遮罩下方后未清除: %v", got)
	}
}
