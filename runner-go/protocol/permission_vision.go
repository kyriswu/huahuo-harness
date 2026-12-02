package protocol

// PermissionVisionRequest describes one verified system permission dialog.
// Buttons retain the exact native labels, including duplicate labels.
type PermissionVisionRequest struct {
	StepID      string   `json:"stepId"`
	DeviceID    string   `json:"deviceId"`
	CapturedAt  int64    `json:"capturedAt"`
	ScreenScope string   `json:"screenScope"`
	Buttons     []string `json:"buttons"`
	Screenshot  []byte   `json:"screenshot"`
}
