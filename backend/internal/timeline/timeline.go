// Package timeline 是 ccweb 的持久任务树：数据模型、加权进度计算、原子批量更新与落盘。
//
// 对应 DSH 实验插件 @deepseek-ai/dsh-timeline 的 P0 子集：
//   - 任务树（父子层级、权重、完成步数、状态、备注/详情）
//   - 加权进度与分段占比（done / active / pending / blocked）
//   - 一次工具调用内的原子批量 patch
//   - 按对话存储的 JSON 快照 + 迁移（/clear 换 id）
//
// 这里不依赖 HTTP / MCP / 会话层：模型工具（cmd/ccweb/mcp-timeline）与网关（只读查询）
// 都调用这个包，进度与校验只有这一份实现。
package timeline

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"

	"ccweb/backend/internal/atomicfile"
)

const (
	// MaxTrees 是一个对话里最多保留的任务树数量。
	MaxTrees = 10
	// MaxTasks 是一棵树里最多保留的任务数量（与 DSH 默认值一致）。
	MaxTasks = 500
	// MaxIDLen / MaxTitleLen / MaxDescLen / MaxNoteLen / MaxDetailsLen 与 DSH 的字段上限一致。
	MaxIDLen      = 80
	MaxTitleLen   = 120
	MaxDescLen    = 320
	MaxNoteLen    = 400
	MaxDetailsLen = 4000
	// MaxHistory 是单个任务保留的修订条数上限（超出裁掉最旧的）。
	MaxHistory = 50
	// MaxAnnotations 是一个对话保留的讨论 / 请求条数上限。
	MaxAnnotations = 512
)

// Status 是任务状态。分组任务的状态由子任务派生，不直接写入。
type Status string

const (
	StatusPending Status = "pending"
	StatusActive  Status = "active"
	StatusPaused  Status = "paused"
	StatusBlocked Status = "blocked"
	StatusDone    Status = "done"
	StatusRetired Status = "retired"
)

var validStatuses = map[Status]bool{
	StatusPending: true,
	StatusActive:  true,
	StatusPaused:  true,
	StatusBlocked: true,
	StatusDone:    true,
	StatusRetired: true,
}

// Task 是持久化的一条任务。
type Task struct {
	ID          string     `json:"id"`
	Parent      *string    `json:"parent,omitempty"`
	Title       string     `json:"title"`
	Description string     `json:"description,omitempty"`
	Status      Status     `json:"status"`
	Done        [2]float64 `json:"done"`
	Weight      float64    `json:"weight"`
	Note        string     `json:"note,omitempty"`
	Details     string     `json:"details,omitempty"`
	// Priority 是用户设置的优先级（P0–P3；nil 表示未设置，继承父任务）。
	Priority *string `json:"priority,omitempty"`
	// History 是任务语义变更的修订记录（最多 MaxHistory 条）。
	History   []Revision `json:"history,omitempty"`
	UpdatedAt int64      `json:"updated_at,omitempty"`
}

// Revision 是一条任务修订快照（时间、语义字段、进度前后值）。
type Revision struct {
	At               int64      `json:"at"`
	Title            string     `json:"title,omitempty"`
	Description      string     `json:"description,omitempty"`
	Status           Status     `json:"status"`
	Done             [2]float64 `json:"done"`
	Weight           float64    `json:"weight"`
	Note             string     `json:"note,omitempty"`
	DetailsPreview   string     `json:"details_preview,omitempty"`
	Priority         *string    `json:"priority,omitempty"`
	Progress         float64    `json:"progress"`
	PreviousProgress *float64   `json:"previous_progress,omitempty"`
}

// Tree 是一棵任务树。
type Tree struct {
	ID             string `json:"id"`
	Title          string `json:"title"`
	Description    string `json:"description,omitempty"`
	Tasks          []Task `json:"tasks"`
	CreatedAt      int64  `json:"created_at"`
	LastTaskUpdate int64  `json:"last_task_update,omitempty"`
}

// State 是一个对话的全部任务树（落盘文件的内容）。
type State struct {
	Version      int          `json:"version"`
	Trees        []Tree       `json:"trees"`
	Annotations  []Annotation `json:"annotations,omitempty"`
	ActiveTreeID string       `json:"active_tree_id,omitempty"`
	UpdatedAt    int64        `json:"updated_at,omitempty"`
}

// Parts 是分段进度条的四段占比，总和为 1（无任务时为 0）。
type Parts struct {
	Done    float64 `json:"done"`
	Active  float64 `json:"active"`
	Pending float64 `json:"pending"`
	Blocked float64 `json:"blocked"`
}

// Measure 是一个任务（或虚拟根）的派生状态与进度。
type Measure struct {
	Progress float64 `json:"progress"`
	Status   Status  `json:"status"`
	Parts    Parts   `json:"parts"`
}

// TaskView 是给界面与模型看的任务（含派生进度）。
type TaskView struct {
	ID                string     `json:"id"`
	Parent            *string    `json:"parent,omitempty"`
	Title             string     `json:"title"`
	Description       string     `json:"description,omitempty"`
	Status            Status     `json:"status"`
	Done              [2]float64 `json:"done"`
	Weight            float64    `json:"weight"`
	Note              string     `json:"note,omitempty"`
	Details           string     `json:"details,omitempty"`
	Priority          *string    `json:"priority,omitempty"`
	EffectivePriority string     `json:"effective_priority,omitempty"`
	History           []Revision `json:"history,omitempty"`
	Progress          float64    `json:"progress"`
	Parts             Parts      `json:"parts"`
	Group             bool       `json:"group,omitempty"`
	UpdatedAt         int64      `json:"updated_at,omitempty"`
}

// TreeCounts 是叶任务按状态计数（不含 retired）。
type TreeCounts struct {
	Total   int `json:"total"`
	Done    int `json:"done"`
	Active  int `json:"active"`
	Pending int `json:"pending"`
	Blocked int `json:"blocked"`
	Paused  int `json:"paused"`
}

// TreeView 是一棵树给界面看的完整视图。
type TreeView struct {
	ID             string     `json:"id"`
	Title          string     `json:"title"`
	Description    string     `json:"description,omitempty"`
	Tasks          []TaskView `json:"tasks"`
	Progress       float64    `json:"progress"`
	Status         Status     `json:"status"`
	Parts          Parts      `json:"parts"`
	Counts         TreeCounts `json:"counts"`
	CreatedAt      int64      `json:"created_at"`
	LastTaskUpdate int64      `json:"last_task_update,omitempty"`
}

// TreeSummary 是工具结果里的简短树信息。
type TreeSummary struct {
	ID       string     `json:"id"`
	Title    string     `json:"title"`
	Progress float64    `json:"progress"`
	Status   Status     `json:"status"`
	Counts   TreeCounts `json:"counts"`
}

// View 是一个对话的时间线视图（接口返回与工具读取共用）。
type View struct {
	Trees        []TreeView   `json:"trees"`
	Annotations  []Annotation `json:"annotations,omitempty"`
	ActiveTreeID string       `json:"active_tree_id,omitempty"`
	UpdatedAt    int64        `json:"updated_at,omitempty"`
}

// ReceiptTask 是一次任务更新里被改动的单条任务。
type ReceiptTask struct {
	ID     string  `json:"id"`
	Title  string  `json:"title"`
	Note   string  `json:"note,omitempty"`
	Status Status  `json:"status"`
	Before float64 `json:"before"`
	After  float64 `json:"after"`
}

// Receipt 是一次 timeline_tasks 调用的回执，供对话里的工具卡片展示。
type Receipt struct {
	Version    int           `json:"version"`
	TreeID     string        `json:"tree_id"`
	TreeTitle  string        `json:"tree_title"`
	At         int64         `json:"at"`
	PreviousAt int64         `json:"previous_at,omitempty"`
	Before     float64       `json:"before"`
	After      float64       `json:"after"`
	Total      int           `json:"total"`
	Tasks      []ReceiptTask `json:"tasks"`
}

// TaskPatch 是 timeline_tasks 的一条补丁。ParentSet 用来区分「没有传 parent」与「显式传 null」。
type TaskPatch struct {
	ID          string
	Parent      *string
	ParentSet   bool
	Title       *string
	Description *string
	Status      *Status
	Done        *[2]float64
	Weight      *float64
	Note        *string
	Details     *string
}

var patchKeys = map[string]bool{
	"id":          true,
	"parent":      true,
	"title":       true,
	"description": true,
	"status":      true,
	"done":        true,
	"weight":      true,
	"note":        true,
	"details":     true,
}

// UnmarshalJSON 手工解析补丁：既要拒绝未知字段，也要保留 parent 的「显式 null」语义。
func (p *TaskPatch) UnmarshalJSON(data []byte) error {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil {
		return fmt.Errorf("任务补丁格式不正确: %w", err)
	}
	for key := range raw {
		if !patchKeys[key] {
			return fmt.Errorf("任务补丁包含未知字段 %q", key)
		}
	}
	*p = TaskPatch{}
	if v, ok := raw["id"]; ok {
		if err := json.Unmarshal(v, &p.ID); err != nil {
			return errors.New("任务补丁的 id 必须是字符串")
		}
	}
	if v, ok := raw["parent"]; ok {
		p.ParentSet = true
		if strings.TrimSpace(string(v)) != "null" {
			var parent string
			if err := json.Unmarshal(v, &parent); err != nil {
				return errors.New("任务补丁的 parent 必须是字符串或 null")
			}
			p.Parent = &parent
		}
	}
	if v, ok := raw["title"]; ok {
		var s string
		if err := json.Unmarshal(v, &s); err != nil {
			return errors.New("任务补丁的 title 必须是字符串")
		}
		p.Title = &s
	}
	if v, ok := raw["description"]; ok {
		var s string
		if err := json.Unmarshal(v, &s); err != nil {
			return errors.New("任务补丁的 description 必须是字符串")
		}
		p.Description = &s
	}
	if v, ok := raw["status"]; ok {
		var s string
		if err := json.Unmarshal(v, &s); err != nil {
			return errors.New("任务补丁的 status 必须是字符串")
		}
		st := Status(s)
		p.Status = &st
	}
	if v, ok := raw["done"]; ok {
		var arr []float64
		if err := json.Unmarshal(v, &arr); err != nil || len(arr) != 2 {
			return errors.New("任务补丁的 done 必须是 [completed, total]")
		}
		d := [2]float64{arr[0], arr[1]}
		p.Done = &d
	}
	if v, ok := raw["weight"]; ok {
		var w float64
		if err := json.Unmarshal(v, &w); err != nil {
			return errors.New("任务补丁的 weight 必须是数字")
		}
		p.Weight = &w
	}
	if v, ok := raw["note"]; ok {
		var s string
		if err := json.Unmarshal(v, &s); err != nil {
			return errors.New("任务补丁的 note 必须是字符串")
		}
		p.Note = &s
	}
	if v, ok := raw["details"]; ok {
		var s string
		if err := json.Unmarshal(v, &s); err != nil {
			return errors.New("任务补丁的 details 必须是字符串")
		}
		p.Details = &s
	}
	return nil
}

// NewID 生成带前缀的随机标识（tree- / task 等）。
func NewID(kind string) (string, error) {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("timeline: 生成 id: %w", err)
	}
	return kind + "-" + hex.EncodeToString(b), nil
}

func cloneTasks(tasks []Task) []Task {
	out := make([]Task, len(tasks))
	for i := range tasks {
		out[i] = tasks[i]
		if tasks[i].Parent != nil {
			parent := *tasks[i].Parent
			out[i].Parent = &parent
		}
		if tasks[i].Priority != nil {
			prio := *tasks[i].Priority
			out[i].Priority = &prio
		}
		if len(tasks[i].History) > 0 {
			out[i].History = append([]Revision(nil), tasks[i].History...)
			for j := range out[i].History {
				if out[i].History[j].Priority != nil {
					prio := *out[i].History[j].Priority
					out[i].History[j].Priority = &prio
				}
				if out[i].History[j].PreviousProgress != nil {
					prev := *out[i].History[j].PreviousProgress
					out[i].History[j].PreviousProgress = &prev
				}
			}
		}
	}
	return out
}

func statusMap(tasks []Task) map[string]Task {
	out := make(map[string]Task, len(tasks))
	for _, task := range tasks {
		out[task.ID] = task
	}
	return out
}

func hasChildren(tasks []Task, id string) bool {
	for _, task := range tasks {
		if task.Status == StatusRetired || task.Parent == nil {
			continue
		}
		if *task.Parent == id {
			return true
		}
	}
	return false
}

// hasAnyChild 报告某个任务是否曾经有子任务（含已 retired 的）。
// 用来识别「分组下所有子任务都被移出计划」的情况：这种分组不该再以叶子的身份
// 留在计划里，否则会变成一条「进行中 0%」的残留待办。
func hasAnyChild(tasks []Task, id string) bool {
	for _, task := range tasks {
		if task.Parent != nil && *task.Parent == id {
			return true
		}
	}
	return false
}

func remainderState(status Status) Status {
	if status == StatusActive || status == StatusBlocked {
		return status
	}
	return StatusPending
}

func round4(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return math.Round(v*10000) / 10000
}

func normalizeParts(p Parts, status Status, progress float64) Parts {
	p.Done = progress
	rest := p.Active + p.Pending + p.Blocked
	if rest <= 0 {
		out := Parts{Done: progress}
		switch remainderState(status) {
		case StatusActive:
			out.Active = 1 - progress
		case StatusBlocked:
			out.Blocked = 1 - progress
		default:
			out.Pending = 1 - progress
		}
		p = out
	} else if progress >= 1 {
		p.Active, p.Pending, p.Blocked = 0, 0, 0
	} else {
		scale := (1 - progress) / rest
		p.Active *= scale
		p.Pending *= scale
		p.Blocked *= scale
	}
	return Parts{
		Done:    round4(p.Done),
		Active:  round4(p.Active),
		Pending: round4(p.Pending),
		Blocked: round4(p.Blocked),
	}
}

func leafMeasure(task Task) Measure {
	progress := 0.0
	if task.Status == StatusDone {
		progress = 1
	} else if task.Done[1] > 0 {
		progress = task.Done[0] / task.Done[1]
	}
	if progress < 0 {
		progress = 0
	}
	if task.Status != StatusDone && progress >= 1 {
		// 未完成的叶子不能显示成 100%（与 DSH 一样留一个极小余量）。
		progress = 0.9999
	}
	status := task.Status
	parts := Parts{Done: progress}
	if status != StatusDone {
		remainder := 1 - progress
		switch remainderState(status) {
		case StatusActive:
			parts.Active = remainder
		case StatusBlocked:
			parts.Blocked = remainder
		default:
			parts.Pending = remainder
		}
	}
	parts = normalizeParts(parts, status, progress)
	return Measure{Progress: round4(progress), Status: status, Parts: parts}
}

// measureAll 计算每个任务与虚拟根（key 为空串）的加权进度与分段占比。
// 已 retired 的任务不参与计算。
func measureAll(tasks []Task) (map[string]Measure, Measure) {
	byParent := make(map[string][]Task)
	for _, task := range tasks {
		if task.Status == StatusRetired {
			continue
		}
		key := ""
		if task.Parent != nil {
			key = *task.Parent
		}
		byParent[key] = append(byParent[key], task)
	}
	out := make(map[string]Measure, len(tasks))
	var visit func(parent string) (Measure, bool)
	visit = func(parent string) (Measure, bool) {
		rows := byParent[parent]
		if len(rows) == 0 {
			return Measure{}, false
		}
		type child struct {
			task Task
			m    Measure
		}
		children := make([]child, 0, len(rows))
		totalWeight := 0.0
		for _, task := range rows {
			// 有子任务的分组不走 leafMeasure；叶子的状态由自身字段决定。
			var m Measure
			if childMeasure, ok := visit(task.ID); ok {
				m = childMeasure
			} else {
				m = leafMeasure(task)
			}
			weight := task.Weight
			if weight <= 0 {
				weight = 1
			}
			totalWeight += weight
			out[task.ID] = m
			children = append(children, child{task: task, m: m})
		}
		allDone := true
		anyActive := false
		anyBlocked := false
		anyPaused := false
		for _, c := range children {
			if c.m.Status != StatusDone {
				allDone = false
			}
			switch c.m.Status {
			case StatusActive:
				anyActive = true
			case StatusBlocked:
				anyBlocked = true
			case StatusPaused:
				anyPaused = true
			}
		}
		status := StatusPending
		switch {
		case allDone:
			status = StatusDone
		case anyActive:
			status = StatusActive
		case anyBlocked:
			status = StatusBlocked
		case anyPaused:
			status = StatusPaused
		}
		progress := 0.0
		parts := Parts{}
		for _, c := range children {
			weight := c.task.Weight
			if weight <= 0 {
				weight = 1
			}
			share := weight / totalWeight
			if status != StatusDone {
				progress += share * c.m.Progress
			}
			parts.Done += share * c.m.Parts.Done
			parts.Active += share * c.m.Parts.Active
			parts.Pending += share * c.m.Parts.Pending
			parts.Blocked += share * c.m.Parts.Blocked
		}
		if status == StatusDone {
			progress = 1
		} else if progress >= 1 {
			progress = 0.9999
		} else if progress < 0 {
			progress = 0
		}
		parts = normalizeParts(parts, status, progress)
		m := Measure{Progress: round4(progress), Status: status, Parts: parts}
		return m, true
	}
	root, ok := visit("")
	if !ok {
		root = Measure{Progress: 0, Status: StatusPending, Parts: Parts{}}
	}
	return out, root
}

func validateText(name, value string, max int, required bool) error {
	v := strings.TrimSpace(value)
	if required && v == "" {
		return fmt.Errorf("%s 不能为空", name)
	}
	if len([]rune(value)) > max {
		return fmt.Errorf("%s 最多 %d 个字符", name, max)
	}
	return nil
}

func validateID(id string) (string, error) {
	id = strings.TrimSpace(id)
	if id == "" || len([]rune(id)) > MaxIDLen {
		return "", fmt.Errorf("任务 id 必须为 1–%d 个字符", MaxIDLen)
	}
	return id, nil
}

func validateDone(done [2]float64) error {
	if math.IsNaN(done[0]) || math.IsNaN(done[1]) || math.IsInf(done[0], 0) || math.IsInf(done[1], 0) {
		return errors.New("done 必须是有效数字")
	}
	if done[1] <= 0 {
		return errors.New("done 的总步数必须大于 0")
	}
	if done[0] < 0 || done[0] > done[1] {
		return errors.New("done 的完成步数必须在 0 与总步数之间")
	}
	return nil
}

func deriveStatusFromDone(done [2]float64) Status {
	switch {
	case done[0] == done[1]:
		return StatusDone
	case done[0] > 0:
		return StatusActive
	default:
		return StatusPending
	}
}

// ApplyTaskPatches 原子应用一批任务补丁并返回回执。
// treeID 为空时使用当前选中的树；成功写入后该树成为 active tree。
func ApplyTaskPatches(state *State, treeID string, patches []TaskPatch, now int64) (*Receipt, *Tree, error) {
	if len(patches) == 0 {
		return nil, nil, errors.New("tasks 不能为空")
	}
	if len(patches) > MaxTasks {
		return nil, nil, fmt.Errorf("一次最多更新 %d 个任务", MaxTasks)
	}
	idx := -1
	if strings.TrimSpace(treeID) == "" {
		for i := range state.Trees {
			if state.Trees[i].ID == state.ActiveTreeID {
				idx = i
				break
			}
		}
		if idx < 0 && len(state.Trees) > 0 {
			idx = len(state.Trees) - 1
		}
	} else {
		for i := range state.Trees {
			if state.Trees[i].ID == strings.TrimSpace(treeID) {
				idx = i
				break
			}
		}
	}
	if idx < 0 {
		if strings.TrimSpace(treeID) == "" {
			return nil, nil, errors.New("请先调用 timeline_tree 创建任务树")
		}
		return nil, nil, fmt.Errorf("未知任务树 %q", treeID)
	}
	tree := &state.Trees[idx]
	previousUpdate := tree.LastTaskUpdate
	before := cloneTasks(tree.Tasks)
	beforeMeasures, beforeRoot := measureAll(before)
	beforeByID := statusMap(before)

	byID := statusMap(before)
	order := make([]string, 0, len(before)+len(patches))
	for _, task := range before {
		order = append(order, task.ID)
	}
	seen := make(map[string]bool, len(patches))
	patchedIDs := make([]string, 0, len(patches))

	for _, patch := range patches {
		id, err := validateID(patch.ID)
		if err != nil {
			return nil, nil, err
		}
		if seen[id] {
			return nil, nil, fmt.Errorf("同一次更新里重复出现任务 %q", id)
		}
		seen[id] = true
		patchedIDs = append(patchedIDs, id)
		current, exists := byID[id]

		if !exists {
			if patch.Title == nil {
				return nil, nil, fmt.Errorf("新任务 %q 需要 title", id)
			}
			title := strings.TrimSpace(*patch.Title)
			if err := validateText("title", title, MaxTitleLen, true); err != nil {
				return nil, nil, err
			}
			task := Task{
				ID:        id,
				Title:     title,
				Status:    StatusPending,
				Done:      [2]float64{0, 1},
				Weight:    1,
				UpdatedAt: now,
			}
			if patch.ParentSet {
				if patch.Parent != nil {
					parent := strings.TrimSpace(*patch.Parent)
					if parent == "" {
						return nil, nil, fmt.Errorf("任务 %q 的 parent 不能为空串", id)
					}
					task.Parent = &parent
				}
			}
			if patch.Description != nil {
				if err := validateText("description", *patch.Description, MaxDescLen, false); err != nil {
					return nil, nil, fmt.Errorf("任务 %q: %w", id, err)
				}
				task.Description = *patch.Description
			}
			if patch.Note != nil {
				if err := validateText("note", *patch.Note, MaxNoteLen, false); err != nil {
					return nil, nil, fmt.Errorf("任务 %q: %w", id, err)
				}
				task.Note = *patch.Note
			}
			if patch.Details != nil {
				if err := validateText("details", *patch.Details, MaxDetailsLen, false); err != nil {
					return nil, nil, fmt.Errorf("任务 %q: %w", id, err)
				}
				task.Details = *patch.Details
			}
			if patch.Weight != nil {
				if math.IsNaN(*patch.Weight) || math.IsInf(*patch.Weight, 0) || *patch.Weight <= 0 {
					return nil, nil, fmt.Errorf("任务 %q 的 weight 必须是正数", id)
				}
				task.Weight = *patch.Weight
			}
			if patch.Done != nil {
				if err := validateDone(*patch.Done); err != nil {
					return nil, nil, fmt.Errorf("任务 %q: %w", id, err)
				}
				task.Done = *patch.Done
				if patch.Status != nil {
					if !validStatuses[*patch.Status] {
						return nil, nil, fmt.Errorf("任务 %q 的状态 %q 不合法", id, *patch.Status)
					}
					task.Status = *patch.Status
				} else {
					task.Status = deriveStatusFromDone(task.Done)
				}
			} else if patch.Status != nil {
				if !validStatuses[*patch.Status] {
					return nil, nil, fmt.Errorf("任务 %q 的状态 %q 不合法", id, *patch.Status)
				}
				task.Status = *patch.Status
			}
			if task.Status == StatusDone {
				if task.Done[0] != task.Done[1] {
					task.Done = [2]float64{task.Done[1], task.Done[1]}
				}
			}
			if task.Status == StatusPending && task.Done[0] != 0 {
				return nil, nil, fmt.Errorf("待开始的任务 %q 不能有已完成步数", id)
			}
			if (task.Status == StatusBlocked || task.Status == StatusPaused || task.Status == StatusRetired) &&
				strings.TrimSpace(task.Note) == "" {
				return nil, nil, fmt.Errorf("%s 状态的任务 %q 需要说明原因（note）", task.Status, id)
			}
			byID[id] = task
			order = append(order, id)
			continue
		}

		// 更新已有任务：改变状态/完成步数/父级/权重必须说明原因。
		mutating := patch.Status != nil || patch.Done != nil || patch.ParentSet || patch.Weight != nil
		if mutating && (patch.Note == nil || strings.TrimSpace(*patch.Note) == "") {
			return nil, nil, fmt.Errorf("更新任务 %q 的状态、进度、父级或权重时需要在 note 里说明变化", id)
		}
		if current.Status == StatusRetired && patch.Status == nil {
			return nil, nil, fmt.Errorf("恢复已移出计划的任务 %q 需要显式给 status", id)
		}
		task := current
		if patch.Title != nil {
			title := strings.TrimSpace(*patch.Title)
			if err := validateText("title", title, MaxTitleLen, true); err != nil {
				return nil, nil, fmt.Errorf("任务 %q: %w", id, err)
			}
			task.Title = title
		}
		if patch.Description != nil {
			if err := validateText("description", *patch.Description, MaxDescLen, false); err != nil {
				return nil, nil, fmt.Errorf("任务 %q: %w", id, err)
			}
			task.Description = *patch.Description
		}
		if patch.Note != nil {
			if err := validateText("note", *patch.Note, MaxNoteLen, false); err != nil {
				return nil, nil, fmt.Errorf("任务 %q: %w", id, err)
			}
			task.Note = *patch.Note
		}
		if patch.Details != nil {
			if err := validateText("details", *patch.Details, MaxDetailsLen, false); err != nil {
				return nil, nil, fmt.Errorf("任务 %q: %w", id, err)
			}
			task.Details = *patch.Details
		}
		if patch.ParentSet {
			if patch.Parent == nil {
				task.Parent = nil
			} else {
				parent := strings.TrimSpace(*patch.Parent)
				if parent == "" {
					return nil, nil, fmt.Errorf("任务 %q 的 parent 不能为空串", id)
				}
				task.Parent = &parent
			}
		}
		if patch.Weight != nil {
			if math.IsNaN(*patch.Weight) || math.IsInf(*patch.Weight, 0) || *patch.Weight <= 0 {
				return nil, nil, fmt.Errorf("任务 %q 的 weight 必须是正数", id)
			}
			task.Weight = *patch.Weight
		}
		// done 与 status 一起算：显式 status 优先；只给 done 时按完成度推导。
		if patch.Done != nil {
			if err := validateDone(*patch.Done); err != nil {
				return nil, nil, fmt.Errorf("任务 %q: %w", id, err)
			}
			task.Done = *patch.Done
			if patch.Status == nil {
				task.Status = deriveStatusFromDone(task.Done)
			}
		}
		if patch.Status != nil {
			if !validStatuses[*patch.Status] {
				return nil, nil, fmt.Errorf("任务 %q 的状态 %q 不合法", id, *patch.Status)
			}
			task.Status = *patch.Status
		}
		if task.Status == StatusDone {
			total := task.Done[1]
			if total <= 0 {
				total = 1
			}
			task.Done = [2]float64{total, total}
		}
		if task.Status == StatusPending && task.Done[0] != 0 {
			return nil, nil, fmt.Errorf("待开始的任务 %q 不能有已完成步数", id)
		}
		if (task.Status == StatusBlocked || task.Status == StatusPaused || task.Status == StatusRetired) &&
			task.Status != current.Status && strings.TrimSpace(task.Note) == "" {
			return nil, nil, fmt.Errorf("%s 状态的任务 %q 需要说明原因（note）", task.Status, id)
		}
		task.UpdatedAt = now
		byID[id] = task
	}
	if len(byID) > MaxTasks {
		return nil, nil, fmt.Errorf("一棵任务树最多 %d 个任务", MaxTasks)
	}

	// 组装并按原顺序排列（新任务追加在末尾）。
	tasks := make([]Task, 0, len(byID))
	used := make(map[string]bool, len(byID))
	for _, id := range order {
		if task, ok := byID[id]; ok && !used[id] {
			tasks = append(tasks, task)
			used[id] = true
		}
	}
	for id, task := range byID {
		if !used[id] {
			tasks = append(tasks, task)
		}
	}

	// 父级存在性、环与 retired 父级检查。
	for _, task := range tasks {
		if task.Parent == nil {
			continue
		}
		parentID := *task.Parent
		if _, ok := byID[parentID]; !ok {
			return nil, nil, fmt.Errorf("任务 %q 的父任务 %q 不存在", task.ID, parentID)
		}
		visited := map[string]bool{task.ID: true}
		cur := task.Parent
		for cur != nil {
			if visited[*cur] {
				return nil, nil, errors.New("任务树不能有环")
			}
			visited[*cur] = true
			parent, ok := byID[*cur]
			if !ok {
				return nil, nil, fmt.Errorf("任务 %q 的父任务 %q 不存在", task.ID, *cur)
			}
			cur = parent.Parent
		}
		if task.Status != StatusRetired {
			if parent := byID[parentID]; parent.Status == StatusRetired {
				return nil, nil, fmt.Errorf("父任务 %q 已移出计划，请同时移出其子任务或移动子任务", parentID)
			}
		}
	}
	// 分组（有非 retired 子任务）只能通过子任务体现进度/状态。
	for _, id := range patchedIDs {
		if !hasChildren(tasks, id) {
			continue
		}
		for _, patch := range patches {
			if strings.TrimSpace(patch.ID) != id {
				continue
			}
			if patch.Status != nil || patch.Done != nil {
				return nil, nil, fmt.Errorf("分组 %q 的状态和进度由子任务决定，只能更新叶子任务或保留分组自身", id)
			}
		}
	}

	// 分组下的子任务全部被移出计划时，分组本身自动退休（除非这次补丁显式给了
	// 一个状态，把它恢复成独立叶子）。不处理的话它会被 measureAll 当成叶子，
	// 以历史写回的「进行中 0%」重新出现在待办列表里。
	patchedStatus := make(map[string]bool, len(patches))
	for _, patch := range patches {
		if patch.Status != nil {
			patchedStatus[strings.TrimSpace(patch.ID)] = true
		}
	}
	for i := range tasks {
		if hasChildren(tasks, tasks[i].ID) || !hasAnyChild(tasks, tasks[i].ID) {
			continue
		}
		if tasks[i].Status != StatusRetired && !patchedStatus[tasks[i].ID] {
			tasks[i].Status = StatusRetired
			tasks[i].Done = [2]float64{0, 1}
		}
	}

	afterMeasures, afterRoot := measureAll(tasks)
	// 把分组派生出来的状态写回存储，界面与下一次 patch 读到的都是同一份。
	for i := range tasks {
		if !hasChildren(tasks, tasks[i].ID) {
			continue
		}
		if measure, ok := afterMeasures[tasks[i].ID]; ok {
			tasks[i].Status = measure.Status
			tasks[i].Done = [2]float64{0, 1}
		}
	}
	// 记录每条任务的语义变更修订（包含分组随子任务派生的进度变化）。
	tasks = recordTaskHistory(before, tasks, now)

	changes := make([]ReceiptTask, 0, len(patchedIDs))
	for _, id := range patchedIDs {
		after, ok := byID[id]
		if !ok {
			continue
		}
		// 分组状态会被派生结果覆写，比较时以存储里的原始补丁结果为准即可；
		// 这里只要找出这次补丁真正改过的条目。
		beforeTask, existed := beforeByID[id]
		changed := !existed ||
			beforeTask.Title != after.Title ||
			beforeTask.Description != after.Description ||
			beforeTask.Status != after.Status ||
			beforeTask.Done != after.Done ||
			beforeTask.Weight != after.Weight ||
			beforeTask.Note != after.Note ||
			beforeTask.Details != after.Details ||
			!sameParent(beforeTask.Parent, after.Parent)
		if !changed {
			continue
		}
		beforeProgress := 0.0
		if existed {
			if m, ok := beforeMeasures[id]; ok {
				beforeProgress = m.Progress
			}
		}
		afterProgress := 0.0
		status := after.Status
		if m, ok := afterMeasures[id]; ok {
			afterProgress = m.Progress
			status = m.Status
		}
		changes = append(changes, ReceiptTask{
			ID:     id,
			Title:  after.Title,
			Note:   after.Note,
			Status: status,
			Before: beforeProgress,
			After:  afterProgress,
		})
	}

	tree.Tasks = tasks
	tree.LastTaskUpdate = now
	state.ActiveTreeID = tree.ID
	state.UpdatedAt = now
	ReconcileControls(state, now)

	var receipt *Receipt
	if len(changes) > 0 {
		total := len(changes)
		if len(changes) > 6 {
			changes = changes[:6]
		}
		receipt = &Receipt{
			Version:    1,
			TreeID:     tree.ID,
			TreeTitle:  tree.Title,
			At:         now,
			PreviousAt: previousUpdate,
			Before:     beforeRoot.Progress,
			After:      afterRoot.Progress,
			Total:      total,
			Tasks:      changes,
		}
	}
	return receipt, tree, nil
}

func sameParent(a, b *string) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

func taskRevisionOf(task Task, measure Measure) Revision {
	details := task.Details
	if len([]rune(details)) > 400 {
		details = string([]rune(details)[:400])
	}
	var priority *string
	if task.Priority != nil {
		value := *task.Priority
		priority = &value
	}
	return Revision{
		Title:          task.Title,
		Description:    task.Description,
		Status:         measure.Status,
		Done:           task.Done,
		Weight:         task.Weight,
		Note:           task.Note,
		DetailsPreview: details,
		Priority:       priority,
		Progress:       measure.Progress,
	}
}

func sameRevision(a, b Revision) bool {
	if a.Title != b.Title || a.Description != b.Description || a.Status != b.Status ||
		a.Done != b.Done || a.Weight != b.Weight || a.Note != b.Note ||
		a.DetailsPreview != b.DetailsPreview || !sameParent(a.Priority, b.Priority) {
		return false
	}
	return true
}

func measureOf(task Task, measures map[string]Measure) Measure {
	if m, ok := measures[task.ID]; ok {
		return m
	}
	if task.Status == StatusRetired {
		return Measure{Status: StatusRetired}
	}
	return leafMeasure(task)
}

// recordTaskHistory 对比前后任务树，为发生语义变化的任务追加一条修订记录。
func recordTaskHistory(before, after []Task, at int64) []Task {
	beforeByID := statusMap(before)
	beforeMeasures, _ := measureAll(before)
	afterMeasures, _ := measureAll(after)
	out := cloneTasks(after)
	for i := range out {
		task := &out[i]
		current := taskRevisionOf(*task, measureOf(*task, afterMeasures))
		old, existed := beforeByID[task.ID]
		if existed {
			prior := taskRevisionOf(old, measureOf(old, beforeMeasures))
			if sameRevision(current, prior) {
				continue
			}
			previous := prior.Progress
			current.PreviousProgress = &previous
		}
		current.At = at
		history := append(append([]Revision(nil), task.History...), current)
		if len(history) > MaxHistory {
			history = history[len(history)-MaxHistory:]
		}
		task.History = history
	}
	return out
}

// BuildTreeView 把一棵树转成界面/模型视图。
func BuildTreeView(tree Tree) TreeView {
	measures, root := measureAll(tree.Tasks)
	priorities := PrioritiesOf(tree.Tasks)
	children := make(map[string]bool)
	for _, task := range tree.Tasks {
		if task.Status == StatusRetired {
			continue
		}
		if task.Parent != nil {
			children[*task.Parent] = true
		}
	}
	counts := TreeCounts{}
	views := make([]TaskView, 0, len(tree.Tasks))
	for _, task := range tree.Tasks {
		if task.Status == StatusRetired {
			continue
		}
		measure, ok := measures[task.ID]
		if !ok {
			measure = leafMeasure(task)
		}
		group := children[task.ID]
		if !group {
			counts.Total++
			switch measure.Status {
			case StatusDone:
				counts.Done++
			case StatusActive:
				counts.Active++
			case StatusBlocked:
				counts.Blocked++
			case StatusPaused:
				counts.Paused++
			default:
				counts.Pending++
			}
		}
		history := task.History
		if len(history) > 20 {
			history = history[len(history)-20:]
		}
		views = append(views, TaskView{
			ID:                task.ID,
			Parent:            task.Parent,
			Title:             task.Title,
			Description:       task.Description,
			Status:            measure.Status,
			Done:              task.Done,
			Weight:            task.Weight,
			Note:              task.Note,
			Details:           task.Details,
			Priority:          task.Priority,
			EffectivePriority: priorities[task.ID],
			History:           append([]Revision(nil), history...),
			Progress:          measure.Progress,
			Parts:             measure.Parts,
			Group:             group,
			UpdatedAt:         task.UpdatedAt,
		})
	}
	status := root.Status
	progress := root.Progress
	if len(views) == 0 {
		status = StatusPending
		progress = 0
	}
	return TreeView{
		ID:             tree.ID,
		Title:          tree.Title,
		Description:    tree.Description,
		Tasks:          views,
		Progress:       progress,
		Status:         status,
		Parts:          root.Parts,
		Counts:         counts,
		CreatedAt:      tree.CreatedAt,
		LastTaskUpdate: tree.LastTaskUpdate,
	}
}

// BuildView 把整个状态转成界面视图。
func BuildView(state State) View {
	trees := make([]TreeView, 0, len(state.Trees))
	for _, tree := range state.Trees {
		trees = append(trees, BuildTreeView(tree))
	}
	annotations := append([]Annotation{}, state.Annotations...)
	for i := range annotations {
		if annotations[i].Reply != nil {
			reply := *annotations[i].Reply
			annotations[i].Reply = &reply
		}
		if annotations[i].Control != nil {
			control := *annotations[i].Control
			if control.Outcome != nil {
				outcome := *control.Outcome
				control.Outcome = &outcome
			}
			annotations[i].Control = &control
		}
	}
	if len(annotations) > 0 {
		tmp := State{Trees: state.Trees, Annotations: annotations}
		now := state.UpdatedAt
		if now == 0 {
			now = maxAnnotationTime(annotations)
		}
		ReconcileControls(&tmp, now)
		annotations = tmp.Annotations
	}
	return View{Trees: trees, Annotations: annotations, ActiveTreeID: state.ActiveTreeID, UpdatedAt: state.UpdatedAt}
}

func maxAnnotationTime(annotations []Annotation) int64 {
	var at int64
	for _, ann := range annotations {
		if ann.CreatedAt > at {
			at = ann.CreatedAt
		}
		if ann.Reply != nil && ann.Reply.CreatedAt > at {
			at = ann.Reply.CreatedAt
		}
	}
	return at
}

// SummaryOf 提取一棵树的简短视图。
func SummaryOf(view TreeView) TreeSummary {
	return TreeSummary{
		ID:       view.ID,
		Title:    view.Title,
		Progress: view.Progress,
		Status:   view.Status,
		Counts:   view.Counts,
	}
}

// FindTree 在状态里按 id 找树；空 id 使用 active tree。
func FindTree(state *State, treeID string) *Tree {
	treeID = strings.TrimSpace(treeID)
	if treeID == "" {
		treeID = state.ActiveTreeID
	}
	for i := range state.Trees {
		if state.Trees[i].ID == treeID {
			return &state.Trees[i]
		}
	}
	return nil
}

// ---- 存储 ----

// Dir 返回时间线数据目录。
func Dir(dataDir string) string {
	return filepath.Join(dataDir, "timeline")
}

// FileKey 把对话 id 变成安全的文件名。UUID 原样使用，其余字符做哈希兜底，
// 避免对话 id 里出现路径分隔符时写到数据目录外面。
func FileKey(id string) string {
	id = strings.TrimSpace(id)
	if id == "" {
		return ""
	}
	clean := true
	for _, r := range id {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			continue
		}
		clean = false
		break
	}
	if clean && len(id) <= 128 {
		return id
	}
	sum := sha256Hex(id)
	return "k-" + sum[:32]
}

// FilePath 返回某个对话的时间线文件路径。
func FilePath(dataDir, key string) string {
	return filepath.Join(Dir(dataDir), FileKey(key)+".json")
}

func sha256Hex(text string) string {
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:])
}

func loadUnlocked(dataDir, key string) (State, error) {
	path := FilePath(dataDir, key)
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return State{Version: 1, Trees: []Tree{}}, nil
	}
	if err != nil {
		return State{}, fmt.Errorf("timeline: 读取 %s: %w", path, err)
	}
	var state State
	if err := json.Unmarshal(b, &state); err != nil {
		return State{}, fmt.Errorf("timeline: 解析 %s: %w", path, err)
	}
	state.Version = 1
	if state.Trees == nil {
		state.Trees = []Tree{}
	}
	return state, nil
}

// Load 读取一份时间线状态；文件不存在时返回空状态。
func Load(dataDir, key string) (State, error) {
	return loadUnlocked(dataDir, key)
}

func saveUnlocked(dataDir, key string, state State) error {
	state.Version = 1
	if state.Trees == nil {
		state.Trees = []Tree{}
	}
	if err := atomicfile.WriteJSON(FilePath(dataDir, key), state, atomicfile.Options{
		MkdirPerm: 0o700,
		Perm:      0o600,
		Prefix:    ".timeline-",
	}); err != nil {
		return fmt.Errorf("timeline: %w", err)
	}
	return nil
}

// Save 原子写入时间线状态（目录 0700、文件 0600）。
func Save(dataDir, key string, state State) error {
	return withLock(dataDir, key, func() error { return saveUnlocked(dataDir, key, state) })
}

// Migrate 把一条对话的时间线文件从旧 id 迁到新 id（/clear 换会话 id）。
// 目标文件已存在时不覆盖，避免吞并新 id 上已有的数据。
func Migrate(dataDir, from, to string) error {
	oldPath := FilePath(dataDir, from)
	newPath := FilePath(dataDir, to)
	if oldPath == newPath {
		return nil
	}
	if _, err := os.Stat(oldPath); errors.Is(err, os.ErrNotExist) {
		return nil
	} else if err != nil {
		return fmt.Errorf("timeline: 检查旧文件: %w", err)
	}
	if _, err := os.Stat(newPath); err == nil {
		return nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("timeline: 检查新文件: %w", err)
	}
	if err := os.Rename(oldPath, newPath); err != nil {
		return fmt.Errorf("timeline: 迁移 %s → %s: %w", oldPath, newPath, err)
	}
	if oldReport, newReport := ReportFilePath(dataDir, from), ReportFilePath(dataDir, to); oldReport != newReport {
		if _, err := os.Stat(oldReport); err == nil {
			if _, err := os.Stat(newReport); os.IsNotExist(err) {
				_ = os.Rename(oldReport, newReport)
			}
		}
	}
	return nil
}

// Remove 删除一条对话的时间线文件（对话被永久删除时调用）。
func Remove(dataDir, key string) error {
	for _, path := range []string{FilePath(dataDir, key), ReportFilePath(dataDir, key)} {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("timeline: 删除 %s: %w", path, err)
		}
	}
	return nil
}

// Copy 把源对话的时间线复制给分叉出来的新对话；源不存在时什么都不做。
// 目标已存在时不覆盖（避免吞并新 id 上已有数据）。
func Copy(dataDir, from, to string) error {
	if FileKey(from) == FileKey(to) {
		return nil
	}
	if _, err := os.Stat(FilePath(dataDir, from)); errors.Is(err, os.ErrNotExist) {
		return nil
	} else if err != nil {
		return fmt.Errorf("timeline: 检查源文件: %w", err)
	}
	if _, err := os.Stat(FilePath(dataDir, to)); err == nil {
		return nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("timeline: 检查目标文件: %w", err)
	}
	state, err := Load(dataDir, from)
	if err != nil {
		return err
	}
	if err := Save(dataDir, to, state); err != nil {
		return err
	}
	if srcReports, err := LoadReports(dataDir, from); err == nil && len(srcReports.Reports) > 0 {
		if _, err := os.Stat(ReportFilePath(dataDir, to)); os.IsNotExist(err) {
			_ = SaveReports(dataDir, to, srcReports)
		}
	}
	return nil
}

// NewTree 新建一棵空任务树并选中它。
func NewTree(state *State, id, title, description string, now int64) (*Tree, error) {
	id = strings.TrimSpace(id)
	title = strings.TrimSpace(title)
	if id == "" {
		return nil, errors.New("任务树 id 不能为空")
	}
	if err := validateText("title", title, MaxTitleLen, true); err != nil {
		return nil, err
	}
	if err := validateText("description", description, MaxDescLen, false); err != nil {
		return nil, err
	}
	if len(state.Trees) >= MaxTrees {
		return nil, fmt.Errorf("一个对话最多保留 %d 棵任务树", MaxTrees)
	}
	for _, tree := range state.Trees {
		if tree.ID == id {
			return nil, fmt.Errorf("任务树 %q 已存在", id)
		}
	}
	tree := Tree{
		ID:          id,
		Title:       title,
		Description: description,
		Tasks:       []Task{},
		CreatedAt:   now,
	}
	state.Trees = append(state.Trees, tree)
	state.ActiveTreeID = id
	state.UpdatedAt = now
	return &state.Trees[len(state.Trees)-1], nil
}

// SelectTree 选中一棵已有任务树。
func SelectTree(state *State, id string, now int64) (*Tree, error) {
	id = strings.TrimSpace(id)
	for i := range state.Trees {
		if state.Trees[i].ID == id {
			state.ActiveTreeID = id
			state.UpdatedAt = now
			return &state.Trees[i], nil
		}
	}
	return nil, fmt.Errorf("未知任务树 %q", id)
}
