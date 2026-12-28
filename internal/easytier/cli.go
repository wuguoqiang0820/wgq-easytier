package easytier

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os/exec"
	"strings"
	"time"
)

// PeerStatus is a normalized view of one EasyTier peer returned by `easytier-cli -o json peer`.
type PeerStatus struct {
	IPv4        string `json:"ipv4"`
	Hostname    string `json:"hostname"`
	Cost        string `json:"cost"`        // Local | p2p | relay(...)
	LatencyMs   string `json:"latencyMs"`
	LossRate    string `json:"lossRate"`
	RxBytes     string `json:"rxBytes"`
	TxBytes     string `json:"txBytes"`
	TunnelProto string `json:"tunnelProto"`
	NatType     string `json:"natType"`
	Version     string `json:"version"`
	IsDirectP2P bool   `json:"isDirectP2p"`
}

// RouteStatus is a normalized view of one EasyTier route returned by `easytier-cli -o json route`.
type RouteStatus struct {
	IPv4         string `json:"ipv4"`
	Hostname     string `json:"hostname"`
	ProxyCIDRs   string `json:"proxyCidrs"`
	NextHop      string `json:"nextHop"`
	PathLatency  string `json:"pathLatency"`
	NatType      string `json:"natType"`
	Version      string `json:"version"`
}

// MeshTopology combines live node, peer, and route data from an EasyTier RPC portal.
type MeshTopology struct {
	CollectedAt time.Time        `json:"collectedAt"`
	Node        map[string]any   `json:"node,omitempty"`
	Peers       []PeerStatus     `json:"peers"`
	Routes      []RouteStatus    `json:"routes"`
	RawPeers    []map[string]any `json:"rawPeers,omitempty"`
	Error       string           `json:"error,omitempty"`
}

// InspectMesh queries a running easytier-core instance via easytier-cli `-o json`.
func InspectMesh(ctx context.Context, cliBin, rpcPortal string) MeshTopology {
	topo := MeshTopology{
		CollectedAt: time.Now().UTC(),
		Peers:       []PeerStatus{},
		Routes:      []RouteStatus{},
	}
	if strings.TrimSpace(cliBin) == "" {
		topo.Error = "未找到 easytier-cli 二进制"
		return topo
	}
	if strings.TrimSpace(rpcPortal) == "" {
		rpcPortal = "127.0.0.1:15888"
	}

	if out, err := runCLIJSON(ctx, cliBin, rpcPortal, "node"); err == nil {
		var m map[string]any
		if json.Unmarshal(out, &m) == nil {
			topo.Node = m
		}
	}

	peerOut, peerErr := runCLIJSON(ctx, cliBin, rpcPortal, "peer")
	if peerErr != nil {
		topo.Error = peerErr.Error()
		return topo
	}
	var rawPeers []map[string]any
	if err := json.Unmarshal(peerOut, &rawPeers); err != nil {
		topo.Error = fmt.Sprintf("解析 easytier-cli peer JSON 失败: %v", err)
		return topo
	}
	topo.RawPeers = rawPeers
	for _, item := range rawPeers {
		cost := firstString(item, "cost", "Cost")
		p := PeerStatus{
			IPv4:        firstString(item, "ipv4", "IPv4"),
			Hostname:    firstString(item, "hostname", "Hostname"),
			Cost:        cost,
			LatencyMs:   firstString(item, "lat_ms", "latency", "Latency"),
			LossRate:    firstString(item, "loss_rate", "loss"),
			RxBytes:     firstString(item, "rx_bytes", "rx"),
			TxBytes:     firstString(item, "tx_bytes", "tx"),
			TunnelProto: firstString(item, "tunnel_proto", "proto"),
			NatType:     firstString(item, "nat_type", "nat"),
			Version:     firstString(item, "version"),
			IsDirectP2P: strings.EqualFold(strings.TrimSpace(cost), "p2p") || strings.EqualFold(strings.TrimSpace(cost), "local"),
		}
		topo.Peers = append(topo.Peers, p)
	}

	if routeOut, err := runCLIJSON(ctx, cliBin, rpcPortal, "route"); err == nil {
		var rawRoutes []map[string]any
		if err := json.Unmarshal(routeOut, &rawRoutes); err != nil {
			if topo.Error == "" {
				topo.Error = fmt.Sprintf("解析 easytier-cli route JSON 失败: %v", err)
			}
		} else {
			for _, item := range rawRoutes {
				topo.Routes = append(topo.Routes, RouteStatus{
					IPv4:        firstString(item, "ipv4", "IPv4"),
					Hostname:    firstString(item, "hostname", "Hostname"),
					ProxyCIDRs:  firstString(item, "proxy_cidrs", "proxy_cidr"),
					NextHop:     firstString(item, "next_hop_hostname", "next_hop"),
					PathLatency: firstString(item, "path_latency", "next_hop_lat"),
					NatType:     firstString(item, "nat_type", "nat"),
					Version:     firstString(item, "version"),
				})
			}
		}
	}
	return topo
}

func runCLIJSON(ctx context.Context, cliBin, rpcPortal, subcmd string) ([]byte, error) {
	cctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	// Note: `-o json` MUST appear before the subcommand in easytier-cli v2.7+
	cmd := exec.CommandContext(cctx, cliBin, "-p", rpcPortal, "-o", "json", subcmd)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return nil, fmt.Errorf("easytier-cli %s 失败: %s", subcmd, msg)
	}
	return bytes.TrimSpace(stdout.Bytes()), nil
}

func firstString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k]; ok && v != nil {
			switch t := v.(type) {
			case string:
				if t != "" {
					return t
				}
			default:
				s := fmt.Sprint(t)
				if s != "" && s != "<nil>" {
					return s
				}
			}
		}
	}
	return ""
}
