package runner

import (
	"context"
	"regexp"
	"strings"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

// Only single, clearly app-local instructions opt into returning from Home.
// A request about another app, device, external service or personal input keeps the operator in control.
var appLocalTask = regexp.MustCompile(`(?i)^(?:请|请先)?在(?:这台手机的?)?(?:花火|被测应用|目标应用|当前应用|本应用|app内|app中)[^。；;\n]{0,30}(?:点击|轻点|点按|点选|打开|查看|选择|滑动|长按|勾选)[^。；;\n]{1,50}[。.]?$`)
var externalTask = regexp.MustCompile(`(?i)其他|其它|外部|系统|设置里|通知|浏览器|别的|另一个|返回桌面|切换|离开|跳转|微信|支付宝|短信|邮件|蓝牙|硬件|外设|app\s*store|testflight|safari|chrome|另一台|然后|之后|并|相机|相册|邮箱|应用外|接码|分享|第三方|前往|文件|配对|再去`)

func handoffOnApp(step protocol.Step) bool {
	task := strings.TrimSpace(step.Prompt)
	return step.Action == "handoff" && appLocalTask.MatchString(task) && !externalTask.MatchString(task) && !sensitiveHandoffStep(step)
}

type handoffHomeSession interface {
	RememberHandoffApp(context.Context)
	RestoreHandoffFromHome(context.Context, func() error) (bool, error)
}

func (e Executor) checkHandoffHome(ctx context.Context, j *Journal, step protocol.Step, device handoffHomeSession) error {
	bound, stop := context.WithDeadline(ctx, time.UnixMilli(j.HandoffUntil))
	defer stop()
	probe, stop := context.WithTimeout(bound, 5*time.Second)
	defer stop()
	var saveErr error
	_, _ = device.RestoreHandoffFromHome(probe, func() error {
		if err := probe.Err(); err != nil {
			return err
		}
		j.HandoffHomeAttempt = true
		saveErr = e.append(j, "recovery", step.ID, "已核对系统桌面，正在返回本步原来使用的应用。", false)
		return saveErr
	})
	// A driver error/ambiguous dispatch keeps the durable intent. Reconcile
	// through the same foreground+proof read; never treat activation as completion.
	return saveErr
}
