package android

import (
	"context"
	"errors"
	"io"
	"net"
	"net/netip"
	"os/exec"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

const bonjourBinary = "/usr/bin/dns-sd"

var reachedAt = regexp.MustCompile(` can be reached at ([A-Za-z0-9][A-Za-z0-9_.-]*\.local\.?):([0-9]{1,5}) \(interface ([0-9]+)\)`)

// dns-sd intentionally keeps watching. Only the local collection deadline
// allows partial output; a canceled parent never triggers a connection.
func collectBonjourOutput(ctx context.Context, limit int, binary string, args ...string) ([]byte, error) {
	out := boundedOutput{limit: limit}
	command := exec.CommandContext(ctx, binary, args...)
	command.Stdout, command.Stderr, command.WaitDelay = &out, io.Discard, time.Second
	err := command.Run()
	if out.overflow {
		return nil, ErrOutputLimit
	}
	if errors.Is(ctx.Err(), context.DeadlineExceeded) && out.buffer.Len() != 0 {
		return out.buffer.Bytes(), nil
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		return nil, ErrADB
	}
	return out.buffer.Bytes(), nil
}

func (d *Driver) bonjour(ctx context.Context, args ...string) []byte {
	collection, cancel := context.WithTimeout(ctx, 650*time.Millisecond)
	defer cancel()
	result, err := d.bonjourRun(collection, listLimit, bonjourBinary, args...)
	if err != nil || ctx.Err() != nil || len(result) > listLimit {
		return nil
	}
	return result
}

func browseBonjour(output []byte, trusted map[string]bool) []string {
	interfaces := make(map[string]map[string]bool)
	for _, line := range strings.Split(string(output), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 7 || strings.TrimSuffix(fields[4], ".") != "local" ||
			strings.TrimSuffix(fields[5], ".") != secureADBService {
			continue
		}
		instance := strings.Join(fields[6:], " ")
		if hardwareForDNS(instance, trusted) == "" {
			continue
		}
		switch fields[1] {
		case "Add":
			if interfaces[instance] == nil {
				interfaces[instance] = make(map[string]bool)
			}
			interfaces[instance][fields[3]] = true
		case "Rmv":
			delete(interfaces[instance], fields[3])
		}
	}
	var result []string
	for instance, live := range interfaces {
		if len(live) != 0 {
			result = append(result, instance)
		}
	}
	slices.Sort(result)
	return result
}

type bonjourService struct{ host, port, iface string }

func resolveBonjour(output []byte) []bonjourService {
	perInterface := map[string]bonjourService{}
	for _, line := range strings.Split(string(output), "\n") {
		match := reachedAt.FindStringSubmatch(line)
		if len(match) != 4 || len(match[1]) > 253 {
			continue
		}
		port, err := strconv.ParseUint(match[2], 10, 16)
		if err == nil && port > 0 {
			perInterface[match[3]] = bonjourService{match[1], strconv.FormatUint(port, 10), match[3]}
		}
	}
	interfaces := make([]string, 0, len(perInterface))
	for index := range perInterface {
		interfaces = append(interfaces, index)
	}
	slices.Sort(interfaces)
	var result []bonjourService
	for _, index := range interfaces {
		result = append(result, perInterface[index])
	}
	return result
}

func bonjourAddresses(output []byte, found bonjourService) []string {
	addresses := map[string]bool{}
	for _, line := range strings.Split(string(output), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 7 || (found.iface != "0" && fields[3] != found.iface) ||
			!strings.EqualFold(strings.TrimSuffix(fields[4], "."), strings.TrimSuffix(found.host, ".")) {
			continue
		}
		ip, err := netip.ParseAddr(fields[5])
		if err != nil {
			continue
		}
		endpoint := wirelessEndpoint(net.JoinHostPort(ip.String(), found.port))
		if endpoint != "" && fields[1] == "Add" {
			addresses[endpoint] = true
		} else if fields[1] == "Rmv" {
			delete(addresses, endpoint)
		}
	}
	var result []string
	for endpoint := range addresses {
		result = append(result, endpoint)
	}
	slices.Sort(result)
	return result
}

func (d *Driver) bonjourCandidates(ctx context.Context, instance string) []wirelessCandidate {
	var candidates []wirelessCandidate
	for j, service := range resolveBonjour(d.bonjour(ctx, "-L", instance, secureADBService, "local")) {
		if ctx.Err() != nil || j >= reconnectLimit {
			break
		}
		// Query only a host returned by the verified candidate's SRV record.
		for _, endpoint := range bonjourAddresses(d.bonjour(ctx, "-G", "v4v6", service.host), service) {
			candidates = append(candidates, wirelessCandidate{instance: instance, endpoint: endpoint})
		}
	}
	return candidates
}
