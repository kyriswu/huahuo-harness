package protocol

// Only fixed public tab names may leave the device as discovered navigation.
// Even these labels require evidence of a native tab in the target application.
func LiveNavigationTabLabel(label string) bool {
	switch label {
	case "首页", "我的", "发现", "设置", "概览", "分类", "帮助",
		"Home", "Profile", "Explore", "Discover", "Settings", "Overview", "Categories", "Help":
		return true
	}
	return false
}

func (s Step) ReadOnlyNavigationCheckpoint() bool {
	switch s.Action {
	case "wait", "assertVisible", "assertText":
		return true
	}
	return false
}

// Validate explicit discovery scope before an offer or restored job is saved.
func (j Job) ValidNavigationStepIDs() bool {
	ids := j.Recovery.NavigationStepIDs
	if ids == nil {
		return true
	}
	if !j.Recovery.DiscoverNavigation || len(ids) == 0 || len(ids) > MaxCaseSteps {
		return false
	}
	eligible := map[string]bool{}
	for _, step := range j.Steps {
		// Duplicate IDs cannot uniquely bind an authorized checkpoint.
		_, duplicate := eligible[step.ID]
		eligible[step.ID] = !duplicate && step.ID != "" && step.ReadOnlyNavigationCheckpoint()
	}
	for _, id := range ids {
		if !eligible[id] {
			return false
		}
		delete(eligible, id)
	}
	return true
}
