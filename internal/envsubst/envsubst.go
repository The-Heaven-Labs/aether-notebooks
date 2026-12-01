// Package envsubst expands ${NAME} placeholders in stored secret values from
// the server process environment, so operators can keep credentials out of the
// database (connector passwords, model API keys, custom headers, ...).
package envsubst

import (
	"os"
	"strings"
)

// Apply replaces every ${NAME} whose NAME is set in the process environment.
// Placeholders for unset variables are left untouched, and values without a
// braced placeholder pass through unchanged — a literal password containing
// `$` must never be mangled.
func Apply(value string) string {
	if !strings.Contains(value, "${") {
		return value
	}
	var b strings.Builder
	b.Grow(len(value))
	for i := 0; i < len(value); {
		start := strings.Index(value[i:], "${")
		if start < 0 {
			b.WriteString(value[i:])
			break
		}
		start += i
		b.WriteString(value[i:start])
		end := strings.IndexByte(value[start+2:], '}')
		if end < 0 {
			b.WriteString(value[start:])
			break
		}
		end += start + 2
		name := value[start+2 : end]
		if env, ok := os.LookupEnv(name); ok && name != "" {
			b.WriteString(env)
		} else {
			b.WriteString(value[start : end+1])
		}
		i = end + 1
	}
	return b.String()
}
