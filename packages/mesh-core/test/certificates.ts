import forge from "node-forge";

// Short-lived Seam 1 certificates, generated once per test process.
const { pki, md } = forge;
const root = pki.rsa.generateKeyPair(2048);
const ca = pki.createCertificate();
ca.publicKey = root.publicKey;
ca.serialNumber = "01";
ca.validity.notAfter = new Date(Date.now() + 3600_000);
ca.setSubject([{ name: "commonName", value: "Seam 1 CA" }]);
ca.setIssuer(ca.subject.attributes);
ca.setExtensions([{ name: "basicConstraints", cA: true, critical: true }]);
ca.sign(root.privateKey, md.sha256.create());

function issue(server: boolean) {
  const keys = pki.rsa.generateKeyPair(2048);
  const cert = pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = server ? "02" : "03";
  cert.validity.notAfter = ca.validity.notAfter;
  cert.setSubject([{ name: "commonName", value: server ? "node" : "client" }]);
  cert.setIssuer(ca.subject.attributes);
  cert.setExtensions(server ? [
    { name: "extKeyUsage", serverAuth: true },
    { name: "subjectAltName", altNames: [{ type: 7, ip: "127.0.0.1" }] },
  ] : [{ name: "extKeyUsage", clientAuth: true }]);
  cert.sign(root.privateKey, md.sha256.create());
  return { cert: pki.certificateToPem(cert), key: pki.privateKeyToPem(keys.privateKey) };
}

export const trustedCA = pki.certificateToPem(ca);
export const nodeCredentials = issue(true);
export const clientCredentials = issue(false);
