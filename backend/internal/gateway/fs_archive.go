package gateway

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"ccweb/backend/internal/fsapi"
)

// 目录打包下载是异步任务：先扫描清单（带进度、可超预算失败），就绪后前端再让
// 隐藏 iframe 拉 zip 流。扫描与压缩分成两个阶段，前端靠轮询状态把进度显示在
// toast 里；预算校验仍在扫描阶段完成，超预算不会写出半个 zip。
const (
	// archiveJobTTL 是已完成 / 失败任务保留多久供前端最后一次轮询。
	archiveJobTTL = 10 * time.Minute
	// archiveJobMaxAge 是未消费任务（比如用户扫完就离开页面）的最长寿命。
	archiveJobMaxAge = time.Hour
	// maxArchiveJobs 限制内存里的清单数量（每个清单最多 2 万条）。
	maxArchiveJobs = 32
)

type fsArchiveJob struct {
	mu    sync.Mutex
	id    string
	name  string
	phase string // scanning / ready / packing / done / error
	// entries/bytes 是当前阶段的进度：扫描阶段是已发现条目 / 字节，打包阶段是已写
	// 条目 / 已读原始字节；total_* 在扫描完成后才有。
	entries      int
	bytes        int64
	totalEntries int
	totalBytes   int64
	errMsg       string
	errCode      string
	plan         *fsapi.ArchivePlan
	createdAt    time.Time
	finishedAt   time.Time
	cancel       context.CancelFunc
}

type fsArchiveJobView struct {
	ID           string `json:"id"`
	Phase        string `json:"phase"`
	Name         string `json:"name,omitempty"`
	Entries      int    `json:"entries"`
	Bytes        int64  `json:"bytes"`
	TotalEntries int    `json:"total_entries"`
	TotalBytes   int64  `json:"total_bytes"`
	Error        string `json:"error,omitempty"`
	Code         string `json:"code,omitempty"`
}

func archiveErrorText(err error) string {
	switch {
	case errors.Is(err, fsapi.ErrArchiveTooLarge):
		return "目录太大，无法打包下载（超过 20000 项或 2 GiB 上限）"
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		return "下载已取消"
	default:
		return err.Error()
	}
}

func (j *fsArchiveJob) snapshot() fsArchiveJobView {
	j.mu.Lock()
	defer j.mu.Unlock()
	return fsArchiveJobView{
		ID:           j.id,
		Phase:        j.phase,
		Name:         j.name,
		Entries:      j.entries,
		Bytes:        j.bytes,
		TotalEntries: j.totalEntries,
		TotalBytes:   j.totalBytes,
		Error:        j.errMsg,
		Code:         j.errCode,
	}
}

func (j *fsArchiveJob) setScan(entries int, bytes int64) {
	j.mu.Lock()
	if j.phase == "scanning" {
		j.entries = entries
		j.bytes = bytes
	}
	j.mu.Unlock()
}

func (j *fsArchiveJob) setReady(plan *fsapi.ArchivePlan) {
	j.mu.Lock()
	j.phase = "ready"
	j.plan = plan
	j.entries = plan.TotalEntries
	j.bytes = plan.TotalBytes
	j.totalEntries = plan.TotalEntries
	j.totalBytes = plan.TotalBytes
	j.mu.Unlock()
}

func (j *fsArchiveJob) setPackProgress(entries int, bytes int64) {
	j.mu.Lock()
	if j.phase == "packing" {
		j.entries = entries
		j.bytes = bytes
	}
	j.mu.Unlock()
}

func (j *fsArchiveJob) setDone() {
	j.mu.Lock()
	j.phase = "done"
	j.entries = j.totalEntries
	j.bytes = j.totalBytes
	j.plan = nil
	j.finishedAt = time.Now()
	j.mu.Unlock()
}

func (j *fsArchiveJob) fail(err error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.phase == "done" || j.phase == "error" {
		return
	}
	j.phase = "error"
	j.errMsg = archiveErrorText(err)
	switch {
	case errors.Is(err, fsapi.ErrArchiveTooLarge):
		j.errCode = "too_large"
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		j.errCode = "canceled"
	default:
		j.errCode = "failed"
	}
	j.plan = nil
	j.finishedAt = time.Now()
}

func newArchiveJobID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

func (s *Server) putArchiveJob(j *fsArchiveJob) bool {
	s.archiveMu.Lock()
	defer s.archiveMu.Unlock()
	if s.archiveJobs == nil {
		s.archiveJobs = make(map[string]*fsArchiveJob)
	}
	now := time.Now()
	for id, old := range s.archiveJobs {
		old.mu.Lock()
		phase, finished, created := old.phase, old.finishedAt, old.createdAt
		old.mu.Unlock()
		expired := false
		switch phase {
		case "done", "error":
			expired = !finished.IsZero() && now.Sub(finished) > archiveJobTTL
		default:
			expired = now.Sub(created) > archiveJobMaxAge
		}
		if expired {
			delete(s.archiveJobs, id)
			if old.cancel != nil {
				old.cancel()
			}
		}
	}
	if len(s.archiveJobs) >= maxArchiveJobs {
		return false
	}
	s.archiveJobs[j.id] = j
	return true
}

func (s *Server) getArchiveJob(id string) *fsArchiveJob {
	s.archiveMu.Lock()
	defer s.archiveMu.Unlock()
	return s.archiveJobs[id]
}

// handleFsArchiveCreate 创建目录打包任务并立即返回任务 id；扫描在后台进行，
// 前端轮询 handleFsArchiveStatus 看进度与预算结果。
func (s *Server) handleFsArchiveCreate(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Cwd  string `json:"cwd"`
		Path string `json:"path"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	if strings.TrimSpace(req.Path) == "" {
		writeErr(w, "missing path", http.StatusBadRequest)
		return
	}
	cwd, err := s.authorizedCwd(req.Cwd)
	if err != nil {
		s.writeCwdError(w, err)
		return
	}
	root, err := fsapi.OpenRoot(cwd)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadRequest)
		return
	}
	info, relPath, err := root.Stat(req.Path)
	if err != nil {
		code := http.StatusBadRequest
		switch {
		case errors.Is(err, fsapi.ErrOutside):
			code = http.StatusForbidden
		case errors.Is(err, os.ErrNotExist):
			code = http.StatusNotFound
		}
		writeErr(w, err.Error(), code)
		return
	}
	if !info.IsDir() {
		writeErr(w, "只能打包目录", http.StatusBadRequest)
		return
	}
	id, err := newArchiveJobID()
	if err != nil {
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	job := &fsArchiveJob{
		id:        id,
		name:      root.ArchiveName(relPath),
		phase:     "scanning",
		createdAt: time.Now(),
		cancel:    cancel,
	}
	if !s.putArchiveJob(job) {
		cancel()
		writeErr(w, "下载任务过多，请稍后重试", http.StatusTooManyRequests)
		return
	}
	go func() {
		defer cancel()
		plan, err := root.PlanArchive(ctx, relPath, job.setScan)
		if err != nil {
			job.fail(err)
			return
		}
		job.setReady(plan)
	}()
	writeJSON(w, map[string]any{"id": id})
}

// handleFsArchiveStatus 返回打包任务当前阶段与进度。
func (s *Server) handleFsArchiveStatus(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeErr(w, "missing id", http.StatusBadRequest)
		return
	}
	job := s.getArchiveJob(id)
	if job == nil {
		writeErr(w, "下载任务不存在或已过期", http.StatusNotFound)
		return
	}
	writeJSON(w, job.snapshot())
}

// handleFsArchiveStream 把就绪的清单流式写成 zip。
//
// 只允许消费一次；扫描未完成 / 已失败 / 已开始的任务都回 409。扫描阶段已经核过
// 预算，所以正常路径下这里一进来就能写响应头，浏览器随即开始下载；打包途中文件
// 被写大到超预算仍会失败，前端通过状态轮询看到错误。
func (s *Server) handleFsArchiveStream(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeErr(w, "missing id", http.StatusBadRequest)
		return
	}
	job := s.getArchiveJob(id)
	if job == nil {
		writeErr(w, "下载任务不存在或已过期", http.StatusNotFound)
		return
	}
	job.mu.Lock()
	switch job.phase {
	case "scanning":
		job.mu.Unlock()
		writeErr(w, "目录还在扫描中，请稍候", http.StatusConflict)
		return
	case "error":
		code := http.StatusConflict
		if job.errCode == "too_large" {
			code = http.StatusRequestEntityTooLarge
		}
		msg := job.errMsg
		job.mu.Unlock()
		writeErr(w, msg, code)
		return
	case "packing", "done":
		job.mu.Unlock()
		writeErr(w, "该打包任务已开始或已完成", http.StatusConflict)
		return
	case "ready":
		if job.plan == nil {
			job.mu.Unlock()
			writeErr(w, "打包清单不可用", http.StatusInternalServerError)
			return
		}
		plan := job.plan
		job.phase = "packing"
		job.entries = 0
		job.bytes = 0
		job.mu.Unlock()
		name := plan.Name
		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("Content-Disposition", attachmentHeader(name))
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "no-store")
		out := &countingWriter{w: w}
		err := plan.WriteTo(r.Context(), out, job.setPackProgress)
		if err != nil {
			if out.n == 0 {
				for _, key := range []string{"Content-Type", "Content-Disposition", "X-Content-Type-Options", "Cache-Control"} {
					w.Header().Del(key)
				}
				job.fail(err)
				if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
					return
				}
				code := http.StatusBadRequest
				if errors.Is(err, fsapi.ErrArchiveTooLarge) {
					code = http.StatusRequestEntityTooLarge
				}
				writeErr(w, archiveErrorText(err), code)
				return
			}
			s.log.Printf("打包下载失败（%s，已写 %d 字节）: %v", name, out.n, err)
			job.fail(err)
			return
		}
		job.setDone()
		return
	default:
		job.mu.Unlock()
		writeErr(w, "下载任务状态异常", http.StatusInternalServerError)
		return
	}
}
