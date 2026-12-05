#!/bin/bash
# Sets up an SFTP-only user so Satisfactory Mod Manager can manage mods on the server.
# Run on the instance by an SSM State Manager association (see server-hosting-stack.ts),
# so it is re-applied when the values change and on a replacement instance.
#
# Environment:
#   SFTP_USER      name of the SFTP-only user (required)
#   SFTP_PASSWORD  its password (required)
#
# The user can only use SFTP (no shell, no forwarding) and password login is enabled for
# that user alone. Port 22 stays closed in the security group: connect through a Session
# Manager port forward (tools/sf.sh mods).

set -euo pipefail

: "${SFTP_USER:?SFTP_USER is required}"
: "${SFTP_PASSWORD:?SFTP_PASSWORD is required}"

SERVER_DIR=/home/ubuntu/.steam/steam/steamapps/common/SatisfactoryDedicatedServer

# the game is installed by user data on first boot; wait for it on a fresh instance
for _ in $(seq 1 90); do
  [ -x "$SERVER_DIR/FactoryServer.sh" ] && break
  echo "waiting for the dedicated server install..."
  sleep 10
done
if [ ! -x "$SERVER_DIR/FactoryServer.sh" ]; then
  echo "dedicated server is not installed at $SERVER_DIR" >&2
  exit 1
fi

# user in the ubuntu group so the server (running as ubuntu) can read what it uploads
id "$SFTP_USER" >/dev/null 2>&1 || useradd --create-home --shell /usr/sbin/nologin --groups ubuntu "$SFTP_USER"
usermod -aG ubuntu "$SFTP_USER"
printf '%s:%s\n' "$SFTP_USER" "$SFTP_PASSWORD" | chpasswd

cat > "/etc/ssh/sshd_config.d/50-$SFTP_USER-sftp.conf" <<EOF
Match User $SFTP_USER
    PasswordAuthentication yes
    ForceCommand internal-sftp -u 0002
    AllowTcpForwarding no
    AllowAgentForwarding no
    PermitTTY no
    X11Forwarding no
EOF

# Ubuntu 24.04 starts sshd on demand, so its runtime directory may not exist yet
mkdir -p /run/sshd
chmod 755 /run/sshd
sshd -t
systemctl restart ssh.socket 2>/dev/null || true
systemctl restart ssh

# let the ubuntu group (the server and the SFTP user) write the install, including Mods
sudo -u ubuntu mkdir -p "$SERVER_DIR/FactoryGame/Mods"
chmod -R g+rwX "$SERVER_DIR"
find "$SERVER_DIR" -type d -exec chmod g+s {} +

echo "SFTP user '$SFTP_USER' configured"
