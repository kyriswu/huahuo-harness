// Package cloud implements the Runner's authenticated HTTPS protocol.
package cloud

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"

	"huahuo.dev/harness/runner/protocol"
)

const maxResponse = 4 << 20

// VisionRecoveryTimeout covers the primary model and a possible independent review.
const VisionRecoveryTimeout = 62 * time.Second

var nodePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$`)

type Client struct {
	inventoryRevision           atomic.Int64
	externalCapabilityRetryAt   atomic.Int64
	permissionCapabilityRetryAt atomic.Int64
	manualCapabilityRetryAt     atomic.Int64
	MacVersion                  string
	root                        *url.URL
	node, token                 string
	http                        *http.Client
}

type StatusError struct {
	Operation string
	Status    int
}

func (e *StatusError) Error() string {
	return fmt.Sprintf("cloud %s returned HTTP %d", e.Operation, e.Status)
}

func cloudRoot(rawURL string) (*url.URL, error) {
	root, err := url.Parse(rawURL)
	if err != nil || root.User != nil || root.RawQuery != "" || root.ForceQuery || root.Fragment != "" || root.Hostname() == "" {
		return nil, errors.New("invalid Harness Cloud URL")
	}
	loopback := root.Hostname() == "127.0.0.1" || root.Hostname() == "::1" || root.Hostname() == "localhost"
	if root.Scheme != "https" && !(loopback && root.Scheme == "http") {
		return nil, errors.New("Harness Cloud must use HTTPS outside loopback")
	}
	return root, nil
}

func New(rawURL, node, token string) (*Client, error) {
	root, err := cloudRoot(rawURL)
	if err != nil {
		return nil, err
	}
	if !nodePattern.MatchString(node) {
		return nil, errors.New("invalid Runner node ID")
	}
	if len(token) < 32 || strings.ContainsAny(token, " \t\r\n") {
		return nil, errors.New("Runner credential is missing or malformed")
	}
	client := &Client{
		root: root, node: node, token: token,
		http: &http.Client{
			Timeout:       7 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}
	client.inventoryRevision.Store(time.Now().UnixMicro())
	return client, nil
}

func (c *Client) request(ctx context.Context, operation string, in any, transport *http.Client) (*http.Response, error) {
	raw, err := json.Marshal(in)
	if err != nil {
		return nil, err
	}
	fields := map[string]json.RawMessage{}
	if err := json.Unmarshal(raw, &fields); err != nil {
		return nil, err
	}
	fields["nodeId"], _ = json.Marshal(c.node)
	fields["protocolVersion"], _ = json.Marshal(protocol.Version)
	payload, err := json.Marshal(fields)
	if err != nil {
		return nil, err
	}
	endpoint := c.root.ResolveReference(&url.URL{Path: protocol.Prefix + operation})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint.String(), bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Content-Type", "application/json")
	if operation == "claim" {
		req.Header.Set("X-Harness-Long-Cases", "1")
	}
	if operation == "vision" {
		req.Header.Set("X-Harness-Vision-Review-Window", "1")
	}
	if claim, ok := in.(protocol.Claim); ok && claim.SupportsGoals {
		req.Header.Set("X-Harness-Goal", "goal.v1")
	}
	if operation == "claim" || operation == "accept-claim" {
		req.Header.Set("X-Harness-Branches", "1")
		req.Header.Set("X-Harness-Live-Navigation", "1")
	}
	if operation == "handoff" {
		req.Header.Set("X-Harness-Handoff-Decisions", "1")
	}
	if claim, ok := in.(protocol.Claim); operation == "accept-claim" || ok && claim.SupportsHandoff {
		req.Header.Set("X-Harness-Long-Handoff", "1")
	}
	if claim, ok := in.(protocol.Claim); operation == "accept-claim" || ok && claim.SupportsPermissionChoice {
		req.Header.Set("X-Harness-Scoped-Permission", "1")
	}
	if heartbeat, ok := in.(protocol.Heartbeat); ok {
		if heartbeat.SupportsWirelessReconnect {
			req.Header.Set("X-Harness-Wireless-Reconnect", "1")
		}
		req.Header.Set("X-Harness-Inventory-Revision", strconv.FormatInt(c.inventoryRevision.Add(1), 10))
		var unconfirmed []string
		for _, d := range heartbeat.Devices {
			if d.IdentityUnconfirmed {
				unconfirmed = append(unconfirmed, d.ID)
			}
		}
		if len(unconfirmed) > 0 {
			req.Header.Set("X-Harness-Unconfirmed-Hardware", strings.Join(unconfirmed, ","))
		}
		if len(heartbeat.FailedPlatforms) > 0 {
			req.Header.Set("X-Harness-Incomplete-Platforms", strings.Join(heartbeat.FailedPlatforms, ","))
		}
		if c.MacVersion != "" && runtime.GOOS == "darwin" {
			req.Header.Set("X-Harness-Mac-Build", c.MacVersion+"/"+runtime.GOARCH)
		}
		name := strings.TrimSpace(heartbeat.NodeName)
		if validNodeName(name) {
			req.Header.Set("X-Harness-Runner-Name", url.PathEscape(name))
		}
	}
	resp, err := transport.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		// A restarted Mac may begin below the last cloud revision. Advance the
		// counter, then let the next scan report fresh state instead of retrying this one.
		if operation == "heartbeat" && resp.StatusCode == http.StatusConflict {
			current, err := strconv.ParseInt(resp.Header.Get("X-Harness-Inventory-Revision"), 10, 64)
			sent, _ := strconv.ParseInt(req.Header.Get("X-Harness-Inventory-Revision"), 10, 64)
			if err == nil && current >= sent && current < 1<<53-1 {
				c.inventoryRevision.CompareAndSwap(sent, current)
			}
		}
		_ = resp.Body.Close()
		return nil, &StatusError{Operation: operation, Status: resp.StatusCode}
	}
	return resp, nil
}

func validNodeName(name string) bool {
	if name == "" || len(name) > 512 || !utf8.ValidString(name) {
		return false
	}
	length := 0
	for _, char := range name {
		if unicode.IsControl(char) || char == '\u2028' || char == '\u2029' {
			return false
		}
		length += utf16.RuneLen(char)
	}
	return length <= 128
}

func (c *Client) post(ctx context.Context, operation string, in any, out any) error {
	res, err := c.request(ctx, operation, in, c.http)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	response, err := io.ReadAll(io.LimitReader(res.Body, maxResponse+1))
	if err != nil {
		return err
	}
	if len(response) > maxResponse {
		return errors.New("cloud response exceeded the limit")
	}
	if out == nil {
		return nil
	}
	return json.Unmarshal(response, out)
}

func (c *Client) Heartbeat(ctx context.Context, in protocol.Heartbeat) (protocol.HeartbeatReply, error) {
	if in.Devices == nil {
		in.Devices = []protocol.Device{}
	}
	var out protocol.HeartbeatReply
	err := c.post(ctx, "heartbeat", in, &out)
	return out, err
}

func (c *Client) DeviceScreen(ctx context.Context, in protocol.ScreenUpdate) error {
	return c.post(ctx, "device-screen", in, nil)
}

func (c *Client) Claim(ctx context.Context, in protocol.Claim) (protocol.ClaimReply, error) {
	if in.HardwareHashes == nil {
		in.HardwareHashes = []string{}
	}
	now := time.Now().UnixMilli()
	if now < c.externalCapabilityRetryAt.Load() {
		in.SupportsExternalCompletion = false
	}
	if now < c.permissionCapabilityRetryAt.Load() {
		in.SupportsPermissionChoice = false
	}
	if now < c.manualCapabilityRetryAt.Load() {
		in.SupportsManualVerification = false
	}
	var out protocol.ClaimReply
	err := c.post(ctx, "claim", in, &out)
	dropManual := in.SupportsManualVerification && rejectedSchema(err)
	if dropManual {
		in.SupportsManualVerification = false
		err = c.post(ctx, "claim", in, &out)
	}
	// Older servers reject unrecognized fields before taking a job.
	dropPermission := in.SupportsPermissionChoice && rejectedSchema(err)
	if dropPermission {
		in.SupportsPermissionChoice = false
		err = c.post(ctx, "claim", in, &out)
	}
	if in.SupportsExternalCompletion && rejectedSchema(err) {
		in.SupportsExternalCompletion = false
		err = c.post(ctx, "claim", in, &out)
		if err == nil {
			c.externalCapabilityRetryAt.Store(time.Now().Add(5 * time.Minute).UnixMilli())
		}
	}
	if dropManual && err == nil {
		c.manualCapabilityRetryAt.Store(time.Now().Add(5 * time.Minute).UnixMilli())
	}
	if dropPermission && err == nil {
		c.permissionCapabilityRetryAt.Store(time.Now().Add(5 * time.Minute).UnixMilli())
	}
	return out, err
}

// AcceptClaim exchanges a durably saved offer token for its execution lease.
func (c *Client) AcceptClaim(ctx context.Context, lease protocol.Lease, hardware, connection string) (protocol.ResumeGrant, error) {
	var out protocol.ResumeGrant
	err := c.post(ctx, "accept-claim", struct {
		protocol.Lease
		HardwareHash string `json:"hardwareHash"`
		ConnectionID string `json:"connectionId"`
	}{lease, hardware, connection}, &out)
	return out, err
}

func (c *Client) Renew(ctx context.Context, lease protocol.Lease) (protocol.LeaseTiming, error) {
	var out protocol.LeaseTiming
	err := c.post(ctx, "renew", lease, &out)
	return out, err
}

func (c *Client) BeginCase(ctx context.Context, lease protocol.Lease) (protocol.LeaseTiming, error) {
	var out protocol.LeaseTiming
	err := c.post(ctx, "begin-case", lease, &out)
	return out, err
}

func (c *Client) Reconnect(ctx context.Context, lease protocol.Lease, hardwareHash string) (protocol.LeaseTiming, error) {
	var out protocol.LeaseTiming
	err := c.post(ctx, "reconnect", struct {
		protocol.Lease
		HardwareHash string `json:"hardwareHash"`
	}{lease, hardwareHash}, &out)
	return out, err
}

func (c *Client) ResumeCheckpoint(ctx context.Context, in protocol.ResumeCheckpoint) (protocol.ResumeGrant, error) {
	var out protocol.ResumeGrant
	err := c.post(ctx, "resume-checkpoint", in, &out)
	return out, err
}

func (c *Client) ScreenRestore(ctx context.Context, request protocol.ScreenRestoreRequest) (protocol.ScreenRestoreReply, error) {
	var out protocol.ScreenRestoreReply
	err := c.post(ctx, "screen-restore", request, &out)
	return out, err
}

// The cloud validates JavaScript string length. Old journals can contain an
// unbounded timing message; make the wire representation stable across retries.
func eventMessage(message string) string {
	const limit = 2000
	if len(message) <= limit {
		return message
	}
	units, cut := 0, 0
	for i, char := range message {
		if units < limit {
			cut = i
		}
		units += utf16.RuneLen(char)
		if units > limit {
			return message[:cut] + "…"
		}
	}
	return message
}

func (c *Client) Event(ctx context.Context, lease protocol.Lease, event protocol.Event) error {
	event.Message = eventMessage(event.Message)
	request := struct {
		protocol.Lease
		Event protocol.Event `json:"event"`
	}{lease, event}
	err := c.post(ctx, "events", request, nil)
	if !rejectedSchema(err) {
		return err
	}
	switch {
	case event.InstallPrompt != "":
		request.Event.InstallPrompt = ""
	case event.CompletionSource == "observed-transition":
		// Older Clouds accept the step message but reject this enum value.
		request.Event.CompletionSource = ""
	default:
		return err
	}
	return c.post(ctx, "events", request, nil)
}

func (c *Client) Vision(ctx context.Context, lease protocol.Lease, request protocol.VisionRequest) (protocol.VisionAssessment, error) {
	return c.assess(ctx, "vision", struct {
		protocol.Lease
		protocol.VisionRequest
	}{lease, request})
}

func (c *Client) HandoffVision(ctx context.Context, lease protocol.Lease, request protocol.HandoffVisionRequest) (protocol.VisionAssessment, error) {
	return c.assess(ctx, "handoff-vision", struct {
		protocol.Lease
		protocol.HandoffVisionRequest
	}{lease, request})
}

func (c *Client) PermissionVision(ctx context.Context, lease protocol.Lease, request protocol.PermissionVisionRequest) (string, error) {
	reply, err := c.assess(ctx, "permission-vision", struct {
		protocol.Lease
		protocol.PermissionVisionRequest
	}{lease, request})
	if err != nil {
		return "", err
	}
	if reply.Decision == "abstain" {
		return "", nil
	}
	if reply.Decision == "select" && reply.ButtonLabel != "" {
		matches := 0
		for _, label := range request.Buttons {
			if label == reply.ButtonLabel {
				matches++
			}
		}
		if matches == 1 {
			return reply.ButtonLabel, nil
		}
	}
	return "", errors.New("cloud did not identify a unique observed permission button")
}

func (c *Client) assess(ctx context.Context, operation string, input any) (protocol.VisionAssessment, error) {
	var reply struct {
		Assessment protocol.VisionAssessment `json:"assessment"`
	}
	// Only ordinary recovery can make two sequential model calls.
	modelClient := *c.http
	modelClient.Timeout = 15 * time.Second
	if operation == "vision" {
		modelClient.Timeout = VisionRecoveryTimeout
	}
	response, err := c.request(ctx, operation, input, &modelClient)
	if err != nil {
		return reply.Assessment, err
	}
	defer response.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(response.Body, 16_385))
	if err != nil || len(raw) > 16_384 {
		return reply.Assessment, errors.New("invalid cloud vision response")
	}
	err = json.Unmarshal(raw, &reply)
	return reply.Assessment, err
}

func (c *Client) Result(ctx context.Context, lease protocol.Lease, result protocol.Result) error {
	request := struct {
		protocol.Lease
		Result protocol.Result `json:"result"`
	}{lease, result}
	err := c.post(ctx, "result", request, nil)
	if result.PreparationIssue == "install-cancelled" && rejectedSchema(err) {
		request.Result.PreparationIssue = ""
		return c.post(ctx, "result", request, nil)
	}
	return err
}

func rejectedSchema(err error) bool {
	var status *StatusError
	return errors.As(err, &status) && status.Status == http.StatusBadRequest
}

func (c *Client) Handoff(ctx context.Context, lease protocol.Lease, step, mode string) (protocol.Handoff, int64, error) {
	return c.ChallengeHandoff(ctx, lease, step, mode, "")
}

func (c *Client) ChallengeHandoff(ctx context.Context, lease protocol.Lease, step, mode, challenge string) (protocol.Handoff, int64, error) {
	return c.LinkedChallengeHandoff(ctx, lease, step, mode, challenge, "")
}

func (c *Client) LinkedChallengeHandoff(ctx context.Context, lease protocol.Lease, step, mode, challenge, previous string) (protocol.Handoff, int64, error) {
	return c.exchangeHandoff(ctx, lease, step, mode, challenge, previous, nil)
}

func (c *Client) ObserveHandoff(ctx context.Context, lease protocol.Lease, step, challenge, previous string, proof protocol.HandoffObservation) (protocol.Handoff, int64, error) {
	h, now, err := c.exchangeHandoff(ctx, lease, step, "observe", challenge, previous, &proof)
	var status *StatusError
	if errors.As(err, &status) && status.Status == 400 {
		// Older servers strictly reject the optional field and enforce their own expiry.
		return c.LinkedChallengeHandoff(ctx, lease, step, "observe", challenge, previous)
	}
	return h, now, err
}

func (c *Client) exchangeHandoff(ctx context.Context, lease protocol.Lease, step, mode, challenge, previous string, proof *protocol.HandoffObservation) (protocol.Handoff, int64, error) {
	var out struct {
		Handoff    protocol.Handoff `json:"handoff"`
		ServerTime int64            `json:"serverTime"`
	}
	err := c.post(ctx, "handoff", struct {
		protocol.Lease
		StepID          string                       `json:"stepId"`
		Mode            string                       `json:"mode"`
		Challenge       string                       `json:"challenge,omitempty"`
		Previous        string                       `json:"previousRequestId,omitempty"`
		SupportsRecheck bool                         `json:"supportsRecheck,omitempty"`
		Observation     *protocol.HandoffObservation `json:"observation,omitempty"`
	}{lease, step, mode, challenge, previous, true, proof}, &out)
	return out.Handoff, out.ServerTime, err
}

// DownloadAPK streams the artifact authorized by the active task lease.
func (c *Client) DownloadAPK(ctx context.Context, lease protocol.Lease, output io.Writer) error {
	const fileLimit = 512 << 20
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	stream := *c.http
	stream.Timeout = 0
	response, err := c.request(ctx, "apk", lease, &stream)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.ContentLength > fileLimit || !strings.HasPrefix(response.Header.Get("Content-Type"), "application/") {
		return errors.New("unexpected APK download response")
	}
	n, err := io.Copy(output, io.LimitReader(response.Body, fileLimit+1))
	if err != nil {
		return err
	}
	if n == 0 || n > fileLimit || (response.ContentLength >= 0 && n != response.ContentLength) {
		return errors.New("APK download size did not match")
	}
	return nil
}

func (c *Client) FinishGoal(ctx context.Context, lease protocol.Lease, review bool) error {
	return c.post(ctx, "goal-finish", struct {
		protocol.Lease
		Review bool `json:"review"`
	}{lease, review}, nil)
}

func (c *Client) GoalExchange(ctx context.Context, in protocol.GoalExchange) (protocol.GoalReply, error) {
	var out protocol.GoalReply
	err := c.post(ctx, "goal-exchange", in, &out)
	return out, err
}
