//go:build !darwin || !cgo

package ios

func openNativeWDAContainer(udid, bundle string) (wdaContainer, error) {
	return nil, ErrEndpointUnavailable
}
