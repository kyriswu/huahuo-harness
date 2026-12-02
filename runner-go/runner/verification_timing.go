package runner

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

// Labels come from the verification operations, never from the screen. Keep
// constant-sized statistics per operation even when polling for minutes.
type verificationTimes struct {
	groups []verificationGroup
}

type verificationGroup struct {
	label                        string
	count, timeouts, otherErrors int
	total                        int64
	slowest                      [3]int64 // ascending; the smallest entry is replaced first
}

func (v *verificationTimes) add(label string, start time.Time, err error) {
	if v == nil {
		return
	}
	i := slices.IndexFunc(v.groups, func(g verificationGroup) bool { return g.label == label })
	if i < 0 {
		i = len(v.groups)
		v.groups = append(v.groups, verificationGroup{label: label})
	}
	g := &v.groups[i]
	ms := time.Since(start).Milliseconds()
	g.count++
	g.total += ms
	if ms > g.slowest[0] {
		g.slowest[0] = ms
		slices.Sort(g.slowest[:])
	}
	if errors.Is(err, context.DeadlineExceeded) {
		g.timeouts++
	} else if err != nil {
		g.otherErrors++
	}
}

func (v *verificationTimes) publish(e Executor, j *Journal, id string) error {
	if len(v.groups) == 0 {
		return nil
	}
	var parts []string
	for _, g := range v.groups {
		var line strings.Builder
		if g.count == 1 {
			fmt.Fprintf(&line, "%s %dms", g.label, g.total)
		} else {
			fmt.Fprintf(&line, "%s %d 次，共 %dms，最慢 ", g.label, g.count, g.total)
			for n := 0; n < min(g.count, len(g.slowest)); n++ {
				if n > 0 {
					line.WriteString("、")
				}
				fmt.Fprintf(&line, "%dms", g.slowest[len(g.slowest)-1-n])
			}
		}
		if g.timeouts > 0 {
			fmt.Fprintf(&line, "，超时 %d 次", g.timeouts)
		}
		if g.otherErrors > 0 {
			fmt.Fprintf(&line, "，未读到 %d 次", g.otherErrors)
		}
		parts = append(parts, line.String())
	}
	return e.append(j, "recovery", id, "核验用时 · "+strings.Join(parts, " · "), false)
}

func (v *verificationTimes) read(ctx context.Context, window time.Duration, label string, check func(context.Context) error) error {
	probe, stop := context.WithTimeout(ctx, window)
	defer stop()
	start := time.Now()
	err := check(probe)
	if err == nil {
		err = probe.Err()
	}
	v.add(label, start, err)
	return err
}

func (v *verificationTimes) markers(ctx context.Context, session Session, j *Journal, step protocol.Step, group []protocol.Step, label string) (map[string]markerState, error) {
	var states map[string]markerState
	for attempt := 0; ; attempt++ {
		err := v.read(ctx, time.Duration(step.TimeoutMs)*time.Millisecond, label, func(probe context.Context) error {
			var err error
			states, err = readMarkers(probe, session, j, group)
			return err
		})
		if err == nil {
			return states, nil
		}
		if attempt != 0 || !interruptedPageRead(err) || ctx.Err() != nil {
			return nil, err
		}
	}
}
