package chaccess

import (
	"context"
	"errors"
	"fmt"

	"github.com/ClickHouse/clickhouse-go/v2"
)

// Privilege is a ClickHouse access type Aether manages as a read grant.
// Tables and views ignore dictGet/SHOW DICTIONARIES; dictionaries require
// them (modern ClickHouse denies dictGet-family functions without dictGet).
type Privilege string

// ObjectKind selects the privilege bundle Aether grants for a catalog object.
// Tables and views need only SELECT; dictionaries need the dictionary
// privileges to be readable.
type ObjectKind int

const (
	// KindTable covers ordinary tables and views.
	KindTable ObjectKind = iota
	// KindDictionary covers ClickHouse dictionaries.
	KindDictionary
)

const (
	AccessSelect           Privilege = "SELECT"
	AccessDictGet          Privilege = "dictGet"
	AccessShowDictionaries Privilege = "SHOW DICTIONARIES"
)

// privilegeOrder is the deterministic order privileges are emitted in a
// GRANT/REVOKE statement. It is also the full (modern) read bundle.
var privilegeOrder = []Privilege{AccessSelect, AccessDictGet, AccessShowDictionaries}

// PrivilegeMode selects the read bundle a warehouse server supports. Granular
// dictionary privileges (dictGet) exist from ClickHouse 23.x onward;
// pre-granular servers reject them, so Aether falls back to SELECT-only, which
// was the dictionary read privilege there.
type PrivilegeMode string

const (
	// PrivilegeModeFull grants SELECT, dictGet, SHOW DICTIONARIES per object.
	PrivilegeModeFull PrivilegeMode = "full"
	// PrivilegeModeLegacy grants SELECT only (pre-granular servers).
	PrivilegeModeLegacy PrivilegeMode = "legacy"
)

// BundleFor returns the privileges granted for an object of kind under mode.
// The returned slice is an independent copy; callers must not mutate it.
//
// The distinction matters because ClickHouse requires the grantor to hold
// every listed privilege WITH GRANT OPTION. Some managed services partially
// revoke the dictionary privileges on the `system` database, so emitting
// dictGet for a system table makes the whole GRANT unexecutable: no grantor
// can delegate what the platform revoked. Tables and views never need the
// dictionary privileges, so they must not ask for them.
//
// It panics on an unknown mode: callers must propagate DetectPrivilegeMode
// errors rather than passing the zero value.
func (m PrivilegeMode) BundleFor(kind ObjectKind) []Privilege {
	switch m {
	case PrivilegeModeLegacy:
		// Pre-granular servers grant dictionary reads via SELECT.
		return []Privilege{AccessSelect}
	case PrivilegeModeFull:
		if kind == KindDictionary {
			return append([]Privilege(nil), privilegeOrder...)
		}
		return []Privilege{AccessSelect}
	default:
		// DetectPrivilegeMode only returns the two defined modes and callers
		// must propagate its error; an unknown mode is an internal invariant
		// violation, so fail loudly instead of silently picking a bundle.
		panic("BundleFor: unknown privilege mode " + string(m))
	}
}

// GrantPrivilege is one (object, privilege) pair: the unit of the ClickHouse
// DDL diff. Grant itself stays the object-level key — tables, views, and
// dictionaries share the name-based grant model.
type GrantPrivilege struct {
	Grant
	Access Privilege
}

// DetectPrivilegeMode probes the provisioner connection for granular
// dictionary privileges (dictGet, SHOW DICTIONARIES).
//
// The direct read of system.privileges is authoritative: it is world-readable
// on servers that have the table (a static catalog; no grant required), while
// system.columns is access-filtered, so a metadata-first probe would
// misclassify a least-privilege provisioner's modern server as legacy. Only
// when the direct read fails does the existence probe decide: zero visible
// columns falls back to legacy — the table is absent on pre-granular servers,
// or, narrowly, the provisioner's metadata view is filtered. Anything else
// propagates the error so a transient outage cannot silently flip modes.
func DetectPrivilegeMode(ctx context.Context, conn clickhouse.Conn) (PrivilegeMode, error) {
	var dictGet, showDictionaries uint64
	err := conn.QueryRow(ctx, `
		SELECT countIf(toString(privilege) = 'dictGet'),
		       countIf(toString(privilege) = 'SHOW DICTIONARIES')
		FROM system.privileges`).Scan(&dictGet, &showDictionaries)
	if err == nil {
		return modeFromProbe(true, dictGet > 0, showDictionaries > 0), nil
	}
	readErr := err

	var visible uint64
	metaErr := conn.QueryRow(ctx, `
		SELECT count() FROM system.columns
		WHERE database = 'system' AND table = 'privileges' AND name = 'privilege'`).Scan(&visible)
	switch {
	case metaErr != nil:
		return "", errors.Join(
			fmt.Errorf("probe system.privileges: %w", readErr),
			fmt.Errorf("probe system.privileges existence: %w", metaErr))
	case visible == 0:
		return PrivilegeModeLegacy, nil
	default:
		return "", fmt.Errorf("probe system.privileges: %w", readErr)
	}
}

// modeFromProbe maps privilege-catalog observations to a mode. Both
// dictionary privileges must be present for the modern bundle.
func modeFromProbe(hasPrivilegesTable, hasDictGet, hasShowDictionaries bool) PrivilegeMode {
	if hasPrivilegesTable && hasDictGet && hasShowDictionaries {
		return PrivilegeModeFull
	}
	return PrivilegeModeLegacy
}
