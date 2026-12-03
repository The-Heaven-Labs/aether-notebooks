package chaccess

// Grant identifies one granted object (database + name) in a warehouse. The
// object kind is deliberately absent: tables, views, and dictionaries share
// the name-based grant model, and the privileges granted for an object are
// its mode's read bundle (see PrivilegeMode.Bundle).
type Grant struct {
	Database string
	Table    string
}

// RoleState is the desired grant set for one group role. The role's identity
// is its key in DesiredState.Roles.
type RoleState struct {
	Grants map[Grant]struct{}
}

// UserState is the desired state for one Aether user in a warehouse. The
// user's identity is its key in DesiredState.Users.
type UserState struct {
	Password     string
	Roles        []string
	DirectGrants map[Grant]struct{}
}

// DesiredState is the full desired ClickHouse access state for a warehouse.
type DesiredState struct {
	Roles map[string]RoleState
	Users map[string]UserState
	// Dictionaries is the set of granted objects that are ClickHouse
	// dictionaries. Grants absent from the set are treated as tables or views.
	// The reconcile fills it from the provisioner catalog before planning DDL;
	// a nil set means every object is a table.
	Dictionaries map[Grant]struct{}
}

// KindOf returns the object kind that selects g's privilege bundle.
func (d DesiredState) KindOf(g Grant) ObjectKind {
	return kindOf(g, d.Dictionaries)
}

// kindOf reports whether g needs the dictionary bundle.
func kindOf(g Grant, dictionaries map[Grant]struct{}) ObjectKind {
	if _, ok := dictionaries[g]; ok {
		return KindDictionary
	}
	return KindTable
}

// UserActual is the observed state of one ClickHouse user. DirectGrants is
// the observed objects (union of any managed privilege); DirectPrivileges is
// the raw (object, privilege) detail used for bundle-coverage checks and DDL.
type UserActual struct {
	Roles           map[string]struct{}
	DirectGrants    map[Grant]struct{}
	DefaultRolesAll bool
	// DirectPrivileges is the raw observed (object, privilege) set; every
	// entry is one of the managed read privileges.
	DirectPrivileges map[GrantPrivilege]struct{}
}

// WildcardGrant is an unexpected ClickHouse wildcard grant. Aether never
// creates these; they defeat table-level least privilege and make a
// warehouse fail closed (reconcile sets sync_status='error').
type WildcardGrant struct {
	Subject string // user or role name
	Scope   string // "db.*" or "*.*"
}

// ActualState is the observed ClickHouse access state. ForcePasswordReset is
// set by the caller when warehouses.applied_master_fp differs from the current
// master-key fingerprint (ClickHouse password hashes are salted and cannot be
// compared). Wildcards records unexpected wildcard grants; Statements ignores
// them and the reconcile fails the warehouse closed.
//
// Unexpected records drift outside Aether's model: role-to-role grants,
// namespace roles granted to users outside the namespace, and grants held
// WITH GRANT OPTION. It is informational (used for sync error reporting).
type ActualState struct {
	// Roles carries the observed objects (union of any managed privilege)
	// for drift reporting.
	Roles map[string]map[Grant]struct{}
	// RolePrivileges carries the raw observed (object, privilege) sets the
	// DDL diff and bundle-coverage checks consume.
	RolePrivileges     map[string]map[GrantPrivilege]struct{}
	Users              map[string]UserActual
	Wildcards          []WildcardGrant
	Unexpected         []string
	ForcePasswordReset bool
}

// HasWildcard reports whether any unexpected wildcard grant exists.
func (a ActualState) HasWildcard() bool { return len(a.Wildcards) > 0 }
