//go:build tools

// Package tools pins the code generators this repository uses, so `go run`
// resolves them from the module graph instead of requiring a global install.
// Build-tagged out of normal builds; see the Taskfile `docs:swagger` task.
package tools

import _ "github.com/swaggo/swag/cmd/swag"
