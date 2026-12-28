package hub

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strings"
	"time"

	"wgq-easytier/internal/atomicfile"
)

func NormalizeFingerprint(fp string) string {
	s := strings.TrimSpace(strings.ToLower(fp))
	if s == "" {
		return ""
	}
	s = strings.TrimPrefix(s, "sha256:")
	s = strings.ReplaceAll(s, ":", "")
	if len(s) != 64 {
		return strings.TrimSpace(strings.ToLower(fp))
	}
	return "sha256:" + s
}

func CertFingerprint(rawDER []byte) string {
	sum := sha256.Sum256(rawDER)
	return "sha256:" + hex.EncodeToString(sum[:])
}

// CertFingerprintFromFile parses the first PEM certificate block in certPath and returns its SHA-256 fingerprint.
func CertFingerprintFromFile(certPath string) (string, error) {
	raw, err := os.ReadFile(certPath)
	if err != nil {
		return "", err
	}
	for len(raw) > 0 {
		var blk *pem.Block
		blk, raw = pem.Decode(raw)
		if blk == nil {
			break
		}
		if blk.Type == "CERTIFICATE" && len(blk.Bytes) > 0 {
			return CertFingerprint(blk.Bytes), nil
		}
	}
	return "", errors.New("未在证书文件中找到有效的 PEM CERTIFICATE")
}

func EnsureTLSCert(certPath, keyPath, hostHint string) (tls.Certificate, string, error) {
	_, certErr := os.Stat(certPath)
	_, keyErr := os.Stat(keyPath)
	bothMissing := errors.Is(certErr, os.ErrNotExist) && errors.Is(keyErr, os.ErrNotExist)
	if !bothMissing {
		cert, err := tls.LoadX509KeyPair(certPath, keyPath)
		if err != nil {
			return tls.Certificate{}, "", fmt.Errorf("加载已有 TLS 证书/私钥失败（拒绝静默覆盖）: %w", err)
		}
		if len(cert.Certificate) == 0 {
			return tls.Certificate{}, "", errors.New("已有 TLS 证书链为空")
		}
		fp := CertFingerprint(cert.Certificate[0])
		if err := atomicfile.WriteFile(filepath.Join(filepath.Dir(certPath), "tls.fingerprint"), []byte(fp+"\n"), 0o644); err != nil {
			return tls.Certificate{}, "", err
		}
		return cert, fp, nil
	}

	if err := os.MkdirAll(filepath.Dir(certPath), 0o700); err != nil {
		return tls.Certificate{}, "", err
	}
	if err := os.MkdirAll(filepath.Dir(keyPath), 0o700); err != nil {
		return tls.Certificate{}, "", err
	}

	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, "", fmt.Errorf("生成 TLS 私钥失败: %w", err)
	}
	serialLimit := new(big.Int).Lsh(big.NewInt(1), 128)
	serial, err := rand.Int(rand.Reader, serialLimit)
	if err != nil {
		return tls.Certificate{}, "", err
	}

	now := time.Now()
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject: pkix.Name{
			CommonName:   "wgq-easytier-hub",
			Organization: []string{"wgq-easytier"},
		},
		NotBefore:             now.Add(-5 * time.Minute),
		NotAfter:              now.Add(10 * 365 * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageKeyEncipherment | x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IPAddresses: []net.IP{
			net.ParseIP("127.0.0.1"),
			net.ParseIP("::1"),
		},
		DNSNames: []string{"localhost"},
	}

	hint := strings.TrimSpace(hostHint)
	if hint != "" {
		if ip := net.ParseIP(hint); ip != nil {
			tmpl.IPAddresses = append(tmpl.IPAddresses, ip)
		} else {
			tmpl.DNSNames = append(tmpl.DNSNames, hint)
		}
	}

	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		return tls.Certificate{}, "", fmt.Errorf("签发自签 TLS 证书失败: %w", err)
	}
	keyDER, err := x509.MarshalECPrivateKey(priv)
	if err != nil {
		return tls.Certificate{}, "", err
	}

	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})

	if err := atomicfile.WriteFile(certPath, certPEM, 0o644); err != nil {
		return tls.Certificate{}, "", err
	}
	if err := atomicfile.WriteFile(keyPath, keyPEM, 0o600); err != nil {
		return tls.Certificate{}, "", err
	}
	cert, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		return tls.Certificate{}, "", err
	}
	fp := CertFingerprint(der)
	if err := atomicfile.WriteFile(filepath.Join(filepath.Dir(certPath), "tls.fingerprint"), []byte(fp+"\n"), 0o644); err != nil {
		return tls.Certificate{}, "", err
	}
	return cert, fp, nil
}
