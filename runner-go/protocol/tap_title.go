package protocol

import "strings"

// UniqueTapTitle recognizes only the planner's complete, count-guarded text
// selector. A caller-supplied scope, index or other condition stays intact.
func UniqueTapTitle(target Locator, fields ...string) (title, literal string) {
	if target.Using != "xpath" || len(fields) == 0 {
		return "", ""
	}
	for _, quote := range []string{"'", "\""} {
		tail, ok := strings.CutPrefix(target.Value, "//*[@"+fields[0]+"="+quote)
		label, _, end := strings.Cut(tail, quote)
		if !ok || !end || label == "" || len(label) > 160 || strings.TrimSpace(label) != label || strings.ContainsAny(label, "\r\n\t") {
			continue
		}
		lit := quote + label + quote
		parts := make([]string, len(fields))
		for i, field := range fields {
			parts[i] = "@" + field + "=" + lit
		}
		base := "//*[" + strings.Join(parts, " or ") + "]"
		if target.Value == base+"[count("+base+")=1]" {
			return label, lit
		}
	}
	return "", ""
}
