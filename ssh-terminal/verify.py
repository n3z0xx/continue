"""Check a trusted revision 3 VSIX and run its offline regression suite."""
import json
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path


def main():
    directory = Path(__file__).resolve().parent
    if len(sys.argv) > 2:
        sys.exit("Usage: python3 verify.py [path-to-revision-3.vsix]")
    archive = Path(sys.argv[1]).resolve() if len(sys.argv) == 2 else (
        directory / "continue-ssh-linux-x64-2.0.0-ssh.3.vsix"
    )
    if not shutil.which("node"):
        sys.exit("Install Node.js 20.20.1+ on the test machine.")
    with tempfile.TemporaryDirectory(prefix="continue-r3-") as temp:
        base = Path(temp)
        with zipfile.ZipFile(archive) as package:
            damaged = package.testzip()
            if damaged:
                sys.exit(f"Corrupt entry: {damaged}")
            meta = json.loads(package.read("extension/package.json"))
            if (meta["name"] != "continue" or meta["version"] != "2.0.0"
                    or "revision 3" not in meta["displayName"]):
                sys.exit("Expected Continue SSH Terminal revision 3.")
            for entry in ("extension/out/extension.js", "extension/gui/assets/index.js"):
                script = package.extract(entry, base)
                subprocess.run(["node", "--check", script], check=True)
        args = ["node", str(directory / "test.cjs"), str(base / "extension/out/extension.js")]
        if sys.platform == "linux":
            if not Path("/bin/bash").is_file():
                sys.exit("Linux process tests require /bin/bash.")
            args.append("/bin/bash")
        subprocess.run(args, cwd=base, check=True)
        if sys.platform != "linux":
            print("Real Linux process tests require running this check on Linux.")


if __name__ == "__main__":
    main()
