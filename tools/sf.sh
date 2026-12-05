#!/usr/bin/env bash
# Helper for the Satisfactory dedicated server on AWS.
#
#   tools/sf.sh logs   follow the game server console (journalctl) over Session Manager
#   tools/sf.sh mods   open the SFTP tunnel for Satisfactory Mod Manager (localhost:2222)
#
# Requires the AWS CLI and the Session Manager plugin. Before each command it checks the
# AWS session (running `aws sso login` for an SSO profile whose session has expired), then
# makes sure the instance is running. The instance id is looked up from the CloudFormation
# stack every time, so it keeps working if the instance is replaced.
#
# Settings (environment variables):
#   SF_AWS_PROFILE  AWS profile (falls back to AWS_PROFILE, then the default credential chain)
#   SF_AWS_REGION   AWS region (falls back to AWS_REGION, then the profile's region)
#   SF_STACK_NAME   CloudFormation stack name (default: SatisfactoryServer)
#   SF_LOCAL_PORT   local port for the SFTP tunnel (default: 2222)
#   SF_SFTP_USER    SFTP username to show in the connection hints (default: smm)

set -euo pipefail

PROFILE="${SF_AWS_PROFILE:-${AWS_PROFILE:-}}"
REGION="${SF_AWS_REGION:-${AWS_REGION:-}}"
STACK="${SF_STACK_NAME:-SatisfactoryServer}"
LOCAL_PORT="${SF_LOCAL_PORT:-2222}"
SFTP_USER="${SF_SFTP_USER:-smm}"
SERVER_DIR="/home/ubuntu/.steam/steam/steamapps/common/SatisfactoryDedicatedServer"

AWS_ARGS=()
[[ -n "$PROFILE" ]] && AWS_ARGS+=(--profile "$PROFILE")
[[ -n "$REGION" ]] && AWS_ARGS+=(--region "$REGION")

aws_() {
  aws ${AWS_ARGS[@]+"${AWS_ARGS[@]}"} --output text "$@"
}

usage() {
  cat <<EOF
Usage: $(basename "$0") <command>

Commands:
  logs   follow the game server console output (Ctrl+C to stop)
  mods   open the SFTP tunnel for Satisfactory Mod Manager on localhost:$LOCAL_PORT
           (user: $SFTP_USER, path: $SERVER_DIR)

Settings: SF_AWS_PROFILE, SF_AWS_REGION, SF_STACK_NAME, SF_LOCAL_PORT, SF_SFTP_USER
EOF
}

ensure_login() {
  aws_ sts get-caller-identity >/dev/null 2>&1 && return
  if [[ -n "$PROFILE" ]]; then
    echo "AWS session for profile '$PROFILE' is not valid, trying 'aws sso login'..."
    aws sso login --profile "$PROFILE"
    aws_ sts get-caller-identity >/dev/null && return
  fi
  echo "No valid AWS credentials. Authenticate (e.g. 'aws sso login' or 'aws configure'), or set SF_AWS_PROFILE." >&2
  exit 1
}

instance_id() {
  local id
  id=$(aws_ cloudformation describe-stack-resources --stack-name "$STACK" \
    --query "StackResources[?ResourceType=='AWS::EC2::Instance'].PhysicalResourceId | [0]")
  if [[ -z "$id" || "$id" == "None" ]]; then
    echo "Could not find the server instance in stack '$STACK'." >&2
    exit 1
  fi
  echo "$id"
}

ensure_running() {
  local id="$1" state answer
  state=$(aws_ ec2 describe-instances --instance-ids "$id" \
    --query "Reservations[0].Instances[0].State.Name")

  case "$state" in
    running) ;;
    stopped)
      read -r -p "Server instance is stopped. Start it now? [y/N] " answer
      [[ "$answer" =~ ^[Yy] ]] || exit 1
      aws_ ec2 start-instances --instance-ids "$id" >/dev/null
      echo "Starting instance..."
      aws_ ec2 wait instance-running --instance-ids "$id"
      ;;
    pending) aws_ ec2 wait instance-running --instance-ids "$id" ;;
    stopping)
      echo "Server instance is shutting down; wait for it to stop, then run this again." >&2
      exit 1
      ;;
    *)
      echo "Server instance is in state '$state'." >&2
      exit 1
      ;;
  esac

  # Session Manager needs the agent on the instance to have checked in
  local ping=""
  for _ in $(seq 1 30); do
    ping=$(aws_ ssm describe-instance-information \
      --filters "Key=InstanceIds,Values=$id" --query "InstanceInformationList[0].PingStatus")
    [[ "$ping" == "Online" ]] && return
    [[ -z "$ping" || "$ping" == "None" ]] && echo "Waiting for Session Manager on the instance..."
    sleep 5
  done
  echo "Session Manager on the instance is not online (status: ${ping:-unknown})." >&2
  exit 1
}

cmd="${1:-}"
case "$cmd" in
  logs|mods) ;;
  -h|--help|help|"") usage; exit 0 ;;
  *) echo "Unknown command: $cmd" >&2; usage >&2; exit 1 ;;
esac

if ! command -v session-manager-plugin >/dev/null; then
  echo "The AWS Session Manager plugin is not installed:" >&2
  echo "https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html" >&2
  exit 1
fi

ensure_login
ID=$(instance_id)
ensure_running "$ID"

case "$cmd" in
  logs)
    exec aws ${AWS_ARGS[@]+"${AWS_ARGS[@]}"} ssm start-session \
      --target "$ID" \
      --document-name AWS-StartInteractiveCommand \
      --parameters '{"command":["sudo journalctl -u satisfactory -f -n 200"]}'
    ;;
  mods)
    cat <<EOF
SFTP tunnel: localhost:$LOCAL_PORT -> $ID:22
In Satisfactory Mod Manager add a server with:
  SFTP   host: localhost   port: $LOCAL_PORT   user: $SFTP_USER (password from your config)
  path:  $SERVER_DIR
Leave this running while Mod Manager is connected; Ctrl+C to close.
EOF
    exec aws ${AWS_ARGS[@]+"${AWS_ARGS[@]}"} ssm start-session \
      --target "$ID" \
      --document-name AWS-StartPortForwardingSession \
      --parameters "{\"portNumber\":[\"22\"],\"localPortNumber\":[\"$LOCAL_PORT\"]}"
    ;;
esac
