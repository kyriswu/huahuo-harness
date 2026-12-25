package protocol

type GoalControl struct {
	ID       string `json:"id"`
	Label    string `json:"label"`
	Kind     string `json:"kind"`
	Tap      bool   `json:"tap,omitempty"`
	Focus    bool   `json:"focus,omitempty"`
	Disabled bool   `json:"disabled,omitempty"`
	Bounds   [4]int `json:"bounds"`
}

type GoalAction struct {
	Seq   int    `json:"seq"`
	Op    string `json:"op"`
	ID    string `json:"id,omitempty"`
	Value string `json:"value,omitempty"`
	Frame int    `json:"frame"`
}

type GoalObservation struct {
	Assistance string        `json:"assistance,omitempty"`
	Seq        int           `json:"seq"`
	Frame      int           `json:"frame"`
	Items      []GoalControl `json:"items"`
	Version    string        `json:"version"`
	Error      string        `json:"error,omitempty"`
	Shot       string        `json:"shot,omitempty"`
	Applied    bool          `json:"applied,omitempty"`
}

type GoalExchange struct {
	Lease
	HardwareHash string          `json:"hardwareHash"`
	ConnectionID string          `json:"connectionId"`
	Receipt      GoalObservation `json:"receipt"`
}

type GoalReply struct {
	Action *GoalAction `json:"action"`
	Stop   bool        `json:"stop"`
}
