package timeline

import (
	"errors"
	"fmt"
	"strings"
)

// AnnotationTarget 标识一条讨论 / 工作请求挂在任务树、任务还是报告上。
type AnnotationTarget struct {
	Kind   string `json:"kind"`             // tree | task | report
	Tree   string `json:"tree,omitempty"`   // tree / task
	Task   string `json:"task,omitempty"`   // task
	Report string `json:"report,omitempty"` // report
}

// AnnotationReply 是模型对一条讨论 / 请求的回复（保存后不可改写）。
type AnnotationReply struct {
	Text      string `json:"text"`
	CreatedAt int64  `json:"created_at"`
}

// ControlOutcome 是暂停 / 继续请求被观察到的结果。
type ControlOutcome struct {
	Status string `json:"status"` // applied | completed | unavailable | answered | superseded
	At     int64  `json:"at"`
}

// ControlState 是用户发出的暂停 / 继续请求的投递与确认状态。
type ControlState struct {
	Action   string          `json:"action"`   // pause | resume
	Delivery string          `json:"delivery"` // sending | accepted | unknown
	Outcome  *ControlOutcome `json:"outcome,omitempty"`
}

// Annotation 是任务树 / 任务 / 报告上的一条用户讨论或工作请求。
type Annotation struct {
	ID        string           `json:"id"`
	Target    AnnotationTarget `json:"target"`
	Text      string           `json:"text"`
	CreatedAt int64            `json:"created_at"`
	Reply     *AnnotationReply `json:"reply,omitempty"`
	Control   *ControlState    `json:"control,omitempty"`
}

// ValidPriority 报告优先级取值是否合法（空表示清除 / 继承）。
func ValidPriority(priority string) bool {
	switch priority {
	case "", "P0", "P1", "P2", "P3":
		return true
	default:
		return false
	}
}

func validateAnnotationTarget(tasks []Tree, target AnnotationTarget) error {
	switch target.Kind {
	case "tree":
		for _, tree := range tasks {
			if tree.ID == target.Tree {
				return nil
			}
		}
		return fmt.Errorf("未知任务树 %q", target.Tree)
	case "task":
		for _, tree := range tasks {
			if tree.ID != target.Tree {
				continue
			}
			for _, task := range tree.Tasks {
				if task.ID == target.Task && task.Status != StatusRetired {
					return nil
				}
			}
		}
		return fmt.Errorf("未知任务 %q", target.Task)
	case "report":
		if strings.TrimSpace(target.Report) == "" {
			return errors.New("报告讨论缺少 report id")
		}
		return nil
	default:
		return fmt.Errorf("未知讨论目标 %q", target.Kind)
	}
}

func validateAnnotationID(id string) error {
	id = strings.TrimSpace(id)
	if id == "" || len([]rune(id)) > 128 {
		return errors.New("讨论 id 必须为 1–128 个字符")
	}
	return nil
}

func validateAnnotationText(text string) error {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" {
		return errors.New("讨论内容不能为空")
	}
	if len([]rune(trimmed)) > MaxDetailsLen {
		return fmt.Errorf("讨论内容最多 %d 个字符", MaxDetailsLen)
	}
	return nil
}

// AppendAnnotation 保存一条用户讨论（可带暂停 / 继续请求），并处理目标重叠的旧请求。
func AppendAnnotation(state *State, id string, target AnnotationTarget, text string, control *ControlState, now int64) (*Annotation, error) {
	if err := validateAnnotationID(id); err != nil {
		return nil, err
	}
	if err := validateAnnotationText(text); err != nil {
		return nil, err
	}
	if err := validateAnnotationTarget(state.Trees, target); err != nil {
		return nil, err
	}
	if len(state.Annotations) >= MaxAnnotations {
		return nil, fmt.Errorf("一个对话最多保留 %d 条讨论", MaxAnnotations)
	}
	for _, existing := range state.Annotations {
		if existing.ID == strings.TrimSpace(id) {
			return nil, errors.New("讨论 id 已存在")
		}
	}
	if control != nil {
		if target.Kind == "report" {
			return nil, errors.New("暂停 / 继续请求不能指向报告")
		}
		if control.Action != "pause" && control.Action != "resume" {
			return nil, fmt.Errorf("未知控制动作 %q", control.Action)
		}
		if control.Delivery == "" {
			control.Delivery = "sending"
		}
		if control.Delivery != "sending" && control.Delivery != "accepted" && control.Delivery != "unknown" {
			return nil, fmt.Errorf("未知投递状态 %q", control.Delivery)
		}
		for i := range state.Annotations {
			prev := &state.Annotations[i]
			if prev.Control == nil || (prev.Control.Outcome != nil && prev.Control.Outcome.Status != "answered") {
				continue
			}
			if controlTargetsOverlap(state.Trees, prev.Target, target) {
				prev.Control.Outcome = &ControlOutcome{Status: "superseded", At: now}
			}
		}
	}
	annotation := Annotation{
		ID:        strings.TrimSpace(id),
		Target:    target,
		Text:      strings.TrimSpace(text),
		CreatedAt: now,
		Control:   control,
	}
	state.Annotations = append(state.Annotations, annotation)
	ReconcileControls(state, now)
	state.UpdatedAt = now
	return &state.Annotations[len(state.Annotations)-1], nil
}

// AppendReply 保存模型通过 timeline_reply 给出的回复。已保存的回复不可被改写。
func AppendReply(state *State, id, text string, now int64) (*Annotation, error) {
	id = strings.TrimSpace(id)
	if err := validateAnnotationID(id); err != nil {
		return nil, err
	}
	if err := validateAnnotationText(text); err != nil {
		return nil, err
	}
	for i := range state.Annotations {
		ann := &state.Annotations[i]
		if ann.ID != id {
			continue
		}
		if ann.Reply != nil {
			if strings.TrimSpace(ann.Reply.Text) != strings.TrimSpace(text) {
				return nil, errors.New("已保存的讨论回复不能修改")
			}
			return ann, nil
		}
		ann.Reply = &AnnotationReply{Text: strings.TrimSpace(text), CreatedAt: now}
		ReconcileControls(state, now)
		state.UpdatedAt = now
		return ann, nil
	}
	return nil, errors.New("未知讨论")
}

// SetAnnotationDelivery 记录暂停 / 继续请求是否已投递到会话。
func SetAnnotationDelivery(state *State, id, delivery string, now int64) error {
	if delivery != "accepted" && delivery != "unknown" {
		return fmt.Errorf("未知投递状态 %q", delivery)
	}
	for i := range state.Annotations {
		ann := &state.Annotations[i]
		if ann.ID != strings.TrimSpace(id) {
			continue
		}
		if ann.Control == nil {
			return errors.New("这条讨论不是工作请求")
		}
		if ann.Control.Delivery != "sending" {
			return nil
		}
		ann.Control.Delivery = delivery
		ReconcileControls(state, now)
		state.UpdatedAt = now
		return nil
	}
	return errors.New("未知讨论")
}

// SetPriority 设置或清除一个任务的优先级（nil / 空串表示清除，继承父任务）。
func SetPriority(state *State, treeID, taskID string, priority *string, now int64) (*Tree, error) {
	tree := FindTree(state, treeID)
	if tree == nil {
		return nil, fmt.Errorf("未知任务树 %q", treeID)
	}
	var normalized *string
	if priority != nil {
		value := strings.TrimSpace(*priority)
		if !ValidPriority(value) {
			return nil, fmt.Errorf("未知优先级 %q", value)
		}
		if value != "" {
			normalized = &value
		}
	}
	taskID = strings.TrimSpace(taskID)
	before := cloneTasks(tree.Tasks)
	found := false
	for i := range tree.Tasks {
		if tree.Tasks[i].ID != taskID {
			continue
		}
		if tree.Tasks[i].Status == StatusRetired {
			return nil, errors.New("已移出计划的任务不能设置优先级")
		}
		found = true
		if taskID == "" {
			break
		}
		if normalized == nil {
			tree.Tasks[i].Priority = nil
		} else {
			value := *normalized
			tree.Tasks[i].Priority = &value
		}
		tree.Tasks[i].UpdatedAt = now
		break
	}
	if !found {
		return nil, fmt.Errorf("未知任务 %q", taskID)
	}
	tree.Tasks = recordTaskHistory(before, tree.Tasks, now)
	tree.LastTaskUpdate = now
	state.ActiveTreeID = tree.ID
	state.UpdatedAt = now
	return tree, nil
}

// ReconcileControls 根据任务树当前状态推导暂停 / 继续请求的结果。
func ReconcileControls(state *State, now int64) {
	for i := range state.Annotations {
		ann := &state.Annotations[i]
		if ann.Control == nil {
			continue
		}
		if ann.Control.Outcome != nil && ann.Control.Outcome.Status != "answered" {
			continue
		}
		status := controlOutcome(ann, state.Trees)
		if status == "" {
			if ann.Reply != nil && ann.Control.Outcome == nil {
				ann.Control.Outcome = &ControlOutcome{Status: "answered", At: maxInt64(now, ann.Reply.CreatedAt)}
			}
			continue
		}
		at := now
		if ann.Reply != nil {
			at = maxInt64(at, ann.Reply.CreatedAt)
		}
		ann.Control.Outcome = &ControlOutcome{Status: status, At: maxInt64(at, ann.CreatedAt)}
	}
}

func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

func controlOutcome(ann *Annotation, trees []Tree) string {
	if ann.Control == nil || ann.Target.Kind == "report" {
		return ""
	}
	var tree *Tree
	for i := range trees {
		if trees[i].ID == ann.Target.Tree {
			tree = &trees[i]
			break
		}
	}
	if tree == nil {
		return "unavailable"
	}
	leaves := scopedLeaves(*tree, ann.Target)
	if len(leaves) == 0 {
		return "unavailable"
	}
	unfinished := make([]Task, 0, len(leaves))
	for _, leaf := range leaves {
		if leaf.Status != StatusDone {
			unfinished = append(unfinished, leaf)
		}
	}
	if len(unfinished) == 0 {
		return "completed"
	}
	switch ann.Control.Action {
	case "pause":
		for _, leaf := range unfinished {
			if leaf.Status != StatusPaused && leaf.Status != StatusBlocked {
				return ""
			}
		}
		return "applied"
	case "resume":
		for _, leaf := range unfinished {
			if leaf.Status == StatusActive {
				return "applied"
			}
		}
	}
	return ""
}

func scopedLeaves(tree Tree, target AnnotationTarget) []Task {
	if target.Kind == "task" {
		exists := false
		for _, task := range tree.Tasks {
			if task.ID == target.Task && task.Status != StatusRetired {
				exists = true
				break
			}
		}
		if !exists {
			return nil
		}
	}
	ids := map[string]bool{}
	if target.Kind == "task" {
		ids[target.Task] = true
	}
	for size := -1; size != len(ids); {
		size = len(ids)
		for _, task := range tree.Tasks {
			if task.Parent != nil && ids[*task.Parent] {
				ids[task.ID] = true
			}
		}
	}
	parents := map[string]bool{}
	for _, task := range tree.Tasks {
		if task.Status != StatusRetired && task.Parent != nil {
			parents[*task.Parent] = true
		}
	}
	var out []Task
	for _, task := range tree.Tasks {
		if task.Status == StatusRetired || parents[task.ID] {
			continue
		}
		if target.Kind == "tree" || ids[task.ID] {
			out = append(out, task)
		}
	}
	return out
}

func controlTargetsOverlap(trees []Tree, left, right AnnotationTarget) bool {
	if left.Kind == "report" || right.Kind == "report" || left.Tree != right.Tree {
		return false
	}
	if left.Kind == "tree" || right.Kind == "tree" {
		return true
	}
	var tree *Tree
	for i := range trees {
		if trees[i].ID == left.Tree {
			tree = &trees[i]
			break
		}
	}
	if tree == nil {
		return left.Task == right.Task
	}
	return taskContains(*tree, left.Task, right.Task) || taskContains(*tree, right.Task, left.Task)
}

func taskContains(tree Tree, ancestor, descendant string) bool {
	seen := map[string]bool{}
	id := descendant
	for id != "" && !seen[id] {
		if id == ancestor {
			return true
		}
		seen[id] = true
		parent := ""
		for _, task := range tree.Tasks {
			if task.ID == id && task.Parent != nil {
				parent = *task.Parent
				break
			}
		}
		id = parent
	}
	return false
}

// PrioritiesOf 返回每个任务的有效优先级（继承父任务；没有设置时为空串）。
func PrioritiesOf(tasks []Task) map[string]string {
	byID := make(map[string]Task, len(tasks))
	for _, task := range tasks {
		byID[task.ID] = task
	}
	out := make(map[string]string, len(tasks))
	visiting := make(map[string]bool, len(tasks))
	var visit func(string) string
	visit = func(id string) string {
		if value, ok := out[id]; ok {
			return value
		}
		if visiting[id] {
			return ""
		}
		visiting[id] = true
		task, ok := byID[id]
		if !ok {
			return ""
		}
		value := ""
		if task.Priority != nil {
			value = *task.Priority
		}
		if value == "" && task.Parent != nil {
			value = visit(*task.Parent)
		}
		out[id] = value
		return value
	}
	for _, task := range tasks {
		visit(task.ID)
	}
	return out
}
