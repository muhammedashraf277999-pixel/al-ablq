-- Where a Master Node can be reached on the office network and the SHA-256 of its self-signed certificate.
-- The node reports both over its signed cloud channel; phones read them over the cloud's TLS, then pin the certificate when they talk to the node directly.
ALTER TABLE master_nodes
  ADD COLUMN lan_url text CHECK (lan_url IS NULL OR lan_url ~ '^https://[0-9]{1,3}(\.[0-9]{1,3}){3}:[0-9]{2,5}$'),
  ADD COLUMN lan_cert_sha256 text CHECK (lan_cert_sha256 IS NULL OR lan_cert_sha256 ~ '^[0-9a-f]{64}$'),
  ADD COLUMN lan_seen_at timestamptz;
