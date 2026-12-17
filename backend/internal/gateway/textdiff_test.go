package gateway

import (
	"reflect"
	"strconv"
	"strings"
	"testing"
)

func hunkLines(d turnTextDiff) []string {
	var out []string
	for _, h := range d.Hunks {
		out = append(out, h.Lines...)
	}
	return out
}

func TestDiffTurnTextModify(t *testing.T) {
	d := diffTurnText("one\n", "one\ntwo\n")
	if d.Added != 1 || d.Deleted != 0 || d.Coarse {
		t.Fatalf("diff = %+v", d)
	}
	if len(d.Hunks) != 1 {
		t.Fatalf("hunks = %+v", d.Hunks)
	}
	if got := d.Hunks[0].Lines; !reflect.DeepEqual(got, []string{" one", "+two"}) {
		t.Fatalf("lines = %#v", got)
	}
	if d.Hunks[0].OldStart != 1 || d.Hunks[0].OldLines != 1 || d.Hunks[0].NewStart != 1 || d.Hunks[0].NewLines != 2 {
		t.Fatalf("hunk header = %+v", d.Hunks[0])
	}
}

func TestDiffTurnTextNewAndDeleted(t *testing.T) {
	created := diffTurnText("", "a\nb\n")
	if created.Added != 2 || created.Deleted != 0 || len(created.Hunks) != 1 {
		t.Fatalf("created = %+v", created)
	}
	if !reflect.DeepEqual(created.Hunks[0].Lines, []string{"+a", "+b"}) {
		t.Fatalf("created lines = %#v", created.Hunks[0].Lines)
	}
	deleted := diffTurnText("a\nb\n", "")
	if deleted.Added != 0 || deleted.Deleted != 2 {
		t.Fatalf("deleted = %+v", deleted)
	}
	if !reflect.DeepEqual(deleted.Hunks[0].Lines, []string{"-a", "-b"}) {
		t.Fatalf("deleted lines = %#v", deleted.Hunks[0].Lines)
	}
	if same := diffTurnText("a\n", "a\n"); len(same.Hunks) != 0 || same.Added != 0 || same.Deleted != 0 {
		t.Fatalf("same = %+v", same)
	}
	// 缺末尾换行与带换行的内容视为同一行（与 DSH compareText 同口径）。
	if noNL := diffTurnText("a", "a\n"); len(noNL.Hunks) != 0 {
		t.Fatalf("missing trailing newline should compare equal: %+v", noNL)
	}
}

func TestDiffTurnTextContextAndMerge(t *testing.T) {
	var b strings.Builder
	for i := 1; i <= 12; i++ {
		b.WriteString(lineOf(i))
		b.WriteByte('\n')
	}
	before := b.String()
	// 第 2 行与第 10 行各改一处：相隔 8 行，超过 2×3 行上下文，应拆成两个 hunk。
	after := strings.Replace(before, "line 2\n", "LINE 2\n", 1)
	after = strings.Replace(after, "line 10\n", "LINE 10\n", 1)
	d := diffTurnText(before, after)
	if len(d.Hunks) != 2 {
		t.Fatalf("want 2 hunks, got %d: %+v", len(d.Hunks), d.Hunks)
	}
	// 就近两处改动（第 3 行与第 6 行）：中间 2 行相同，应并成一个 hunk。
	near := strings.Replace(before, "line 3\n", "LINE 3\n", 1)
	near = strings.Replace(near, "line 6\n", "LINE 6\n", 1)
	nearDiff := diffTurnText(before, near)
	if len(nearDiff.Hunks) != 1 {
		t.Fatalf("near changes should merge: %+v", nearDiff.Hunks)
	}
}

func lineOf(i int) string {
	return "line " + strconv.Itoa(i)
}

func TestDiffTurnTextCoarseWhenBudgetExceeded(t *testing.T) {
	// 两条完全不同的长文本：步数在预算内时能出正常 hunk；直接验证粗粒度回退分支。
	a := make([]string, 0, 3000)
	b := make([]string, 0, 3000)
	for i := 0; i < 3000; i++ {
		a = append(a, "a"+lineOf(i))
		b = append(b, "b"+lineOf(i))
	}
	d := diffTurnText(strings.Join(a, "\n")+"\n", strings.Join(b, "\n")+"\n")
	if !d.Coarse {
		t.Fatalf("should degrade to coarse when edit-distance budget is exceeded")
	}
	if d.Added != 3000 || d.Deleted != 3000 {
		t.Fatalf("added/deleted = %d/%d", d.Added, d.Deleted)
	}
	if len(d.Hunks) != 1 {
		t.Fatalf("hunks = %d", len(d.Hunks))
	}
	if len(d.Hunks[0].Lines) != 6000 {
		t.Fatalf("lines = %d", len(d.Hunks[0].Lines))
	}
}
