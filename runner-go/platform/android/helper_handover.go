package android

import (
	"context"
	"errors"
	"time"
)

// A signed receipt permits a bounded observation after closing the previous
// case. Only live ownership proof permits deleting a session.
func (s *Session) recoverPreviousHelper(ctx context.Context, app, owner string) error {
	check, cancel := context.WithTimeout(ctx, 22*time.Second)
	defer cancel()
	pid := s.helperPID(check)
	if pid == "" {
		present, err := s.helperServicePresent(check)
		if err != nil {
			return errors.Join(errForeignHelper, err)
		}
		if present {
			return errForeignHelper
		}
		return s.clearHelperOwner(owner)
	}
	original, err := s.helperWakeTarget(check, app)
	if err != nil {
		return errors.Join(errForeignHelper, err)
	}
	if err := s.checkDetachedHelper(check, owner, pid, ""); err != nil {
		return err
	}
	if err := s.wakeHelperTask(check, original); err != nil {
		return errors.Join(errForeignHelper, err)
	}
	if err := s.checkDetachedHelper(check, owner, pid, ""); err != nil {
		return err
	}

	helper, err := s.helperForward(check)
	if err != nil {
		return errors.Join(errForeignHelper, err)
	}
	closeSession := func() error {
		if err := s.checkDetachedHelper(check, owner, pid, helper.port); err != nil {
			return err
		}
		if front, err := s.foregroundTask(check); err != nil || front != original {
			return errForeignHelper
		}
		read, stop := context.WithTimeout(check, 3*time.Second)
		id, err := helper.listedSession(read, "", owner)
		stop()
		if err != nil || id == "" {
			return errForeignHelper
		}
		// The exact owned session ID fences DELETE against an intervening replacement.
		close, stop := context.WithTimeout(check, 3*time.Second)
		defer stop()
		if err := helper.request(close, "DELETE", "/session/"+id, nil, nil); err != nil {
			return errors.Join(errForeignHelper, err)
		}
		return nil
	}
	if err := errors.Join(closeSession(), s.removeForward(check, helper)); err != nil {
		return err
	}
	if err := s.waitHelperExit(check); err != nil {
		return errors.Join(errForeignHelper, err)
	}
	return s.clearHelperOwner(owner)
}

func (s *Session) checkDetachedHelper(ctx context.Context, owner, pid, forward string) error {
	if err := s.Verify(ctx); err != nil {
		return err
	}
	if err := s.checkHelperForwards(ctx, forward); err != nil {
		return err
	}
	watcher, err := s.watcherPID(ctx, owner)
	if err != nil || watcher != "" || s.helperPID(ctx) != pid {
		return errForeignHelper
	}
	return nil
}
