#!/usr/bin/env python3
# Claims the dedicated server (if unclaimed) and applies the session (client) password
# using the server's HTTPS API. Run on the instance by an SSM State Manager association.
#
# Environment:
#   SF_ADMIN_PASSWORD   admin password (required; used to claim the server or log in)
#   SF_CLIENT_PASSWORD  session password players need to join (optional)
#   SF_SERVER_NAME      server name used when claiming (optional)

import json
import os
import ssl
import sys
import time
import urllib.error
import urllib.request

API = "https://127.0.0.1:7777/api/v1"
# the server uses a self-signed certificate
CTX = ssl._create_unverified_context()
WAIT_SECONDS = 15 * 60


def call(function, data=None, token=None):
    body = json.dumps({"function": function, "data": data or {}}).encode()
    request = urllib.request.Request(API, body, {"Content-Type": "application/json"})
    if token:
        request.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(request, context=CTX, timeout=10) as response:
            raw = response.read()
            status, payload = response.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as error:
        raw = error.read()
        try:
            status, payload = error.code, json.loads(raw)
        except ValueError:
            status, payload = error.code, {}
    # the API can answer HTTP 200 with an errorCode (e.g. wrong_password), so treat
    # any errorCode as a failure regardless of the HTTP status
    if "errorCode" in payload and 200 <= status < 300:
        status = 400
    return status, payload


def wait_for_server():
    deadline = time.time() + WAIT_SECONDS
    while time.time() < deadline:
        try:
            status, response = call("HealthCheck", {"ClientCustomData": ""})
            if status == 200 and response.get("data", {}).get("health") == "healthy":
                return
        except (urllib.error.URLError, ConnectionError, TimeoutError, OSError):
            pass
        time.sleep(10)
    sys.exit("server did not become healthy within %d minutes" % (WAIT_SECONDS // 60))


def main():
    admin_password = os.environ.get("SF_ADMIN_PASSWORD", "")
    client_password = os.environ.get("SF_CLIENT_PASSWORD", "")
    server_name = os.environ.get("SF_SERVER_NAME", "") or "Satisfactory Server"

    if not admin_password:
        print("no admin password configured, nothing to do")
        return

    wait_for_server()

    status, response = call("PasswordLogin", {"MinimumPrivilegeLevel": "Administrator", "Password": admin_password})
    if status == 200:
        token = response["data"]["authenticationToken"]
        print("logged in as administrator")
    else:
        status, response = call("PasswordlessLogin", {"MinimumPrivilegeLevel": "InitialAdmin"})
        if status != 200:
            sys.exit("server is already claimed and the configured admin password was rejected")
        status, response = call(
            "ClaimServer",
            {"ServerName": server_name, "AdminPassword": admin_password},
            response["data"]["authenticationToken"],
        )
        if status != 200:
            sys.exit("failed to claim server: %s %s" % (status, response.get("errorCode", "")))
        token = response["data"]["authenticationToken"]
        print("claimed server as '%s'" % server_name)

    if client_password:
        status, response = call("SetClientPassword", {"Password": client_password}, token)
        if status not in (200, 204):
            sys.exit("failed to set session password: %s %s" % (status, response.get("errorCode", "")))
        print("session password set")
    else:
        print("no session password configured, leaving it unchanged")


main()
