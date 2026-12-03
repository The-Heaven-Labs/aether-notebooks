package chaccess

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestDesiredStateKindOf(t *testing.T) {
	d := DesiredState{Dictionaries: map[Grant]struct{}{g("db1", "d1"): {}}}
	require.Equal(t, KindDictionary, d.KindOf(g("db1", "d1")))
	require.Equal(t, KindTable, d.KindOf(g("db1", "t1")))
	require.Equal(t, KindTable, DesiredState{}.KindOf(g("db1", "d1")))
}
