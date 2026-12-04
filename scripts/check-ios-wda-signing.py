#!/usr/bin/python3
"""Read-only, offline provisioning check for one signed iOS XCTest runner and device."""

import argparse
import datetime
import plistlib
import re
import subprocess
import sys
import tempfile
from pathlib import Path


class SigningError(ValueError):
    pass


def device_key(value):
    if isinstance(value, str) and re.fullmatch(r"(?:[a-fA-F0-9]{8}-?[a-fA-F0-9]{16}|[a-fA-F0-9]{40})", value):
        return value.replace("-", "").upper()
    return None


def check_profile(profile, entitlements, leaf, bundle_id, team, udid, now):
    allowed = profile.get("Entitlements", {})
    if (team not in profile.get("TeamIdentifier", [])
            or allowed.get("com.apple.developer.team-identifier") != team
            or entitlements.get("com.apple.developer.team-identifier") != team):
        raise SigningError("代码签名或开发描述文件的团队与所选 Team ID %s 不符。请使用所选团队签名的测试助手。" % team)
    if not leaf or leaf not in profile.get("DeveloperCertificates", []):
        raise SigningError("签名证书不在该描述文件的授权清单中。请用匹配的开发证书和描述文件重新签名。")
    if ("iOS" not in profile.get("Platform", [])
            or allowed.get("get-task-allow") is not True or entitlements.get("get-task-allow") is not True):
        raise SigningError("测试助手需要 iOS 开发签名和允许调试的开发描述文件。")
    issued, expires = profile.get("CreationDate"), profile.get("ExpirationDate")
    if not isinstance(issued, datetime.datetime) or not isinstance(expires, datetime.datetime) or not issued <= now < expires:
        raise SigningError("开发描述文件未生效或已过期。请更新描述文件并重新签名。")
    application_id = entitlements.get("application-identifier")
    pattern = allowed.get("application-identifier")
    prefixes = profile.get("ApplicationIdentifierPrefix", [])
    if (not isinstance(pattern, str) or not isinstance(application_id, str)
            or not any(application_id == "%s.%s" % (prefix, bundle_id) for prefix in prefixes)
            or pattern.partition(".")[0] != application_id.partition(".")[0]
            or not (pattern == application_id or
                    (pattern.endswith("*") and application_id.startswith(pattern[:-1])))):
        raise SigningError("开发描述文件、签名的 application-identifier 与助手 Bundle ID 不匹配。")
    target = device_key(udid)
    if not target or not any(device_key(entry) == target for entry in profile.get("ProvisionedDevices", [])):
        raise SigningError("当前开发描述文件未包含所选 iPhone 的完整 UDID。请在所选 Apple 团队的 Devices 核对登记状态；已登记的设备请更新描述文件并重新签名。")
    return expires


def run(command, error):
    result = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if result.returncode:
        raise SigningError(error)
    return result


def inspect_app(app, team, udid):
    app = app.resolve()
    if not app.is_dir() or app.suffix != ".app":
        raise SigningError("请提供签名测试助手的 .app 路径。")
    bundle_id = plistlib.loads((app / "Info.plist").read_bytes()).get("CFBundleIdentifier", "")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.-]+\.xctrunner", bundle_id):
        raise SigningError("请选择 Bundle ID 以 .xctrunner 结尾的签名测试助手。")
    codesign = "/usr/bin/codesign"
    run([codesign, "--verify", "--deep", "--strict", app], "测试助手签名校验失败。请核对所选签名包。")
    with tempfile.TemporaryDirectory() as scratch:
        result = run([codesign, "--display", "--verbose=4", "--extract-certificates=" + scratch + "/cert", app],
                     "无法读取助手的签名证书。")
        details = result.stderr.decode("utf-8", errors="replace").splitlines()
        if "TeamIdentifier=" + team not in details:
            raise SigningError("助手代码签名与所选 Team ID %s 不符。请使用所选团队签名的测试助手。" % team)
        if "Identifier=" + bundle_id not in details:
            raise SigningError("助手代码签名标识与 Info.plist 中的 Bundle ID 不符。")
        cert = Path(scratch) / "cert0"
        if not cert.is_file():
            raise SigningError("助手未包含开发签名证书。请使用所选团队签名的测试助手。")
        leaf = cert.read_bytes()
    profile = plistlib.loads(run(["/usr/bin/security", "cms", "-D", "-i", app / "embedded.mobileprovision"],
                                 "无法读取助手内嵌的 Apple 开发描述文件。请检查签名包。").stdout)
    read_entitlements = [codesign, "--display", "--entitlements", "-"]
    try:
        raw = run(read_entitlements + ["--xml", app], "无法读取 XML 签名授权。").stdout
    except SigningError:
        # Older macOS versions emit a plist by default and lack the --xml flag.
        raw = run(read_entitlements + [app], "无法读取助手的签名授权。请核对 Xcode 命令行工具和签名包。").stdout
    entitlements = plistlib.loads(raw)
    now = datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)
    expiry = check_profile(profile, entitlements, leaf, bundle_id, team, udid, now)
    print("签名预检通过。Team ID %s，Bundle ID %s，描述文件覆盖所选 iPhone，有效至 %s UTC。" %
          (team, bundle_id, expiry.isoformat(timespec="seconds")))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app", type=Path, required=True)
    parser.add_argument("--team", required=True)
    parser.add_argument("--udid", required=True)
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Z0-9]{10}", args.team) or not device_key(args.udid):
        parser.error("请提供完整的 Apple Team ID 和所选真机的完整 UDID。")
    try:
        inspect_app(args.app, args.team, args.udid)
    except SigningError as error:
        sys.exit(str(error))
    except (OSError, ValueError, TypeError, AttributeError, plistlib.InvalidFileException):
        sys.exit("无法解析测试助手签名或描述文件。请检查 .app 内容和本机签名工具。")


if __name__ == "__main__":
    main()
