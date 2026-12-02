package cloud

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"huahuo.dev/harness/runner/protocol"
)

var releaseVersion = regexp.MustCompile(`^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$`)

type MacRelease struct {
	Version  string `json:"version"`
	Arch     string `json:"arch"`
	Filename string `json:"filename"`
	Size     int64  `json:"size"`
	SHA256   string `json:"sha256"`
	preview  bool
}

func (c *Client) macReleaseGET(ctx context.Context, preview, download bool, arch, version string) (*http.Response, error) {
	path := "desktop-release"
	if preview {
		path = "menu-preview"
	}
	q := url.Values{"arch": {arch}}
	if download {
		path += "/package"
		q.Set("version", version)
	}
	u := c.root.ResolveReference(&url.URL{Path: protocol.Prefix + path, RawQuery: q.Encode()})
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("X-Harness-Runner-Node", c.node)
	req.Header.Set("Accept-Encoding", "identity")
	client := *c.http
	client.Timeout = 3 * time.Minute
	return client.Do(req)
}

func (r MacRelease) valid(arch string, preview bool) bool {
	if arch != "amd64" && arch != "arm64" || r.Arch != arch || !releaseVersion.MatchString(r.Version) || r.Size < 5 || r.Size > 128<<20 {
		return false
	}
	channel := ""
	if preview {
		channel = "-preview"
	}
	hash, err := hex.DecodeString(r.SHA256)
	return err == nil && len(hash) == sha256.Size && r.SHA256 == strings.ToLower(r.SHA256) && r.Filename == "HuahuoRunner-"+r.Version+channel+"-macos-"+arch+".pkg"
}

func NewerMacVersion(candidate, current string) bool {
	if !releaseVersion.MatchString(candidate) || !releaseVersion.MatchString(current) {
		return false
	}
	parts := strings.Split(current, ".")
	for i, part := range strings.Split(candidate, ".") {
		a, _ := strconv.Atoi(part)
		b, _ := strconv.Atoi(parts[i])
		if a != b {
			return a > b
		}
	}
	return false
}

func (c *Client) macRelease(ctx context.Context, arch string, preview bool) (*MacRelease, error) {
	resp, err := c.macReleaseGET(ctx, preview, false, arch, "")
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == http.StatusNoContent {
		resp.Body.Close()
		return nil, nil
	}
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		return nil, &StatusError{"menu-update", resp.StatusCode}
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4097))
	resp.Body.Close()
	var r MacRelease
	if err != nil || len(raw) > 4096 || json.Unmarshal(raw, &r) != nil || !r.valid(arch, preview) {
		return nil, errors.New("更新清单无效")
	}
	r.preview = preview
	return &r, nil
}

func (c *Client) LatestMacRelease(ctx context.Context, arch string, internal bool) (*MacRelease, error) {
	signed, err := c.macRelease(ctx, arch, false)
	if err != nil || !internal {
		return signed, err
	}
	preview, err := c.macRelease(ctx, arch, true)
	var status *StatusError
	if errors.As(err, &status) && status.Status == http.StatusNotFound {
		// Older servers expose only the regular bound-node release channel.
		return signed, nil
	}
	if err != nil {
		return nil, err
	}
	if preview != nil && (signed == nil || NewerMacVersion(preview.Version, signed.Version)) {
		return preview, nil
	}
	return signed, nil
}

func (c *Client) DownloadMacRelease(ctx context.Context, r MacRelease, out io.Writer) error {
	if !r.valid(r.Arch, r.preview) {
		return errors.New("更新清单无效")
	}
	resp, err := c.macReleaseGET(ctx, r.preview, true, r.Arch, r.Version)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return &StatusError{"menu-package", resp.StatusCode}
	}
	if resp.ContentLength >= 0 && resp.ContentLength != r.Size {
		return errors.New("安装包大小与清单不符")
	}
	hash := sha256.New()
	n, err := io.Copy(io.MultiWriter(hash, out), io.LimitReader(resp.Body, r.Size+1))
	if err != nil {
		return err
	}
	if n != r.Size || fmt.Sprintf("%x", hash.Sum(nil)) != r.SHA256 {
		return errors.New("安装包内容与发布清单不符")
	}
	return nil
}
