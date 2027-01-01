package com.wgq.easytier

import com.wgq.easytier.core.MeshController
import com.wgq.easytier.core.TomlRenderer
import com.wgq.easytier.model.MeshProfile
import com.wgq.easytier.model.PortForwardRule
import com.wgq.easytier.model.ServerAccount
import com.wgq.easytier.net.HubClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class CoreUnitTest {

    @Test
    fun renderClientTomlIncludesFixedIpNoTunAndRustDesk22118Preset() {
        val account = ServerAccount(
            id = "srv_1",
            name = "office",
            host = "1.2.3.4",
            hubPort = 18500,
            hubUrl = "https://1.2.3.4:18500",
            username = "alice",
            localNoTun = true,
            localSocks5Proxy = "127.0.0.1:10808",
            enableKcpProxy = true,
            portForwards = listOf(TomlRenderer.rustDeskPreset("10.144.0.10/24")),
        )
        val profile = MeshProfile(
            publicHost = "1.2.3.4",
            networkName = "wgq_mesh_demo",
            networkSecret = "super_secret_key",
            configRevision = 3,
            networkCidr = "10.144.0.0/24",
            serverIpv4 = "10.144.0.1/24",
            peers = listOf("udp://1.2.3.4:11010", "tcp://1.2.3.4:11010"),
            assignedIpv4 = "10.144.0.21/24",
            allowedProxyCidrs = listOf("192.168.10.0/24"),
            defaultClientNoTun = false,
            enableKcpProxy = false,
            enableQuicProxy = true,
            easyTierVersion = "2.7.2",
            lease = null,
        )

        val toml = TomlRenderer.renderClientToml(
            instanceName = TomlRenderer.MAIN_INSTANCE_NAME,
            hostname = "android-pixel",
            account = account,
            profile = profile,
            noTun = true,
        )

        assertTrue(toml.contains("""instance_name = "etdeck_main""""))
        assertTrue(toml.contains("""ipv4 = "10.144.0.21/24""""))
        assertTrue(toml.contains("dhcp = false"))
        assertTrue(toml.contains("""socks5_proxy = "127.0.0.1:10808""""))
        assertTrue(toml.contains("""bind_addr = "127.0.0.1:22118""""))
        assertTrue(toml.contains("""dst_addr = "10.144.0.10:21118""""))
        assertTrue(toml.contains("no_tun = true"))
        assertTrue(toml.contains("mtu = 1300"))
        assertTrue(toml.contains("enable_kcp_proxy = true"))
        assertTrue(toml.contains("enable_quic_proxy = true"))
    }

    @Test
    fun normalizeFingerprintMatchesGoFormat() {
        val hex = "a".repeat(64)
        assertEquals("sha256:$hex", HubClient.normalizeFingerprint("SHA256:${"AA:".repeat(31)}AA"))
        assertEquals("", HubClient.normalizeFingerprint("   "))
    }

    @Test
    fun validateHostPortChecksBounds() {
        assertTrue(TomlRenderer.validateHostPort("127.0.0.1:22118"))
        assertTrue(TomlRenderer.validateHostPort("10.144.0.10:21118"))
        assertFalse(TomlRenderer.validateHostPort("127.0.0.1:0"))
        assertFalse(TomlRenderer.validateHostPort("127.0.0.1:70000"))
        assertFalse(TomlRenderer.validateHostPort(":22118"))
    }

    @Test
    fun serverAccountRoundTripsThroughJson() {
        val original = ServerAccount(
            id = "srv_abc",
            name = "Home Mesh",
            host = "10.0.0.1",
            hubPort = 18500,
            hubUrl = "https://10.0.0.1:18500",
            certFingerprint = "sha256:" + "b".repeat(64),
            username = "bob",
            role = "user",
            sessionToken = "tok_123",
            localNoTun = true,
            portForwards = listOf(PortForwardRule("tcp", "127.0.0.1:22118", "10.144.0.5:21118", "RD")),
        )
        val restored = ServerAccount.fromJson(original.toJson())
        assertEquals(original.id, restored.id)
        assertEquals(original.certFingerprint, restored.certFingerprint)
        assertEquals(original.localNoTun, restored.localNoTun)
        assertEquals(1, restored.portForwards.size)
        assertEquals("10.144.0.5:21118", restored.portForwards[0].dstAddr)
    }

    @Test
    fun resolveExpectedFingerprintEnforcesTofuAcrossRelogin() {
        val fpA = "sha256:" + "a".repeat(64)
        val fpB = "sha256:" + "b".repeat(64)
        // Re-login with empty supplied fingerprint must keep already-pinned fingerprint
        assertEquals(fpA, MeshController.resolveExpectedFingerprint("", fpA))
        // Matching supplied fingerprint succeeds
        assertEquals(fpA, MeshController.resolveExpectedFingerprint(fpA.uppercase(), fpA))
        // Conflicting supplied fingerprint must be rejected
        assertThrows(IllegalStateException::class.java) {
            MeshController.resolveExpectedFingerprint(fpB, fpA)
        }
        // First login (no existing pin) accepts supplied or empty
        assertEquals(fpB, MeshController.resolveExpectedFingerprint(fpB, ""))
        assertEquals("", MeshController.resolveExpectedFingerprint("", ""))
    }

    @Test
    fun parseTopologySnapshotDetectsStoppedInstanceAndParsesPeers() {
        val raw = """
            {
              "map": {
                "etdeck_main": {
                  "running": false,
                  "error_msg": "peer auth rejected",
                  "my_node_info": {
                    "hostname": "android-test",
                    "virtual_ipv4": { "address": { "addr": 177209356 }, "network_length": 24 }
                  },
                  "peers": [
                    {
                      "peer_id": 7,
                      "conns": [
                        { "stats": { "latency_us": 12500 }, "tunnel": { "tunnel_type": "udp" } }
                      ]
                    }
                  ],
                  "routes": [
                    {
                      "peer_id": 7,
                      "hostname": "office-pc",
                      "cost": 1,
                      "ipv4_addr": { "address": { "addr": 177209354 }, "network_length": 24 }
                    }
                  ]
                }
              }
            }
        """.trimIndent()
        val snap = MeshController.parseTopologySnapshot(raw, "fallback", runningNoTun = false)
        assertFalse(snap.running)
        assertEquals("peer auth rejected", snap.errorMsg)
        assertEquals(2, snap.peers.size)
        assertTrue(snap.peers[0].isSelf)
        assertEquals("10.144.0.12/24", snap.peers[0].ipv4)
        assertEquals("office-pc", snap.peers[1].hostname)
        assertEquals("10.144.0.10/24", snap.peers[1].ipv4)
        assertTrue(snap.peers[1].isDirectP2p)
        assertEquals(12.5, snap.peers[1].latencyMs ?: 0.0, 0.01)
    }
}
