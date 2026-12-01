package envsubst

import (
	"os"
	"strings"
	"testing"
)

func TestApplyReplacesKnownVariables(t *testing.T) {
	t.Setenv("AETHER_TEST_SECRET", "s3cr3t")
	if got := Apply("user:${AETHER_TEST_SECRET}"); got != "user:s3cr3t" {
		t.Fatalf("Apply() = %q, want %q", got, "user:s3cr3t")
	}
}

func TestApplyLeavesUnknownVariablesIntact(t *testing.T) {
	os.Unsetenv("AETHER_TEST_MISSING")
	if got := Apply("${AETHER_TEST_MISSING}"); got != "${AETHER_TEST_MISSING}" {
		t.Fatalf("unknown variable must stay literal, got %q", got)
	}
}

func TestApplyIsSafeForPlainSecrets(t *testing.T) {
	for _, in := range []string{"", "plain-password", "pa$$word", "$notbraced"} {
		if got := Apply(in); got != in {
			t.Fatalf("Apply(%q) changed a value without ${...}: %q", in, got)
		}
	}
}

func TestApplyMultiple(t *testing.T) {
	t.Setenv("AETHER_TEST_A", "a")
	t.Setenv("AETHER_TEST_B", "b")
	if got := Apply("${AETHER_TEST_A}/${AETHER_TEST_B}"); got != "a/b" {
		t.Fatalf("Apply() = %q", got)
	}
	if !strings.Contains(Apply("x-${AETHER_TEST_A}"), "x-a") {
		t.Fatal("expected the placeholder to be replaced")
	}
}
