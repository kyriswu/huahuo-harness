package main

import (
	"context"
	"errors"
	"io"
	"net"
	"os"
	"time"
)

// Only the worker's scheduling loop can tell whether it owns an unfinished
// claim or a phone whose settings it still has to restore.
type updateReservation struct {
	supervisor *supervisor
	child      *runnerProcess
	worker     *workerHandle
	connection net.Conn
	stopped    bool
	ctx        context.Context
}

func (s *supervisor) reserveUpdate(ctx context.Context) (*updateReservation, error) {
	s.mu.Lock()
	child := s.current
	if s.updateReserved || child == nil || child.workerHandle == nil || child.stopping {
		s.mu.Unlock()
		return nil, errors.New("请等执行器启动并连接后再更新")
	}
	s.updateReserved = true
	reservation := &updateReservation{supervisor: s, child: child, worker: child.workerHandle, ctx: ctx}
	s.mu.Unlock()

	path, err := s.socketPath()
	if err == nil {
		reservation.connection, err = (&net.Dialer{Timeout: 3 * time.Second}).DialContext(ctx, "unix", path)
	}
	if err == nil {
		conn := reservation.connection
		interrupt := context.AfterFunc(ctx, func() { _ = conn.Close() })
		var reply [8]byte
		_, err = io.WriteString(conn, "DRAIN\n")
		if err == nil {
			_, err = io.ReadFull(conn, reply[:])
		}
		if !interrupt() || string(reply[:]) != "DRAINED\n" {
			err = errors.New("执行器未确认空闲")
		}
	}
	if err != nil || ctx.Err() != nil {
		reservation.release(false)
		return nil, errors.New("当前执行器未确认可以更新，请待任务结束后重试")
	}
	return reservation, nil
}

func (r *updateReservation) stopIdle(ctx context.Context) error {
	s := r.supervisor
	s.mu.Lock()
	if ctx.Err() != nil || s.current != r.child || r.child.stopping || r.child.workerHandle != r.worker {
		s.mu.Unlock()
		return errors.New("执行器已切换，请重新检查更新")
	}
	if err := r.worker.stop(); err != nil && !errors.Is(err, os.ErrProcessDone) {
		s.mu.Unlock()
		return errors.New("无法通知已空闲的执行器停止，已暂缓更新")
	}
	r.child.stopping = true
	close(r.child.stop)
	r.stopped = true
	s.mu.Unlock()
	select {
	case <-r.child.done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(15 * time.Second):
		return errors.New("执行器尚未确认退出，已暂缓更新")
	}
}

func (r *updateReservation) release(restart bool) {
	if r.connection != nil {
		_ = r.connection.Close()
	}
	s := r.supervisor
	finish := func() {
		s.mu.Lock()
		s.updateReserved = false
		s.mu.Unlock()
		if restart && r.stopped && r.ctx.Err() == nil {
			if err := s.start(); err != nil && s.onExit != nil {
				s.onExit()
			}
		}
	}
	if restart && r.stopped {
		select {
		case <-r.child.done:
		default:
			go func() {
				select {
				case <-r.child.done:
				case <-r.ctx.Done():
				}
				finish()
			}()
			return
		}
	}
	finish()
}
