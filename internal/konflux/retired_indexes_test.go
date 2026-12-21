package konflux

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestPruneRetiredIndexRuns(t *testing.T) {
	repo := Repository{
		Name:           "operator",
		Application:    Application{Config: Config{Product: "osp"}},
		RetiredIndexes: []string{"4.19"},
	}
	for _, tc := range []struct {
		name    string
		owner   string
		removed bool
	}{
		{"operator-1-23-index-4-19-push.yaml", "osp-index-4.19", true},
		{"operator-next-index-4.19-pull-request.yaml", "osp-index", true},
		{"operator-next-index-4.190-push.yaml", "osp-index", false},
		{"operator-next-index-4-19-push.yaml", "osp-index-4.20", false},
		{"operator-nightly-index-4-19-push.yaml", "", false},
		{"operator-next-index-4-19-build.yaml", "osp-index", false},
		{"other-next-index-4-19-push.yaml", "osp-index", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, tc.name)
			content := "kind: PipelineRun\n"
			if tc.owner != "" {
				content = "# Generated for Konflux Application " + tc.owner + " by openshift-pipelines/hack. DO NOT EDIT\n" + content
			}
			if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := pruneRetiredIndexRuns(repo, dir); err != nil {
				t.Fatal(err)
			}
			_, err := os.Stat(path)
			if tc.removed && !errors.Is(err, os.ErrNotExist) || !tc.removed && err != nil {
				t.Fatalf("expected removed=%v, stat returned %v", tc.removed, err)
			}
		})
	}
}
