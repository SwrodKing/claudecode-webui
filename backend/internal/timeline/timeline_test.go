package timeline

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"testing"
)

func patch(t *testing.T, raw string) TaskPatch {
	t.Helper()
	var p TaskPatch
	if err := json.Unmarshal([]byte(raw), &p); err != nil {
		t.Fatalf("解析补丁 %s: %v", raw, err)
	}
	return p
}

func newTestState(t *testing.T) State {
	t.Helper()
	state := State{Version: 1}
	if _, err := NewTree(&state, "tree-1", "评审", "一次发布评审", 1000); err != nil {
		t.Fatalf("NewTree: %v", err)
	}
	return state
}

func TestWeightedProgressAndGroupDerivation(t *testing.T) {
	state := newTestState(t)
	patches := []TaskPatch{
		patch(t, `{"id":"a","title":"已完成的重活","status":"done","weight":3,"note":"已交付"}`),
		patch(t, `{"id":"b","title":"未开始的小活","weight":1}`),
	}
	receipt, tree, err := ApplyTaskPatches(&state, "", patches, 2000)
	if err != nil {
		t.Fatalf("ApplyTaskPatches: %v", err)
	}
	if len(tree.Tasks) != 2 {
		t.Fatalf("任务数 = %d", len(tree.Tasks))
	}
	view := BuildTreeView(*tree)
	if math.Abs(view.Progress-0.75) > 1e-6 {
		t.Fatalf("进度 = %v, want 0.75", view.Progress)
	}
	if math.Abs(view.Parts.Done-0.75) > 1e-6 || math.Abs(view.Parts.Pending-0.25) > 1e-6 {
		t.Fatalf("分段 = %+v", view.Parts)
	}
	if receipt == nil || receipt.Before != 0 || math.Abs(receipt.After-0.75) > 1e-6 || receipt.Total != 2 {
		t.Fatalf("回执 = %+v", receipt)
	}
	if receipt.PreviousAt != 0 {
		t.Fatalf("PreviousAt = %d, want 0", receipt.PreviousAt)
	}

	// 再加一棵子树：分组状态/进度由子任务派生，父组权重保持不变。
	patches = []TaskPatch{
		patch(t, `{"id":"g","title":"验证组","weight":2}`),
		patch(t, `{"id":"g1","parent":"g","title":"检查变更","status":"done","note":"通过","weight":1}`),
		patch(t, `{"id":"g2","parent":"g","title":"运行验证","status":"active","done":[1,2],"note":"进行中","weight":1}`),
	}
	receipt, tree, err = ApplyTaskPatches(&state, "", patches, 3000)
	if err != nil {
		t.Fatalf("加子树: %v", err)
	}
	view = BuildTreeView(*tree)
	// 顶层：a=3 权重，b=1，g=2；a done=1，b=0，g=(1+0.5)/2=0.75
	// => (3*1 + 1*0 + 2*0.75) / 6 = 4.5/6 = 0.75
	if math.Abs(view.Progress-0.75) > 1e-6 {
		t.Fatalf("分组进度 = %v, want 0.75", view.Progress)
	}
	var group TaskView
	for _, task := range view.Tasks {
		if task.ID == "g" {
			group = task
		}
	}
	if !group.Group || group.Status != StatusActive {
		t.Fatalf("分组视图 = %+v", group)
	}
	if receipt == nil || receipt.PreviousAt != 2000 {
		t.Fatalf("PreviousAt = %+v", receipt)
	}
}

func TestPatchValidation(t *testing.T) {
	state := newTestState(t)
	if _, _, err := ApplyTaskPatches(&state, "", []TaskPatch{
		patch(t, `{"id":"a","title":"A","status":"blocked"}`),
	}, 1); err == nil {
		t.Fatal("新任务进入 blocked 必须给 note")
	}
	if _, _, err := ApplyTaskPatches(&state, "", []TaskPatch{
		patch(t, `{"id":"a","title":"A"}`),
	}, 1); err != nil {
		t.Fatalf("建任务失败: %v", err)
	}
	if _, _, err := ApplyTaskPatches(&state, "", []TaskPatch{
		patch(t, `{"id":"a","status":"active"}`),
	}, 2); err == nil {
		t.Fatal("更新已有任务状态必须给 note")
	}
	if _, _, err := ApplyTaskPatches(&state, "", []TaskPatch{
		patch(t, `{"id":"a","status":"done","note":"完成"}`),
		patch(t, `{"id":"g","parent":"a","title":"子任务"}`),
		patch(t, `{"id":"a","status":"active","note":"又想改分组"}`),
	}, 3); err == nil {
		t.Fatal("分组不能直接改状态")
	}

	// 先把 a 从分组改回叶子（这里直接构造一个已是分组的场景）。
	state = newTestState(t)
	if _, _, err := ApplyTaskPatches(&state, "", []TaskPatch{
		patch(t, `{"id":"a","title":"组"}`),
		patch(t, `{"id":"c","parent":"a","title":"子项"}`),
	}, 1); err != nil {
		t.Fatalf("建组: %v", err)
	}
	if _, _, err := ApplyTaskPatches(&state, "", []TaskPatch{
		patch(t, `{"id":"a","status":"active","note":"尝试改分组状态"}`),
	}, 2); err == nil {
		t.Fatal("分组不能直接改状态")
	}
	if _, _, err := ApplyTaskPatches(&state, "", []TaskPatch{
		patch(t, `{"id":"c","parent":"c","note":"成环"}`),
	}, 2); err == nil {
		t.Fatal("应拒绝成环")
	}
	if _, _, err := ApplyTaskPatches(&state, "", []TaskPatch{
		patch(t, `{"id":"c","status":"pending","done":[1,2],"note":"矛盾"}`),
	}, 2); err == nil {
		t.Fatal("pending 不能带已完成步数")
	}
	if _, _, err := ApplyTaskPatches(&state, "", []TaskPatch{
		patch(t, `{"id":"c","status":"blocked","note":"等接口"}`),
	}, 2); err != nil {
		t.Fatalf("blocked 带 note 应成功: %v", err)
	}
}

func TestDoneDerivesStatusAndRetiredHidden(t *testing.T) {
	state := newTestState(t)
	if _, _, err := ApplyTaskPatches(&state, "", []TaskPatch{
		patch(t, `{"id":"a","title":"A","done":[0,4]}`),
		patch(t, `{"id":"b","title":"B","done":[1,2],"note":"开始做"}`),
		patch(t, `{"id":"c","title":"C","done":[2,2],"note":"做完"}`),
		patch(t, `{"id":"d","title":"D","note":"先不做"}`),
	}, 10); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if _, _, err := ApplyTaskPatches(&state, "", []TaskPatch{
		patch(t, `{"id":"d","status":"retired","note":"不做了"}`),
	}, 20); err != nil {
		t.Fatalf("retire: %v", err)
	}
	view := BuildView(state)
	if len(view.Trees) != 1 || view.ActiveTreeID != "tree-1" {
		t.Fatalf("View = %+v", view)
	}
	tree := view.Trees[0]
	if len(tree.Tasks) != 3 {
		t.Fatalf("retired 任务不应出现在视图: %+v", tree.Tasks)
	}
	statuses := map[string]Status{}
	for _, task := range tree.Tasks {
		statuses[task.ID] = task.Status
	}
	if statuses["a"] != StatusPending || statuses["b"] != StatusActive || statuses["c"] != StatusDone {
		t.Fatalf("状态推导 = %+v", statuses)
	}
}

func TestStoreRoundTripAndMigrate(t *testing.T) {
	dir := t.TempDir()
	state := newTestState(t)
	if _, _, err := ApplyTaskPatches(&state, "", []TaskPatch{
		patch(t, `{"id":"a","title":"A","done":[1,1],"note":"完成"}`),
	}, 5); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if err := Save(dir, "conv-1", state); err != nil {
		t.Fatalf("Save: %v", err)
	}
	loaded, err := Load(dir, "conv-1")
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if len(loaded.Trees) != 1 || loaded.ActiveTreeID != "tree-1" || len(loaded.Trees[0].Tasks) != 1 {
		t.Fatalf("Load = %+v", loaded)
	}
	if err := Migrate(dir, "conv-1", "conv-2"); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	if _, err := os.Stat(filepath.Join(Dir(dir), "conv-1.json")); !os.IsNotExist(err) {
		t.Fatalf("旧文件应已迁走: %v", err)
	}
	loaded2, err := Load(dir, "conv-2")
	if err != nil || len(loaded2.Trees) != 1 {
		t.Fatalf("迁移后读取 = %+v, err=%v", loaded2, err)
	}
	if got := LoadMissing(t, dir); got == "" {
		t.Fatal("空会话应返回空状态")
	}
}

func LoadMissing(t *testing.T, dir string) string {
	t.Helper()
	st, err := Load(dir, "none")
	if err != nil {
		t.Fatalf("Load(missing): %v", err)
	}
	if st.Trees == nil || len(st.Trees) != 0 {
		t.Fatalf("missing 状态 = %+v", st)
	}
	return "ok"
}

func TestFileKeyRejectsPathChars(t *testing.T) {
	if got := FileKey("../etc/passwd"); got == "../etc/passwd" || got == "" {
		t.Fatalf("非法 id 应被哈希: %q", got)
	}
	if got := FileKey("11111111-2222-3333-4444-555555555555"); got != "11111111-2222-3333-4444-555555555555" {
		t.Fatalf("UUID 应原样作为文件名: %q", got)
	}
}

func TestGroupWithAllChildrenRetiredIsAutoRetired(t *testing.T) {
	state := newTestState(t)
	if _, _, err := ApplyTaskPatches(&state, "", []TaskPatch{
		patch(t, `{"id":"g","title":"分组"}`),
		patch(t, `{"id":"c1","parent":"g","title":"子项1"}`),
		patch(t, `{"id":"c2","parent":"g","title":"子项2"}`),
	}, 1); err != nil {
		t.Fatalf("建组: %v", err)
	}
	if _, _, err := ApplyTaskPatches(&state, "", []TaskPatch{
		patch(t, `{"id":"c1","status":"retired","note":"取消"}`),
		patch(t, `{"id":"c2","status":"retired","note":"取消"}`),
	}, 2); err != nil {
		t.Fatalf("退休子项: %v", err)
	}
	view := BuildView(state)
	if len(view.Trees) != 1 || len(view.Trees[0].Tasks) != 0 {
		t.Fatalf("子项全部退休后分组也应自动退休: %+v", view.Trees[0].Tasks)
	}
	// 显式恢复分组状态时允许把它当独立叶子恢复（供后续重新拆子任务）。
	if _, _, err := ApplyTaskPatches(&state, "", []TaskPatch{
		patch(t, `{"id":"g","status":"pending","note":"重新启用"}`),
	}, 3); err != nil {
		t.Fatalf("恢复分组: %v", err)
	}
	view = BuildView(state)
	if len(view.Trees[0].Tasks) != 1 || view.Trees[0].Tasks[0].ID != "g" || view.Trees[0].Tasks[0].Status != StatusPending {
		t.Fatalf("恢复后的分组视图 = %+v", view.Trees[0].Tasks)
	}
}

func TestRemoveAndCopy(t *testing.T) {
	dir := t.TempDir()
	state := newTestState(t)
	if _, _, err := ApplyTaskPatches(&state, "", []TaskPatch{
		patch(t, `{"id":"a","title":"A"}`),
	}, 1); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if err := Save(dir, "src", state); err != nil {
		t.Fatalf("Save: %v", err)
	}
	if err := Copy(dir, "src", "dst"); err != nil {
		t.Fatalf("Copy: %v", err)
	}
	copied, err := Load(dir, "dst")
	if err != nil || len(copied.Trees) != 1 || len(copied.Trees[0].Tasks) != 1 {
		t.Fatalf("复制结果 = %+v, err=%v", copied, err)
	}
	// 源不存在时 Copy 是 no-op，不应创建空文件。
	if err := Copy(dir, "missing", "dst2"); err != nil {
		t.Fatalf("Copy missing: %v", err)
	}
	if _, err := os.Stat(FilePath(dir, "dst2")); !os.IsNotExist(err) {
		t.Fatalf("源不存在时不应创建目标文件: %v", err)
	}
	if err := Remove(dir, "src"); err != nil {
		t.Fatalf("Remove: %v", err)
	}
	if _, err := os.Stat(FilePath(dir, "src")); !os.IsNotExist(err) {
		t.Fatalf("Remove 后文件应消失: %v", err)
	}
	if err := Remove(dir, "src"); err != nil {
		t.Fatalf("重复 Remove 应幂等: %v", err)
	}
}

func TestHistoryAndPriorityInheritance(t *testing.T) {
	state := newTestState(t)
	if _, _, err := ApplyTaskPatches(&state, "", []TaskPatch{
		patch(t, `{"id":"g","title":"组"}`),
		patch(t, `{"id":"c","parent":"g","title":"子任务"}`),
	}, 1); err != nil {
		t.Fatalf("建任务: %v", err)
	}
	if _, err := SetPriority(&state, "tree-1", "g", ptrString("P1"), 2); err != nil {
		t.Fatalf("设置优先级: %v", err)
	}
	view := BuildView(state)
	var child TaskView
	for _, task := range view.Trees[0].Tasks {
		if task.ID == "c" {
			child = task
		}
	}
	if child.EffectivePriority != "P1" || child.Priority != nil {
		t.Fatalf("子任务应继承父优先级: %+v", child)
	}
	if len(child.History) == 0 {
		t.Fatalf("任务更新应记录历史: %+v", child)
	}
	if _, _, err := ApplyTaskPatches(&state, "", []TaskPatch{
		patch(t, `{"id":"c","done":[1,2],"note":"做了一半"}`),
	}, 3); err != nil {
		t.Fatalf("更新进度: %v", err)
	}
	for _, task := range BuildView(state).Trees[0].Tasks {
		if task.ID == "c" {
			if len(task.History) < 2 {
				t.Fatalf("历史条数 = %d, want >=2", len(task.History))
			}
			last := task.History[len(task.History)-1]
			if last.PreviousProgress == nil || last.Progress != 0.5 {
				t.Fatalf("最近修订 = %+v", last)
			}
		}
	}
}

func ptrString(s string) *string { return &s }

func TestAnnotationsReplyAndControlOutcome(t *testing.T) {
	state := newTestState(t)
	if _, _, err := ApplyTaskPatches(&state, "", []TaskPatch{
		patch(t, `{"id":"a","title":"任务","status":"active","note":"开始"}`),
	}, 1); err != nil {
		t.Fatalf("建任务: %v", err)
	}
	ann, err := AppendAnnotation(&state, "note-1", AnnotationTarget{Kind: "task", Tree: "tree-1", Task: "a"}, "请暂停", &ControlState{Action: "pause", Delivery: "sending"}, 2)
	if err != nil {
		t.Fatalf("AppendAnnotation: %v", err)
	}
	if ann.Control == nil || ann.Control.Outcome != nil {
		t.Fatalf("初始控制状态 = %+v", ann.Control)
	}
	if err := SetAnnotationDelivery(&state, "note-1", "accepted", 3); err != nil {
		t.Fatalf("SetDelivery: %v", err)
	}
	if _, err := AppendReply(&state, "note-1", "处理中", 4); err != nil {
		t.Fatalf("AppendReply: %v", err)
	}
	view := BuildView(state)
	if view.Annotations[0].Control.Outcome == nil || view.Annotations[0].Control.Outcome.Status != "answered" {
		t.Fatalf("回复后控制状态 = %+v", view.Annotations[0].Control.Outcome)
	}
	if _, _, err := ApplyTaskPatches(&state, "", []TaskPatch{
		patch(t, `{"id":"a","status":"paused","note":"已暂停"}`),
	}, 5); err != nil {
		t.Fatalf("暂停任务: %v", err)
	}
	view = BuildView(state)
	if view.Annotations[0].Control.Outcome == nil || view.Annotations[0].Control.Outcome.Status != "applied" {
		t.Fatalf("任务暂停后控制状态 = %+v", view.Annotations[0].Control.Outcome)
	}
	// 已保存的回复不可改写。
	if _, err := AppendReply(&state, "note-1", "别的回复", 6); err == nil {
		t.Fatal("应拒绝修改已保存回复")
	}
}

func TestReportStorageAndSummaryParsing(t *testing.T) {
	dir := t.TempDir()
	state := ReportState{Version: 1}
	summary, err := ParseReportSummary("```json\n{\"progress\":[\"完成了报告\"],\"uncertainties\":[],\"user_actions\":[]}\n```")
	if err != nil {
		t.Fatalf("ParseReportSummary: %v", err)
	}
	if len(summary.Progress) != 1 || summary.Progress[0] != "完成了报告" {
		t.Fatalf("summary = %+v", summary)
	}
	if _, err := ParseReportSummary(`{"progress":[],"uncertainties":[],"user_actions":[]}`); err == nil {
		t.Fatal("空 progress 应报错")
	}
	if _, err := ParseReportSummary(`{"progress":["a\nb"],"uncertainties":[],"user_actions":[]}`); err == nil {
		t.Fatal("带换行的条目应报错")
	}
	report := IntervalReport{
		ID: "report-1", Level: 0, Start: 1000, End: 2000, CreatedAt: 2000, Source: "model", Summary: summary,
	}
	if err := AppendReport(&state, report); err != nil {
		t.Fatalf("AppendReport: %v", err)
	}
	if err := SaveReports(dir, "conv", state); err != nil {
		t.Fatalf("SaveReports: %v", err)
	}
	loaded, err := LoadReports(dir, "conv")
	if err != nil || len(loaded.Reports) != 1 || loaded.LastReportEnd != 2000 {
		t.Fatalf("LoadReports = %+v, err=%v", loaded, err)
	}
	view := ReportsView(loaded)
	if len(view) != 1 || view[0].ID != "report-1" {
		t.Fatalf("ReportsView = %+v", view)
	}
}
