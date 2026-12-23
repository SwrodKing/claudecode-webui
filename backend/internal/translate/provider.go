package translate

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
)

func (s *Service) translateAnonymous(ctx context.Context, provider, text, target string) (string, error) {
	endpoint, err := s.endpointFor(provider)
	if err != nil {
		return "", err
	}
	urlStr, body, contentType, err := anonymousRequest(provider, endpoint, text, target)
	if err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, urlStr, bytes.NewReader(body))
	if err != nil {
		return "", fmt.Errorf("translate: build %s request: %w", provider, err)
	}
	req.Header.Set("Content-Type", contentType)
	client := s.client()
	defer client.CloseIdleConnections()
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("translate: %s request failed: %w", provider, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		// 不带响应体：上游错误可能回显原文。
		return "", fmt.Errorf("translate: %s returned HTTP %d", provider, resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, anonymousResponseLimit+1))
	if err != nil {
		return "", fmt.Errorf("translate: read %s response: %w", provider, err)
	}
	if len(data) > anonymousResponseLimit {
		return "", fmt.Errorf("translate: %s response exceeds %d bytes", provider, anonymousResponseLimit)
	}
	var payload any
	if err := json.Unmarshal(data, &payload); err != nil {
		return "", fmt.Errorf("translate: %s returned invalid JSON", provider)
	}
	translated, err := parseAnonymous(provider, payload)
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(translated) == "" {
		return "", fmt.Errorf("translate: %s returned empty translation", provider)
	}
	return translated, nil
}

func anonymousRequest(provider, endpoint, text, target string) (string, []byte, string, error) {
	u, err := url.Parse(endpoint)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return "", nil, "", fmt.Errorf("translate: invalid %s endpoint", provider)
	}
	switch provider {
	case "google":
		q := u.Query()
		for _, key := range []string{"client", "sl", "tl", "dt", "q"} {
			q.Del(key)
		}
		u.RawQuery = q.Encode()
		form := url.Values{
			"client": {"gtx"},
			"sl":     {"auto"},
			"tl":     {target},
			"dt":     {"t"},
			"q":      {text},
		}
		return u.String(), []byte(form.Encode()), "application/x-www-form-urlencoded", nil
	case "bing":
		q := u.Query()
		q.Del("from")
		q.Set("to", target)
		q.Set("isEnterpriseClient", "false")
		u.RawQuery = q.Encode()
		body, err := json.Marshal([]string{text})
		if err != nil {
			return "", nil, "", fmt.Errorf("translate: encode bing body: %w", err)
		}
		return u.String(), body, "application/json", nil
	default:
		return "", nil, "", fmt.Errorf("translate: unsupported provider %q", provider)
	}
}

func parseAnonymous(provider string, payload any) (string, error) {
	list, ok := payload.([]any)
	if !ok || len(list) == 0 {
		return "", fmt.Errorf("translate: %s returned invalid response", provider)
	}
	switch provider {
	case "google":
		segments, ok := list[0].([]any)
		if !ok || len(segments) == 0 {
			return "", fmt.Errorf("translate: google returned invalid response")
		}
		var b strings.Builder
		for _, raw := range segments {
			segment, ok := raw.([]any)
			if !ok || len(segment) == 0 {
				return "", fmt.Errorf("translate: google returned invalid response")
			}
			text, ok := segment[0].(string)
			if !ok {
				return "", fmt.Errorf("translate: google returned invalid response")
			}
			b.WriteString(text)
		}
		return b.String(), nil
	case "bing":
		first, ok := list[0].(map[string]any)
		if !ok {
			return "", fmt.Errorf("translate: bing returned invalid response")
		}
		translations, ok := first["translations"].([]any)
		if !ok || len(translations) == 0 {
			return "", fmt.Errorf("translate: bing returned invalid response")
		}
		entry, ok := translations[0].(map[string]any)
		if !ok {
			return "", fmt.Errorf("translate: bing returned invalid response")
		}
		text, ok := entry["text"].(string)
		if !ok {
			return "", fmt.Errorf("translate: bing returned invalid response")
		}
		return text, nil
	default:
		return "", fmt.Errorf("translate: unsupported provider %q", provider)
	}
}
