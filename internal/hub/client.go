package hub

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// Client speaks HTTPS to a remote etdeck-hub instance with TOFU TLS certificate pinning.
type Client struct {
	baseURL  string
	token    string
	expected string

	fpMu       sync.Mutex
	observedFP string
	transport  *http.Transport
	httpClient *http.Client
}

func NewClient(baseURL, token, expectedFingerprint string) *Client {
	c := &Client{
		baseURL:  strings.TrimRight(strings.TrimSpace(baseURL), "/"),
		token:    strings.TrimSpace(token),
		expected: NormalizeFingerprint(expectedFingerprint),
	}
	tr := &http.Transport{
		DialContext: (&net.Dialer{
			Timeout:   10 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          16,
		MaxIdleConnsPerHost:   4,
		MaxConnsPerHost:       8,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: 15 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
		TLSClientConfig: &tls.Config{
			MinVersion:         tls.VersionTLS12,
			InsecureSkipVerify: true, // Verified via TOFU SHA-256 fingerprint below
			VerifyPeerCertificate: func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
				if len(rawCerts) == 0 {
					return errors.New("远端未提供 TLS 证书")
				}
				fp := CertFingerprint(rawCerts[0])
				c.fpMu.Lock()
				c.observedFP = fp
				c.fpMu.Unlock()
				if c.expected != "" && c.expected != fp {
					return fmt.Errorf("远端 Hub TLS 证书指纹不匹配（期望 %s，实际 %s）", c.expected, fp)
				}
				return nil
			},
		},
	}
	c.transport = tr
	c.httpClient = &http.Client{
		Transport: tr,
		Timeout:   20 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	return c
}

// Close releases any idle keep-alive connections held by this client's transport.
func (c *Client) Close() {
	if c != nil && c.transport != nil {
		c.transport.CloseIdleConnections()
	}
}

func (c *Client) ObservedFingerprint() string {
	c.fpMu.Lock()
	defer c.fpMu.Unlock()
	return c.observedFP
}

type apiEnvelope struct {
	OK    bool            `json:"ok"`
	Data  json.RawMessage `json:"data"`
	Error string          `json:"error"`
}

type APIError struct {
	Status int
	Msg    string
}

func (e *APIError) Error() string { return e.Msg }

func (c *Client) do(ctx context.Context, method, path string, body any, out any) error {
	if !strings.HasPrefix(strings.ToLower(c.baseURL), "https://") {
		return errors.New("安全策略限制：Hub 客户端仅允许通过 HTTPS 协议通信")
	}
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.baseURL+path, r)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.TLS == nil || len(resp.TLS.PeerCertificates) == 0 {
		return errors.New("远端 Hub 响应缺少有效的 TLS 证书链")
	}
	fp := CertFingerprint(resp.TLS.PeerCertificates[0].Raw)
	if c.expected != "" && c.expected != fp {
		return fmt.Errorf("远端 Hub TLS 证书指纹不匹配（期望 %s，实际 %s）", c.expected, fp)
	}
	c.fpMu.Lock()
	if c.observedFP == "" {
		c.observedFP = fp
	}
	c.fpMu.Unlock()
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return &APIError{Status: resp.StatusCode, Msg: fmt.Sprintf("远端 Hub 返回意外重定向 (HTTP %d)，已拒绝跟随", resp.StatusCode)}
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return err
	}
	var env apiEnvelope
	if err := json.Unmarshal(raw, &env); err != nil {
		if resp.StatusCode >= 400 {
			return &APIError{Status: resp.StatusCode, Msg: fmt.Sprintf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))}
		}
		return err
	}
	if !env.OK || resp.StatusCode >= 400 {
		msg := env.Error
		if msg == "" {
			msg = fmt.Sprintf("HTTP %d", resp.StatusCode)
		}
		return &APIError{Status: resp.StatusCode, Msg: msg}
	}
	if out != nil && len(env.Data) > 0 {
		return json.Unmarshal(env.Data, out)
	}
	return nil
}

func (c *Client) Health(ctx context.Context) (HealthInfo, error) {
	var out HealthInfo
	err := c.do(ctx, http.MethodGet, "/hub/api/v1/health", nil, &out)
	return out, err
}

func (c *Client) Login(ctx context.Context, username, password string) (AuthResult, error) {
	var out AuthResult
	err := c.do(ctx, http.MethodPost, "/hub/api/v1/auth/login", map[string]string{
		"username": username,
		"password": password,
	}, &out)
	return out, err
}

func (c *Client) Logout(ctx context.Context) error {
	return c.do(ctx, http.MethodPost, "/hub/api/v1/auth/logout", nil, nil)
}

func (c *Client) ChangePassword(ctx context.Context, oldPass, newPass string) error {
	return c.do(ctx, http.MethodPost, "/hub/api/v1/me/password", map[string]string{
		"oldPassword": oldPass,
		"newPassword": newPass,
	}, nil)
}

func (c *Client) MeshProfile(ctx context.Context) (MeshProfile, error) {
	return c.MeshProfileForDevice(ctx, "", "")
}

func (c *Client) MeshProfileForDevice(ctx context.Context, deviceID, hostname string) (MeshProfile, error) {
	endpoint := "/hub/api/v1/mesh/profile"
	q := url.Values{}
	if strings.TrimSpace(deviceID) != "" {
		q.Set("device_id", strings.TrimSpace(deviceID))
	}
	if strings.TrimSpace(hostname) != "" {
		q.Set("hostname", strings.TrimSpace(hostname))
	}
	if encoded := q.Encode(); encoded != "" {
		endpoint += "?" + encoded
	}
	var out MeshProfile
	err := c.do(ctx, http.MethodGet, endpoint, nil, &out)
	return out, err
}

type LeaseListResult struct {
	Leases      []DeviceLease `json:"leases"`
	NetworkCIDR string        `json:"networkCidr"`
	ServerIPv4  string        `json:"serverIpv4"`
}

func (c *Client) ListLeases(ctx context.Context) (LeaseListResult, error) {
	var out LeaseListResult
	err := c.do(ctx, http.MethodGet, "/hub/api/v1/mesh/leases", nil, &out)
	return out, err
}

func (c *Client) UpdateLease(ctx context.Context, deviceID, ipv4 string, host *int) (DeviceLease, error) {
	payload := map[string]any{}
	if strings.TrimSpace(ipv4) != "" {
		payload["ipv4"] = strings.TrimSpace(ipv4)
	}
	if host != nil {
		payload["host"] = *host
	}
	var out struct {
		Lease DeviceLease `json:"lease"`
	}
	err := c.do(ctx, http.MethodPut, "/hub/api/v1/mesh/leases/"+url.PathEscape(strings.TrimSpace(deviceID)), payload, &out)
	return out.Lease, err
}

func (c *Client) DeleteLease(ctx context.Context, deviceID string) error {
	return c.do(ctx, http.MethodDelete, "/hub/api/v1/mesh/leases/"+url.PathEscape(strings.TrimSpace(deviceID)), nil, nil)
}

func (c *Client) MeshTopology(ctx context.Context) (map[string]any, error) {
	var out map[string]any
	err := c.do(ctx, http.MethodGet, "/hub/api/v1/mesh/topology", nil, &out)
	return out, err
}

func (c *Client) AdminGetMeshConfig(ctx context.Context) (map[string]any, error) {
	var out map[string]any
	err := c.do(ctx, http.MethodGet, "/hub/api/v1/admin/mesh/config", nil, &out)
	return out, err
}

func (c *Client) AdminUpdateMeshConfig(ctx context.Context, payload map[string]any) (map[string]any, error) {
	var out map[string]any
	err := c.do(ctx, http.MethodPut, "/hub/api/v1/admin/mesh/config", payload, &out)
	return out, err
}

func (c *Client) AdminRotateSecret(ctx context.Context) (map[string]any, error) {
	var out map[string]any
	err := c.do(ctx, http.MethodPost, "/hub/api/v1/admin/mesh/rotate-secret", nil, &out)
	return out, err
}

func (c *Client) AdminGetRawConfig(ctx context.Context) (map[string]any, error) {
	var out map[string]any
	err := c.do(ctx, http.MethodGet, "/hub/api/v1/admin/easytier/config", nil, &out)
	return out, err
}

func (c *Client) AdminPutRawConfig(ctx context.Context, content string, restart bool) (map[string]any, error) {
	var out map[string]any
	err := c.do(ctx, http.MethodPut, "/hub/api/v1/admin/easytier/config", map[string]any{
		"content": content,
		"restart": restart,
	}, &out)
	return out, err
}

func (c *Client) AdminServiceAction(ctx context.Context, action string) (map[string]any, error) {
	act := strings.TrimSpace(action)
	switch act {
	case "start", "stop", "restart":
	default:
		return nil, fmt.Errorf("不支持的服务操作: %s", act)
	}
	var out map[string]any
	err := c.do(ctx, http.MethodPost, "/hub/api/v1/admin/easytier/service/"+url.PathEscape(act), nil, &out)
	return out, err
}

func (c *Client) AdminLogs(ctx context.Context, lines int) (map[string]any, error) {
	var out map[string]any
	err := c.do(ctx, http.MethodGet, fmt.Sprintf("/hub/api/v1/admin/easytier/logs?lines=%d", lines), nil, &out)
	return out, err
}

func (c *Client) AdminListUsers(ctx context.Context) ([]PublicUser, error) {
	var out struct {
		Users []PublicUser `json:"users"`
	}
	err := c.do(ctx, http.MethodGet, "/hub/api/v1/admin/users", nil, &out)
	return out.Users, err
}

func (c *Client) AdminCreateUser(ctx context.Context, payload map[string]any) (PublicUser, error) {
	var out struct {
		User PublicUser `json:"user"`
	}
	err := c.do(ctx, http.MethodPost, "/hub/api/v1/admin/users", payload, &out)
	return out.User, err
}

func (c *Client) AdminUpdateUser(ctx context.Context, id string, payload map[string]any) (map[string]any, error) {
	var out map[string]any
	err := c.do(ctx, http.MethodPut, "/hub/api/v1/admin/users/"+url.PathEscape(strings.TrimSpace(id)), payload, &out)
	return out, err
}

func (c *Client) AdminDeleteUser(ctx context.Context, id string, rotate bool) (map[string]any, error) {
	var out map[string]any
	err := c.do(ctx, http.MethodDelete, fmt.Sprintf("/hub/api/v1/admin/users/%s?rotate=%v", url.PathEscape(strings.TrimSpace(id)), rotate), nil, &out)
	return out, err
}
