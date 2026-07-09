import platform
import re
import subprocess


def get_mac_from_ip(ip: str) -> str | None:
    """Return a same-LAN device's MAC address from the system ARP cache."""
    try:
        command = ["arp", "-a", ip] if platform.system() == "Windows" else ["arp", "-n", ip]
        result = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=2,
            check=False,
        )
        match = re.search(
            r"([\da-fA-F]{2}[:\-]){5}[\da-fA-F]{2}",
            result.stdout,
        )
        return match.group(0).upper().replace("-", ":") if match else None
    except Exception:
        return None
